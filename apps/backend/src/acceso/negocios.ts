import type { NegocioRegistrado } from '@inventario/contracts';
import type { Pool } from 'pg';
import { crearAdminInicial, crearNegocio } from '../db/consultas/acceso_sql.js';
import { enTransaccion } from '../db/transaccion.js';
import { objeto, texto } from '../inventario/validacion.js';
import { guardarCuenta, nombreCuenta, prepararClave } from './credenciales.js';

export async function registrarNegocio(pool: Pool, entrada: unknown): Promise<NegocioRegistrado> {
  const datos = objeto(entrada);
  const nombreNegocio = texto(datos.nombreNegocio, 'El nombre del negocio', 120);
  const nombre = texto(datos.nombre, 'El nombre del propietario o encargado', 120);
  const cuenta = nombreCuenta(datos.cuenta);
  const claveDerivada = await prepararClave(datos.contrasena);

  return guardarCuenta(() => enTransaccion(pool, async (cliente) => {
    const negocio = await crearNegocio(cliente, { nombre: nombreNegocio });
    if (!negocio) throw new Error('No se creó el negocio.');

    const admin = await crearAdminInicial(cliente, { negocioId: negocio.id, nombre, cuenta, claveDerivada });
    if (!admin) throw new Error('No se creó la primera cuenta del negocio.');

    return { negocioId: negocio.id };
  }));
}
