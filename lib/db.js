import mongoose, { Model } from 'mongoose';

export async function connectToDatabase() {
  if (!isConnected()) {
    await mongoose
      .connect(process.env.MONGO_URI, {
        // Limita conexiones por app; el cluster es compartido entre varios proyectos
        maxPoolSize: Number(process.env.MONGO_POOL_SIZE) || 10,
        minPoolSize: 0,
        // Cierra conexiones sin uso después de 1 minuto (por defecto nunca se cierran)
        maxIdleTimeMS: 60000
      })
      .catch((err) => {
        console.error(err);
        throw new Error(
          'Error al conectarse a la base de datos. Contacte al administrador.'
        );
      });
    console.log('Mongoose Connection Established');
  }
  return mongoose.connection;
}

/**
 * Ejecuta `work(session)` dentro de una transacción de MongoDB.
 *
 * Usa `session.withTransaction()`, que reintenta automáticamente cuando Mongo
 * marca el error como transitorio (p. ej. "Write conflict" cuando dos usuarios
 * modifican el mismo documento al mismo tiempo) o cuando el resultado del
 * commit es desconocido. Los errores de negocio (no transitorios) abortan la
 * transacción y se propagan tal cual.
 *
 * IMPORTANTE: `work` puede ejecutarse más de una vez. No hacer dentro efectos
 * secundarios fuera de Mongo (subir/borrar archivos en GCS, enviar mensajes):
 * hacerlos antes o después de llamar a esta función.
 */
export async function runInTransaction(work) {
  if (!isConnected()) await connectToDatabase();
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

export function isConnected() {
  return [1, 2].includes(mongoose.connection.readyState);
}
