import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const raiz = fileURLToPath(new URL('../', import.meta.url));
const compilacion = spawnSync('pnpm', ['build'], { cwd: raiz, stdio: 'inherit' });
if (compilacion.error) throw compilacion.error;
if (compilacion.status !== 0) process.exit(compilacion.status ?? 1);

const salida = join(raiz, '.vercel', 'output');
const funcion = join(salida, 'functions', 'servidor.func');
rmSync(salida, { force: true, recursive: true });
mkdirSync(funcion, { recursive: true });
cpSync(join(raiz, 'apps', 'frontend', 'dist'), join(salida, 'static'), { recursive: true });

await build({
  absWorkingDir: raiz,
  entryPoints: ['apps/backend/src/vercel.ts'],
  outfile: join(funcion, 'index.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  external: ['pg-native'],
});

function escribirJson(ruta, contenido) {
  writeFileSync(ruta, JSON.stringify(contenido, null, 2) + '\n');
}

escribirJson(join(funcion, '.vc-config.json'), {
  runtime: 'nodejs24.x',
  handler: 'index.cjs',
  launcherType: 'Nodejs',
  supportsResponseStreaming: true,
});
escribirJson(join(salida, 'config.json'), {
  version: 3,
  routes: [
    { src: '^/(?:api(?:/.*)?|health|ready)$', dest: '/servidor' },
    { src: '^/$', dest: '/index.html' },
    { handle: 'filesystem' },
    { src: '^/(.+)/$', dest: '/$1/index.html', check: true },
    { src: '^/([^.]*)$', dest: '/$1/index.html', check: true },
  ],
});
