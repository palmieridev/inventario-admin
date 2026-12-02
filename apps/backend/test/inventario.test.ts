import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as esperar } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { JornadaAbierta, JornadaHistorial, RespuestaHistorialMovimientos } from '@inventario/contracts';
import pg from 'pg';
import { prepararClave } from '../src/acceso/credenciales.js';
import { createApp } from '../src/app.js';
import { insertarNegocioDemostracion, insertarPrimeraJornada } from '../src/db/consultas/demostracion_sql.js';
import { enTransaccion } from '../src/db/transaccion.js';
import { crearServicioApertura } from '../src/inventario/apertura.js';
import { crearServicioMovimientos } from '../src/inventario/movimientos.js';
import { crearCatalogo } from '../src/inventario/catalogo.js';
import { texto } from '../src/inventario/validacion.js';

const url = process.env.INVENTARIO_TEST_DATABASE_URL;
if (!url) throw new Error('Configura INVENTARIO_TEST_DATABASE_URL con una base de pruebas.');

const esquema = 'a05_' + randomUUID().replaceAll('-', '');
const base = new pg.Pool({ connectionString: url });
const conexion = new URL(url);
conexion.searchParams.set('options', '-csearch_path=' + esquema);
const pool = new pg.Pool({ connectionString: conexion.toString() });
const app = createApp(new pg.Pool({ connectionString: conexion.toString() }), { cookieSegura: true, logger: false });
const catalogo = crearCatalogo(pool);
const inventario = crearServicioApertura(pool);
const movimientos = crearServicioMovimientos(pool);
const migraciones = fileURLToPath(new URL('../migrations/', import.meta.url));
let anteriores: Awaited<ReturnType<typeof prepararNegociosPrevios>>;

function migrar(...argumentos: string[]) {
  execFileSync('goose', ['-dir', migraciones, ...argumentos], {
    env: { ...process.env, GOOSE_DRIVER: 'postgres', GOOSE_DBSTRING: conexion.toString() },
    stdio: 'inherit',
  });
}

before(async () => {
  await base.query('CREATE SCHEMA ' + esquema);
  assert.equal((await pool.query('SELECT current_schema() AS nombre')).rows[0].nombre, esquema);
  migrar('up-to', '6');
  anteriores = await prepararNegociosPrevios();
  migrar('up');
});

after(async () => {
  await app.close();
  await pool.end();
  try {
    await base.query('DROP SCHEMA IF EXISTS ' + esquema + ' CASCADE');
  } finally {
    await base.end();
  }
});

async function negocio(nombre: string) {
  const id = randomUUID();
  const admin = randomUUID();
  const staff = randomUUID();
  await pool.query('INSERT INTO negocios (id, nombre) VALUES ($1, $2)', [id, nombre]);
  await pool.query(
    "INSERT INTO usuarios (id, negocio_id, nombre, rol) VALUES ($1, $3, 'Encargado', 'admin'), ($2, $3, 'Personal', 'staff')",
    [admin, staff, id],
  );
  return { id, admin, staff };
}

const contrasena = 'Credencial ficticia para pruebas';

async function asignarCuenta(id: string, cuenta: string) {
  await pool.query('UPDATE usuarios SET cuenta = $2, clave_derivada = $3 WHERE id = $1',
    [id, cuenta, await prepararClave(contrasena)]);
}

async function iniciarSesion(cuenta: string, remoteAddress = '127.0.0.1') {
  const respuesta = await app.inject({
    method: 'POST', url: '/api/sesion', payload: { cuenta, contrasena }, remoteAddress,
  });
  assert.equal(respuesta.statusCode, 200, respuesta.body);
  const cabecera = respuesta.headers['set-cookie'];
  assert.equal(typeof cabecera, 'string');
  return { respuesta, cabecera, cookie: cabecera.split(';')[0]! };
}

async function solicitarInventario(cookie: string, method: 'GET' | 'POST', ruta: string, payload?: object) {
  return app.inject({ method, url: '/api/inventario' + ruta, headers: { cookie }, payload });
}

async function confirmarPrimerConteo(cookie: string, elementoId: string, unidadId: string, cantidad: string) {
  const jornadas = await solicitarInventario(cookie, 'GET', '/jornadas');
  assert.equal(jornadas.statusCode, 200, jornadas.body);
  const abiertas = jornadas.json<JornadaAbierta[]>();
  assert.equal(abiertas.length, 1);
  const { id: jornadaId } = abiertas[0]!;
  const rutaExistencia = '/elementos/' + elementoId + '/existencia';
  const pendiente = await solicitarInventario(cookie, 'GET', rutaExistencia);
  assert.equal(pendiente.statusCode, 200, pendiente.body);
  assert.deepEqual(pendiente.json(), { existencia: null });

  const intento = { jornadaId, elementoId, unidadId, cantidad, claveReintento: randomUUID() };
  const confirmada = await solicitarInventario(cookie, 'POST', '/aperturas', intento);
  assert.equal(confirmada.statusCode, 200, confirmada.body);
  const { operacionId, registradaEn } = confirmada.json();
  assert.equal(confirmada.json().jornadaId, jornadaId);
  const reintento = await solicitarInventario(cookie, 'POST', '/aperturas', { ...intento, soloConfirmada: true });
  assert.equal(reintento.statusCode, 200, reintento.body);
  assert.deepEqual(reintento.json(), confirmada.json());

  const saldo = await solicitarInventario(cookie, 'GET', rutaExistencia);
  assert.equal(saldo.statusCode, 200, saldo.body);
  assert.deepEqual(saldo.json(), {
    existencia: { elementoId, unidadId, cantidad, version: operacionId, actualizadaEn: registradaEn },
  });
}

async function jornadasDe(negocios: string[]) {
  const { rows } = await pool.query(
    'SELECT id, negocio_id, iniciada_en, cerrada_en FROM jornadas WHERE negocio_id = ANY($1::uuid[]) ORDER BY id',
    [negocios],
  );
  return rows;
}

async function prepararNegociosPrevios() {
  const pendiente = await negocio('Puesto previo sin jornadas');
  const cerrado = await negocio('Puesto previo con jornada cerrada');
  const futuro = await negocio('Puesto previo con jornada futura');
  const conJornadas = [cerrado.id, futuro.id];

  async function crearBebida(admin: string) {
    const unidad = await catalogo.crearUnidad(admin, { nombre: 'Litro', simbolo: 'L', decimales: 3 });
    const elemento = await catalogo.crearElemento(admin, { nombre: 'Jugo', categoria: 'bebida', unidadId: unidad.id });
    return { elementoId: elemento.id, unidadId: unidad.id };
  }

  const bebidaPendiente = await crearBebida(pendiente.admin);
  await asignarCuenta(pendiente.staff, 'staff.previo');
  const sesionPrevia = await iniciarSesion('staff.previo', '192.0.2.26');
  assert.deepEqual(await jornadasDe([pendiente.id]), []);

  const bebidaContada = await crearBebida(cerrado.admin);
  const jornadaId = await abrirJornada(cerrado.id);
  const conteo = { ...bebidaContada, jornadaId, cantidad: '1.250', claveReintento: randomUUID() };
  const confirmacion = await inventario.registrarApertura(cerrado.staff, conteo);
  const saldo = await inventario.consultarExistencia(cerrado.staff, bebidaContada.elementoId);
  await pool.query('UPDATE jornadas SET cerrada_en = now() WHERE id = $1', [jornadaId]);
  await pool.query("INSERT INTO jornadas (negocio_id, iniciada_en) VALUES ($1, now() + interval '1 day')", [futuro.id]);

  return {
    pendiente, bebidaPendiente, sesionPrevia, cerrado, futuro, conJornadas,
    jornadasOriginales: await jornadasDe(conJornadas), conteo, confirmacion, saldo,
  };
}

test('recupera la primera jornada de un negocio previo y permite contar con la sesión y el catálogo existentes', async () => {
  const { pendiente, bebidaPendiente, sesionPrevia } = anteriores;
  const { id } = pendiente;
  const jornadas = await jornadasDe([id]);
  assert.equal(jornadas.length, 1);
  assert.equal(jornadas[0].cerrada_en, null);
  await confirmarPrimerConteo(sesionPrevia.cookie, bebidaPendiente.elementoId, bebidaPendiente.unidadId, '0');
  assert.deepEqual(await jornadasDe([id]), jornadas);
});

test('conserva las jornadas cerradas y futuras, el conteo confirmado y el saldo durante la migración', async () => {
  const { cerrado, futuro, conJornadas, jornadasOriginales, conteo, confirmacion, saldo } = anteriores;
  assert.deepEqual(await jornadasDe(conJornadas), jornadasOriginales);
  assert.deepEqual(await inventario.listarJornadasAbiertas(cerrado.staff), []);
  assert.deepEqual(await inventario.listarJornadasAbiertas(futuro.staff), []);
  assert.deepEqual(await inventario.registrarApertura(cerrado.staff, { ...conteo, soloConfirmada: true }), confirmacion);
  assert.deepEqual(await inventario.consultarExistencia(cerrado.staff, conteo.elementoId), saldo);
  assert.equal(saldo?.cantidad, '1.25');
});

test('da de alta un negocio con su primer admin y jornada, y permite contar al personal autorizado', async () => {
  const vecino = await negocio('Otro negocio');
  await catalogo.crearUnidad(vecino.admin, { nombre: 'Unidad vecina', simbolo: 'pza', decimales: 0 });

  const alta = await app.inject({
    method: 'POST', url: '/api/negocios',
    payload: {
      nombreNegocio: ' Puesto de quesadillas ', nombre: ' Encargada de prueba ', cuenta: ' ADMIN.QUESADILLAS ',
      contrasena, negocioId: vecino.id, rol: 'staff',
    },
  });
  assert.equal(alta.statusCode, 201, alta.body);
  assert.equal(alta.headers['set-cookie'], undefined);
  const { negocioId } = alta.json();
  assert.notEqual(negocioId, vecino.id);
  const registro = await pool.query(
    'SELECT negocios.nombre, usuarios.id AS usuario_id, usuarios.cuenta '
    + 'FROM negocios JOIN usuarios ON negocios.id = usuarios.negocio_id WHERE negocios.id = $1', [negocioId],
  );
  assert.equal(registro.rowCount, 1);
  assert.equal(registro.rows[0].nombre, 'Puesto de quesadillas');
  assert.equal(registro.rows[0].cuenta, 'admin.quesadillas');

  const admin = await iniciarSesion('admin.quesadillas', '192.0.2.21');
  assert.deepEqual(admin.respuesta.json(), {
    id: registro.rows[0].usuario_id, negocioId, nombre: 'Encargada de prueba', rol: 'admin',
  });
  const headers = { cookie: admin.cookie };
  const unidades = await app.inject({ method: 'GET', url: '/api/inventario/unidades', headers });
  assert.equal(unidades.statusCode, 200, unidades.body);
  assert.deepEqual(unidades.json(), []);

  const personal = await app.inject({ method: 'GET', url: '/api/personal', headers });
  assert.equal(personal.statusCode, 200, personal.body);
  assert.deepEqual(personal.json(), []);
  const crearStaff = await app.inject({
    method: 'POST', url: '/api/personal', headers,
    payload: { nombre: 'Personal de prueba', cuenta: 'staff.quesadillas', contrasena },
  });
  assert.equal(crearStaff.statusCode, 201, crearStaff.body);
  const staff = await iniciarSesion('staff.quesadillas', '192.0.2.21');
  assert.deepEqual(staff.respuesta.json(), {
    id: crearStaff.json().id, negocioId, nombre: 'Personal de prueba', rol: 'staff',
  });

  const unidad = await solicitarInventario(admin.cookie, 'POST', '/unidades', {
    nombre: 'Pieza', simbolo: 'pza', decimales: 0,
  });
  assert.equal(unidad.statusCode, 201, unidad.body);
  const unidadId = unidad.json().id;
  const elemento = await solicitarInventario(admin.cookie, 'POST', '/elementos', {
    categoria: 'preparado', nombre: 'Quesadilla', unidadId,
  });
  assert.equal(elemento.statusCode, 201, elemento.body);
  await confirmarPrimerConteo(staff.cookie, elemento.json().id, unidadId, '7');
});

test('conserva la primera jornada cuando la carga de demostración la registra en la misma transacción', async () => {
  const negocioId = randomUUID();
  const jornadaId = await enTransaccion(pool, async (cliente) => {
    await insertarNegocioDemostracion(cliente, { negocioId, nombre: 'Puesto ficticio de demostración' });
    const jornada = await insertarPrimeraJornada(cliente, { negocioId });
    assert(jornada);
    return jornada.id;
  });

  assert.equal(await jornadaInicial(negocioId), jornadaId);
});

test('valida los campos de alta en el servidor y limita los intentos por dirección', async () => {
  const datos = { nombreNegocio: 'Negocio no registrado', nombre: 'Encargado', cuenta: 'admin.invalida', contrasena };
  const intentar = (cambios: object) => app.inject({
    method: 'POST', url: '/api/negocios', remoteAddress: '192.0.2.22', payload: { ...datos, ...cambios },
  });
  for (const cambios of [
    { nombreNegocio: '  ' }, { nombre: 'a'.repeat(121) }, { cuenta: 'cuénta' },
    { contrasena: 'corta' }, { contrasena: '🍋'.repeat(65) },
  ]) {
    const invalida = await intentar(cambios);
    assert.equal(invalida.statusCode, 400, invalida.body);
    assert.equal(invalida.json().codigo, 'datos_invalidos');
  }
  assert.equal((await intentar({})).statusCode, 429);
  assert.equal((await pool.query('SELECT id FROM negocios WHERE nombre = $1', [datos.nombreNegocio])).rowCount, 0);
});

test('revierte el negocio cuando el registro concurrente de la misma cuenta pierde la carrera', async () => {
  const intentar = (nombreNegocio: string, cuenta: string) => app.inject({
    method: 'POST', url: '/api/negocios', remoteAddress: '192.0.2.23',
    payload: { nombreNegocio, nombre: 'Encargado', cuenta, contrasena },
  });
  const resultados = await Promise.all([
    intentar('Negocio con cuenta única A', 'admin.unica'),
    intentar('Negocio con cuenta única B', ' ADMIN.UNICA '),
  ]);
  assert.deepEqual(resultados.map((respuesta) => respuesta.statusCode).sort(), [201, 409]);
  assert.equal(resultados.find((respuesta) => respuesta.statusCode === 409)!.json().codigo, 'cuenta_ocupada');
  const negocios = await pool.query(
    'SELECT negocios.id, count(jornadas.id)::int AS jornadas FROM negocios '
    + 'LEFT JOIN jornadas ON jornadas.negocio_id = negocios.id '
    + "WHERE negocios.nombre LIKE 'Negocio con cuenta única %' GROUP BY negocios.id",
  );
  const confirmada = resultados.find((respuesta) => respuesta.statusCode === 201)!.json();
  assert.deepEqual(negocios.rows, [{ id: confirmada.negocioId, jornadas: 1 }]);
  const duplicada = await intentar('Negocio con cuenta única C', 'admin.unica');
  assert.equal(duplicada.statusCode, 409);
  assert.equal(duplicada.json().codigo, 'cuenta_ocupada');
  assert.equal((await pool.query('SELECT id FROM negocios WHERE nombre = $1', ['Negocio con cuenta única C'])).rowCount, 0);
});

test('revierte el negocio ante otro error de PostgreSQL al insertar la primera cuenta', async () => {
  const nombreNegocio = 'Negocio revertido';
  await pool.query("ALTER TABLE usuarios ADD CONSTRAINT falla_alta_prueba CHECK (cuenta <> 'admin.falla')");
  try {
    const falla = await app.inject({
      method: 'POST', url: '/api/negocios', remoteAddress: '192.0.2.24',
      payload: { nombreNegocio, nombre: 'Encargado', cuenta: 'admin.falla', contrasena },
    });
    assert.equal(falla.statusCode, 500, falla.body);
    assert.equal(falla.json().codigo, 'error_interno');
    assert.equal((await pool.query('SELECT id FROM negocios WHERE nombre = $1', [nombreNegocio])).rowCount, 0);
  } finally {
    await pool.query('ALTER TABLE usuarios DROP CONSTRAINT falla_alta_prueba');
  }
});

test('revierte el alta completa si PostgreSQL rechaza la primera jornada', async () => {
  const nombreNegocio = 'Negocio sin jornada rechazada';
  const cuenta = 'admin.jornada.rechazada';
  await pool.query('ALTER TABLE jornadas ADD CONSTRAINT falla_jornada_prueba CHECK (false) NOT VALID');
  try {
    const falla = await app.inject({
      method: 'POST', url: '/api/negocios', remoteAddress: '192.0.2.25',
      payload: { nombreNegocio, nombre: 'Encargado', cuenta, contrasena },
    });
    assert.equal(falla.statusCode, 500, falla.body);
    assert.equal(falla.json().codigo, 'error_interno');
    assert.equal((await pool.query('SELECT id FROM negocios WHERE nombre = $1', [nombreNegocio])).rowCount, 0);
    assert.equal((await pool.query('SELECT id FROM usuarios WHERE cuenta = $1', [cuenta])).rowCount, 0);
  } finally {
    await pool.query('ALTER TABLE jornadas DROP CONSTRAINT falla_jornada_prueba');
  }
});

test('emite sesiones opacas, consulta la cuenta vigente y cierra o expira cada sesión por separado', async () => {
  const puesto = await negocio('Puesto con acceso');
  await asignarCuenta(puesto.admin, 'admin.sesion');
  const anonima = await app.inject({ method: 'GET', url: '/api/sesion' });
  assert.equal(anonima.statusCode, 401);

  const rechazo = await app.inject({
    method: 'POST', url: '/api/sesion', payload: { cuenta: 'admin.sesion', contrasena: 'incorrecta' },
  });
  assert.equal(rechazo.statusCode, 401);
  assert.equal(rechazo.json().codigo, 'credenciales_invalidas');
  assert.equal(rechazo.headers['set-cookie'], undefined);

  const primera = await iniciarSesion(' ADMIN.SESION ');
  const segunda = await iniciarSesion('admin.sesion');
  assert.notEqual(primera.cookie, segunda.cookie);
  assert.match(primera.cabecera, /HttpOnly/);
  assert.match(primera.cabecera, /SameSite=Strict/);
  assert.match(primera.cabecera, /Secure/);
  assert.equal(primera.respuesta.headers['cache-control'], 'no-store');
  const perfil = { id: puesto.admin, negocioId: puesto.id, nombre: 'Encargado', rol: 'admin' };
  assert.deepEqual(primera.respuesta.json(), perfil);
  const token = primera.cookie.split('=')[1]!;
  const huella = createHash('sha256').update(token).digest('hex');
  assert.equal((await pool.query('SELECT usuario_id FROM sesiones WHERE huella = $1', [huella])).rows[0].usuario_id,
    puesto.admin);

  const consultar = (cookie: string) => app.inject({ method: 'GET', url: '/api/sesion', headers: { cookie } });
  assert.deepEqual((await consultar(primera.cookie)).json(), perfil);

  const cierre = await app.inject({ method: 'DELETE', url: '/api/sesion', headers: { cookie: primera.cookie } });
  assert.equal(cierre.statusCode, 204);
  assert.match(String(cierre.headers['set-cookie']), /inventario_sesion=;/);
  assert.equal((await consultar(primera.cookie)).statusCode, 401);
  assert.equal((await consultar(segunda.cookie)).statusCode, 200);

  await pool.query("UPDATE sesiones SET vence_en = now() - interval '1 second' WHERE usuario_id = $1", [puesto.admin]);
  assert.equal((await consultar(segunda.cookie)).statusCode, 401);
});

test('limita los intentos de inicio de sesión por dirección', async () => {
  const intentar = (remoteAddress: string) => app.inject({
    method: 'POST', url: '/api/sesion', payload: { cuenta: 'cuenta.inexistente' }, remoteAddress,
  });
  for (let intento = 0; intento < 10; intento++) {
    assert.equal((await intentar('192.0.2.10')).statusCode, 401);
  }
  const limitado = await intentar('192.0.2.10');
  assert.equal(limitado.statusCode, 429, limitado.body);
  assert.equal(limitado.json().codigo, 'limite_de_intentos');
  assert.equal((await intentar('192.0.2.11')).statusCode, 401);
});

test('separa el cupo de inicio de sesión de dos clientes que usan el mismo proxy de confianza', async () => {
  const puesto = await negocio('Puesto con proxy');
  const otro = await negocio('Puesto vecino con proxy');
  await asignarCuenta(puesto.admin, 'admin.proxy');
  await asignarCuenta(otro.staff, 'staff.proxy');
  const ipProxy = '192.0.2.80';
  const appProxy = createApp(new pg.Pool({ connectionString: conexion.toString() }), {
    cookieSegura: true, logger: false, proxiesDeConfianza: [ipProxy],
  });
  try {
    const iniciar = async (cuenta: string, ipCliente: string) => {
      const respuesta = await appProxy.inject({
        method: 'POST', url: '/api/sesion', remoteAddress: ipProxy,
        headers: { 'x-forwarded-for': ipCliente }, payload: { cuenta, contrasena },
      });
      assert.equal(respuesta.statusCode, 200, respuesta.body);
      return respuesta.headers['x-ratelimit-remaining'];
    };
    assert.equal(await iniciar('admin.proxy', '198.51.100.25'), '9');
    assert.equal(await iniciar('admin.proxy', '198.51.100.25'), '8');
    assert.equal(await iniciar('staff.proxy', '198.51.100.26'), '9');
  } finally {
    await appProxy.close();
  }
});

test('restringe el alta y la revocación a admin del negocio e invalida todas las sesiones de staff', async () => {
  const puesto = await negocio('Puesto de accesos');
  const otro = await negocio('Puesto vecino de accesos');
  await asignarCuenta(puesto.admin, 'admin.personal');
  const direccion = '192.0.2.20';
  const admin = await iniciarSesion('admin.personal', direccion);
  const alta = { cuenta: 'Staff.Alta', contrasena, nombre: 'Caja' };
  const solicitar = (cookie: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
    app.inject({ method, url, headers: { cookie }, payload });
  const crear = await solicitar(admin.cookie, 'POST', '/api/personal', {
    ...alta, negocioId: otro.id, rol: 'admin',
  });
  assert.equal(crear.statusCode, 201, crear.body);
  const personalId = crear.json().id;
  assert.deepEqual(crear.json(), { id: personalId, cuenta: 'staff.alta', nombre: 'Caja', activo: true });
  const repetida = await solicitar(admin.cookie, 'POST', '/api/personal', alta);
  assert.equal(repetida.statusCode, 409);

  const primera = await iniciarSesion('staff.alta', direccion);
  const segunda = await iniciarSesion('staff.alta', direccion);
  assert.deepEqual(primera.respuesta.json(), { id: personalId, negocioId: puesto.id, nombre: 'Caja', rol: 'staff' });
  assert.equal((await solicitar(primera.cookie, 'POST', '/api/personal', alta)).statusCode, 403);
  assert.equal((await solicitar(primera.cookie, 'GET', '/api/personal')).statusCode, 403);
  const cambiar = (cookie: string, id: string, payload: object) =>
    solicitar(cookie, 'PATCH', '/api/personal/' + id, payload);
  assert.equal((await cambiar(primera.cookie, personalId, { activo: false })).statusCode, 403);
  assert.equal((await cambiar(admin.cookie, otro.staff, { activo: false })).statusCode, 404);
  assert.equal((await cambiar(admin.cookie, puesto.admin, { activo: false })).statusCode, 404);
  const listado = await solicitar(admin.cookie, 'GET', '/api/personal');
  assert.equal(listado.statusCode, 200);
  assert.deepEqual(listado.json().map((p: { id: string }) => p.id).sort(), [personalId, puesto.staff].sort());

  const revocar = await cambiar(admin.cookie, personalId, { activo: false });
  assert.equal(revocar.statusCode, 200);
  assert.equal(revocar.json().activo, false);
  assert.equal((await solicitar(primera.cookie, 'GET', '/api/sesion')).statusCode, 401);
  assert.equal((await solicitar(segunda.cookie, 'GET', '/api/sesion')).statusCode, 401);
  const inactiva = await app.inject({
    method: 'POST', url: '/api/sesion', payload: alta, remoteAddress: direccion,
  });
  assert.equal(inactiva.statusCode, 401);

  assert.equal((await cambiar(admin.cookie, personalId, { activo: true })).statusCode, 200);
  assert.equal((await solicitar(primera.cookie, 'GET', '/api/sesion')).statusCode, 401);
  assert.equal((await solicitar(segunda.cookie, 'GET', '/api/sesion')).statusCode, 401);
  assert.equal((await iniciarSesion('staff.alta', direccion)).respuesta.json().id, personalId);

  const previa = await cambiar(admin.cookie, puesto.staff, {
    activo: true, credenciales: { cuenta: 'staff.anterior', contrasena },
  });
  assert.equal(previa.statusCode, 200, previa.body);
  assert.equal((await iniciarSesion('staff.anterior', direccion)).respuesta.json().id, puesto.staff);
});

test('mantiene categorías, variantes y unidades independientes por negocio', async () => {
  const puesto = await negocio('Tamales de prueba');
  const otro = await negocio('Puesto vecino');
  const pieza = await catalogo.crearUnidad(puesto.admin, { nombre: ' Pieza ', simbolo: 'pza', decimales: 0 });
  const kg = await catalogo.crearUnidad(puesto.admin, { nombre: 'Kilogramo', simbolo: 'kg', decimales: 3 });
  const otraPieza = await catalogo.crearUnidad(otro.admin, { nombre: 'Pieza', simbolo: 'pza', decimales: 0 });

  const tamal = { categoria: 'preparado', nombre: 'Tamal', unidadId: pieza.id };
  const dulce = await catalogo.crearElemento(puesto.admin, { ...tamal, variante: 'Dulce' });
  const verde = await catalogo.crearElemento(puesto.admin, { ...tamal, variante: 'Verde' });
  await catalogo.crearElemento(puesto.admin, { categoria: 'insumo', nombre: 'Masa', unidadId: kg.id });
  await catalogo.crearElemento(puesto.admin, { categoria: 'bebida', nombre: 'Agua', unidadId: pieza.id });
  await catalogo.crearElemento(puesto.admin, { categoria: 'empaque', nombre: 'Vaso', unidadId: pieza.id });
  const otroTamal = await catalogo.crearElemento(otro.admin, { ...tamal, unidadId: otraPieza.id, variante: 'Dulce' });

  assert.notEqual(dulce.id, verde.id);
  assert.deepEqual(new Set((await catalogo.listarElementos(puesto.staff)).map((e) => e.categoria)),
    new Set(['insumo', 'preparado', 'bebida', 'empaque']));
  assert.deepEqual((await catalogo.listarElementos(otro.staff)).map((e) => e.id), [otroTamal.id]);
  assert.deepEqual((await catalogo.listarUnidades(puesto.staff)).map((u) => u.nombre), ['Kilogramo', 'Pieza']);
  await assert.rejects(catalogo.crearElemento(puesto.admin, { ...tamal, variante: ' DULCE ' }),
    { codigo: 'catalogo_duplicado' });
  await assert.rejects(catalogo.crearElemento(puesto.admin, { ...tamal, unidadId: otraPieza.id }),
    { codigo: 'no_encontrado' });
  await assert.rejects(catalogo.modificarElemento(otro.admin, dulce.id, { ...tamal, unidadId: otraPieza.id }),
    { codigo: 'no_encontrado' });

  const editado = await catalogo.modificarElemento(puesto.admin, verde.id, { ...tamal, variante: 'Salsa verde' });
  assert.equal(editado.variante, 'Salsa verde');
  await catalogo.modificarElemento(puesto.admin, verde.id, { ...editado, activo: false });
  assert(!(await catalogo.listarElementos(puesto.staff)).some((e) => e.id === verde.id));
  assert((await catalogo.listarElementos(puesto.admin)).some((e) => e.id === verde.id && !e.activo));
});

test('rechaza cambios de catálogo desde staff o cuentas revocadas', async () => {
  const puesto = await negocio('Puesto de bebidas');
  const entrada = { nombre: 'Botella', simbolo: 'bot', decimales: 0 };
  await assert.rejects(catalogo.crearUnidad(puesto.staff, entrada), { codigo: 'acceso_denegado' });
  const unidad = await catalogo.crearUnidad(puesto.admin, entrada);
  const datos = { categoria: 'bebida', nombre: 'Agua', unidadId: unidad.id };
  const agua = await catalogo.crearElemento(puesto.admin, datos);
  await assert.rejects(catalogo.crearElemento(puesto.staff, datos), { codigo: 'acceso_denegado' });
  await assert.rejects(catalogo.modificarElemento(puesto.staff, agua.id, datos), { codigo: 'acceso_denegado' });
  await assert.rejects(catalogo.modificarUnidad(puesto.staff, unidad.id, entrada), { codigo: 'acceso_denegado' });
  await assert.rejects(catalogo.modificarUnidad(puesto.admin, unidad.id, { ...entrada, decimales: 7 }),
    { codigo: 'datos_invalidos' });
  const editada = await catalogo.modificarUnidad(puesto.admin, unidad.id, { ...entrada, simbolo: 'botella' });
  assert.equal(editada.simbolo, 'botella');

  await pool.query('UPDATE usuarios SET activo = false WHERE id = $1', [puesto.staff]);
  await assert.rejects(catalogo.listarElementos(puesto.staff), { codigo: 'acceso_denegado' });
});

async function jornadaInicial(negocioId: string) {
  const { rows } = await pool.query<{ id: string }>('SELECT id FROM jornadas WHERE negocio_id = $1', [negocioId]);
  assert.equal(rows.length, 1);
  return rows[0]!.id;
}

async function abrirJornada(negocioId: string) {
  const id = randomUUID();
  await pool.query('INSERT INTO jornadas (id, negocio_id) VALUES ($1, $2)', [id, negocioId]);
  return id;
}

test('autoriza catálogo y conteo mediante la sesión, aísla dos negocios y conserva la autoría al revocar', async () => {
  const tamales = await negocio('Tamales de prueba A06');
  const bebidas = await negocio('Bebidas de prueba A06');
  await Promise.all([
    asignarCuenta(tamales.admin, 'admin.tamales.a06'),
    asignarCuenta(tamales.staff, 'staff.tamales.a06'),
    asignarCuenta(bebidas.admin, 'admin.bebidas.a06'),
    asignarCuenta(bebidas.staff, 'staff.bebidas.a06'),
  ]);
  const direccion = '192.0.2.30';
  const adminTamales = await iniciarSesion('admin.tamales.a06', direccion);
  const staffTamales = await iniciarSesion('staff.tamales.a06', direccion);
  const adminBebidas = await iniciarSesion('admin.bebidas.a06', direccion);
  const staffBebidas = await iniciarSesion('staff.bebidas.a06', direccion);
  const jornadaTamales = await jornadaInicial(tamales.id);
  const jornadaBebidas = await jornadaInicial(bebidas.id);
  const ruta = '/api/inventario';
  const solicitar = (cookie: string, method: 'GET' | 'POST' | 'PUT', path: string, payload?: object) =>
    app.inject({ method, url: ruta + path, headers: { cookie }, payload });

  const identificadorAjeno = '?negocioId=' + tamales.id + '&usuarioId=' + tamales.admin;
  assert.equal((await solicitar('', 'GET', '/elementos' + identificadorAjeno)).statusCode, 401);
  assert.equal((await solicitar('', 'POST', '/aperturas', { usuarioId: tamales.admin })).statusCode, 401);
  assert.equal((await solicitar(staffTamales.cookie, 'GET', '/jornadas')).json()[0].id, jornadaTamales);
  assert.deepEqual(
    (await solicitar(staffBebidas.cookie, 'GET', '/jornadas' + identificadorAjeno))
      .json().map((j: { id: string }) => j.id),
    [jornadaBebidas],
  );

  const datosUnidad = { nombre: 'Pieza', simbolo: 'pza', decimales: 0 };
  const unidad = await solicitar(adminTamales.cookie, 'POST', '/unidades', { ...datosUnidad, negocioId: bebidas.id });
  assert.equal(unidad.statusCode, 201, unidad.body);
  const unidadId = unidad.json().id;
  const editarUnidad = '/unidades/' + unidadId;
  assert.equal((await solicitar(staffTamales.cookie, 'POST', '/unidades', datosUnidad)).statusCode, 403);
  assert.equal((await solicitar(staffTamales.cookie, 'PUT', editarUnidad, datosUnidad)).statusCode, 403);
  assert.equal((await solicitar(adminBebidas.cookie, 'PUT', editarUnidad, datosUnidad)).statusCode, 404);
  assert.equal((await solicitar(adminTamales.cookie, 'PUT', editarUnidad, datosUnidad)).statusCode, 200);
  assert.deepEqual((await solicitar(staffTamales.cookie, 'GET', '/unidades')).json(), [unidad.json()]);
  assert.deepEqual((await solicitar(staffBebidas.cookie, 'GET', '/unidades')).json(), []);

  const datosElemento = { unidadId, categoria: 'preparado', nombre: 'Tamal', variante: 'Verde' };
  const alta = await solicitar(adminTamales.cookie, 'POST', '/elementos', datosElemento);
  assert.equal(alta.statusCode, 201, alta.body);
  const elementoId = alta.json().id;
  const rutaElemento = '/elementos/' + elementoId;
  assert.equal((await solicitar(staffTamales.cookie, 'POST', '/elementos', datosElemento)).statusCode, 403);
  assert.equal((await solicitar(staffTamales.cookie, 'PUT', rutaElemento, datosElemento)).statusCode, 403);
  assert.equal((await solicitar(adminBebidas.cookie, 'PUT', rutaElemento, datosElemento)).statusCode, 404);
  assert.equal((await solicitar(adminTamales.cookie, 'PUT', rutaElemento, datosElemento)).statusCode, 200);
  assert.deepEqual((await solicitar(staffTamales.cookie, 'GET', '/elementos')).json(), [alta.json()]);
  assert.deepEqual((await solicitar(staffBebidas.cookie, 'GET', '/elementos' + identificadorAjeno)).json(), []);
  assert.equal((await solicitar(staffBebidas.cookie, 'GET', rutaElemento + '/existencia')).statusCode, 404);
  assert.deepEqual((await solicitar(staffTamales.cookie, 'GET', rutaElemento + '/existencia')).json(), { existencia: null });

  const datos = {
    elementoId, unidadId, jornadaId: jornadaTamales, cantidad: '10', claveReintento: randomUUID(),
  };
  assert.equal((await solicitar(staffBebidas.cookie, 'POST', '/aperturas', {
    ...datos, jornadaId: jornadaBebidas, usuarioId: tamales.staff, negocioId: tamales.id,
  })).statusCode, 404);
  assert.equal((await solicitar(staffTamales.cookie, 'POST', '/aperturas', { ...datos, jornadaId: jornadaBebidas }))
    .statusCode, 404);
  const apertura = await solicitar(staffTamales.cookie, 'POST', '/aperturas', { ...datos, autorId: tamales.admin });
  assert.equal(apertura.statusCode, 200, apertura.body);
  assert.equal(apertura.json().autorId, tamales.staff);
  assert.deepEqual((await solicitar(staffTamales.cookie, 'POST', '/aperturas', datos)).json(), apertura.json());

  assert.equal((await app.inject({
    method: 'PATCH', url: '/api/personal/' + tamales.staff, headers: { cookie: adminTamales.cookie },
    payload: { activo: false },
  })).statusCode, 200);
  assert.equal((await solicitar(staffTamales.cookie, 'GET', '/elementos')).statusCode, 401);
  assert.equal((await solicitar(staffTamales.cookie, 'POST', '/aperturas', datos)).statusCode, 401);
  const saldo = await solicitar(adminTamales.cookie, 'GET', rutaElemento + '/existencia');
  assert.equal(saldo.json().existencia.cantidad, '10');
  const { rows } = await pool.query(
    'SELECT o.autor_id, u.activo FROM operaciones_inventario o JOIN usuarios u ON u.id = o.autor_id WHERE o.id = $1',
    [apertura.json().operacionId],
  );
  assert.deepEqual(rows, [{ autor_id: tamales.staff, activo: false }]);
});

test('registra una apertura por variante, incluye cero y conserva el saldo entre jornadas', async () => {
  const puesto = await negocio('Tamales de apertura');
  const jornadaId = await jornadaInicial(puesto.id);
  const pieza = await catalogo.crearUnidad(puesto.admin, { nombre: 'Pieza', simbolo: 'pza', decimales: 0 });
  const datos = { categoria: 'preparado', nombre: 'Tamal', unidadId: pieza.id };
  const dulce = await catalogo.crearElemento(puesto.admin, { ...datos, variante: 'Dulce' });
  const verde = await catalogo.crearElemento(puesto.admin, { ...datos, variante: 'Verde' });

  assert.equal(await inventario.consultarExistencia(puesto.staff, dulce.id), null);
  const primerConteo = { jornadaId, unidadId: pieza.id, elementoId: dulce.id, cantidad: '0', claveReintento: randomUUID() };
  const apertura = await inventario.registrarApertura(puesto.staff, primerConteo);
  await inventario.registrarApertura(puesto.admin, {
    ...primerConteo, elementoId: verde.id, cantidad: '10', claveReintento: randomUUID(),
  });
  const saldoDulce = await inventario.consultarExistencia(puesto.staff, dulce.id);
  assert.deepEqual(saldoDulce, {
    elementoId: dulce.id, unidadId: pieza.id, cantidad: '0', actualizadaEn: apertura.registradaEn,
    version: apertura.operacionId,
  });
  assert.equal(apertura.autorId, puesto.staff);
  assert.equal(apertura.jornadaId, jornadaId);

  await pool.query('UPDATE jornadas SET cerrada_en = now() WHERE id = $1', [jornadaId]);
  assert.deepEqual(await inventario.registrarApertura(puesto.staff, { ...primerConteo, cantidad: '0.00' }), apertura);
  await assert.rejects(inventario.registrarApertura(puesto.admin, primerConteo), { codigo: 'reintento_distinto' });
  await assert.rejects(inventario.registrarApertura(puesto.staff, { ...primerConteo, cantidad: '1' }),
    { codigo: 'reintento_distinto' });
  const segundaJornada = await abrirJornada(puesto.id);
  await assert.rejects(inventario.registrarApertura(puesto.staff, {
    ...primerConteo, jornadaId: segundaJornada, cantidad: '3', claveReintento: randomUUID(),
  }), { codigo: 'apertura_existente' });
  assert.equal((await inventario.consultarExistencia(puesto.staff, verde.id))?.cantidad, '10');
  assert.deepEqual(await inventario.consultarExistencia(puesto.staff, dulce.id), saldoDulce);

  const caja = await catalogo.crearUnidad(puesto.admin, { nombre: 'Caja', simbolo: 'caja', decimales: 0 });
  await assert.rejects(catalogo.modificarElemento(puesto.admin, dulce.id, {
    ...datos, unidadId: caja.id, variante: 'Dulce',
  }), { codigo: 'unidad_con_historial' });
  await assert.rejects(catalogo.modificarUnidad(puesto.admin, pieza.id, {
    nombre: 'Pieza', simbolo: 'pza', decimales: 1,
  }), { codigo: 'unidad_con_historial' });

  const { rows } = await pool.query(
    'SELECT tipo, count(*)::int AS total FROM operaciones_inventario WHERE negocio_id = $1 GROUP BY tipo',
    [puesto.id],
  );
  assert.deepEqual(rows, [{ tipo: 'apertura', total: 2 }]);
});

test('rechaza el conteo antes del inicio de la jornada y permite reintentarlo cuando inicia', async () => {
  const puesto = await negocio('Puesto con jornada programada');
  const jornadaId = await jornadaInicial(puesto.id);
  await pool.query("UPDATE jornadas SET iniciada_en = now() + interval '1 day' WHERE id = $1", [jornadaId]);
  const pieza = await catalogo.crearUnidad(puesto.admin, { nombre: 'Pieza', simbolo: 'pza', decimales: 0 });
  const bebida = await catalogo.crearElemento(puesto.admin, {
    categoria: 'bebida', nombre: 'Agua', unidadId: pieza.id,
  });
  const datos = {
    jornadaId, elementoId: bebida.id, unidadId: pieza.id, cantidad: '3', claveReintento: randomUUID(),
  };

  await assert.rejects(inventario.registrarApertura(puesto.staff, datos), { codigo: 'jornada_no_iniciada' });
  assert.equal(await inventario.consultarExistencia(puesto.staff, bebida.id), null);
  const operaciones = await pool.query('SELECT id FROM operaciones_inventario WHERE jornada_id = $1', [jornadaId]);
  assert.equal(operaciones.rowCount, 0);

  await pool.query('UPDATE jornadas SET iniciada_en = now() WHERE id = $1', [jornadaId]);
  const confirmada = await inventario.registrarApertura(puesto.staff, datos);
  assert.equal(confirmada.cantidad, '3');
  assert.deepEqual(await inventario.registrarApertura(puesto.staff, datos), confirmada);
});

test('preserva decimales y rechaza datos incompatibles o de otro negocio sin saldos parciales', async () => {
  const puesto = await negocio('Puesto de masa');
  const otro = await negocio('Segundo puesto de masa');
  const jornadaId = await jornadaInicial(puesto.id);
  const jornadaAjena = await jornadaInicial(otro.id);
  const kg = await catalogo.crearUnidad(puesto.admin, { nombre: 'Kilogramo', simbolo: 'kg', decimales: 3 });
  const pieza = await catalogo.crearUnidad(puesto.admin, { nombre: 'Pieza', simbolo: 'pza', decimales: 0 });
  const masa = await catalogo.crearElemento(puesto.admin, { categoria: 'insumo', nombre: 'Masa', unidadId: kg.id });
  const datos = {
    jornadaId, unidadId: kg.id, elementoId: masa.id, cantidad: '999999999999.123', claveReintento: randomUUID(),
  };

  await assert.rejects(inventario.registrarApertura(puesto.staff, { ...datos, jornadaId: jornadaAjena }),
    { codigo: 'no_encontrado' });
  await assert.rejects(inventario.registrarApertura(otro.staff, { ...datos, jornadaId: jornadaAjena }),
    { codigo: 'no_encontrado' });
  await assert.rejects(inventario.consultarExistencia(otro.staff, masa.id), { codigo: 'no_encontrado' });
  await assert.rejects(inventario.registrarApertura(puesto.staff, { ...datos, unidadId: pieza.id }),
    { codigo: 'datos_invalidos' });
  await assert.rejects(inventario.registrarApertura(puesto.staff, { ...datos, cantidad: '0.1234' }),
    { codigo: 'datos_invalidos' });
  await assert.rejects(inventario.registrarApertura(puesto.staff, { ...datos, cantidad: '-1' }),
    { codigo: 'datos_invalidos' });
  assert.equal(await inventario.consultarExistencia(puesto.staff, masa.id), null);
  assert.equal((await pool.query(
    'SELECT id FROM operaciones_inventario WHERE negocio_id = ANY($1::uuid[])', [[puesto.id, otro.id]],
  )).rowCount, 0);

  // Un intento inválido no consume la clave.
  await inventario.registrarApertura(puesto.staff, datos);
  assert.equal((await inventario.consultarExistencia(puesto.staff, masa.id))?.cantidad, datos.cantidad);
});

test('serializa reintentos y aperturas repetidas en conexiones independientes', async () => {
  const puesto = await negocio('Puesto con capturas simultáneas');
  const jornadaId = await jornadaInicial(puesto.id);
  const pieza = await catalogo.crearUnidad(puesto.admin, { nombre: 'Pieza', simbolo: 'pza', decimales: 0 });
  const vaso = await catalogo.crearElemento(puesto.admin, { categoria: 'empaque', nombre: 'Vaso', unidadId: pieza.id });
  const plato = await catalogo.crearElemento(puesto.admin, { categoria: 'empaque', nombre: 'Plato', unidadId: pieza.id });
  const datos = { jornadaId, unidadId: pieza.id, elementoId: vaso.id, cantidad: '20', claveReintento: randomUUID() };
  const [original, reintento] = await Promise.all([
    inventario.registrarApertura(puesto.staff, datos),
    inventario.registrarApertura(puesto.staff, datos),
  ]);
  assert.deepEqual(original, reintento);

  const resultados = await Promise.allSettled([
    inventario.registrarApertura(puesto.admin, { ...datos, elementoId: plato.id, claveReintento: randomUUID() }),
    inventario.registrarApertura(puesto.staff, { ...datos, elementoId: plato.id, claveReintento: randomUUID() }),
  ]);
  assert.equal(resultados.filter((r) => r.status === 'fulfilled').length, 1);
  const duplicado = resultados.find((r) => r.status === 'rejected');
  assert.equal(duplicado?.reason.codigo, 'apertura_existente');
  assert.equal((await inventario.consultarExistencia(puesto.staff, plato.id))?.cantidad, '20');
  assert.equal((await pool.query('SELECT id FROM operaciones_inventario WHERE negocio_id = $1', [puesto.id])).rowCount, 2);
});

test('vincula las solicitudes de una pantalla con la cuenta que la cargó', async () => {
  const anterior = await negocio('Negocio de la pantalla');
  const actual = await negocio('Negocio de la cuenta vigente');
  await asignarCuenta(actual.admin, 'admin.cuenta-vigente');
  const sesion = await iniciarSesion('admin.cuenta-vigente', '192.0.2.21');
  const encabezados = { cookie: sesion.cookie, 'x-inventario-cuenta': anterior.admin };
  const unidad = { nombre: 'Pieza', simbolo: 'pza', decimales: 0 };

  for (const [method, url, payload] of [
    ['POST', '/api/inventario/unidades', unidad],
    ['GET', '/api/inventario/unidades', undefined],
    ['DELETE', '/api/sesion', undefined],
  ] as const) {
    const respuesta = await app.inject({ method, url, payload, headers: encabezados });
    assert.equal(respuesta.statusCode, 409);
    assert.equal(respuesta.json().codigo, 'sesion_cambiada');
    assert.equal(respuesta.headers['set-cookie'], undefined);
  }

  assert.deepEqual(await catalogo.listarUnidades(actual.admin), []);
  const headers = { ...encabezados, 'x-inventario-cuenta': actual.admin };
  const alta = await app.inject({ method: 'POST', url: '/api/inventario/unidades', payload: unidad, headers });
  assert.equal(alta.statusCode, 201);
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/sesion', headers })).statusCode, 204);
});

test('pide revisar un conteo si cambió la unidad o la variante mostrada', async () => {
  const puesto = await negocio('Puesto con catálogo actualizado');
  const jornadaId = await jornadaInicial(puesto.id);
  const original = { nombre: 'Kilogramo', simbolo: 'kg', decimales: 3 };
  const nueva = { nombre: 'Gramo', simbolo: 'g', decimales: 0 };
  const unidad = await catalogo.crearUnidad(puesto.admin, original);
  const descripcion = { categoria: 'insumo' as const, nombre: 'Masa', variante: 'Azul' };
  const elemento = await catalogo.crearElemento(puesto.admin, { ...descripcion, unidadId: unidad.id });
  const datos = {
    jornadaId, unidadId: unidad.id, elementoId: elemento.id, cantidad: '2', claveReintento: randomUUID(),
  };

  await catalogo.modificarUnidad(puesto.admin, unidad.id, nueva);
  await assert.rejects(inventario.registrarApertura(puesto.staff, {
    ...datos, definicion: { ...descripcion, unidad: original },
  }), { codigo: 'catalogo_cambiado' });
  assert.equal(await inventario.consultarExistencia(puesto.staff, elemento.id), null);

  await catalogo.modificarElemento(puesto.admin, elemento.id, { ...descripcion, variante: 'Blanca', unidadId: unidad.id });
  await assert.rejects(inventario.registrarApertura(puesto.staff, {
    ...datos, definicion: { ...descripcion, unidad: nueva },
  }), { codigo: 'catalogo_cambiado' });
  assert.equal(await inventario.consultarExistencia(puesto.staff, elemento.id), null);

  const confirmado = await inventario.registrarApertura(puesto.staff, {
    ...datos, definicion: { ...descripcion, variante: 'Blanca', unidad: nueva },
  });
  assert.equal(confirmado.cantidad, '2');
  assert.equal((await inventario.consultarExistencia(puesto.staff, elemento.id))?.cantidad, '2');
  await catalogo.modificarElemento(puesto.admin, elemento.id, { ...descripcion, variante: 'Amarilla', unidadId: unidad.id });
  assert.deepEqual(await inventario.registrarApertura(puesto.staff, {
    ...datos, definicion: { ...descripcion, variante: 'Blanca', unidad: nueva },
  }), confirmado);
});

test('recupera la apertura original de un elemento inactivo sin permitir otra captura', async () => {
  const puesto = await negocio('Puesto con elemento desactivado');
  const jornadaId = await jornadaInicial(puesto.id);
  const unidad = await catalogo.crearUnidad(puesto.admin, { nombre: 'Pieza', simbolo: 'pza', decimales: 0 });
  const definicion = { nombre: 'Agua', categoria: 'bebida' as const, variante: 'Jamaica' };
  const elemento = await catalogo.crearElemento(puesto.admin, { ...definicion, unidadId: unidad.id });
  const datos = {
    jornadaId, unidadId: unidad.id, elementoId: elemento.id, cantidad: '0', claveReintento: randomUUID(),
    definicion: { ...definicion, unidad },
  };
  const { definicion: _definicion, ...datosAnteriores } = datos;
  const recuperarAnterior = { ...datosAnteriores, soloConfirmada: true };
  await assert.rejects(inventario.registrarApertura(puesto.staff, recuperarAnterior),
    { codigo: 'apertura_no_confirmada' });
  assert.equal(await inventario.consultarExistencia(puesto.staff, elemento.id), null);
  const apertura = await inventario.registrarApertura(puesto.staff, datos);

  await catalogo.modificarElemento(puesto.admin, elemento.id, { ...elemento, activo: false });
  assert.deepEqual(await catalogo.listarElementos(puesto.staff), []);
  assert.deepEqual(await inventario.registrarApertura(puesto.staff, datos), apertura);
  assert.deepEqual(await inventario.registrarApertura(puesto.staff, recuperarAnterior), apertura);
  await assert.rejects(inventario.registrarApertura(puesto.staff, { ...datos, claveReintento: randomUUID() }),
    { codigo: 'elemento_inactivo' });
  assert.equal((await pool.query('SELECT id FROM operaciones_inventario WHERE negocio_id = $1', [puesto.id])).rowCount, 1);
});

// A08: movimientos y producción; cada escenario usa un negocio ficticio independiente.
async function escenarioMovimientos() {
  const puesto = await negocio('Puesto A08');
  const jornadaId = await jornadaInicial(puesto.id);
  const unidad = await catalogo.crearUnidad(puesto.admin, { nombre: 'Unidad', simbolo: 'u', decimales: 6 });
  async function elemento(nombre: string, categoria: 'insumo' | 'preparado' | 'bebida', cantidad: string) {
    const e = await catalogo.crearElemento(puesto.admin, { nombre, categoria, unidadId: unidad.id });
    await inventario.registrarApertura(puesto.staff, {
      jornadaId, elementoId: e.id, unidadId: unidad.id, cantidad, claveReintento: randomUUID(),
    });
    return { elementoId: e.id, unidadId: unidad.id };
  }
  const insumo = await elemento('Masa', 'insumo', '1000');
  const preparado = await elemento('Pieza preparada', 'preparado', '0');
  const bebida = await elemento('Bebida', 'bebida', '10');
  return { ...puesto, jornadaId, unidad, insumo, preparado, bebida,
    saldo: async (id: string) => (await inventario.consultarExistencia(puesto.staff, id))?.cantidad };
}

const rutaDisponibilidad = '/api/inventario/disponibilidad';

function leerDisponibilidad(cookie?: string) {
  return app.inject({ method: 'GET', url: rutaDisponibilidad, ...(cookie && { headers: { cookie } }) });
}

function confirmarDisponibilidad(elementoId: string, payload: object, cookie?: string) {
  return app.inject({
    method: 'PUT', url: '/api/inventario/elementos/' + elementoId + '/disponibilidad',
    payload, ...(cookie && { headers: { cookie } }),
  });
}

test('RF-14: ambos roles operan por negocio y la consulta omite elementos inactivos o sin confirmar', async () => {
  const puesto = await escenarioMovimientos();
  const otro = await escenarioMovimientos();
  await asignarCuenta(puesto.admin, 'rf14.admin');
  await asignarCuenta(puesto.staff, 'rf14.staff');
  await asignarCuenta(otro.staff, 'rf14.vecino');
  const admin = (await iniciarSesion('rf14.admin', '192.0.2.140')).cookie;
  const staff = (await iniciarSesion('rf14.staff', '192.0.2.140')).cookie;
  const vecino = (await iniciarSesion('rf14.vecino', '192.0.2.140')).cookie;
  const elementoId = puesto.preparado.elementoId;
  const intento = { estado: 'agotado', claveReintento: randomUUID() };

  assert.equal((await leerDisponibilidad()).statusCode, 401);
  assert.equal((await confirmarDisponibilidad(elementoId, intento)).statusCode, 401);
  assert.deepEqual((await leerDisponibilidad(staff)).json(), []);
  const ajeno = await confirmarDisponibilidad(elementoId, intento, vecino);
  assert.equal(ajeno.statusCode, 404, ajeno.body);
  assert.equal(ajeno.json().codigo, 'no_encontrado');

  const confirmada = await confirmarDisponibilidad(elementoId, intento, staff);
  assert.equal(confirmada.statusCode, 200, confirmada.body);
  const registroVecino = await confirmarDisponibilidad(otro.bebida.elementoId, intento, vecino);
  assert.equal(registroVecino.statusCode, 200, registroVecino.body);
  assert.deepEqual((await leerDisponibilidad(admin)).json(), [confirmada.json()]);
  assert.deepEqual((await leerDisponibilidad(vecino)).json(), [registroVecino.json()]);

  const elemento = (await catalogo.listarElementos(puesto.admin)).find((e) => e.id === elementoId)!;
  await catalogo.modificarElemento(puesto.admin, elementoId, { ...elemento, activo: false });
  assert.deepEqual((await leerDisponibilidad(admin)).json(), []);
  const inactiva = await confirmarDisponibilidad(elementoId, { ...intento, claveReintento: randomUUID() }, admin);
  assert.equal(inactiva.statusCode, 409, inactiva.body);
  assert.equal(inactiva.json().codigo, 'elemento_inactivo');
  const recuperada = await confirmarDisponibilidad(elementoId, { ...intento, soloConfirmada: true }, staff);
  assert.equal(recuperada.statusCode, 200, recuperada.body);
  assert.deepEqual(recuperada.json(), confirmada.json());

  const revocada = await app.inject({
    method: 'PATCH', url: '/api/personal/' + puesto.staff, payload: { activo: false }, headers: { cookie: admin },
  });
  assert.equal(revocada.statusCode, 200, revocada.body);
  assert.equal((await leerDisponibilidad(staff)).statusCode, 401);
  assert.equal((await confirmarDisponibilidad(elementoId, intento, staff)).statusCode, 401);
});

test('RF-14: conserva cada transición por variante y mantiene el saldo separado de la disponibilidad', async () => {
  const p = await escenarioMovimientos();
  await asignarCuenta(p.admin, 'rf14.transiciones');
  const { cookie } = await iniciarSesion('rf14.transiciones', '192.0.2.141');
  const verde = await catalogo.crearElemento(p.admin, {
    nombre: 'Tamal', variante: 'Verde', categoria: 'preparado', unidadId: p.unidad.id,
  });
  const dulce = await catalogo.crearElemento(p.admin, { ...verde, variante: 'Dulce' });
  await inventario.registrarApertura(p.staff, {
    jornadaId: p.jornadaId, elementoId: verde.id, unidadId: p.unidad.id, cantidad: '10', claveReintento: randomUUID(),
  });
  const saldoInicial = await inventario.consultarExistencia(p.staff, verde.id);
  const confirmar = async (elementoId: string, estado: string) => {
    const claveReintento = randomUUID();
    const r = await confirmarDisponibilidad(elementoId, { estado, claveReintento }, cookie);
    assert.equal(r.statusCode, 200, r.body);
    const { actualizadaEn } = r.json();
    assert.equal(new Date(actualizadaEn).toISOString(), actualizadaEn);
    assert.deepEqual(r.json(), { elementoId, estado, actualizadaEn });
    return { confirmacion: r.json(), claveReintento };
  };
  const ofrecido = await confirmar(dulce.id, 'disponible');
  const disponible = await confirmar(verde.id, 'disponible');
  const agotado = await confirmar(verde.id, 'agotado');
  const leerActuales = async () => {
    const r = await leerDisponibilidad(cookie);
    assert.equal(r.statusCode, 200, r.body);
    return new Map(r.json().map((confirmacion: { elementoId: string }) => [confirmacion.elementoId, confirmacion]));
  };
  assert.deepEqual(await leerActuales(), new Map([[verde.id, agotado.confirmacion], [dulce.id, ofrecido.confirmacion]]));
  assert.deepEqual(await inventario.consultarExistencia(p.staff, verde.id), saldoInicial);
  assert.equal(await inventario.consultarExistencia(p.staff, dulce.id), null);

  const compra = await movimientos.registrar(p.staff, {
    tipo: 'compra', jornadaId: p.jornadaId, claveReintento: randomUUID(),
    lineas: [{ elementoId: verde.id, unidadId: p.unidad.id, cantidad: '5' }],
  });
  assert.equal(compra.lineas[0]?.saldoResultante, '15');
  assert.deepEqual((await leerActuales()).get(verde.id), agotado.confirmacion);

  const omitido = await confirmar(verde.id, 'no_ofrecido');
  assert.deepEqual(await leerActuales(), new Map([[verde.id, omitido.confirmacion], [dulce.id, ofrecido.confirmacion]]));
  const { rows } = await pool.query(
    `SELECT clave_reintento, estado, autor_id, actualizada_en FROM confirmaciones_disponibilidad
     WHERE negocio_id = $1 AND elemento_id = $2 ORDER BY orden`, [p.id, verde.id],
  );
  assert.deepEqual(rows, [disponible, agotado, omitido].map(({ confirmacion, claveReintento }) => ({
    clave_reintento: claveReintento, estado: confirmacion.estado, autor_id: p.admin,
    actualizada_en: new Date(confirmacion.actualizadaEn),
  })));
});

test('RF-14: comprueba intentos sin escribir y recupera el resultado original de reenvíos concurrentes', async () => {
  const p = await escenarioMovimientos();
  await asignarCuenta(p.staff, 'rf14.reintento');
  await asignarCuenta(p.admin, 'rf14.otroautor');
  const staff = (await iniciarSesion('rf14.reintento', '192.0.2.142')).cookie;
  const admin = (await iniciarSesion('rf14.otroautor', '192.0.2.142')).cookie;
  const elementoId = p.bebida.elementoId;
  const intento = { estado: 'agotado', claveReintento: randomUUID() };
  const contar = async () => (await pool.query(
    'SELECT count(*)::int AS total FROM confirmaciones_disponibilidad WHERE negocio_id = $1', [p.id],
  )).rows[0].total;

  for (const payload of [
    { ...intento, estado: 'sin_confirmar' }, { ...intento, soloConfirmada: 'true' }, { ...intento, claveReintento: 'x' },
  ]) {
    const invalida = await confirmarDisponibilidad(elementoId, payload, staff);
    assert.equal(invalida.statusCode, 400, invalida.body);
    assert.equal(invalida.json().codigo, 'datos_invalidos');
  }
  const pendiente = await confirmarDisponibilidad(elementoId, { ...intento, soloConfirmada: true }, staff);
  assert.equal(pendiente.statusCode, 409, pendiente.body);
  assert.equal(pendiente.json().codigo, 'disponibilidad_no_confirmada');
  assert.equal(await contar(), 0);

  const resultados = await Promise.all(Array.from({ length: 4 }, () =>
    confirmarDisponibilidad(elementoId, intento, staff)));
  const original = resultados[0]!.json();
  for (const r of resultados) {
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json(), original);
  }
  assert.equal(await contar(), 1);
  const nueva = await confirmarDisponibilidad(elementoId, { estado: 'disponible', claveReintento: randomUUID() }, staff);
  assert.equal(nueva.statusCode, 200, nueva.body);
  for (const soloConfirmada of [true, false]) {
    const recuperada = await confirmarDisponibilidad(elementoId, { ...intento, soloConfirmada }, staff);
    assert.equal(recuperada.statusCode, 200, recuperada.body);
    assert.deepEqual(recuperada.json(), original);
  }

  const conflictos = await Promise.all([
    confirmarDisponibilidad(elementoId, { ...intento, estado: 'no_ofrecido' }, staff),
    confirmarDisponibilidad(p.preparado.elementoId, intento, staff),
    confirmarDisponibilidad(elementoId, { ...intento, soloConfirmada: true }, admin),
  ]);
  for (const conflicto of conflictos) {
    assert.equal(conflicto.statusCode, 409, conflicto.body);
    assert.equal(conflicto.json().codigo, 'reintento_distinto');
  }
  assert.equal(await contar(), 2);
  assert.deepEqual((await leerDisponibilidad(staff)).json(), [nueva.json()]);
});

test('A08: compra, consumo y merma conservan motivos y rechazan saldos insuficientes', async () => {
  const p = await escenarioMovimientos();
  const registrar = (tipo: string, cantidad: string, motivo?: string) => movimientos.registrar(p.staff, {
    tipo, jornadaId: p.jornadaId, claveReintento: randomUUID(), lineas: [{ ...p.bebida, cantidad }],
    ...(motivo && { motivo }),
  });
  const compra = await registrar('compra', '5');
  assert.equal(compra.lineas[0]?.saldoResultante, '15');
  await registrar('consumo', '2', 'Consumo del personal');
  const merma = await registrar('merma', '1', 'dano_traslado');
  assert.equal(merma.motivo, 'dano_traslado');
  assert.equal(await p.saldo(p.bebida.elementoId), '12');
  await assert.rejects(registrar('salida', '13', 'Venta'), { codigo: 'saldo_insuficiente' });
  await assert.rejects(registrar('merma', '1', 'regalo'), { codigo: 'datos_invalidos' });
  await registrar('salida', '2', 'Regalo');
  assert.equal(await p.saldo(p.bebida.elementoId), '10');
  for (const cantidad of ['0', '-1', '1e2', '1.0000001', 'NaN', 1]) {
    await assert.rejects(movimientos.registrar(p.staff, { tipo: 'compra', jornadaId: p.jornadaId,
      claveReintento: randomUUID(), lineas: [{ ...p.bebida, cantidad }] }), { codigo: 'datos_invalidos' });
  }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM operaciones_inventario WHERE negocio_id = $1 AND tipo <> 'apertura'", [p.id])).rows[0].n, 4);
});

test('A08: tanda atómica, venta sin doble descuento e insumos opcionales bajo control', async () => {
  const p = await escenarioMovimientos();
  const tanda = { tipo: 'tanda', jornadaId: p.jornadaId, claveReintento: randomUUID(),
    insumos: [{ ...p.insumo, cantidad: '500' }], productos: [{ ...p.preparado, cantidad: '10' }] };
  const confirmada = await movimientos.registrar(p.staff, tanda);
  await movimientos.registrar(p.staff, { tipo: 'salida', jornadaId: p.jornadaId, claveReintento: randomUUID(),
    motivo: 'Venta', lineas: [{ ...p.preparado, cantidad: '3' }] });
  assert.equal(await p.saldo(p.insumo.elementoId), '500');
  assert.equal(await p.saldo(p.preparado.elementoId), '7');
  assert.deepEqual(await movimientos.registrar(p.staff, tanda), confirmada);
  await assert.rejects(movimientos.registrar(p.staff, { ...tanda, claveReintento: randomUUID(),
    insumos: [{ ...p.insumo, cantidad: '501' }] }), { codigo: 'saldo_insuficiente' });
  assert.equal(await p.saldo(p.preparado.elementoId), '7');
  assert.equal(await p.saldo(p.insumo.elementoId), '500');
  await assert.rejects(movimientos.registrar(p.staff, { ...tanda, claveReintento: randomUUID(),
    productos: [{ ...p.bebida, cantidad: '2' }] }), { codigo: 'datos_invalidos' });
  await movimientos.registrar(p.admin, { ...tanda, claveReintento: randomUUID(), insumos: [] });
  assert.equal(await p.saldo(p.preparado.elementoId), '17');
});

test('A08: ajuste exclusivo de admin conserva originales, autor y conteo cero', async () => {
  const p = await escenarioMovimientos();
  const version = async () => (await inventario.consultarExistencia(p.admin, p.bebida.elementoId))!.version;
  const datos = { tipo: 'ajuste', jornadaId: p.jornadaId, claveReintento: randomUUID(),
    motivo: 'Diferencia en conteo físico', lineas: [{ ...p.bebida, cantidad: '8', versionExistencia: await version() }] };
  await assert.rejects(movimientos.registrar(p.staff, datos), { codigo: 'acceso_denegado' });
  const ajuste = await movimientos.registrar(p.admin, datos);
  assert.equal(ajuste.autorId, p.admin);
  assert.deepEqual(ajuste.lineas[0], { ...p.bebida, saldoAnterior: '10', saldoResultante: '8', variacion: '-2' });
  assert.equal((await pool.query('SELECT cantidad::text FROM aperturas_inventario WHERE elemento_id = $1', [p.bebida.elementoId])).rows[0].cantidad, '10');
  await movimientos.registrar(p.admin, { ...datos, claveReintento: randomUUID(),
    lineas: [{ ...p.bebida, cantidad: '0', versionExistencia: await version() }] });
  assert.equal(await p.saldo(p.bebida.elementoId), '0');
  assert.deepEqual(await movimientos.consultar(p.staff, ajuste.operacionId), ajuste);
});

test('A10: rechaza un conteo físico anterior a otro movimiento, aunque el saldo vuelva al mismo valor', async () => {
  const p = await escenarioMovimientos();
  await asignarCuenta(p.admin, 'a10.admin.ajuste');
  const { cookie } = await iniciarSesion('a10.admin.ajuste');
  const consultarSaldo = async () => {
    const respuesta = await app.inject({
      method: 'GET', url: '/api/inventario/elementos/' + p.bebida.elementoId + '/existencia', headers: { cookie },
    });
    assert.equal(respuesta.statusCode, 200, respuesta.body);
    return respuesta.json().existencia;
  };
  const base = { jornadaId: p.jornadaId, motivo: 'Diferencia de conteo' };
  const saldo = await consultarSaldo();
  const ajuste = { ...base, tipo: 'ajuste', claveReintento: randomUUID(),
    lineas: [{ ...p.bebida, cantidad: '7', versionExistencia: saldo.version }] };
  const enviar = (payload: object) => app.inject({
    method: 'POST', url: '/api/inventario/movimientos', payload, headers: { cookie },
  });

  await movimientos.registrar(p.staff, { ...base, tipo: 'salida', claveReintento: randomUUID(),
    lineas: [{ ...p.bebida, cantidad: '2' }] });
  await movimientos.registrar(p.staff, { tipo: 'compra', jornadaId: p.jornadaId, claveReintento: randomUUID(),
    lineas: [{ ...p.bebida, cantidad: '2' }] });
  const rechazo = await enviar(ajuste);
  assert.equal(rechazo.statusCode, 409, rechazo.body);
  assert.equal(rechazo.json().codigo, 'saldo_cambiado');
  const vigente = await consultarSaldo();
  assert.equal(vigente.cantidad, '10');
  assert.notEqual(vigente.version, saldo.version);
  const sinVersion = await enviar({ ...ajuste, lineas: [{ ...p.bebida, cantidad: '7' }] });
  assert.equal(sinVersion.statusCode, 409, sinVersion.body);
  const revisado = { ...ajuste, lineas: [{ ...ajuste.lineas[0]!, versionExistencia: vigente.version }] };
  const confirmado = await enviar(revisado);
  assert.equal(confirmado.statusCode, 200, confirmado.body);
  const reintento = await enviar({ ...revisado, soloConfirmada: true });
  assert.deepEqual(reintento.json(), confirmado.json());
  assert.equal((await consultarSaldo()).cantidad, '7');
});

test('A08: serializa reintentos y salidas concurrentes sin perder precisión decimal', async () => {
  const p = await escenarioMovimientos();
  const compra = { tipo: 'compra', jornadaId: p.jornadaId, claveReintento: randomUUID(),
    lineas: [{ ...p.bebida, cantidad: '0.000001' }] };
  const resultados = await Promise.all(Array.from({ length: 4 }, () => movimientos.registrar(p.staff, compra)));
  for (const resultado of resultados) assert.deepEqual(resultado, resultados[0]);
  assert.equal(await p.saldo(p.bebida.elementoId), '10.000001');
  const salidas = await Promise.allSettled(Array.from({ length: 2 }, () => movimientos.registrar(p.staff, {
    tipo: 'salida', jornadaId: p.jornadaId, claveReintento: randomUUID(), motivo: 'Venta',
    lineas: [{ ...p.bebida, cantidad: '6' }],
  })));
  assert.equal(salidas.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(salidas.find((r) => r.status === 'rejected')?.reason.codigo, 'saldo_insuficiente');
  assert.equal(await p.saldo(p.bebida.elementoId), '4.000001');
  await assert.rejects(movimientos.registrar(p.staff, { ...compra, lineas: [{ ...p.bebida, cantidad: '2' }] }), { codigo: 'reintento_distinto' });
  await assert.rejects(movimientos.registrar(p.admin, compra), { codigo: 'reintento_distinto' });
  await pool.query('UPDATE jornadas SET cerrada_en = now() WHERE id = $1', [p.jornadaId]);
  assert.deepEqual(await movimientos.registrar(p.staff, compra), resultados[0]);
  await assert.rejects(movimientos.registrar(p.staff, { ...compra, claveReintento: randomUUID() }), { codigo: 'jornada_cerrada' });
});

test('A08: fecha el saldo y todas las líneas en el orden de aplicación de los movimientos', async () => {
  const p = await escenarioMovimientos();
  const conexionesDemoradas = new pg.Pool({ connectionString: conexion.toString(), max: 1 });
  const bloqueo = await pool.connect();
  let movimientoDemorado;
  try {
    const { rows: [conexionDemorada] } = await conexionesDemoradas.query('SELECT pg_backend_pid() AS pid');
    await bloqueo.query('BEGIN');
    await bloqueo.query('SELECT id FROM usuarios WHERE id = $1 FOR UPDATE', [p.staff]);

    const compra = { tipo: 'compra', jornadaId: p.jornadaId,
      lineas: [{ ...p.bebida, cantidad: '1' }, { ...p.preparado, cantidad: '1' }] };
    movimientoDemorado = crearServicioMovimientos(conexionesDemoradas).registrar(p.staff,
      { ...compra, claveReintento: randomUUID() });
    void movimientoDemorado.catch(() => undefined);

    const limite = Date.now() + 5000;
    while (true) {
      const { rows: [estado] } = await pool.query(
        'SELECT cardinality(pg_blocking_pids($1)) > 0 AS espera', [conexionDemorada.pid]);
      if (estado.espera) break;
      assert.ok(Date.now() < limite, 'La primera compra no llegó al bloqueo de la cuenta.');
      await esperar(10);
    }

    const aplicadaPrimero = await movimientos.registrar(p.admin, { ...compra, claveReintento: randomUUID() });
    await bloqueo.query('COMMIT');
    const aplicadaDespues = await movimientoDemorado;
    for (const linea of aplicadaDespues.lineas) {
      const anterior = aplicadaPrimero.lineas.find((otra) => otra.elementoId === linea.elementoId);
      assert.equal(linea.saldoAnterior, anterior?.saldoResultante);
      const saldo = await inventario.consultarExistencia(p.admin, linea.elementoId);
      assert.equal(saldo?.cantidad, linea.saldoResultante);
      assert.equal(saldo?.actualizadaEn.toISOString(), aplicadaDespues.registradaEn);
    }
    const { rows: [orden] } = await pool.query(
      'SELECT primera.registrada_en < segunda.registrada_en AS cronologico ' +
      'FROM operaciones_inventario primera, operaciones_inventario segunda WHERE primera.id = $1 AND segunda.id = $2',
      [aplicadaPrimero.operacionId, aplicadaDespues.operacionId]);
    assert.equal(orden.cronologico, true);
  } finally {
    try {
      await bloqueo.query('ROLLBACK');
    } finally {
      bloqueo.release();
      await movimientoDemorado?.catch(() => undefined);
      await conexionesDemoradas.end();
    }
  }
});

test('A08: la validación de texto rechaza Unicode mal formado y conserva caracteres válidos', () => {
  const invalido = String.fromCharCode(0xd800);
  assert.throws(() => texto(invalido, 'La observación', 500), { codigo: 'datos_invalidos' });
  assert.equal(texto('Daño en traslado 📦', 'La observación', 500), 'Daño en traslado 📦');
});

test('A08: valida unidad, duplicados, conteo previo, límite de saldo y pertenencia', async () => {
  const p = await escenarioMovimientos();
  const otro = await escenarioMovimientos();
  const compra = { tipo: 'compra', jornadaId: p.jornadaId, claveReintento: randomUUID(), lineas: [{ ...p.bebida, cantidad: '1' }] };
  await assert.rejects(movimientos.registrar(otro.staff, compra), { codigo: 'no_encontrado' });
  await assert.rejects(movimientos.registrar(p.staff, { ...compra, lineas: [{ ...otro.bebida, cantidad: '1' }] }), { codigo: 'no_encontrado' });
  await assert.rejects(movimientos.registrar(p.staff, { ...compra, lineas: [{ ...p.bebida, unidadId: otro.unidad.id, cantidad: '1' }] }), { codigo: 'datos_invalidos' });
  await assert.rejects(movimientos.registrar(p.staff, { ...compra, lineas: [...compra.lineas, ...compra.lineas] }), { codigo: 'datos_invalidos' });
  await assert.rejects(movimientos.registrar(p.staff, { ...compra, lineas: [{ ...p.bebida, cantidad: '999999999999' }] }), { codigo: 'saldo_excedido' });
  const sinConteo = await catalogo.crearElemento(p.admin, { nombre: 'Sin conteo', categoria: 'bebida', unidadId: p.unidad.id });
  await assert.rejects(movimientos.registrar(p.staff, { ...compra, lineas: [{ ...p.bebida, elementoId: sinConteo.id, cantidad: '1' }] }), { codigo: 'conteo_requerido' });
  const confirmado = await movimientos.registrar(p.staff, compra);
  await assert.rejects(movimientos.consultar(otro.admin, confirmado.operacionId), { codigo: 'no_encontrado' });
  await pool.query('UPDATE usuarios SET activo = false WHERE id = $1', [p.staff]);
  await assert.rejects(movimientos.registrar(p.staff, compra), { codigo: 'acceso_denegado' });
});

test('A08: rutas exigen sesión y protegen ajustes y consulta por negocio', async () => {
  const p = await escenarioMovimientos();
  await asignarCuenta(p.staff, 'a08.staff');
  const sesion = await iniciarSesion('a08.staff');
  const payload = { tipo: 'compra', jornadaId: p.jornadaId, claveReintento: randomUUID(), lineas: [{ ...p.bebida, cantidad: '2' }] };
  const url = '/api/inventario/movimientos';
  assert.equal((await app.inject({ method: 'POST', url, payload })).statusCode, 401);
  const compra = await app.inject({ method: 'POST', url, payload, headers: { cookie: sesion.cookie } });
  assert.equal(compra.statusCode, 200, compra.body);
  assert.equal(compra.json().lineas[0].saldoResultante, '12');
  const ruta = url + '/' + compra.json().operacionId;
  assert.equal((await app.inject({ method: 'GET', url: ruta })).statusCode, 401);
  assert.deepEqual((await app.inject({ method: 'GET', url: ruta, headers: { cookie: sesion.cookie } })).json(), compra.json());
  assert.equal((await app.inject({ method: 'POST', url, payload: { ...payload, tipo: 'ajuste', motivo: 'Conteo' }, headers: { cookie: sesion.cookie } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url, payload, headers: { cookie: sesion.cookie, 'x-inventario-cuenta': randomUUID() } })).statusCode, 409);
  await app.inject({ method: 'DELETE', url: '/api/sesion', headers: { cookie: sesion.cookie } });
  assert.equal((await app.inject({ method: 'POST', url, payload, headers: { cookie: sesion.cookie } })).statusCode, 401);
});

test('A08: revierte líneas previas si falla la última y conserva claves entre tipos', async () => {
  const p = await escenarioMovimientos();
  const orden = [p.insumo, p.preparado, p.bebida].sort((a, b) => a.elementoId.localeCompare(b.elementoId));
  await movimientos.registrar(p.staff, { tipo: 'compra', jornadaId: p.jornadaId, claveReintento: randomUUID(),
    lineas: [{ ...p.preparado, cantidad: '1' }] });
  const anterior = await Promise.all(orden.map((e) => p.saldo(e.elementoId)));
  await assert.rejects(movimientos.registrar(p.staff, {
    tipo: 'compra', jornadaId: p.jornadaId, claveReintento: randomUUID(),
    lineas: orden.map((e, i) => ({ ...e, cantidad: i === 2 ? '999999999999.999999' : '1' })),
  }), { codigo: 'saldo_excedido' });
  assert.deepEqual(await Promise.all(orden.map((e) => p.saldo(e.elementoId))), anterior);
  const { rows: [apertura] } = await pool.query(
    'SELECT o.clave_reintento FROM aperturas_inventario a JOIN operaciones_inventario o ' +
    'ON o.negocio_id = a.negocio_id AND o.id = a.operacion_id ' +
    "WHERE a.negocio_id = $1 AND a.elemento_id = $2 AND o.tipo = 'apertura'",
    [p.id, p.bebida.elementoId]);
  await assert.rejects(movimientos.registrar(p.staff, { tipo: 'compra', jornadaId: p.jornadaId,
    claveReintento: apertura.clave_reintento, lineas: [{ ...p.bebida, cantidad: '1' }] }), { codigo: 'reintento_distinto' });
});

test('A08: rechaza jornada futura, elemento inactivo y fracciones fuera de la unidad', async () => {
  const p = await escenarioMovimientos();
  const compra = { tipo: 'compra', jornadaId: p.jornadaId, claveReintento: randomUUID(), lineas: [{ ...p.bebida, cantidad: '1' }] };
  await pool.query("UPDATE jornadas SET iniciada_en = now() + interval '1 day' WHERE id = $1", [p.jornadaId]);
  await assert.rejects(movimientos.registrar(p.staff, compra), { codigo: 'jornada_no_iniciada' });
  await pool.query('UPDATE jornadas SET iniciada_en = now() WHERE id = $1', [p.jornadaId]);
  await catalogo.modificarElemento(p.admin, p.bebida.elementoId, { nombre: 'Bebida', categoria: 'bebida', unidadId: p.unidad.id, activo: false });
  await assert.rejects(movimientos.registrar(p.staff, compra), { codigo: 'elemento_inactivo' });
  const unidad = await catalogo.crearUnidad(p.admin, { nombre: 'Pieza', simbolo: 'pza', decimales: 0 });
  const elemento = await catalogo.crearElemento(p.admin, { nombre: 'Pieza entera', categoria: 'preparado', unidadId: unidad.id });
  await inventario.registrarApertura(p.staff, { elementoId: elemento.id, unidadId: unidad.id, jornadaId: p.jornadaId, cantidad: '0', claveReintento: randomUUID() });
  await assert.rejects(movimientos.registrar(p.staff, { ...compra,
    lineas: [{ elementoId: elemento.id, unidadId: unidad.id, cantidad: '0.1' }] }), { codigo: 'datos_invalidos' });
});

test('A09: consulta una confirmación por clave sin crear movimientos', async () => {
  const p = await escenarioMovimientos();
  const otro = await escenarioMovimientos();
  await asignarCuenta(p.staff, 'a09.staff');
  const { cookie } = await iniciarSesion('a09.staff');
  const compra = { tipo: 'compra', jornadaId: p.jornadaId, claveReintento: randomUUID(),
    lineas: [{ ...p.bebida, cantidad: '2' }] };
  const enviar = (payload: object) => app.inject({ method: 'POST', url: '/api/inventario/movimientos',
    payload, headers: { cookie } });

  const invalida = await enviar({ ...compra, soloConfirmada: 'true' });
  assert.equal(invalida.statusCode, 400, invalida.body);
  const pendiente = await enviar({ ...compra, soloConfirmada: true });
  assert.equal(pendiente.statusCode, 409, pendiente.body);
  assert.equal(pendiente.json().codigo, 'movimiento_no_confirmado');
  assert.equal(await p.saldo(p.bebida.elementoId), '10');

  const confirmada = await enviar(compra);
  assert.equal(confirmada.statusCode, 200, confirmada.body);
  await pool.query('UPDATE jornadas SET cerrada_en = now() WHERE id = $1', [p.jornadaId]);
  const recuperada = await enviar({ ...compra, soloConfirmada: true,
    lineas: [{ ...p.bebida, cantidad: '2.00' }] });
  assert.equal(recuperada.statusCode, 200, recuperada.body);
  assert.deepEqual(recuperada.json(), confirmada.json());
  assert.equal(await p.saldo(p.bebida.elementoId), '12');

  const cambiada = await enviar({ ...compra, soloConfirmada: true, lineas: [{ ...p.bebida, cantidad: '3' }] });
  assert.equal(cambiada.statusCode, 409, cambiada.body);
  assert.equal(cambiada.json().codigo, 'reintento_distinto');
  await assert.rejects(movimientos.registrar(p.admin, { ...compra, soloConfirmada: true }),
    { codigo: 'reintento_distinto' });
  await assert.rejects(movimientos.registrar(otro.staff, { ...compra, soloConfirmada: true }),
    { codigo: 'movimiento_no_confirmado' });
});

test('A09: una clave de movimiento también se rechaza al consultar una apertura', async () => {
  const p = await escenarioMovimientos();
  const otro = await escenarioMovimientos();
  const claveReintento = randomUUID();
  await movimientos.registrar(p.staff, { tipo: 'compra', jornadaId: p.jornadaId, claveReintento,
    lineas: [{ ...p.bebida, cantidad: '2' }] });

  const apertura = { ...p.bebida, jornadaId: p.jornadaId, cantidad: '10', claveReintento };
  await assert.rejects(inventario.registrarApertura(p.staff, { ...apertura, soloConfirmada: true }),
    { codigo: 'reintento_distinto' });
  await assert.rejects(inventario.registrarApertura(p.staff, { ...apertura, jornadaId: randomUUID() }),
    { codigo: 'reintento_distinto' });
  await assert.rejects(inventario.registrarApertura(otro.staff, { ...apertura, soloConfirmada: true }),
    { codigo: 'apertura_no_confirmada' });
});

test('A09: revierte la tanda si PostgreSQL rechaza su segunda línea', async () => {
  const p = await escenarioMovimientos();
  const tanda = { tipo: 'tanda', jornadaId: p.jornadaId, claveReintento: randomUUID(),
    insumos: [{ ...p.insumo, cantidad: '500' }], productos: [{ ...p.preparado, cantidad: '10' }] };
  const ultimaEsProducto = p.insumo.elementoId.localeCompare(p.preparado.elementoId) < 0;
  const saldoUltimaLinea = ultimaEsProducto ? '10' : '500';

  // Fuerza un error de escritura después de guardar la primera línea y su saldo.
  await pool.query('ALTER TABLE lineas_movimiento ADD CONSTRAINT fallo_escritura_a09 ' +
    `CHECK (saldo_resultante <> ${saldoUltimaLinea}) NOT VALID`);
  try {
    await assert.rejects(movimientos.registrar(p.staff, tanda), { code: '23514', constraint: 'fallo_escritura_a09' });
    assert.equal(await p.saldo(p.insumo.elementoId), '1000');
    assert.equal(await p.saldo(p.preparado.elementoId), '0');
    await assert.rejects(movimientos.registrar(p.staff, { ...tanda, soloConfirmada: true }),
      { codigo: 'movimiento_no_confirmado' });
  } finally {
    await pool.query('ALTER TABLE lineas_movimiento DROP CONSTRAINT fallo_escritura_a09');
  }

  const confirmada = await movimientos.registrar(p.staff, tanda);
  assert.equal(confirmada.lineas.length, 2);
  assert.equal(await p.saldo(p.insumo.elementoId), '500');
  assert.equal(await p.saldo(p.preparado.elementoId), '10');
  assert.deepEqual(await movimientos.registrar(p.staff, tanda), confirmada);
});

test('lista saldos exactos por variante con los permisos de la consulta singular', async () => {
  const puesto = await negocio('Puesto de existencias');
  const otro = await negocio('Puesto vecino de existencias');
  await asignarCuenta(puesto.admin, 'admin.existencias');
  await asignarCuenta(puesto.staff, 'staff.existencias');
  const admin = await iniciarSesion('admin.existencias', '192.0.2.30');
  const staff = await iniciarSesion('staff.existencias', '192.0.2.30');
  const unidad = await catalogo.crearUnidad(puesto.admin, { nombre: 'Litro', simbolo: 'L', decimales: 6 });
  const unidadAjena = await catalogo.crearUnidad(otro.admin, { nombre: 'Litro', simbolo: 'L', decimales: 6 });
  const bebida = { categoria: 'bebida', nombre: 'Agua', unidadId: unidad.id };
  const dulce = await catalogo.crearElemento(puesto.admin, { ...bebida, variante: 'Dulce' });
  const natural = await catalogo.crearElemento(puesto.admin, { ...bebida, variante: 'Natural' });
  const pendiente = await catalogo.crearElemento(puesto.admin, { ...bebida, variante: 'Tamarindo' });
  const inactiva = await catalogo.crearElemento(puesto.admin, { ...bebida, variante: 'Limón', activo: false });
  const ajena = await catalogo.crearElemento(otro.admin, { ...bebida, unidadId: unidadAjena.id });
  const jornadaId = await jornadaInicial(puesto.id);
  for (const elementoId of [dulce.id, natural.id]) {
    await inventario.registrarApertura(puesto.staff, {
      elementoId, unidadId: unidad.id, jornadaId, cantidad: '999999999999.999999', claveReintento: randomUUID(),
    });
  }
  const salida = await movimientos.registrar(puesto.staff, {
    tipo: 'salida', motivo: 'venta', jornadaId, claveReintento: randomUUID(),
    lineas: [{ elementoId: dulce.id, unidadId: unidad.id, cantidad: '0.000001' }],
  });

  const listar = (cookie?: string) => app.inject({
    method: 'GET', url: '/api/inventario/existencias', headers: cookie ? { cookie } : {},
  });
  assert.equal((await listar()).statusCode, 401);
  const respuesta = await listar(staff.cookie);
  assert.equal(respuesta.statusCode, 200, respuesta.body);
  assert.deepEqual(respuesta.json().map((fila: { elementoId: string }) => fila.elementoId),
    [dulce.id, natural.id, pendiente.id]);
  const [saldoDulce, saldoNatural, saldoPendiente] = respuesta.json();
  assert.deepEqual(saldoDulce, {
    elementoId: dulce.id,
    existencia: {
      elementoId: dulce.id, unidadId: unidad.id, cantidad: '999999999999.999998',
      actualizadaEn: salida.registradaEn, version: salida.operacionId,
    },
  });
  assert.equal(saldoNatural.existencia.cantidad, '999999999999.999999');
  assert.deepEqual(saldoPendiente, { elementoId: pendiente.id, existencia: null });

  const singular = await app.inject({
    method: 'GET', url: '/api/inventario/elementos/' + dulce.id + '/existencia', headers: { cookie: staff.cookie },
  });
  assert.equal(singular.statusCode, 200, singular.body);
  assert.deepEqual(singular.json(), { existencia: saldoDulce.existencia });
  const respuestaAdmin = await listar(admin.cookie);
  assert.equal(respuestaAdmin.statusCode, 200, respuestaAdmin.body);
  const idsAdmin = respuestaAdmin.json().map((fila: { elementoId: string }) => fila.elementoId);
  assert.deepEqual(idsAdmin, [dulce.id, inactiva.id, natural.id, pendiente.id]);
  assert(!idsAdmin.includes(ajena.id));
});

test('filtra el historial por jornada, elemento y tipo sin perder autores ni líneas inactivas', async () => {
  const puesto = await negocio('Puesto con historial');
  const otro = await negocio('Puesto vecino con historial');
  await asignarCuenta(puesto.admin, 'admin.historial');
  await asignarCuenta(puesto.staff, 'staff.historial');
  await asignarCuenta(otro.staff, 'staff.vecino.historial');
  const admin = await iniciarSesion('admin.historial', '192.0.2.31');
  const staff = await iniciarSesion('staff.historial', '192.0.2.31');
  const vecino = await iniciarSesion('staff.vecino.historial', '192.0.2.31');

  const pieza = await catalogo.crearUnidad(puesto.admin, { nombre: 'Pieza', simbolo: 'pza', decimales: 0 });
  const bebida = { categoria: 'bebida', nombre: 'Agua', unidadId: pieza.id };
  const dulce = await catalogo.crearElemento(puesto.admin, { ...bebida, variante: 'Dulce' });
  const natural = await catalogo.crearElemento(puesto.admin, { ...bebida, variante: 'Natural' });
  const jornadaPasada = await jornadaInicial(puesto.id);
  const iniciadaEn = '2026-10-01T14:00:00.000Z';
  const cerradaEn = '2026-10-01T22:00:00.000Z';
  await pool.query('UPDATE jornadas SET iniciada_en = $2 WHERE id = $1', [jornadaPasada, iniciadaEn]);

  for (const elementoId of [dulce.id, natural.id]) {
    await inventario.registrarApertura(puesto.staff, {
      elementoId, unidadId: pieza.id, jornadaId: jornadaPasada, cantidad: '10', claveReintento: randomUUID(),
    });
  }
  const compra = await movimientos.registrar(puesto.admin, {
    tipo: 'compra', jornadaId: jornadaPasada, claveReintento: randomUUID(),
    lineas: [{ elementoId: dulce.id, unidadId: pieza.id, cantidad: '5' }],
  });
  const merma = await movimientos.registrar(puesto.staff, {
    tipo: 'merma', motivo: 'deterioro', observacion: 'Envases dañados', jornadaId: jornadaPasada,
    claveReintento: randomUUID(),
    lineas: [{ elementoId: dulce.id, unidadId: pieza.id, cantidad: '2' },
      { elementoId: natural.id, unidadId: pieza.id, cantidad: '1' }],
  });
  await pool.query('UPDATE jornadas SET cerrada_en = $2 WHERE id = $1', [jornadaPasada, cerradaEn]);
  const jornadaActual = await abrirJornada(puesto.id);
  const consumo = await movimientos.registrar(puesto.staff, {
    tipo: 'consumo', motivo: 'personal', jornadaId: jornadaActual, claveReintento: randomUUID(),
    lineas: [{ elementoId: dulce.id, unidadId: pieza.id, cantidad: '1' }],
  });
  const jornadaVecina = await jornadaInicial(otro.id);
  const unidadVecina = await catalogo.crearUnidad(otro.admin, { nombre: 'Pieza', simbolo: 'pza', decimales: 0 });
  const bebidaVecina = await catalogo.crearElemento(otro.admin, { ...bebida, unidadId: unidadVecina.id });
  const lineaVecina = { elementoId: bebidaVecina.id, unidadId: unidadVecina.id, cantidad: '1' };
  await inventario.registrarApertura(otro.staff, {
    ...lineaVecina, jornadaId: jornadaVecina, claveReintento: randomUUID(),
  });
  const compraVecina = await movimientos.registrar(otro.staff, {
    tipo: 'compra', jornadaId: jornadaVecina, claveReintento: randomUUID(), lineas: [lineaVecina],
  });
  const jornadaFutura = randomUUID();
  await pool.query("INSERT INTO jornadas (id, negocio_id, iniciada_en) VALUES ($1, $2, now() + interval '1 day')",
    [jornadaFutura, puesto.id]);
  await catalogo.modificarElemento(puesto.admin, dulce.id, { ...dulce, activo: false });

  await pool.query('UPDATE usuarios SET activo = false WHERE id = $1', [puesto.admin]);
  const baseMovimientos = '/api/inventario/movimientos';
  const baseJornadas = '/api/inventario/jornadas';
  const get = (url: string, cookie?: string) =>
    app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
  const historial = async (filtros: Record<string, string> = {}, cookie = staff.cookie) => {
    const consulta = new URLSearchParams(filtros);
    const respuesta = await get(baseMovimientos + (consulta.size ? '?' + consulta : ''), cookie);
    assert.equal(respuesta.statusCode, 200, respuesta.body);
    return respuesta.json<RespuestaHistorialMovimientos>();
  };
  assert.equal((await get(baseMovimientos)).statusCode, 401);
  assert.equal((await get(baseJornadas + '/historial')).statusCode, 401);

  const completo = await historial();
  assert.deepEqual(completo.movimientos.map(({ operacionId }) => operacionId),
    [consumo.operacionId, merma.operacionId, compra.operacionId]);
  assert.equal(completo.movimientos.at(-1)?.autorNombre, 'Encargado');
  assert.deepEqual((await historial({ jornadaId: jornadaPasada })).movimientos.map(({ operacionId }) => operacionId),
    [merma.operacionId, compra.operacionId]);
  assert.deepEqual((await historial({ elementoId: natural.id })).movimientos.map(({ operacionId }) => operacionId),
    [merma.operacionId]);

  const filtrado = await historial({ jornadaId: jornadaPasada, elementoId: dulce.id, tipo: 'merma' });
  assert.deepEqual(filtrado, {
    movimientos: [{
      ...merma,
      autorNombre: 'Personal',
      lineas: merma.lineas.map((linea) => ({
        ...linea, nombre: 'Agua', simbolo: 'pza', variante: linea.elementoId === dulce.id ? 'Dulce' : 'Natural',
      })),
    }],
    siguienteCursor: null,
  });
  const detalle = await get(baseMovimientos + '/' + merma.operacionId, staff.cookie);
  assert.equal(detalle.statusCode, 200, detalle.body);
  assert.deepEqual(detalle.json(), merma);

  const jornadas = await get(baseJornadas + '/historial', staff.cookie);
  assert.equal(jornadas.statusCode, 200, jornadas.body);
  const [abierta, cerrada] = jornadas.json<JornadaHistorial[]>();
  assert.deepEqual(jornadas.json<JornadaHistorial[]>().map(({ id }) => id), [jornadaActual, jornadaPasada]);
  assert.equal(abierta?.cerradaEn, null);
  assert.deepEqual(cerrada, { id: jornadaPasada, iniciadaEn, cerradaEn });
  assert.deepEqual((await get(baseJornadas, staff.cookie)).json(),
    [{ id: jornadaActual, iniciadaEn: abierta?.iniciadaEn }]);
  assert.deepEqual((await get(baseJornadas + '/historial', vecino.cookie)).json().map(({ id }: { id: string }) => id),
    [jornadaVecina]);

  const vacio = { movimientos: [], siguienteCursor: null };
  assert.deepEqual((await historial({}, vecino.cookie)).movimientos.map(({ operacionId }) => operacionId),
    [compraVecina.operacionId]);
  assert.deepEqual(await historial({ jornadaId: jornadaVecina }), vacio);
  assert.deepEqual(await historial({ elementoId: dulce.id }, vecino.cookie), vacio);
  assert.deepEqual(await historial({ cursor: merma.operacionId }, vecino.cookie), vacio);
  assert.equal((await get(baseMovimientos + '/' + merma.operacionId, vecino.cookie)).statusCode, 404);

  for (const filtro of ['jornadaId=incorrecto', 'elementoId=incorrecto', 'tipo=apertura', 'cursor=incorrecto',
    'tipo=merma&tipo=compra']) {
    assert.equal((await get(baseMovimientos + '?' + filtro, staff.cookie)).statusCode, 400);
  }
  // Conserva la lectura para admin y aplica la revocación en las dos rutas.
  assert.equal((await get(baseMovimientos, admin.cookie)).statusCode, 401);
  assert.equal((await get(baseJornadas + '/historial', admin.cookie)).statusCode, 401);
  await pool.query('UPDATE usuarios SET activo = true WHERE id = $1', [puesto.admin]);
  const adminVigente = await iniciarSesion('admin.historial', '192.0.2.31');
  assert.deepEqual(await historial({}, adminVigente.cookie), completo);
  assert.deepEqual((await get(baseJornadas + '/historial', adminVigente.cookie)).json(), jornadas.json());
});

test('pagina cronológicamente sin omitir empates ni perder la precisión del cursor', async () => {
  const puesto = await negocio('Puesto con historial paginado');
  await asignarCuenta(puesto.staff, 'staff.paginas');
  const { cookie } = await iniciarSesion('staff.paginas', '192.0.2.32');
  const jornadaId = await jornadaInicial(puesto.id);
  const pieza = await catalogo.crearUnidad(puesto.admin, { nombre: 'Pieza', simbolo: 'pza', decimales: 0 });
  const { id: elementoId } = await catalogo.crearElemento(puesto.admin, {
    categoria: 'empaque', nombre: 'Vaso', unidadId: pieza.id,
  });
  await inventario.registrarApertura(puesto.staff, {
    elementoId, unidadId: pieza.id, jornadaId, cantidad: '0', claveReintento: randomUUID(),
  });
  const registrarCompra = () => movimientos.registrar(puesto.staff, {
    tipo: 'compra', jornadaId, claveReintento: randomUUID(),
    lineas: [{ elementoId, unidadId: pieza.id, cantidad: '1' }],
  });
  const confirmados: { operacionId: string; fraccion: string }[] = [];
  for (let indice = 0; indice < 52; indice++) {
    const { operacionId } = await registrarCompra();
    const fraccion = indice < 48 ? '000900' : indice < 51 ? '000600' : '000300';
    confirmados.push({ operacionId, fraccion });
    await pool.query('UPDATE operaciones_inventario SET registrada_en = $2 WHERE id = $1',
      [operacionId, '2026-11-01T20:00:00.' + fraccion + 'Z']);
  }
  const ids = confirmados.sort((a, b) =>
    b.fraccion.localeCompare(a.fraccion) || b.operacionId.localeCompare(a.operacionId))
    .map(({ operacionId }) => operacionId);
  const listar = async (cursor?: string) => {
    const query = new URLSearchParams({ tipo: 'compra', jornadaId, elementoId });
    if (cursor) query.set('cursor', cursor);
    const respuesta = await app.inject({ method: 'GET', url: '/api/inventario/movimientos?' + query, headers: { cookie } });
    assert.equal(respuesta.statusCode, 200, respuesta.body);
    return respuesta.json<RespuestaHistorialMovimientos>();
  };
  const primera = await listar();
  assert.deepEqual(primera.movimientos.map(({ operacionId }) => operacionId), ids.slice(0, 50));
  assert(primera.siguienteCursor);
  await registrarCompra();
  const segunda = await listar(primera.siguienteCursor);
  assert.deepEqual(segunda.movimientos.map(({ operacionId }) => operacionId), ids.slice(50));
  assert.equal(segunda.siguienteCursor, null);
});
