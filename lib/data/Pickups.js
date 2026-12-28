import { connectToDatabase, isConnected, runInTransaction } from '../db';
import {
  dateDiffInDays,
  dateFromString,
  getFileExtension,
  getTimeFromDate,
  setDateToEnd,
  setDateToInitial
} from '../client/utils';
import { Rent } from '../models/Rent';
import { RentStatus } from '../models/RentStatus';
import { Customer } from '../models/Customer';
import { CustomerLevel } from '../models/CustomerLevel';
import { Machine } from '../models/Machine';
import { MachineStatus } from '../models/MachineStatus';
import { RentPickup } from '../models/RentPickup';
import { Residence } from '../models/Residence';
import { City } from '../models/City';
import { Sector } from '../models/Sector';
import { RentChange } from '../models/RentChange';
import { deleteFile, uploadFile } from '../cloud';
import { getFileFromUrl } from '../client/utils';
import dayjs from 'dayjs';
import { CustomerMovement } from '../models/CustomerMovement';
import { Payment } from '../models/Payment';
import { MACHINE_MOVEMENT_LIST, PAYMENT_REASONS } from '../consts/OBJ_CONTS';
import { MachineMovement } from '../models/MachineMovement';
import { MachineInvestigation } from '../models/MachineInvestigation';
import { User } from '../models/User';
import { Vehicle } from '../models/Vehicle';
import { checkAndBlockOperator } from './Users';
import { machine } from 'os';
CustomerLevel.init();
Residence.init();
City.init();
Sector.init();

const getNextPickupTotalNumber = async () => {
  const totalDocuments = await RentPickup.countDocuments({
    status: { $ne: 'REPROGRAMADO' }
  });
  return totalDocuments + 1;
};
const getNextPickupDayNumber = async (pickupDate) => {
  const start = dayjs(pickupDate).startOf('day');
  const end = dayjs(pickupDate).endOf('day');
  const todayPickups = await RentPickup.find({
    date: { $gte: start, $lt: end },
    status: { $ne: 'REPROGRAMADO' }
  });
  return todayPickups.length + 1;
};

export async function savePickupData({
  rentId,
  pickupTime,
  reason,
  generateDebt = true,
  lastUpdatedBy
}) {
  let error = new Error();
  error.name = 'Internal';
  const currentDate = Date.now();
  try {
    return await runInTransaction(async (session) => {
    const validStatuses = await RentStatus.find({
      id: { $in: ['RENTADO', 'VENCIDA'] }
    }).session(session);
    const onPickupStatus = await RentStatus.findOne({
      id: 'EN_RECOLECCION'
    }).session(session);
    // No debe existir otra recolección activa para la renta.
    const activePickup = await RentPickup.exists({
      rent: rentId,
      status: { $in: ['ESPERA', 'EN_CAMINO', 'EN_DOMICILIO'] }
    }).session(session);
    if (activePickup) {
      error.message = 'La renta indicada ya tiene una recolección activa';
      throw error;
    }
    // Validar y cambiar el estado en una sola operación atómica dentro de la
    // transacción: si dos llamadas concurrentes (p. ej. el cron ejecutándose
    // dos veces) intentan programar la misma renta, sólo una pasa el filtro;
    // la otra recibe WriteConflict, se reintenta y ya no encuentra la renta
    // en RENTADO/VENCIDA.
    let rent = await Rent.findOneAndUpdate(
      { _id: rentId, status: { $in: validStatuses.map((s) => s._id) } },
      {
        $set: {
          status: onPickupStatus._id,
          updatedAt: currentDate,
          lastUpdatedBy
        }
      },
      { session, new: true }
    );
    if (!rent) {
      error.message = 'La renta indicada no es válida';
      throw error;
    }

    let date = new Date(pickupTime.date);
    let fromTime = new Date(pickupTime.date);
    let endTime = new Date(pickupTime.date);
    if (pickupTime.timeOption === 'any') {
      date.setHours(21, 59, 59, 0);
      fromTime.setHours(8, 0, 0, 0);
      endTime.setHours(22, 0, 0, 0);
    } else {
      const fromT = getTimeFromDate(new Date(pickupTime.fromTime));
      const endT = getTimeFromDate(new Date(pickupTime.endTime));
      fromTime.setHours(fromT.hours, fromT.minutes, fromT.seconds, 0);
      endTime.setHours(endT.hours, endT.minutes, endT.seconds, 0);
      date = fromTime;
    }
    // Get next pickup number (by current day)
    const totalNumber = await getNextPickupTotalNumber();
    // Get next pickup number (by current day)
    const dayNumber = await getNextPickupDayNumber(new Date(pickupTime.date));
    let pickup = await new RentPickup({
      totalNumber,
      dayNumber,
      rent,
      date,
      timeOption: pickupTime.timeOption,
      fromTime,
      endTime,
      createdAt: currentDate,
      updatedAt: currentDate,
      createdBy: lastUpdatedBy,
      reason,
      lastUpdatedBy,
      wasSent: true,
      machine: rent.machine,
      generateDebt
    }).save({ session, new: true });
    pickup.rent.remaining = dateDiffInDays(
      new Date(Date.now()),
      new Date(rent.endDate)
    );
    return pickup;
    });
  } catch (e) {
    if (e.name === 'Internal') throw e;
    else {
      console.error(e);
      throw new Error(
        'Ocurrió un error al guardar la recolección. Intente de nuevo.'
      );
    }
  }
}

export async function getPastPickupsData(page, limit, searchTerm, date = null, userId = null) {
  if (!isConnected()) {
    await connectToDatabase();
  }
  let foundRents;
  if (searchTerm && searchTerm.trim() !== '') {
    const isForMachine = !isNaN(searchTerm);
    if (isForMachine) {
      const foundMachines = await Machine.find({
        machineNum: searchTerm
      }).select({ number: 1 });
      foundRents = await Rent.find({ machine: { $in: foundMachines } }).select({
        _id: 1
      });
    } else {
      const foundCustomers = await Customer.find({
        name: { $regex: searchTerm, $options: 'i' }
      }).select({ name: 1 });
      foundRents = await Rent.find({
        customer: { $in: foundCustomers }
      }).select({
        _id: 1
      });
    }
  }
  let filter = {
    status: { $in: ['RECOLECTADA', 'CANCELADA'] }
  };
  if (foundRents) {
    filter.rent = { $in: foundRents };
  }

  // Add operator filter if userId is provided
  if (userId) {
    filter.operator = userId;
  }

  // Add date filter if provided
  if (date) {
    const startOfDay = setDateToInitial(dateFromString(date));
    const endOfDay = setDateToEnd(dateFromString(date));

    // Set time to the start and end of the day

    filter.finishedAt = {
      $gte: startOfDay,
      $lte: endOfDay
    };
  }

  const pastPickups = await RentPickup.find(filter)
    .populate([
      { path: 'operator', select: '_id name' },
      {
        path: 'rent',
        populate: [
          {
            path: 'customer',
            populate: {
              path: 'currentResidence',
              populate: [
                {
                  path: 'city',
                  populate: 'sectors'
                },
                'sector'
              ]
            }
          },
          'machine'
        ]
      },
      {
        path: 'lastUpdatedBy',
        select: '_id name'
      }
    ])
    .sort({ createdAt: -1 })
    .limit(limit)
    .skip(limit * (page - 1))
    .lean();
  return {
    list: pastPickups.sort((a, b) => {
      if (a.status === 'CANCELADA' && b.status === 'CANCELADA') {
        return b.updatedAt - a.updatedAt; // Sort by updatedAt in descending order for CANCELADA
      }
      if (a.status === 'RECOLECTADA' && b.status === 'RECOLECTADA') {
        return b.finishedAt - a.finishedAt; // Sort by finishedAt in descending order for RECOLECTADA
      }
      if (a.status === 'RECOLECTADA' && b.status === 'CANCELADA') {
        return b.updatedAt - a.finishedAt; // Sort by finishedAt in descending order for RECOLECTADA
      }
      if (a.status === 'CANCELADA' && b.status === 'RECOLECTADA') {
        return b.finishedAt - a.updatedAt; // Sort by finishedAt in descending order for RECOLECTADA
      }
    }),
    total: await RentPickup.countDocuments(filter)
  };
}

export async function getInvestigationsData(page, limit, searchTerm) {
  if (!isConnected()) {
    await connectToDatabase();
  }
  let foundRents;
  if (searchTerm && searchTerm.trim() !== '') {
    const isForMachine = !isNaN(searchTerm);
    if (isForMachine) {
      const foundMachines = await Machine.find({
        machineNum: searchTerm
      }).select({ number: 1 });
      foundRents = await Rent.find({ machine: { $in: foundMachines } }).select({
        _id: 1
      });
    } else {
      const foundCustomers = await Customer.find({
        name: { $regex: searchTerm, $options: 'i' }
      }).select({ name: 1 });
      foundRents = await Rent.find({
        customer: { $in: foundCustomers }
      }).select({
        _id: 1
      });
    }
  }
  let filter = {
    isUnderInvestigation: true
  };
  if (foundRents) {
    filter.rent = { $in: foundRents };
  }

  const investigations = await RentPickup.find(filter)
    .populate([
      {
        path: 'rent',
        populate: [
          {
            path: 'customer',
            select: 'name'
          },
        ],
        select: 'customer'
      },
      {
        path: 'operator',
        select: '_id name'
      },
      {
        path: 'lastUpdatedBy',
        select: '_id name'
      },
      {
        path: 'machine',
        select: 'machineNum'
      }
    ])
    .sort({ createdAt: -1 })
    .limit(limit)
    .skip(limit * (page - 1))
    .lean();
    
  return {
    list: investigations,
    total: await RentPickup.countDocuments(filter)
  };
}

export async function getPendingPickupsData(userId, isDetailed = true, userRole = null) {
  if (!isConnected()) {
    await connectToDatabase();
  }
  // If userRole not provided, fetch it
  if (!userRole) {
    const user = await User.findById(userId).populate('role').lean();
    userRole = user.role.id;
  }
  let filter = { status: { $in: ['ESPERA', 'EN_CAMINO', 'EN_DOMICILIO'] } };
  if (userRole === 'OPE') {
    filter.operator = userId;
  }
  let pendingPickups = {};
  if (isDetailed) {
    pendingPickups = await RentPickup.find(filter)
      .populate([
        { path: 'operator', select: '_id name' },
        {
          path: 'rent',
          populate: [
            {
              path: 'customer',
              populate: [
                {
                  path: 'currentResidence',
                  populate: ['city', 'sector']
                },
                {
                  path: 'level'
                }
              ]
            },
            {
              path: 'machine',
              select: 'machineNum'
            }
          ]
        }
      ])
      .sort({ date: 1 })
      .lean();
    for (let index in pendingPickups) {
      const endDate = pendingPickups[index].rent.endDate;
      pendingPickups[index].rent.remaining = dateDiffInDays(
        new Date(Date.now()),
        new Date(endDate)
      );
      const lastChange = await RentChange.findOne({
        status: 'FINALIZADO',
        rent: pendingPickups[index].rent,
        wasFixed: false
      }).sort({ createdAt: -1 });
      // Un cambio finalizado puede no tener imágenes (imagesUrl = null).
      const lastTag = lastChange?.imagesUrl?.tag;
      const rent = pendingPickups[index].rent;
      if (lastTag && rent) {
        rent.imagesUrl = { ...(rent.imagesUrl || {}), tag: lastTag };
      }
    }
  } else {
    pendingPickups = { count: await RentPickup.count(filter).lean() };
  }

  return pendingPickups;
}

export async function getPickupData(pickupId) {
  if (!isConnected()) {
    await connectToDatabase();
  }
  const pickup = await RentPickup.findById(pickupId)
    .lean()
    .populate([
      {
        path: 'rent',
        populate: [
          {
            path: 'customer',
            model: 'customers',
            populate: [
              {
                path: 'level',
                model: 'customer_levels'
              },
              {
                path: 'currentResidence',
                model: 'residences',
                populate: [
                  {
                    path: 'city',
                    model: 'cities',
                    populate: {
                      path: 'sectors',
                      model: 'sectors'
                    }
                  },
                  {
                    path: 'sector',
                    model: 'sectors'
                  }
                ]
              }
            ]
          },
          'machine'
        ]
      }
    ])
    .exec();
  if (pickup) {
    pickup.rent.remaining = dateDiffInDays(
      new Date(Date.now()),
      new Date(pickup.rent.endDate)
    );
  }
  return pickup;
}

export async function markCompletePickupData({
  pickupId,
  whitDebt,
  payDone,
  pickupDate,
  pickedAccesories,
  files,
  lastUpdatedBy
}) {
  let error = new Error();
  error.name = 'Internal';
  const currentDate = Date.now();
  // Archivos de GCS a borrar sólo después de un commit exitoso
  let filesToDelete = [];
  try {
    if (!isConnected()) await connectToDatabase();
    // Subir fotos ANTES de la transacción (en paralelo): la transacción puede
    // reintentarse y no debe repetir efectos fuera de Mongo.
    let imagesUrl = {};
    const prePickup = await RentPickup.findById(pickupId)
      .select('totalNumber')
      .lean();
    if (prePickup) {
      const uploaded = await Promise.all(
        Object.entries(files).map(async ([key, file]) => {
          const fileName = `pickup_${key}_${prePickup.totalNumber}.${getFileExtension(
            file.originalFilename
          )}`;
          return [key, await uploadFile(file.filepath, fileName)];
        })
      );
      imagesUrl = Object.fromEntries(uploaded);
    }

    await runInTransaction(async (session) => {
    filesToDelete = [];
    let pickup = await RentPickup.findById(pickupId).populate({
      path: 'operator',
      select: 'name'
    });
    if (pickup.operator == null) {
      error.message = 'La recolección no tiene ningún operador asignado';
      throw error;
    }
    if (!pickup || !['ESPERA', 'EN_CAMINO'].includes(pickup.status)) {
      error.message =
        'La recolección indicada no existe o no tiene estatus válido';
      throw error;
    }

    let rent = await Rent.findById(pickup.rent);
    let rentAccesories = rent.accesories;
    let customer = await Customer.findById(rent.customer)
      .populate('level')
      .exec();
    let machine = await Machine.findById(rent.machine);
    const shouldGenerateDebt = pickup.generateDebt !== false && whitDebt > 0;
    if (shouldGenerateDebt && payDone) {
      const paymentList = await Payment.find().lean();
      const paymentNum = paymentList.length;
      const paymentAmount = customer.level.dayPrice * whitDebt;
      let newPayment = await new Payment({
        number: paymentNum + 1,
        customer,
        amount: paymentAmount,
        reason: 'DEBT',
        description: PAYMENT_REASONS.DEBT,
        folio: null,
        method: 'CASH',
        date: pickupDate,
        lastUpdatedBy
      }).save({ session, new: true });
      const payMovement = await new MachineMovement({
        machine,
        type: MACHINE_MOVEMENT_LIST.DEBT,
        description: `Deuda de cliente ${whitDebt} día(s)`,
        amount: paymentAmount,
        date: pickupDate
      }).save({ session, new: true });
      machine.movements.push(payMovement._id);
      machine.earnings = machine.earnings + paymentAmount;
    } else if (shouldGenerateDebt) {
      const debt = customer.level.dayPrice * whitDebt;
      const customerMovement = await new CustomerMovement({
        customer,
        rent: rent._id,
        machine,
        type: 'DEBT',
        description: `Deuda de -$${debt} generada`,
        date: currentDate
      }).save({ session, new: true });
      customer.movements.push(customerMovement);
      customer.balance = customer.balance - debt;
    }
    customer.hasRent = false;
    customer.currentRent = null;
    // If Plan 99 customer: mark hadPlan99Overdue and remove plan
    if (customer.isPlan99) {
      customer.hadPlan99Overdue = true;
      customer.isPlan99 = false;
    }
    customer.updatedAt = currentDate;
    customer.lastUpdatedBy = lastUpdatedBy;
    if (customer.level.id === 'permanente') {
      customer.level = await CustomerLevel.findOne({ id: 'regular' });
    }
    await customer.save({ session, new: false });

    const collectedStatus = await MachineStatus.findOne({ id: 'REC' });
    machine.status = collectedStatus;
    //Get vehicle from operator
    let vehicle = await Vehicle.findOne({ operator: pickup.operator._id })
      .select('_id')
      .lean();
    // Actualización atómica: no reescribe todo el arreglo machinesOn
    await Vehicle.updateOne(
      { _id: vehicle._id },
      { $addToSet: { machinesOn: machine._id } },
      { session }
    );

    machine.currentVehicle = vehicle._id;
    machine.currentWarehouse = null;
    machine.updatedAt = currentDate;
    machine.lastUpdatedBy = lastUpdatedBy;
    await machine.save({ session, new: false });

    const finishedRentStatus = await RentStatus.findOne({ id: 'FINALIZADA' });
    rent.status = finishedRentStatus;
    rent.endDate = pickupDate;
    rent.updatedAt = currentDate;
    rent.lastUpdatedBy = lastUpdatedBy;
    rent.accesories = null;
    await rent.save({ session, new: false });

    // Set finishedAt to the pickupDate but with current time
    const finishedAtDate = new Date(pickupDate);
    const now = new Date(currentDate);
    finishedAtDate.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());

    // Check if operator should be blocked BEFORE saving the completion
    if (pickup.operator) {
      await checkAndBlockOperator(pickup.operator, finishedAtDate, session);
    }

    pickup.pickedMachine = rent.machine;
    pickup.status = 'RECOLECTADA';
    pickup.finishedAt = finishedAtDate;
    pickup.updatedAt = currentDate;
    pickup.lastUpdatedBy = lastUpdatedBy;
    pickup.machine = rent.machine;
    let accesories = {};
    if (rentAccesories) {
      Object.keys(rentAccesories).forEach((key) => {
        if (pickedAccesories[key]) {
          accesories[key] = true;
        }
      });
    }
    pickup.pickedAccesories = accesories;
    
    // Find and delete all images from rent changes, except those still
    // referenced elsewhere (e.g. the "tag" photo saved as machine evidence
    // in machine.evidencesUrls and/or copied into rent.imagesUrl)
    const referencedUrls = new Set([
      ...(machine.evidencesUrls || []),
      ...Object.values(rent.imagesUrl || {})
    ]);
    const changes = await RentChange.find({ rent });
    for (let i = 0; i < changes.length; i++) {
      let change = changes[i];
      const imgObj = change.imagesUrl;
      if (imgObj) {
        change.imagesUrl = null;
        await change.save({ session, new: false });
        for (const [key] of Object.entries(imgObj)) {
          const url = imgObj[key];
          if (referencedUrls.has(url)) continue;
          filesToDelete.push(getFileFromUrl(url));
        }
      }
    }
    pickup.imagesUrl = imagesUrl;
    await pickup.save({ session, new: false });
    });
  } catch (e) {
    if (e.name === 'Internal') throw e;
    else {
      console.error(e);
      throw new Error(
        'Ocurrió un error al completar la recolección. Intente de nuevo.'
      );
    }
  }

  // Commit exitoso: borrar fotos de cambios de renta en GCS (no bloquea si falla)
  await Promise.all(
    filesToDelete.map((fileName) =>
      deleteFile(fileName).catch((err) =>
        console.error('No se pudo borrar el archivo', fileName, err)
      )
    )
  );
}

export async function savePickupPromiseData({ pickupId, lastUpdatedBy }) {
  let error = new Error();
  error.name = 'Internal';
  const currentDate = Date.now();
  try {
    await runInTransaction(async (session) => {
    let pickup = await RentPickup.findById(pickupId);

    if (!pickup || !['ESPERA', 'EN_CAMINO'].includes(pickup.status)) {
      error.message =
        'La recolección indicada no existe o no tiene estatus válido';
      throw error;
    }

    if (pickup.promise) {
      error.message = 'La recolección indicada ya tiene una promesa de pago';
      throw error;
    }
    const rent = await Rent.findById(pickup.rent);
    pickup.promise = currentDate;
    pickup.updatedAt = currentDate;
    pickup.machine = rent.machine;
    pickup.lastUpdatedBy = lastUpdatedBy;
    await pickup.save({ session, new: false });
    });
  } catch (e) {
    if (e.name === 'Internal') throw e;
    else {
      console.error(e);
      throw new Error(
        'Ocurrió un error al registrar la promesa de pago. Intente de nuevo.'
      );
    }
  }
}

export async function updatePickupTimeData({
  pickupId,
  pickupTime,
  lastUpdatedBy
}) {
  let error = new Error();
  error.name = 'Internal';
  const currentDate = Date.now();
  try {
    await runInTransaction(async (session) => {
    let pickup = await RentPickup.findById(pickupId);
    if (!pickup) {
      error.message = 'No se encontró la recolección indicada.';
      throw error;
    }

    let date = new Date(pickupTime.date);
    let fromTime = new Date(pickupTime.date);
    let endTime = new Date(pickupTime.date);
    const rent = await Rent.findById(pickup.rent);
    if (pickupTime.timeOption === 'any') {
      date.setHours(21, 59, 59, 0);
      fromTime.setHours(8, 0, 0, 0);
      endTime.setHours(22, 0, 0, 0);
    } else {
      const fromT = getTimeFromDate(new Date(pickupTime.fromTime));
      const endT = getTimeFromDate(new Date(pickupTime.endTime));
      fromTime.setHours(fromT.hours, fromT.minutes, fromT.seconds, 0);
      endTime.setHours(endT.hours, endT.minutes, endT.seconds, 0);
      date = fromTime;
    }
    pickup.date = date;
    pickup.timeOption = pickupTime.timeOption;
    pickup.fromTime = fromTime;
    pickup.endTime = endTime;
    pickup.wasSent = true;
    pickup.updatedAt = currentDate;
    pickup.lastUpdatedBy = lastUpdatedBy;
    pickup.machine = rent.machine;
    await pickup.save({ session, new: false });
    });
  } catch (e) {
    if (e.name === 'Internal') throw e;
    else {
      console.error(e);
      throw new Error(
        'Ocurrió un error al actualizar la recolección. Intente de nuevo.'
      );
    }
  }
}

export async function cancelPickupData({
  pickupId,
  cancellationReason,
  lastUpdatedBy
}) {
  let error = new Error();
  error.name = 'Internal';
  const currentDate = Date.now();
  try {
    await runInTransaction(async (session) => {
    let pickup = await RentPickup.findById(pickupId);
    if (!pickup) {
      error.message = 'No se encontró la recolección indicada.';
      throw error;
    }
    const onRentStatus = await RentStatus.findOne({ id: 'RENTADO' });
    let rent = await Rent.findById(pickup.rent);
    rent.status = onRentStatus;
    rent.updatedAt = currentDate;
    rent.lastUpdatedBy = lastUpdatedBy;
    await rent.save({ session, new: false });

    pickup.status = 'CANCELADA';
    pickup.cancellationReason = cancellationReason;
    pickup.updatedAt = currentDate;
    pickup.lastUpdatedBy = lastUpdatedBy;
    pickup.machine = rent.machine;
    await pickup.save({ session, new: false });
    });
  } catch (e) {
    if (e.name === 'Internal') throw e;
    else {
      console.error(e);
      throw new Error(
        'Ocurrió un error al cancelar la recolección. Intente de nuevo.'
      );
    }
  }
}

export async function setPickupSentData({ pickupId, wasSent, lastUpdatedBy }) {
  let error = new Error();
  error.name = 'Internal';
  const currentDate = Date.now();
  try {
    await runInTransaction(async (session) => {
    let pickup = await RentPickup.findById(pickupId);
    if (!pickup) {
      error.message = 'No se encontró la recoleccón indicada.';
      throw error;
    }
    const rent = await Rent.findById(pickup.rent);
    pickup.machine = rent.machine;
    pickup.wasSent = wasSent;
    pickup.updatedAt = currentDate;
    pickup.lastUpdatedBy = lastUpdatedBy;
    await pickup.save({ session, new: false });
    });
  } catch (e) {
    if (e.name === 'Internal') throw e;
    else {
      console.error(e);
      throw new Error(
        'Ocurrió un error al actualizar la recolección. Intente de nuevo.'
      );
    }
  }
}

export async function getUnassignedPickupsData() {
  if (!isConnected()) {
    await connectToDatabase();
  }
  
  const unassignedPickups = await RentPickup.find({
    status: 'ESPERA',
    operator: null
  })
    .populate({
      path: 'rent',
      select: 'customer machine',
      populate: [
        {
          path: 'customer',
          select: 'name cell currentResidence',
          populate: {
            path: 'currentResidence',
            select: 'street number suburb references',
            populate: [
              {
                path: 'city',
                select: 'id'
              },
              {
                path: 'sector',
                select: 'name'
              }
            ]
          }
        },
        {
          path: 'machine',
          select: 'machineNum'
        }
      ]
    })
    .sort({ createdAt: 1 })
    .lean();

  return unassignedPickups;
}

export async function getOverduePickupsData() {
  if (!isConnected()) {
    await connectToDatabase();
  }
  
  const threeDaysAgo = new Date();
  threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);
  
  const overduePickups = await RentPickup.find({
    status: 'ESPERA',
    operator: { $ne: null },
    $or: [
      { takenAt: { $lte: threeDaysAgo } },
      { takenAt: null }
    ]
  })
    .populate([
      {
        path: 'rent',
        select: 'customer machine',
        populate: [
          {
            path: 'customer',
            select: 'name cell currentResidence',
            populate: {
              path: 'currentResidence',
              select: 'street number suburb references',
              populate: [
                {
                  path: 'city',
                  select: 'id'
                },
                {
                  path: 'sector',
                  select: 'name'
                }
              ]
            }
          },
          {
            path: 'machine',
            select: 'machineNum'
          }
        ]
      },
      {
        path: 'operator',
        select: 'name'
      }
    ])
    .sort({ takenAt: 1 })
    .lean();

  return overduePickups;
}

export async function getCollectedMachinesData(userId, userRole) {
  if (!isConnected()) {
    await connectToDatabase();
  }

  const user = await User.findById(userId);
  
  // Find 'REC' status
  const recStatus = await MachineStatus.findOne({ id: 'REC' });
  if (!recStatus) {
    throw new Error('Estado REC no encontrado');
  }

  let filter = {
    status: recStatus._id,
    active: true
  };

  // If user is TEC, apply range filter
  if (userRole === 'TEC') {
    const { startM, endM } = user;
    if (startM === -1 || endM === -1) {
      return [];
    }
    filter.machineNum = { $gte: startM, $lte: endM };
  }
  const machines = await Machine.find(filter)
    .select('machineNum brand lastRent wasReplaced evidencesUrls')
    .lean();

  const machinesWithPickup = await Promise.all(
    machines.map(async (machine) => {
      // Case 2: reemplazo — wasReplaced true, data comes from RentChange (isReplacement: true)
      if (machine.wasReplaced) {
        const change = await RentChange.findOne({
          pickedMachine: machine._id,
          status: 'FINALIZADO',
          isReplacement: true
        })
          .sort({ finishedAt: -1 })
          .select('reason finishedAt imagesUrl operator')
          .populate({ path: 'operator', select: 'name' })
          .lean();
        let imagesUrl = null;
        if(machine.evidencesUrls && machine.evidencesUrls.length > 0){
          imagesUrl = {tag: machine.evidencesUrls[machine.evidencesUrls.length - 1]};
        }
        return {
          _id: machine._id,
          machineNum: machine.machineNum,
          brand: machine.brand,
          wasReplaced: true,
          operator: change?.operator,
          collectionReason: change?.reason || 'Reemplazo de equipo',
          collectionDate: change?.finishedAt || null,
          pickupImages: imagesUrl
        };
      }

      // Case 1 vs Case 3: wasReplaced false — compare most recent RentChange vs RentPickup
      // A previous RentChange may exist even if the machine was later picked up normally,
      // so we use whichever event is more recent to determine the source.
      const [change, pickup] = await Promise.all([
        RentChange.findOne({
          pickedMachine: machine._id,
          status: 'FINALIZADO',
          isReplacement: false
        })
          .sort({ finishedAt: -1 })
          .select('reason finishedAt imagesUrl operator')
          .populate({ path: 'operator', select: 'name' })
          .lean(),
        RentPickup.findOne({
          rent: machine.lastRent,
          finishedAt: { $ne: null }
        })
          .sort({ finishedAt: -1 })
          .select('reason finishedAt imagesUrl operator')
          .populate({ path: 'operator', select: 'name' })
          .lean()
      ]);

      const changeDate = change?.finishedAt ? new Date(change.finishedAt).getTime() : 0;
      const pickupDate = pickup?.finishedAt ? new Date(pickup.finishedAt).getTime() : 0;

      if (change && changeDate >= pickupDate) {
        // Case 1: cambio normal fue lo más reciente
        return {
          _id: machine._id,
          machineNum: machine.machineNum,
          brand: machine.brand,
          wasReplaced: false,
          operator: change.operator,
          collectionReason: change.reason || 'Cambio de equipo',
          collectionDate: change.finishedAt || null,
          pickupImages: machine.evidencesUrls.length > 0 ? [machine.evidencesUrls[machine.evidencesUrls.length - 1]] : null
        };
      }

      // Case 3: recolección normal fue lo más reciente
      return {
        _id: machine._id,
        machineNum: machine.machineNum,
        brand: machine.brand,
        wasReplaced: false,
        operator: pickup?.operator,
        collectionReason: pickup?.reason || 'No especificado',
        collectionDate: pickup?.finishedAt || null,
        pickupImages: pickup?.imagesUrl || null
      };
    })
  );

  return machinesWithPickup;
}

export async function resolveInvestigation(pickupId, statusId, locationType, locationId, reason, file, lastUpdatedBy) {
  let error = new Error();
  error.name = 'Internal';
  const currentDate = Date.now();

  try {
    if (!isConnected()) {
      await connectToDatabase();
    }
    // Subir evidencia ANTES de la transacción: la transacción puede
    // reintentarse y no debe repetir efectos fuera de Mongo.
    let evidenceUrl = null;
    if (file) {
      const prePickup = await RentPickup.findById(pickupId)
        .select('machine')
        .lean();
      const preMachine = prePickup
        ? await Machine.findById(prePickup.machine).select('machineNum').lean()
        : null;
      if (preMachine) {
        const ext = getFileExtension(file.originalFilename);
        evidenceUrl = await uploadFile(
          file.filepath,
          `machines_evidences/${preMachine.machineNum}_inv_res_${Date.now()}.${ext}`
        );
      }
    }

    return await runInTransaction(async (session) => {
    let pickup = await RentPickup.findById(pickupId);
    if (!pickup) {
      error.message = 'Recolección no encontrada';
      throw error;
    }

    let machine = await Machine.findById(pickup.machine);
    if (!machine) {
      error.message = 'Máquina no encontrada';
      throw error;
    }

    pickup.isUnderInvestigation = false;
    pickup.lastUpdatedBy = lastUpdatedBy;
    pickup.updatedAt = currentDate;
    await pickup.save({ session, new: false });

    if (locationType === 'warehouse') {
      machine.currentWarehouse = locationId;
      machine.currentVehicle = null;
    } else if (locationType === 'vehicle') {
      machine.currentVehicle = locationId;
      machine.currentWarehouse = null;
    }

    machine.status = statusId;
    machine.lastUpdatedBy = lastUpdatedBy;
    machine.updatedAt = currentDate;

    if (evidenceUrl) {
      machine.evidencesUrls.push(evidenceUrl);
    }

    await machine.save({ session, new: false });

    // Create MachineInvestigation register
    let newInvestigation = new MachineInvestigation({
      machine: machine._id,
      pickup: pickup._id,
      reason,
      createdAt: currentDate
    });

    await newInvestigation.save({ session, new: true });

    return newInvestigation;
    });
  } catch (e) {
    if (e.name === 'Internal') throw e;
    else {
      console.error(e);
      throw new Error(
        'Ocurrió un error al resolver la investigación. Intente de nuevo.'
      );
    }
  }
}

export async function markMachineAsLost(pickupId, lastUpdatedBy) {
  let error = new Error();
  error.name = 'Internal';
  const currentDate = Date.now();

  try {
    return await runInTransaction(async (session) => {
    const pickup = await RentPickup.findById(pickupId);
    if (!pickup) {
      error.message = 'Recolección no encontrada';
      throw error;
    }

    const machine = await Machine.findById(pickup.machine);
    if (!machine) {
      error.message = 'Máquina no encontrada';
      throw error;
    }

    // Find or create PERDIDA status
    let perdidaStatus = await MachineStatus.findOne({ id: 'PERDIDA' });
    if (!perdidaStatus) {
      perdidaStatus = await new MachineStatus({
        id: 'PERDIDA',
        description: 'Perdida',
        active: true,
        typeWarehouse: false
      }).save({ session, new: true });
    }

    // Mark pickup as resolved (no longer under investigation)
    pickup.isUnderInvestigation = false;
    pickup.lastUpdatedBy = lastUpdatedBy;
    pickup.updatedAt = currentDate;
    await pickup.save({ session, new: false });

    // Update machine to PERDIDA status, clear location
    machine.status = perdidaStatus._id;
    machine.currentWarehouse = null;
    machine.currentVehicle = null;
    machine.lastUpdatedBy = lastUpdatedBy;
    machine.updatedAt = currentDate;
    await machine.save({ session, new: false });

    return machine;
    });
  } catch (e) {
    if (e.name === 'Internal') throw e;
    else {
      console.error(e);
      throw new Error(
        'Ocurrió un error al marcar el equipo como perdido. Intente de nuevo.'
      );
    }
  }
}
