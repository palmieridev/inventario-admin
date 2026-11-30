import type { Existencia, JornadaAbierta, LineaConfirmada, MovimientoConfirmado, TipoMovimiento } from '@inventario/contracts';
import { solicitar } from './api';

interface FilaExistencia {
  elementoId: string;
  existencia: Existencia | null;
}

interface JornadaHistorial extends JornadaAbierta {
  cerradaEn: string | null;
}

interface LineaHistorial extends LineaConfirmada {
  nombre: string;
  variante: string | null;
  simbolo: string;
}

export interface MovimientoHistorial extends Omit<MovimientoConfirmado, 'lineas'> {
  autorNombre: string;
  lineas: LineaHistorial[];
}

interface PaginaHistorial {
  movimientos: MovimientoHistorial[];
  siguienteCursor: string | null;
}

export const tiposHistorial: Record<TipoMovimiento, string> = {
  compra: 'Compra',
  tanda: 'Producción por tanda',
  salida: 'Salida',
  consumo: 'Consumo',
  merma: 'Merma',
  ajuste: 'Corrección',
};

export function consultarExistencias() {
  return solicitar<FilaExistencia[]>('/inventario/existencias');
}

export function consultarJornadasAbiertas() {
  return solicitar<JornadaAbierta[]>('/inventario/jornadas');
}

export function consultarJornadas() {
  return solicitar<JornadaHistorial[]>('/inventario/jornadas/historial');
}

export function consultarHistorial(filtros: URLSearchParams, cursor: string | null) {
  const parametros = new URLSearchParams(filtros);
  if (cursor !== null) parametros.set('cursor', cursor);
  return solicitar<PaginaHistorial>('/inventario/movimientos' + (parametros.size ? '?' + parametros : ''));
}
