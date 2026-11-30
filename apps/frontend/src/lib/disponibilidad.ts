import type { CuentaSesion } from '@inventario/contracts';
import { solicitar } from './api';

export const estadosDisponibilidad = {
  disponible: 'Disponible',
  agotado: 'Agotado',
  no_ofrecido: 'No ofrecido',
} as const;

type EstadoDisponibilidad = keyof typeof estadosDisponibilidad;

export interface DisponibilidadConfirmada {
  elementoId: string;
  estado: EstadoDisponibilidad;
  actualizadaEn: string;
}

export interface CambioDisponibilidad {
  estado: EstadoDisponibilidad;
  claveReintento: string;
  soloConfirmada?: boolean;
}

export function esEstadoDisponibilidad(estado: string): estado is EstadoDisponibilidad {
  return Object.hasOwn(estadosDisponibilidad, estado);
}

export function consultarDisponibilidad() {
  return solicitar<DisponibilidadConfirmada[]>('/inventario/disponibilidad');
}

export function confirmarDisponibilidad(elementoId: string, cambio: CambioDisponibilidad) {
  return solicitar<DisponibilidadConfirmada>(
    '/inventario/elementos/' + encodeURIComponent(elementoId) + '/disponibilidad', 'PUT', cambio);
}

export function claveDisponibilidad(sesion: CuentaSesion): string {
  return ['disponibilidad', sesion.negocioId, sesion.id].join(':');
}
