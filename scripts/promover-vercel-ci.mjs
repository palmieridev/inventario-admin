import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { setTimeout as esperar } from 'node:timers/promises';

const { VERCEL_APP_URL, VERCEL_ORG_ID, VERCEL_PROJECT_ID, VERCEL_TOKEN } = process.env;
const { GITHUB_SHA, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_OUTPUT } = process.env;
if (!VERCEL_APP_URL || !VERCEL_ORG_ID || !VERCEL_PROJECT_ID || !VERCEL_TOKEN ||
    !GITHUB_SHA || !GITHUB_RUN_ID || !GITHUB_RUN_ATTEMPT || !GITHUB_OUTPUT) {
  throw new Error('Faltan datos para promover el despliegue de Vercel.');
}

function vercel(ruta, metodo = 'GET', parametros = {}) {
  const url = new URL(ruta, 'https://api.vercel.com');
  url.searchParams.set('teamId', VERCEL_ORG_ID);
  for (const [nombre, valor] of Object.entries(parametros)) url.searchParams.set(nombre, valor);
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

async function esperarCandidato() {
  const ejecucion = `${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}`;
  const limite = Date.now() + 120_000;
  while (Date.now() < limite) {
    const respuesta = await vercel('/v6/deployments', 'GET', {
      projectId: VERCEL_PROJECT_ID,
      target: 'production',
      limit: '2',
      'meta-inventarioCommit': GITHUB_SHA,
      'meta-inventarioEjecucion': ejecucion,
    });
    if (!respuesta.ok) throw new Error(`No se pudo buscar el candidato (HTTP ${respuesta.status}).`);
    const { deployments } = await respuesta.json();
    if (deployments.length > 1) throw new Error('Vercel devolvió más de un candidato para esta ejecución.');

    const [resultado] = deployments;
    if (resultado) {
      const candidato = await consultar(resultado.uid);
      if (candidato.target !== 'production' || candidato.autoAssignCustomDomains !== false ||
          candidato.meta?.inventarioCommit !== GITHUB_SHA || candidato.meta?.inventarioEjecucion !== ejecucion) {
        throw new Error('El candidato no coincide con el despliegue de esta ejecución.');
      }
      if (candidato.readyState === 'READY') return candidato;
      if (['ERROR', 'CANCELED'].includes(candidato.readyState)) {
        throw new Error(`El candidato ${candidato.id} terminó en estado ${candidato.readyState}.`);
      }
    }
    await esperar(3_000);
  }
  throw new Error('Vercel no dejó listo el candidato de esta ejecución en dos minutos.');
}

async function verificarCandidato(candidato) {
  const proyecto = await vercel('/v9/projects/' + encodeURIComponent(VERCEL_PROJECT_ID));
  if (!proyecto.ok) throw new Error(`No se pudo consultar el proyecto (HTTP ${proyecto.status}).`);
  const { protectionBypass } = await proyecto.json();
  const automatizacion = Object.entries(protectionBypass ?? {}).find(([, permiso]) =>
    permiso.scope === 'automation-bypass' && permiso.isEnvVar);
  if (!automatizacion) throw new Error('Falta el permiso de automatización para verificar el candidato protegido.');

  if (!/^[a-z0-9-]+\.vercel\.app$/.test(candidato.url)) {
    throw new Error('Vercel devolvió un dominio inesperado para el candidato.');
  }
  const opciones = { headers: { 'x-vercel-protection-bypass': automatizacion[0] }, redirect: 'error' };
  const solicitar = ruta => fetch(`https://${candidato.url}${ruta}`, {
    ...opciones,
    signal: AbortSignal.timeout(15_000),
  });
  let estado = await solicitar('/ready');
  for (let intento = 0; estado.status === 503 && intento < 4; intento += 1) {
    await estado.body?.cancel();
    await esperar(2_000);
    estado = await solicitar('/ready');
  }
  if (!estado.ok || (await estado.json()).database !== 'connected') {
    throw new Error(`El candidato no confirmó acceso a la base (HTTP ${estado.status}).`);
  }
  const inicio = await solicitar('/');
  await inicio.body?.cancel();
  if (!inicio.ok) throw new Error(`La UI del candidato respondió HTTP ${inicio.status}.`);
  const sesion = await solicitar('/api/sesion');
  if (sesion.status !== 401 || (await sesion.json()).codigo !== 'sesion_requerida') {
    throw new Error(`El candidato no exigió una sesión válida (HTTP ${sesion.status}).`);
  }
}

const candidato = await esperarCandidato();
console.log(`Vercel dejó listo el candidato ${candidato.id} para ${GITHUB_SHA}.`);
await verificarCandidato(candidato);
console.log('El candidato pasó las comprobaciones de la UI, la base y la sesión.');

const main = execFileSync('git', ['ls-remote', '--exit-code', 'origin', 'refs/heads/main'], { encoding: 'utf8' });
if (main.split('\t', 1)[0] !== GITHUB_SHA) {
  console.log('Hay un commit de main más reciente. Se conserva el alias actual.');
  process.exit(0);
}

const ruta = '/v10/projects/' + encodeURIComponent(VERCEL_PROJECT_ID) + '/promote/' + candidato.id;
const promocion = await vercel(ruta, 'POST');
if (!promocion.ok && promocion.status !== 409) {
  throw new Error('Vercel rechazó la promoción del despliegue (HTTP ' + promocion.status + ').');
}

const nombre = new URL(VERCEL_APP_URL).hostname;
for (let intento = 0; intento < 8; intento += 1) {
  const { id, readyState } = await consultar(nombre);
  if (id === candidato.id && readyState === 'READY') {
    console.log('El alias de Vercel sirve el despliegue ' + candidato.id + '.');
    appendFileSync(GITHUB_OUTPUT, 'publicado=true\n');
    process.exit(0);
  }
  await esperar(2_500);
}
throw new Error('El alias de Vercel no apunta al despliegue esperado.');
