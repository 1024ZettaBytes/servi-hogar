import mongoose from 'mongoose';
import { connectToDatabase, isConnected } from '../db';
import { dateFromString, getFileExtension, getTimeFromDate, setDateToEnd, setDateToInitial } from '../client/utils';
import { Rent } from '../models/Rent';
import { RentStatus } from '../models/RentStatus';
import { Machine } from '../models/Machine';
import { MachineStatus } from '../models/MachineStatus';
import { RentChange } from '../models/RentChange';
import { Residence } from '../models/Residence';
import { Customer } from '../models/Customer';
import { CustomerMovement } from '../models/CustomerMovement';
import { City } from '../models/City';
import { Sector } from '../models/Sector';
import {
  ACCESORIES_LIST,
  CHANGES_FOR_FREE_WEEK,
  FREE_WEEK_REASONS,
  MACHINE_MOVEMENT_LIST
} from '../consts/OBJ_CONTS';
import { grantFreeWeeks } from './FreeWeeks';
import dayjs from 'dayjs';
import { uploadFile } from '../cloud';
import { Vehicle } from '../models/Vehicle';
import { WarehouseMachine } from '../models/WarehouseMachine';
import { MachineMovement } from '../models/MachineMovement';
import { User } from '../models/User';
import { checkAndBlockOperator } from './Users';
import { transferMachinePartnerData } from './Partners';
import { assertNoActiveMachineWithNum } from './Machines';
Residence.init();
City.init();
Sector.init();
Customer.init();
Rent.init();
WarehouseMachine.init();

const getNextChangeTotalNumber = async () => {
  const totalChangesCount = await RentChange.countDocuments({
    status: { $ne: 'REPROGRAMADO' }
  });
  return totalChangesCount + 1;
};
const getNextChangeDayNumber = async (changeDate) => {
  const start = dayjs(changeDate).startOf('day');
  const end = dayjs(changeDate).endOf('day');
  const todayChanges = await RentChange.find({
    date: { $gte: start, $lt: end },
    status: { $ne: 'REPROGRAMADO' }
  });
  return todayChanges.length + 1;
};

export async function saveChangeData({
  rentId,
  changeTime,
  reason,
  isReplacement,
  lastUpdatedBy
}) {
  let error = new Error();
  error.name = 'Internal';
  const currentDate = Date.now();
  const session = await mongoose.startSession();
  await session.startTransaction();
  try {
    if (!isConnected()) {
      await connectToDatabase();
    }
    let rent = await Rent.findById(rentId).populate('status');
    if (!rent || rent.status.id !== 'RENTADO') {
      error.message = 'La renta indicada no es válida';
      throw error;
    }

    const onChangeStatus = await RentStatus.findOne({ id: 'EN_CAMBIO' });
    rent.status = onChangeStatus;
    rent.updatedAt = currentDate;
    rent.lastUpdatedBy = lastUpdatedBy;
    await rent.save({ session, new: false });

    let date = new Date(changeTime.date);
    let fromTime = new Date(changeTime.date);
    let endTime = new Date(changeTime.date);
    if (changeTime.timeOption === 'any') {
      date.setHours(21, 59, 59, 0);
      fromTime.setHours(8, 0, 0, 0);
      endTime.setHours(22, 0, 0, 0);
    } else {
      const fromT = getTimeFromDate(new Date(changeTime.fromTime));
      const endT = getTimeFromDate(new Date(changeTime.endTime));
      fromTime.setHours(fromT.hours, fromT.minutes, fromT.seconds, 0);
      endTime.setHours(endT.hours, endT.minutes, endT.seconds, 0);
      date = fromTime;
    }
    // Get next change number
    const totalNumber = await getNextChangeTotalNumber();
    // Get next change number (by current day)
    const dayNumber = await getNextChangeDayNumber(new Date(changeTime.date));
    const change = await new RentChange({
      totalNumber,
      dayNumber,
      rent,
      date,
      reason,
      timeOption: changeTime.timeOption,
      fromTime,
      endTime,
      isReplacement: isReplacement || false,
      createdAt: currentDate,
      updatedAt: currentDate,
      createdBy: lastUpdatedBy,
      lastUpdatedBy,
      wasSent: true
    }).save({ session, new: true });

    await session.commitTransaction();
    await session.endSession();
    return change;
  } catch (e) {
    await session.abortTransaction();
    await session.endSession();
    if (e.name === 'Internal') throw e;
    else {
      console.error(e);
      throw new Error(
        'Ocurrió un error al guardar el cambio. Intente de nuevo.'
      );
    }
  }
}
export async function getPastChangesData(page, limit, searchTerm, date = null, userId = null) {
  if (!isConnected()) {
    await connectToDatabase();
  }
  let foundRents;
  if (searchTerm && searchTerm.trim() !== '') {
    const foundCustomers = await Customer.find({
      name: { $regex: searchTerm, $options: 'i' }
    }).select({ name: 1 });
    foundRents = await Rent.find({ customer: { $in: foundCustomers } }).select({
      _id: 1
    });
  }
  let filter = {
    status: { $in: ['FINALIZADO', 'CANCELADO'] }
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
  
  const pastChanges = await RentChange.find(filter)
    .populate([
      { path: 'operator', select: '_id name' },
      {
        path: 'rent',
        populate: {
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
        }
      },
      'pickedMachine',
      'leftMachine',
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
    list: pastChanges.sort((a, b) => {
      if (a.status === 'CANCELADO' && b.status === 'CANCELADO') {
        return b.updatedAt - a.updatedAt; // Sort by updatedAt in descending order for CANCELADO
      }
      if (a.status === 'FINALIZADO' && b.status === 'FINALIZADO') {
        return b.finishedAt - a.finishedAt; // Sort by finishedAt in descending order for FINALIZADO
      }
      if (a.status === 'FINALIZADO' && b.status === 'CANCELADO') {
        return b.updatedAt - a.finishedAt; // Sort by finishedAt in descending order for FINALIZADO
      }
      if (a.status === 'CANCELADO' && b.status === 'FINALIZADO') {
        return b.finishedAt - a.updatedAt; // Sort by finishedAt in descending order for FINALIZADO
      }
    }),
    total: await RentChange.countDocuments(filter)
  };
}
export async function getPendingChangesData(userId, userRole = null) {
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
  const pendingChanges = await RentChange.find(filter)
    .populate([
      { path: 'operator', select: '_id name' },
      {
        path: 'rent',
        populate: [
          {
            path: 'customer',
            populate: {
              path: 'currentResidence',
              populate: ['city', 'sector']
            }
          },
          {
            path: 'machine'
          }
        ]
      }
    ])
    .sort({ date: 1 })
    .exec();
  for (let index in pendingChanges) {
    const lastChange = await RentChange.findOne({
      status: "FINALIZADO",
      rent: pendingChanges[index].rent,
      wasFixed: false
    }).sort({ createdAt: -1 });
    // Un cambio finalizado puede no tener imágenes (imagesUrl = null).
    const lastTag = lastChange?.imagesUrl?.tag;
    const rent = pendingChanges[index].rent;
    if (lastTag && rent) {
      rent.imagesUrl = { ...(rent.imagesUrl || {}), tag: lastTag };
    }
  }
  return pendingChanges;
}

export async function getChangeData(changeId) {
  if (!isConnected()) {
    await connectToDatabase();
  }
  const change = await RentChange.findById(changeId)
    .populate([
      {
        path: 'rent',
        populate: [
          {
            path: 'customer',
            model: 'customers',
            populate: {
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
          },
          'machine'
        ]
      }
    ])
    .exec();
  return change;
}

export async function markCompleteChangeData({
  changeId,
  wasFixed,
  problemDesc,
  solutionDesc,
  newMachine,
  changedAccesories,
  files,
  changeDate,
  lastUpdatedBy,
  warehouseMachineRef
}) {
  let error = new Error();
  error.name = 'Internal';
  const currentDate = Date.now();
  const session = await mongoose.startSession();
  await session.startTransaction();
  try {
    let change = await RentChange.findById(changeId).populate({
      path: 'operator',
      select: 'name'
    });
    if (!change || !['ESPERA', 'EN_CAMINO'].includes(change.status)) {
      error.message = 'El cambio indicado no existe o no tiene estatus válido';
      throw error;
    }

    let rent = await Rent.findById(change.rent);
    let rentAccesories = rent.accesories;
    let customer = await Customer.findById(rent.customer);
    let prevMachine = await Machine.findById(rent.machine);
    // Equipo dejado en el cambio (queda null si el equipo se arregló en sitio)
    let machine = null;
    if (!wasFixed) {
      const collectedStatus = await MachineStatus.findOne({ id: 'REC' });
      //Get vehicle from operator
      let vehicle = await Vehicle.findOne({ operator: change.operator._id });

      prevMachine.status = collectedStatus;
      prevMachine.currentVehicle = vehicle._id;
      prevMachine.currentWarehouse = null;
      prevMachine.totalChanges = prevMachine.totalChanges + 1;
      prevMachine.updatedAt = currentDate;
      prevMachine.lastUpdatedBy = lastUpdatedBy;
      await prevMachine.save({ session, new: false });
      vehicle.machinesOn.push(prevMachine._id);
      await vehicle.save({ session, new: false });

      if (change.isReplacement && warehouseMachineRef) {
        // === REPLACEMENT FLOW: Create new Machine from WarehouseMachine ===
        const warehouseMachine = await WarehouseMachine.findById(warehouseMachineRef);
        if (!warehouseMachine || !warehouseMachine.active || warehouseMachine.status !== 'EN_VEHICULO') {
          error.message = 'La máquina de almacén no está disponible para reemplazo';
          throw error;
        }

        const rentMachineStatus = await MachineStatus.findOne({ id: 'RENTADO' });

        // Evita terminar con 2 registros activos del mismo número si ya
        // existe un duplicado activo (inconsistencia de datos) además del
        // equipo que se está reemplazando.
        await assertNoActiveMachineWithNum({
          machineNum: prevMachine.machineNum,
          excludeMachineId: prevMachine._id,
          session
        });

        // Create new Machine from WarehouseMachine data, keeping the same machineNum as the old machine
        machine = await new Machine({
          machineNum: prevMachine.machineNum,
          brand: warehouseMachine.brand,
          capacity: '18',
          cost: warehouseMachine.cost || 0,
          expenses: warehouseMachine.cost || 0,
          status: rentMachineStatus._id,
          lastRent: rent._id,
          currentWarehouse: null,
          currentVehicle: null,
          fromWarehouseMachine: warehouseMachine._id,
          createdAt: currentDate,
          updatedAt: currentDate,
          lastUpdatedBy
        }).save({ session, new: true });

        // Update WarehouseMachine → ASIGNADA_RENTA
        warehouseMachine.status = 'ASIGNADA_RENTA';
        warehouseMachine.resultingMachine = machine._id;
        warehouseMachine.currentVehicle = null;
        warehouseMachine.updatedAt = currentDate;
        warehouseMachine.lastUpdatedBy = lastUpdatedBy;
        await warehouseMachine.save({ session, new: false });

        // Transfer partner from the replaced machine to the new machine
        await transferMachinePartnerData({ prevMachine, newMachine: machine, session });

        // Mark old machine as replaced (partner is now null after transfer)
        prevMachine.wasReplaced = true;
        await prevMachine.save({ session, new: false });

      } else {
        // === STANDARD CHANGE FLOW: Use existing Machine from vehicle ===
        machine = await Machine.findById(newMachine).populate('status');
        if (!machine || !['LISTO', 'REC', 'VEHI'].includes(machine.status.id)) {
          error.message = 'El equipo indicado no esta disponible para dejar';
          throw error;
        }
        const rentMachineStatus = await MachineStatus.findOne({ id: 'RENTADO' });
        machine.status = rentMachineStatus._id;
        machine.lastRent = rent._id;
        machine.updatedAt = currentDate;
        machine.currentWarehouse = null;
        if (machine.currentVehicle) {
          if (machine.currentVehicle.toString() !== vehicle._id.toString())
            vehicle = await Vehicle.findById(machine.currentVehicle);
          const machines = vehicle?.machinesOn.filter(
            (machOn) => machOn.toString() !== machine._id.toString()
          );
          vehicle.machinesOn = machines;
          await vehicle.save({ session, new: false });
        }
        machine.currentVehicle = null;
      }
      const newChangeMachineMov = await new MachineMovement({
        machine,
        type: MACHINE_MOVEMENT_LIST.CHANGE,
        description: change.isReplacement ? `Colocada por reemplazo de equipo (almacén)` : `Colocada por cambio de equipo`,
        amount: 0,
        date: changeDate
      }).save({ session, new: true });
      machine.movements.push(newChangeMachineMov);
      machine.lastUpdatedBy = lastUpdatedBy;
      await machine.save({ session, new: false });
      const customerMovement = await new CustomerMovement({
        customer,
        rent: rent._id,
        machine: machine._id,
        type: 'CHANGE',
        description: change.isReplacement ? `Reemplazo de equipo (almacén)` : `Cambio de equipo`,
        date: changeDate
      }).save({ session, new: true });
      customer.movements.push(customerMovement);
      rent.machine = machine;
      change.leftMachine = machine;
    } else {
      Object.keys(changedAccesories).forEach((key) => {
        if (changedAccesories[key] && ACCESORIES_LIST[key]) {
          rentAccesories[key] = true;
        }
      });

      rent.accesories = rentAccesories;
    }
    const onRentStatus = await RentStatus.findOne({ id: 'RENTADO' });
    rent.status = onRentStatus;
    rent.totalChanges = rent.totalChanges + 1;
    rent.consecutiveChanges = rent.consecutiveChanges + 1;
    if (rent.consecutiveChanges >= CHANGES_FOR_FREE_WEEK) {
      grantFreeWeeks(customer, {
        reason: FREE_WEEK_REASONS.CAMBIOS_CONSECUTIVOS,
        date: currentDate,
        rent: rent._id,
        createdBy: lastUpdatedBy
      });
      rent.consecutiveChanges = 0;
    }

    await customer.save({ session, new: false });
    rent.updatedAt = currentDate;
    rent.lastUpdatedBy = lastUpdatedBy;
    await rent.updateOne(rent, { session, new: false });

    // Set finishedAt to the changeDate but with current time
    const finishedAtDate = new Date(changeDate);
    const now = new Date(currentDate);
    finishedAtDate.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());

    // Check if operator should be blocked BEFORE saving the completion
    if (change.operator) {
      await checkAndBlockOperator(change.operator, finishedAtDate, session);
    }

    change.status = 'FINALIZADO';
    change.wasFixed = wasFixed;
    change.problemDesc = problemDesc;
    change.solutionDesc = wasFixed ? solutionDesc : null;
    change.changedAccesories = changedAccesories;
    change.pickedMachine = prevMachine;
    change.finishedAt = finishedAtDate;
    change.updatedAt = currentDate;
    change.lastUpdatedBy = lastUpdatedBy;
    if (!wasFixed) {
      // Save attachments on cloud and change object
      let imagesUrl = {};
      for (const [key] of Object.entries(files)) {
        const fileName = `change_${key}_${
          change.totalNumber
        }.${getFileExtension(files[key].originalFilename)}`;
        const url = await uploadFile(files[key].filepath, fileName);
        imagesUrl[key] = url;
      }
      change.imagesUrl = imagesUrl;

      if (imagesUrl.tag) {
        const currentRentImages = rent.imagesUrl || {};

        rent.imagesUrl = {
          ...currentRentImages,
          tag: imagesUrl.tag
        };

        await rent.save({ session, new: false });

        // Guardar la foto del equipo dejado como evidencia en el equipo
        if (machine) {
          machine.evidencesUrls = [
            ...(machine.evidencesUrls || []),
            imagesUrl.tag
          ];
          machine.updatedAt = currentDate;
          await machine.save({ session, new: false });
        }
      }
    }
    
    await change.save({ session, new: false });

    await session.commitTransaction();
    await session.endSession();
  } catch (e) {
    await session.abortTransaction();
    await session.endSession();
    if (e.name === 'Internal') throw e;
    else {
      console.error(e);
      throw new Error(
        'Ocurrió un error al completar el cambio. Intente de nuevo.'
      );
    }
  }
}

export async function updateChangeTimeData({
  changeId,
  changeTime,
  lastUpdatedBy
}) {
  let error = new Error();
  error.name = 'Internal';
  const currentDate = Date.now();
  const session = await mongoose.startSession();
  await session.startTransaction();
  try {
    if (!isConnected()) {
      await connectToDatabase();
    }
    let change = await RentChange.findById(changeId);
    if (!change) {
      error.message = 'No se encontró el cambio indicado.';
      throw error;
    }

    let date = new Date(changeTime.date);
    let fromTime = new Date(changeTime.date);
    let endTime = new Date(changeTime.date);
    if (changeTime.timeOption === 'any') {
      date.setHours(21, 59, 59, 0);
      fromTime.setHours(8, 0, 0, 0);
      endTime.setHours(22, 0, 0, 0);
    } else {
      const fromT = getTimeFromDate(new Date(changeTime.fromTime));
      const endT = getTimeFromDate(new Date(changeTime.endTime));
      fromTime.setHours(fromT.hours, fromT.minutes, fromT.seconds, 0);
      endTime.setHours(endT.hours, endT.minutes, endT.seconds, 0);
      date = fromTime;
    }
    change.date = date;
    change.timeOption = changeTime.timeOption;
    change.fromTime = fromTime;
    change.endTime = endTime;
    change.wasSent = true;
    change.updatedAt = currentDate;
    change.lastUpdatedBy = lastUpdatedBy;
    await change.save({ session, new: false });
    await session.commitTransaction();
    await session.endSession();
  } catch (e) {
    await session.abortTransaction();
    await session.endSession();
    if (e.name === 'Internal') throw e;
    else {
      console.error(e);
      throw new Error(
        'Ocurrió un error al actualizar el cambio. Intente de nuevo.'
      );
    }
  }
}

export async function cancelChangeData({
  changeId,
  cancellationReason,
  lastUpdatedBy
}) {
  let error = new Error();
  error.name = 'Internal';
  const currentDate = Date.now();
  const session = await mongoose.startSession();
  await session.startTransaction();
  try {
    if (!isConnected()) {
      await connectToDatabase();
    }
    let change = await RentChange.findById(changeId);
    if (!change) {
      error.message = 'No se encontró el cambio indicado.';
      throw error;
    }
    const onRentStatus = await RentStatus.findOne({ id: 'RENTADO' });
    let rent = await Rent.findById(change.rent);
    rent.status = onRentStatus;
    rent.updatedAt = currentDate;
    rent.lastUpdatedBy = lastUpdatedBy;
    await rent.save({ session, new: false });
    change.cancellationReason = cancellationReason;
    change.status = 'CANCELADO';
    change.updatedAt = currentDate;
    change.lastUpdatedBy = lastUpdatedBy;
    await change.save({ session, new: false });
    await session.commitTransaction();
    await session.endSession();
  } catch (e) {
    await session.abortTransaction();
    await session.endSession();
    if (e.name === 'Internal') throw e;
    else {
      console.error(e);
      throw new Error(
        'Ocurrió un error al cancelar el cambio. Intente de nuevo.'
      );
    }
  }
}

export async function setChangeSentData({ changeId, wasSent, lastUpdatedBy }) {
  let error = new Error();
  error.name = 'Internal';
  const currentDate = Date.now();
  const session = await mongoose.startSession();
  await session.startTransaction();
  try {
    if (!isConnected()) {
      await connectToDatabase();
    }
    let change = await RentChange.findById(changeId);
    if (!change) {
      error.message = 'No se encontró el cambio indicado.';
      throw error;
    }
    change.wasSent = wasSent;
    change.updatedAt = currentDate;
    change.lastUpdatedBy = lastUpdatedBy;
    await change.save({ session, new: false });
    await session.commitTransaction();
    await session.endSession();
  } catch (e) {
    await session.abortTransaction();
    await session.endSession();
    if (e.name === 'Internal') throw e;
    else {
      console.error(e);
      throw new Error(
        'Ocurrió un error al actualizar el cambio. Intente de nuevo.'
      );
    }
  }
}

export async function getUnassignedChangesData() {
  if (!isConnected()) {
    await connectToDatabase();
  }
  
  const unassignedChanges = await RentChange.find({
    status: 'ESPERA',
    operator: null
  })
    .populate({
      path: 'rent',
      select: 'customer',
      populate: {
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
      }
    })
    .populate('pickedMachine', 'machineNum')
    .populate('leftMachine', 'machineNum')
    .sort({ createdAt: 1 })
    .lean();

  return unassignedChanges;
}

export async function getOverdueChangesData() {
  if (!isConnected()) {
    await connectToDatabase();
  }
  
  const threeDaysAgo = new Date();
  threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);
  
  const overdueChanges = await RentChange.find({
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
        select: 'customer',
        populate: {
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
        }
      },
      {
        path: 'operator',
        select: 'name'
      },
      {
        path: 'pickedMachine',
        select: 'machineNum'
      },
      {
        path: 'leftMachine',
        select: 'machineNum'
      }
    ])
    .sort({ takenAt: 1 })
    .lean();

  return overdueChanges;
}
