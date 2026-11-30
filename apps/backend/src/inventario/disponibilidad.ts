import {
  ESTADOS_DISPONIBILIDAD, type DisponibilidadConfirmada, type EstadoDisponibilidad,
} from '@inventario/contracts';
import type { Pool, PoolClient } from 'pg';
import { autorizar, type IdentidadInventario } from '../acceso/identidad.js';
import { bloquearElemento } from '../db/consultas/catalogo_sql.js';
import {
  buscarConfirmacionDisponibilidad, insertarConfirmacionDisponibilidad, listarDisponibilidad,
  type InsertarConfirmacionDisponibilidadArgs, type ListarDisponibilidadRow,
} from '../db/consultas/disponibilidad_sql.js';
import { enTransaccion } from '../db/transaccion.js';
import { ErrorInventario, identificador, invalidos, objeto } from './validacion.js';

function esEstadoDisponibilidad(estado: unknown): estado is EstadoDisponibilidad {
  return ESTADOS_DISPONIBILIDAD.some((valor) => valor === estado);
}

function respuesta({ elementoId, estado, actualizadaEn }: ListarDisponibilidadRow): DisponibilidadConfirmada {
  if (!esEstadoDisponibilidad(estado)) throw new Error('La confirmación tiene un estado inválido.');
  return { elementoId, estado, actualizadaEn: actualizadaEn.toISOString() };
}

async function recuperar(cliente: PoolClient, intento: InsertarConfirmacionDisponibilidadArgs) {
  const confirmada = await buscarConfirmacionDisponibilidad(cliente, intento);
  if (!confirmada) return null;
  if (confirmada.elementoId !== intento.elementoId || confirmada.autorId !== intento.autorId ||
      confirmada.estado !== intento.estado) {
    throw new ErrorInventario('reintento_distinto', 'La clave ya corresponde a otra confirmación.');
  }
  return respuesta(confirmada);
}

export function crearServicioDisponibilidad(pool: Pool) {
  return {
    listar(identidad: IdentidadInventario): Promise<DisponibilidadConfirmada[]> {
      return enTransaccion(pool, async (cliente) => {
        const { negocioId } = await autorizar(cliente, identidad);
        return (await listarDisponibilidad(cliente, { negocioId })).map(respuesta);
      });
    },

    confirmar(identidad: IdentidadInventario, id: string, entrada: unknown): Promise<DisponibilidadConfirmada> {
      return enTransaccion(pool, async (cliente) => {
        const { negocioId, id: autorId } = await autorizar(cliente, identidad);
        const { estado, claveReintento, soloConfirmada } = objeto(entrada);
        if (!esEstadoDisponibilidad(estado)) invalidos('Selecciona un estado de disponibilidad válido.');
        if (soloConfirmada !== undefined && typeof soloConfirmada !== 'boolean') {
          invalidos('Indica si solo se consultará una disponibilidad confirmada.');
        }
        const intento = {
          negocioId, autorId, estado,
          elementoId: identificador(id, 'El elemento'),
          claveReintento: identificador(claveReintento, 'La clave de reintento'),
        };
        const previa = await recuperar(cliente, intento);
        if (previa) return previa;
        if (soloConfirmada) {
          throw new ErrorInventario('disponibilidad_no_confirmada', 'Todavía no hay una disponibilidad confirmada con esta clave.');
        }

        // Serializa las confirmaciones por variante junto con los cambios de estado activo del catálogo.
        const elemento = await bloquearElemento(cliente, intento);
        if (!elemento) throw new ErrorInventario('no_encontrado', 'El elemento no existe en el negocio.');
        if (!elemento.activo) {
          // Si el intento se confirmó antes de que se desactivara el elemento, se conserva su respuesta.
          const confirmada = await recuperar(cliente, intento);
          if (confirmada) return confirmada;
          throw new ErrorInventario('elemento_inactivo', 'El elemento está inactivo.');
        }

        const insertada = await insertarConfirmacionDisponibilidad(cliente, intento);
        if (insertada) return respuesta(insertada);
        const confirmada = await recuperar(cliente, intento);
        if (!confirmada) throw new Error('No se pudo recuperar la disponibilidad confirmada.');
        return confirmada;
      });
    },
  };
}
