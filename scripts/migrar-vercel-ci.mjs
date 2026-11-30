import { spawnSync } from 'node:child_process';

const conexion = process.env.DATABASE_URL_UNPOOLED ?? process.env.POSTGRES_URL_NON_POOLING;
let destino;
try {
  destino = new URL(conexion ?? '');
} catch {
  throw new Error('Falta la conexión PostgreSQL directa en el proyecto de Vercel.');
}
if (!['postgres:', 'postgresql:'].includes(destino.protocol) || !destino.hostname.endsWith('.neon.tech')) {
  throw new Error('La conexión de migración debe apuntar al PostgreSQL de Neon.');
}
destino.searchParams.set('sslmode', 'verify-full');
const db = destino.toString();
if (process.env.GITHUB_ACTIONS === 'true') console.log('::add-mask::' + db);

const resultado = spawnSync(process.execPath, ['apps/backend/scripts/migrate.mjs', 'up'], {
  stdio: 'inherit',
  env: { ...process.env, GOOSE_DBSTRING: db },
});
if (resultado.error) throw resultado.error;
process.exitCode = resultado.status ?? 1;
