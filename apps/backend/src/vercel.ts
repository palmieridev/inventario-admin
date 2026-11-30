import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { createApp } from './app.js';
import { crearPool, urlPostgresRemota } from './db/conexiones.js';

let app: ReturnType<typeof createApp> | undefined;

export default async function atender(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (!process.env.DATABASE_URL) {
    response.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify({ codigo: 'base_no_configurada', mensaje: 'La base de inventario aún no está configurada.' }));
    return;
  }

  app ??= createApp(crearPool({
    connectionString: urlPostgresRemota(process.env.DATABASE_URL, 'DATABASE_URL'),
    enableChannelBinding: true,
    connectionTimeoutMillis: 10_000,
  }), {
    cookieSegura: true,
    ipParaLimite: (peticion) => {
      // Vercel reemplaza esta cabecera con la IP que observa en su borde.
      const direccion = peticion.headers['x-forwarded-for'];
      return typeof direccion === 'string' && isIP(direccion) ? direccion : peticion.ip;
    },
  });

  await app.ready();
  app.server.emit('request', request, response);
}
