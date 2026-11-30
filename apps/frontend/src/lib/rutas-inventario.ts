import type { TipoMovimiento } from '@inventario/contracts';

export function rutaConteo(elemento: string): string {
  return '/inventario/conteo/?' + new URLSearchParams({ elemento });
}

export function rutaMovimiento(tipo?: TipoMovimiento, elemento?: string | null): string {
  const parametros = new URLSearchParams({ ...(tipo && { tipo }), ...(elemento && { elemento }) });
  return '/inventario/movimientos/' + (parametros.size ? '?' + parametros : '');
}

export function rutaHistorialElemento(elementoId: string): string {
  return '/inventario/historial/?' + new URLSearchParams({ elementoId });
}
