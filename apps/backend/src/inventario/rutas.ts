import type {
  AperturaConfirmada, Existencia, ExistenciaPorElemento, JornadaHistorial, RespuestaHistorialMovimientos,
} from '@inventario/contracts';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { identidadSesion } from '../acceso/rutas-sesion.js';
import { crearServicioApertura } from './apertura.js';
import { crearServicioMovimientos } from './movimientos.js';
import { crearCatalogo } from './catalogo.js';
import type { DisponibilidadConfirmada } from '@inventario/contracts';
import { crearServicioDisponibilidad } from './disponibilidad.js';

interface ParametrosId {
  Params: { id: string };
}

export function registrarRutasInventario(app: FastifyInstance, pool: Pool): void {
  const movimientos = crearServicioMovimientos(pool);
  app.post('/inventario/movimientos', async (request) =>
    movimientos.registrar(identidadSesion(request), request.body));
  app.get<{ Reply: RespuestaHistorialMovimientos }>('/inventario/movimientos', async (request) =>
    movimientos.listarHistorial(identidadSesion(request), request.query));
  app.get<ParametrosId>('/inventario/movimientos/:id', async (request) =>
    movimientos.consultar(identidadSesion(request), request.params.id));
  const catalogo = crearCatalogo(pool);
  const inventario = crearServicioApertura(pool);

  app.get('/inventario/unidades', async (request) => catalogo.listarUnidades(identidadSesion(request)));

  app.post('/inventario/unidades', async (request, reply) => {
    const unidad = await catalogo.crearUnidad(identidadSesion(request), request.body);
    return reply.code(201).send(unidad);
  });

  app.put<ParametrosId>('/inventario/unidades/:id', async (request) =>
    catalogo.modificarUnidad(identidadSesion(request), request.params.id, request.body));

  app.get('/inventario/elementos', async (request) => catalogo.listarElementos(identidadSesion(request)));

  app.post('/inventario/elementos', async (request, reply) => {
    const elemento = await catalogo.crearElemento(identidadSesion(request), request.body);
    return reply.code(201).send(elemento);
  });

  app.put<ParametrosId>('/inventario/elementos/:id', async (request) =>
    catalogo.modificarElemento(identidadSesion(request), request.params.id, request.body));

  const disponibilidad = crearServicioDisponibilidad(pool);
  app.get<{ Reply: DisponibilidadConfirmada[] }>('/inventario/disponibilidad', async (request) =>
    disponibilidad.listar(identidadSesion(request)));
  app.put<ParametrosId & { Reply: DisponibilidadConfirmada }>(
    '/inventario/elementos/:id/disponibilidad', async (request) =>
      disponibilidad.confirmar(identidadSesion(request), request.params.id, request.body),
  );

  app.get('/inventario/jornadas', async (request) => inventario.listarJornadasAbiertas(identidadSesion(request)));

  app.get<{ Reply: JornadaHistorial[] }>('/inventario/jornadas/historial', async (request) =>
    inventario.listarJornadasHistorial(identidadSesion(request)));

  app.get<{ Reply: ExistenciaPorElemento[] }>('/inventario/existencias', async (request) =>
    inventario.listarExistencias(identidadSesion(request)));

  app.get<ParametrosId & { Reply: { existencia: Existencia | null } }>(
    '/inventario/elementos/:id/existencia', async (request) => {
      const saldo = await inventario.consultarExistencia(identidadSesion(request), request.params.id);
      return { existencia: saldo && { ...saldo, actualizadaEn: saldo.actualizadaEn.toISOString() } };
    },
  );

  app.post<{ Reply: AperturaConfirmada }>('/inventario/aperturas', async (request) => {
    const apertura = await inventario.registrarApertura(identidadSesion(request), request.body);
    return { ...apertura, registradaEn: apertura.registradaEn.toISOString() };
  });
}
