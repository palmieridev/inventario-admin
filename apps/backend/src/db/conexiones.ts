import pg, { type PoolConfig } from 'pg';

export function crearPool(config: PoolConfig) {
  return new pg.Pool({
    max: 5,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 10_000,
    query_timeout: 3_000,
    ...config,
  });
}

export function urlPostgresRemota(valor: string | undefined, variable: string): string {
  let url: URL;
  try {
    url = new URL(valor ?? '');
  } catch {
    throw new Error('Configura una URL PostgreSQL válida en ' + variable + '.');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username) {
    throw new Error('Configura una URL PostgreSQL válida en ' + variable + '.');
  }
  url.searchParams.set('sslmode', 'verify-full');
  return url.toString();
}
