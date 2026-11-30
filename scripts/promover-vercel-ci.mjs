import { setTimeout as esperar } from 'node:timers/promises';

const [esperado] = process.argv.slice(2);
const { VERCEL_APP_URL, VERCEL_ORG_ID, VERCEL_PROJECT_ID, VERCEL_TOKEN } = process.env;
if (!/^dpl_[A-Za-z0-9]+$/.test(esperado ?? '') || !VERCEL_APP_URL || !VERCEL_ORG_ID ||
    !VERCEL_PROJECT_ID || !VERCEL_TOKEN) {
  throw new Error('Faltan datos para promover el despliegue de Vercel.');
}

function vercel(ruta, metodo = 'GET') {
  const url = new URL(ruta, 'https://api.vercel.com');
  url.searchParams.set('teamId', VERCEL_ORG_ID);
  return fetch(url, {
    method: metodo,
    headers: { Authorization: 'Bearer ' + VERCEL_TOKEN },
    signal: AbortSignal.timeout(10_000),
  });
}

async function consultar(despliegue) {
  const respuesta = await vercel('/v13/deployments/' + encodeURIComponent(despliegue));
  if (!respuesta.ok) throw new Error('No se pudo consultar el despliegue (HTTP ' + respuesta.status + ').');
  const datos = await respuesta.json();
  if (datos.projectId !== VERCEL_PROJECT_ID) throw new Error('El despliegue pertenece a otro proyecto de Vercel.');
  return datos;
}

const candidato = await consultar(esperado);
if (candidato.target !== 'production' || candidato.readyState !== 'READY') {
  throw new Error('El despliegue no está listo para recibir tráfico de producción.');
}

const ruta = '/v10/projects/' + encodeURIComponent(VERCEL_PROJECT_ID) + '/promote/' + esperado;
const promocion = await vercel(ruta, 'POST');
if (!promocion.ok && promocion.status !== 409) {
  throw new Error('Vercel rechazó la promoción del despliegue (HTTP ' + promocion.status + ').');
}

const nombre = new URL(VERCEL_APP_URL).hostname;
for (let intento = 0; intento < 8; intento += 1) {
  const { id, readyState } = await consultar(nombre);
  if (id === esperado && readyState === 'READY') {
    console.log('El alias de Vercel sirve el despliegue ' + esperado + '.');
    process.exit(0);
  }
  await esperar(2_500);
}
throw new Error('El alias de Vercel no apunta al despliegue esperado.');
