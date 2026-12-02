// gh falso para los tests de pr.mjs y entorno.mjs: registra cada llamada y responde con salidas enlatadas.
// Nunca sale a la red. Lo lanza un gh.cmd (Windows) o un gh de sh (posix) que el test pone primero en el PATH.
//
// GH_FALSO_ESCENARIO: archivo JSON {"<clave>": {"stdout"?, "archivo"?, "stderr"?, "codigo"?}}. "archivo" es un
//   fixture de esta carpeta que se imprime tal cual en stdout.
// GH_FALSO_LOG: archivo JSONL donde se agrega, por llamada, {args, cwd, graphql?, cuerpo?}.
//
// Claves, de la más específica a la más general: los posicionales completos ("pr view 42"), los dos primeros
// ("pr view", "pr create", "pr list", "pr checks", "auth status"), "--version", y para `api graphql` la
// operación del documento de --input: graphql:hilos (o graphql:hilos:<cursor>), graphql:hilo,
// graphql:responder y graphql:resolver.

import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const AQUI = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);

function opcion(nombre) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === `--${nombre}`) return args[i + 1] ?? null;
    if (args[i].startsWith(`--${nombre}=`)) return args[i].slice(nombre.length + 3);
  }
  return null;
}

const registro = { args, cwd: process.cwd() };
const posicionales = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('-')) {
    // --opcion valor (sin =) consume el siguiente; --draft y --version no llevan valor.
    if (!args[i].includes('=') && !['--draft', '--version'].includes(args[i]) && args[i + 1] && !args[i + 1].startsWith('-')) i++;
    continue;
  }
  posicionales.push(args[i]);
}

const claves = [];
if (args[0] === '--version') claves.push('--version');
else if (posicionales[0] === 'api' && posicionales[1] === 'graphql') {
  const input = opcion('input');
  const doc = input ? JSON.parse(readFileSync(input, 'utf8')) : {};
  registro.graphql = doc;
  const q = String(doc.query ?? '');
  if (/reviewThreads/.test(q)) {
    if (doc.variables?.cursor) claves.push(`graphql:hilos:${doc.variables.cursor}`);
    claves.push('graphql:hilos');
  } else if (/addPullRequestReviewThreadReply/.test(q)) claves.push('graphql:responder');
  else if (/resolveReviewThread/.test(q)) claves.push('graphql:resolver');
  else if (/node\(id/.test(q)) claves.push('graphql:hilo');
} else {
  claves.push(posicionales.join(' '), posicionales.slice(0, 2).join(' '));
}

const cuerpo = opcion('body-file');
if (cuerpo) registro.cuerpo = readFileSync(cuerpo, 'utf8');
if (process.env.GH_FALSO_LOG) appendFileSync(process.env.GH_FALSO_LOG, `${JSON.stringify(registro)}\n`);

const escenario = process.env.GH_FALSO_ESCENARIO ? JSON.parse(readFileSync(process.env.GH_FALSO_ESCENARIO, 'utf8')) : {};
const clave = claves.find((c) => escenario[c]);
if (!clave) {
  process.stderr.write(`gh falso: sin respuesta para ${JSON.stringify(claves)}\n`);
  process.exit(99);
}
const r = escenario[clave];
if (r.archivo) process.stdout.write(readFileSync(join(AQUI, r.archivo), 'utf8'));
if (r.stdout) process.stdout.write(r.stdout);
if (r.stderr) process.stderr.write(r.stderr);
process.exit(r.codigo ?? 0);
