import type { CausaMerma } from '@inventario/contracts';

export const causas: Record<CausaMerma, string> = {
  deterioro: 'Deterioro',
  caducidad: 'Caducidad',
  dano_traslado: 'Daño en traslado',
  error_preparacion: 'Error de preparación',
  otra: 'Otra',
};
