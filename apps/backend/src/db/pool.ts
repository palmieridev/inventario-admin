import { config } from '../config.js';
import { crearPool } from './conexiones.js';

export const pool = crearPool(config.database);
