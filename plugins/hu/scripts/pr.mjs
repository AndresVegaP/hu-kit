#!/usr/bin/env node
// PR de GitHub para el kit HU (/hu:entregar y /hu:pr), con el CLI gh como proceso hijo y sin dependencias.
//
//   node <plugin>/scripts/pr.mjs crear --hu <id> --titulo "<t>" --archivo <md> [--base <ref>] [--draft] [--dry-run]
//        → {numero, url, rama, base, borrador, creado}. Quita del cuerpo los comentarios <!-- --> (las notas
//          de la plantilla), valida el título y el cuerpo con lib/publicable.mjs y agrega AB#<id> al cuerpo
//          si falta: lo que se valida es lo que se publica. La rama actual es el head: se niega en main, master, develop,
//          release/* y en las bases de equipo.json, y si la rama es de otra HU. La base es pr.base de
//          equipo.json (develop) o ramas.dummy.base (main) en una rama dummy/*; --base manda. La rama tiene
//          que estar empujada, sin commits pendientes. Si ya hay un PR abierto de la rama, no crea otro: lo
//          devuelve con creado: false, un aviso, y base y borrador del PR que existe (borrador sale de su
//          isDraft en GitHub, no de --draft). En --dry-run y al crear, borrador es lo pedido con --draft.
//   node <plugin>/scripts/pr.mjs estado [--pr <n>]
//        → {numero, url, titulo, estado, borrador, rama, base, revision, checks [{nombre, estado, url}],
//          resumenChecks, hilosSinResolver}. estado: abierto|cerrado|fusionado. Cada check:
//          pasa|falla|pendiente|omitido|cancelado.
//   node <plugin>/scripts/pr.mjs hilos [--pr <n>] [--sin-resolver]
//        → [{id, archivo, linea, autor, comentarios [{autor, texto}], resuelto, desactualizado}] (GraphQL).
//   node <plugin>/scripts/pr.mjs responder --hilo <id> --archivo <md> [--resolver] [--pr <n>] [--dry-run]
//        → {hilo, pr, comentarioId, url, resuelto}. Quita los comentarios <!-- -->, valida el texto con
//          lib/publicable.mjs y comprueba que el hilo es del PR antes de responder; con --resolver, además lo
//          marca resuelto. Si el último comentario del hilo ya es tuyo y con el mismo texto (un reintento), no
//          publica otro: lo devuelve con yaRespondido: true. Si la respuesta salió y resolver falla, el error
//          trae comentarioId, url, respondido: true y resuelto: false: la respuesta no se repite.
//   En todos: [--root <dir>] (el repo; por defecto la carpeta actual) y [--config <archivo>] (o
//   HU_EQUIPO_CONFIG; por defecto <plugin>/config/equipo.json). Sin --pr, el PR de la rama actual.
//   Opciones: --clave valor o --clave=valor; las banderas (--dry-run, --draft, --resolver, --sin-resolver)
//   van solas. Una opción desconocida o de otro comando (--dryrun), una bandera con valor (--dry-run=true),
//   una opción sin valor o repetida y cualquier argumento suelto dan exit 1 (uso) sin llamar a gh.
//
// Las únicas escrituras son `crear` y `responder`, siempre después del filtro de publicación. Con --dry-run
// imprimen lo que mandarían y no llaman a gh. Los hooks niegan gh pr create|comment|… y gh api con escritura
// hechos a mano: este script es el único camino a GitHub. Ningún texto viaja como argumento salvo el título
// (una línea): el cuerpo va en --body-file y las consultas GraphQL en --input, en archivos temporales que se
// borran al terminar.
//
// Salida: JSON compacto en stdout. Exit 0 ok · 1 uso, o el PR o el hilo no existe · 2 configuración, gh sin
// instalar o sin sesión, permisos, red o error del servicio · 3 texto no publicable. Los errores son
// {"error": "...", "causa": "uso|no-existe|configuracion|entorno|autenticacion|permiso|red|servicio|publicable|interno"}.

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ErrorKit, emitir, emitirError, parseArgs, esPrincipal, leerEquipo, dato, ejecutar, primeraLinea, redactar,
} from './entorno.mjs';

const TIMEOUT_GH_MS = 90_000;
const TIMEOUT_GIT_MS = 20_000;
const MAX_TITULO = 256;
const MAX_PAGINAS = 20;

// gh sin preguntas, sin avisos de actualización y sin colores: la salida se lee como datos.
const ENV_GH = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1', NO_COLOR: '1', CLICOLOR: '0' };

const POR_DEFECTO = {
  prBase: 'develop',
  feature: { prefijo: 'feature/', base: 'develop' },
  dummy: { prefijo: 'dummy/', base: 'main' },
};

// Ramas en las que nunca se abre un PR desde ellas (las mismas que protege la guardia de push).
const RAMA_PROTEGIDA = /^(?:main|master|develop|release(?:\/.*)?)$/i;

const CAMPOS_PR = 'number,url,state,isDraft,title,headRefName,baseRefName,reviewDecision';
// Lo que crear necesita del PR abierto de la rama, si ya existe: isDraft da el borrador real.
const CAMPOS_PR_ABIERTO = 'number,url,baseRefName,isDraft';

const ESTADO_PR = { OPEN: 'abierto', CLOSED: 'cerrado', MERGED: 'fusionado' };
const REVISION = { APPROVED: 'aprobado', CHANGES_REQUESTED: 'cambios-pedidos', REVIEW_REQUIRED: 'revision-pendiente' };
const BUCKET = { pass: 'pasa', fail: 'falla', pending: 'pendiente', skipping: 'omitido', cancel: 'cancelado' };
const ESTADO_CHECK = {
  SUCCESS: 'pasa',
  FAILURE: 'falla', ERROR: 'falla', TIMED_OUT: 'falla', ACTION_REQUIRED: 'falla', STARTUP_FAILURE: 'falla',
  PENDING: 'pendiente', QUEUED: 'pendiente', IN_PROGRESS: 'pendiente', WAITING: 'pendiente', REQUESTED: 'pendiente', EXPECTED: 'pendiente',
  SKIPPED: 'omitido', NEUTRAL: 'omitido', STALE: 'omitido',
  CANCELLED: 'cancelado',
};

const USO = 'Comandos: crear --hu <id> --titulo "<t>" --archivo <md> [--base <ref>] [--draft] [--dry-run] | estado [--pr <n>] | hilos [--pr <n>] [--sin-resolver] | responder --hilo <id> --archivo <md> [--resolver] [--pr <n>] [--dry-run]. En todos: [--root <dir>] [--config <archivo>].';

// ───────────────────────────── GraphQL ─────────────────────────────

const Q_HILOS = `query($owner: String!, $repo: String!, $numero: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $numero) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line originalLine
          comments(first: 100) { nodes { author { login } body } }
        }
      }
    }
  }
}`;

// El hilo, su PR y su último comentario: si es tuyo y con el mismo texto, la respuesta ya está publicada
// (un reintento después de una falla) y no se publica otra.
const Q_HILO = `query($hilo: ID!) {
  node(id: $hilo) {
    __typename
    ... on PullRequestReviewThread {
      id isResolved pullRequest { number }
      comments(last: 1) { nodes { id url body viewerDidAuthor } }
    }
  }
}`;

const M_RESPONDER = `mutation($hilo: ID!, $cuerpo: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $hilo, body: $cuerpo }) {
    comment { id url }
  }
}`;

const M_RESOLVER = `mutation($hilo: ID!) {
  resolveReviewThread(input: { threadId: $hilo }) { thread { id isResolved } }
}`;

// ───────────────────────────── utilidades ─────────────────────────────

const escaparRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function parsearJson(texto) {
  try { return JSON.parse(String(texto ?? '').trim()); } catch { return null; }
}

function leerArchivo(ruta, opcion) {
  if (typeof ruta !== 'string' || !ruta.trim()) throw new ErrorKit('uso', `Falta ${opcion} <archivo.md>.`);
  let texto;
  try { texto = readFileSync(resolve(ruta), 'utf8'); } catch {
    throw new ErrorKit('uso', `No existe el archivo de ${opcion}: ${ruta}.`);
  }
  return texto.replace(/^﻿/, '').replace(/\r\n/g, '\n');
}

function exigirId(v, opcion = '--hu') {
  if (typeof v !== 'string' || !/^\d+$/.test(v)) throw new ErrorKit('uso', `${opcion} debe ser el id numérico de la HU.`);
  return v;
}

function exigirNumeroPr(v) {
  if (v === undefined) return null;
  if (typeof v !== 'string' || !/^\d+$/.test(v)) throw new ErrorKit('uso', '--pr debe ser el número del PR.');
  return v;
}

function exigirTitulo(v) {
  if (typeof v !== 'string' || !v.trim()) throw new ErrorKit('uso', 'Falta --titulo "<título del PR>".');
  if (/[\r\n\t\0]/.test(v)) throw new ErrorKit('uso', 'El título del PR va en una sola línea.');
  const t = v.trim();
  if (t.length > MAX_TITULO) throw new ErrorKit('uso', `El título del PR tiene ${t.length} caracteres: el máximo es ${MAX_TITULO}.`);
  return t;
}

// El cuerpo lleva AB#<id> para que ADO vincule el PR con la HU. Si ya lo tiene, no se repite.
export function conAB(cuerpo, id) {
  const texto = String(cuerpo ?? '').replace(/\s+$/, '');
  if (new RegExp(`(?<![\\w#])AB#${id}(?!\\d)`, 'i').test(texto)) return `${texto}\n`;
  return texto ? `${texto}\n\nAB#${id}\n` : `AB#${id}\n`;
}

// https://github.com/<owner>/<repo>/pull/<n> (también GitHub Enterprise) → partes.
export function partesDeUrl(url) {
  const m = String(url ?? '').match(/^https?:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/i);
  if (!m) return null;
  return { host: m[1], owner: decodeURIComponent(m[2]), repo: decodeURIComponent(m[3]), numero: Number(m[4]) };
}

export function estadoDeCheck(c) {
  const bucket = String(c?.bucket ?? '').toLowerCase();
  if (BUCKET[bucket]) return BUCKET[bucket];
  return ESTADO_CHECK[String(c?.state ?? '').toUpperCase()] ?? 'pendiente';
}

export function resumirChecks(checks) {
  const r = { total: checks.length, pasan: 0, fallan: 0, pendientes: 0, omitidos: 0, cancelados: 0 };
  const clave = { pasa: 'pasan', falla: 'fallan', pendiente: 'pendientes', omitido: 'omitidos', cancelado: 'cancelados' };
  for (const c of checks) r[clave[c.estado]]++;
  return r;
}

export function hiloDe(nodo) {
  const comentarios = (nodo?.comments?.nodes ?? []).map((c) => ({ autor: c?.author?.login ?? null, texto: c?.body ?? '' }));
  return {
    id: nodo?.id ?? null,
    archivo: nodo?.path ?? null,
    linea: nodo?.line ?? nodo?.originalLine ?? null,
    autor: comentarios[0]?.autor ?? null,
    comentarios,
    resuelto: nodo?.isResolved === true,
    desactualizado: nodo?.isOutdated === true,
  };
}

// ───────────────────────────── configuración ─────────────────────────────

function contexto(flags) {
  const { ruta, datos } = leerEquipo(flags);
  const root = typeof flags.root === 'string' ? resolve(flags.root) : process.cwd();
  return {
    root,
    config: ruta,
    datos,
    prBase: dato(datos, 'pr.base', POR_DEFECTO.prBase),
    feature: { prefijo: dato(datos, 'ramas.feature.prefijo', POR_DEFECTO.feature.prefijo), base: dato(datos, 'ramas.feature.base', POR_DEFECTO.feature.base) },
    dummy: { prefijo: dato(datos, 'ramas.dummy.prefijo', POR_DEFECTO.dummy.prefijo), base: dato(datos, 'ramas.dummy.base', POR_DEFECTO.dummy.base) },
  };
}

export function baseSegunRama(ctx, rama) {
  return rama.toLowerCase().startsWith(ctx.dummy.prefijo.toLowerCase()) ? ctx.dummy.base : ctx.prBase;
}

export function esRamaProtegida(ctx, rama) {
  const bases = [ctx.prBase, ctx.feature.base, ctx.dummy.base].map((b) => b.toLowerCase());
  return RAMA_PROTEGIDA.test(rama) || bases.includes(rama.toLowerCase());
}

// Id de la HU que dice la rama (feature/<id>_… o dummy/<id>_…), o null.
export function huDeRama(ctx, rama) {
  const prefijos = [ctx.feature.prefijo, ctx.dummy.prefijo].map(escaparRegex).join('|');
  return rama.match(new RegExp(`^(?:${prefijos})(\\d+)_`, 'i'))?.[1] ?? null;
}

// ───────────────────────────── publicación ─────────────────────────────

async function cargarPublicable() {
  let modulo;
  try { modulo = await import(new URL('./lib/publicable.mjs', import.meta.url)); } catch (e) {
    throw new ErrorKit('configuracion', `No pude cargar el filtro de publicación (lib/publicable.mjs): ${e.message}. Sin ese filtro el kit no publica nada.`);
  }
  if (typeof modulo.revisarPublicable !== 'function' || typeof modulo.quitarComentariosHtml !== 'function') {
    throw new ErrorKit('configuracion', 'lib/publicable.mjs no exporta revisarPublicable y quitarComentariosHtml: sin el filtro el kit no publica nada.');
  }
  return {
    revisar: modulo.revisarPublicable,
    describir: typeof modulo.describirProblemas === 'function' ? modulo.describirProblemas : null,
    quitarComentarios: modulo.quitarComentariosHtml,
  };
}

// El markdown de --archivo sin los comentarios <!-- --> (las notas de la plantilla para el agente), como en
// ado.mjs: lo que se valida es lo que se publica, y una nota olvidada no llega a GitHub.
async function sinComentarios(markdown) {
  const { quitarComentarios } = await cargarPublicable();
  return quitarComentarios(markdown);
}

// Revisa cada texto con lib/publicable.mjs. Si alguno no se puede publicar, lanza el error con causa
// "publicable" (exit 3) y la lista de problemas (campo, regla, fragmento, linea).
export async function validarPublicable(datosEquipo, textos) {
  const { revisar, describir } = await cargarPublicable();
  const frases = dato(datosEquipo, 'publicacion.frasesProhibidas', null);
  const opciones = Array.isArray(frases) ? { frasesProhibidas: frases } : {};
  const problemas = [];
  for (const { campo, texto } of textos) {
    const r = await revisar(texto, opciones);
    if (!r || typeof r.ok !== 'boolean') throw new ErrorKit('interno', 'lib/publicable.mjs no devolvió {ok, problemas}.');
    if (r.ok) continue;
    const lista = Array.isArray(r.problemas) && r.problemas.length ? r.problemas : [{ regla: 'no-publicable', fragmento: '', linea: null }];
    for (const p of lista) problemas.push({ campo, regla: p.regla ?? null, fragmento: redactar(p.fragmento ?? ''), linea: p.linea ?? null });
  }
  if (problemas.length) {
    let detalle = [...new Set(problemas.map((p) => p.regla).filter(Boolean))].join(', ');
    if (describir) { try { detalle = describir(problemas); } catch { /* queda la lista de reglas */ } }
    throw new ErrorKit('publicable', `El texto no se puede publicar: ${detalle}. Lo que va a GitHub o a ADO no cita archivos locales, documentos de trabajo de la HU, el contexto de la IA, marcadores sin llenar ni secretos. Corrige lo que dice "problemas" y vuelve a intentarlo.`, { problemas });
  }
}

// ───────────────────────────── git y gh ─────────────────────────────

function git(ctx, args) {
  const r = spawnSync('git', ['-C', ctx.root, '-c', 'core.quotepath=false', '--no-optional-locks', ...args], {
    encoding: 'utf8', windowsHide: true, timeout: TIMEOUT_GIT_MS, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
  if (r.error?.code === 'ENOENT') throw new ErrorKit('entorno', 'No encuentro git en el PATH.');
  return { ok: !r.error && r.status === 0, out: String(r.stdout ?? '').trim(), err: primeraLinea(r.stderr) };
}

function ramaActual(ctx) {
  const top = git(ctx, ['rev-parse', '--show-toplevel']);
  if (!top.ok) throw new ErrorKit('configuracion', `${ctx.root} no es un repositorio git (${top.err || 'git falló'}).`);
  const r = git(ctx, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!r.ok || !r.out) throw new ErrorKit('uso', 'HEAD está desacoplado: cámbiate a la rama de la HU antes de crear el PR.');
  return r.out;
}

// Upstream de la rama, nombre de la rama en el remoto y commits sin empujar.
function estadoPush(ctx, rama) {
  const u = git(ctx, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (!u.ok || !u.out) return { upstream: null, remota: null, sinEmpujar: null };
  const merge = git(ctx, ['config', '--get', `branch.${rama}.merge`]);
  const remota = merge.ok && merge.out.startsWith('refs/heads/') ? merge.out.slice('refs/heads/'.length) : rama;
  const c = git(ctx, ['rev-list', '--count', '@{upstream}..HEAD']);
  return { upstream: u.out, remota, sinEmpujar: c.ok && /^\d+$/.test(c.out) ? Number(c.out) : null };
}

function gh(ctx, args) {
  const r = ejecutar('gh', args, { cwd: ctx.root, env: { ...process.env, ...ENV_GH }, timeoutMs: TIMEOUT_GH_MS });
  if (!r.encontrado) {
    throw new ErrorKit('entorno', 'No encuentro el CLI de GitHub (gh) en el PATH. Instálalo (en Windows: winget install --id GitHub.cli -e; si no, https://cli.github.com), inicia sesión con gh auth login y repite. /hu:entorno revisa todo lo que hace falta.');
  }
  if (r.timeout) throw new ErrorKit('red', `gh ${args.slice(0, 2).join(' ')} no respondió en ${TIMEOUT_GH_MS / 1000} s: revisa la red o la VPN.`);
  if (r.error) throw new ErrorKit('entorno', `No se pudo ejecutar gh (${r.ruta}): ${r.error}.`);
  return r;
}

// Traduce una falla de gh a un error con causa.
export function errorDeGh(r, que) {
  const texto = `${r.stderr}\n${r.stdout}`;
  const detalle = primeraLinea(r.stderr, r.stdout) || `código ${r.codigo}`;
  if (r.codigo === 4 || /gh auth login|not logged in|authentication required|HTTP 401|Bad credentials|token has expired|requires authentication/i.test(texto)) {
    return new ErrorKit('autenticacion', `gh no tiene una sesión válida para ${que}: el dev corre gh auth login (el agente nunca pide ni muestra el token). Detalle: ${detalle}`);
  }
  if (/unknown flag|unknown command|Unknown JSON field/i.test(texto)) {
    return new ErrorKit('entorno', `La versión de gh no soporta lo que hace falta para ${que}: actualiza gh a la 2.40 o superior. Detalle: ${detalle}`);
  }
  if (/no pull requests? found|could not find pull request|Could not resolve to a (?:PullRequest|node)|no open pull requests/i.test(texto)) {
    return new ErrorKit('no-existe', `No encontré el PR al ${que}: ${detalle}`);
  }
  if (/set-default|multiple remotes|none of the git remotes|could not determine (?:base )?repo|not a git repository|no git remotes/i.test(texto)) {
    return new ErrorKit('configuracion', `gh no sabe a qué repo de GitHub apuntar para ${que}: el repo necesita un remoto de GitHub (y, si hay varios, gh repo set-default). Detalle: ${detalle}`);
  }
  if (/HTTP 403|Resource not accessible|must have (?:push|write|admin) access|permission/i.test(texto)) {
    return new ErrorKit('permiso', `GitHub negó el permiso para ${que}: la cuenta de gh necesita acceso de escritura al repo. Detalle: ${detalle}`);
  }
  if (/could not connect|dial tcp|i\/o timeout|network is unreachable|no such host|ENOTFOUND|connection refused|TLS handshake/i.test(texto)) {
    return new ErrorKit('red', `No se pudo conectar con GitHub para ${que}: revisa la red o la VPN. Detalle: ${detalle}`);
  }
  return new ErrorKit('servicio', `gh falló al ${que}: ${detalle}`);
}

function ghJson(ctx, args, que) {
  const r = gh(ctx, args);
  const j = r.codigo === 0 ? parsearJson(r.stdout) : null;
  if (r.codigo !== 0) throw errorDeGh(r, que);
  if (j === null) throw new ErrorKit('servicio', `gh no devolvió JSON al ${que}: ${primeraLinea(r.stdout, r.stderr)}`);
  return j;
}

// Consulta o mutación GraphQL. El documento y las variables van en un archivo (--input): ningún texto pasa
// por la línea de comandos.
function graphql(ctx, host, query, variables, que) {
  const dir = mkdtempSync(join(tmpdir(), 'hu-pr-'));
  try {
    const archivo = join(dir, 'graphql.json');
    writeFileSync(archivo, JSON.stringify({ query, variables }), 'utf8');
    const r = gh(ctx, ['api', 'graphql', `--input=${archivo}`, ...(host ? [`--hostname=${host}`] : [])]);
    const j = parsearJson(r.stdout);
    if (Array.isArray(j?.errors) && j.errors.length) {
      const mensaje = recortarErrores(j.errors);
      if (j.errors.some((e) => e?.type === 'NOT_FOUND')) throw new ErrorKit('no-existe', `GitHub no encontró lo pedido al ${que}: ${mensaje}`);
      if (j.errors.some((e) => e?.type === 'FORBIDDEN' || /permission|not accessible/i.test(e?.message ?? ''))) {
        throw new ErrorKit('permiso', `GitHub negó el permiso para ${que}: ${mensaje}`);
      }
      throw new ErrorKit('servicio', `GitHub rechazó la consulta al ${que}: ${mensaje}`);
    }
    if (r.codigo !== 0) throw errorDeGh(r, que);
    if (!j?.data) throw new ErrorKit('servicio', `gh api graphql no devolvió datos al ${que}: ${primeraLinea(r.stdout, r.stderr)}`);
    return j.data;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const recortarErrores = (errores) => redactar(errores.map((e) => e?.message ?? JSON.stringify(e)).join('; ')).slice(0, 300);

// Número, url, host, owner y repo del PR pedido (o el de la rama actual).
function prBasico(ctx, numero) {
  const que = numero ? `leer el PR #${numero}` : 'leer el PR de la rama actual';
  const j = ghJson(ctx, ['pr', 'view', ...(numero ? [numero] : []), `--json=${CAMPOS_PR}`], que);
  const partes = partesDeUrl(j?.url);
  if (!partes) throw new ErrorKit('servicio', `gh devolvió un PR sin url reconocible al ${que}.`);
  return { ...j, ...partes };
}

function hilosDe(ctx, pr) {
  const hilos = [];
  let cursor = null;
  for (let pagina = 0; pagina < MAX_PAGINAS; pagina++) {
    const data = graphql(ctx, pr.host, Q_HILOS, { owner: pr.owner, repo: pr.repo, numero: pr.numero, cursor }, `leer los hilos del PR #${pr.numero}`);
    const hilosPr = data?.repository?.pullRequest?.reviewThreads;
    if (!hilosPr) throw new ErrorKit('no-existe', `GitHub no devolvió el PR #${pr.numero} de ${pr.owner}/${pr.repo}.`);
    for (const n of hilosPr.nodes ?? []) hilos.push(hiloDe(n));
    if (!hilosPr.pageInfo?.hasNextPage) return hilos;
    cursor = hilosPr.pageInfo.endCursor;
  }
  return hilos;
}

function checksDe(ctx, numero) {
  const r = gh(ctx, ['pr', 'checks', String(numero), '--json=name,state,bucket,link,workflow']);
  // gh pr checks sale con 1 si hay checks en rojo y con 8 si hay pendientes, aunque imprima el JSON.
  const j = parsearJson(r.stdout);
  if (Array.isArray(j)) {
    return j.map((c) => ({ nombre: c?.name ?? null, estado: estadoDeCheck(c), url: c?.link || null, ...(c?.workflow ? { flujo: c.workflow } : {}) }));
  }
  if (/no checks reported/i.test(`${r.stderr}\n${r.stdout}`)) return [];
  throw errorDeGh(r, `leer los checks del PR #${numero}`);
}

// ───────────────────────────── comandos ─────────────────────────────

async function cmdCrear(flags) {
  const id = exigirId(flags.hu);
  const titulo = exigirTitulo(flags.titulo);
  const ctx = contexto(flags);
  const cuerpo = conAB(await sinComentarios(leerArchivo(flags.archivo, '--archivo')), id);
  await validarPublicable(ctx.datos, [{ campo: 'titulo', texto: titulo }, { campo: 'cuerpo', texto: cuerpo }]);

  const rama = ramaActual(ctx);
  if (esRamaProtegida(ctx, rama)) {
    throw new ErrorKit('uso', `Estás en ${rama}, que es una rama protegida: el PR sale de la rama de la HU (${ctx.feature.prefijo}${id}_<Nombre> o ${ctx.dummy.prefijo}${id}_<Nombre>).`);
  }
  const huRama = huDeRama(ctx, rama);
  if (huRama && huRama !== id) throw new ErrorKit('uso', `La rama ${rama} es de la HU ${huRama}, no de la ${id}: revisa --hu o cámbiate de rama.`);
  const base = typeof flags.base === 'string' ? flags.base.trim() : baseSegunRama(ctx, rama);
  if (flags.base === true || !/^[\w][\w./-]*$/.test(base) || base.includes('..')) throw new ErrorKit('uso', '--base debe ser el nombre de una rama (por ejemplo develop o release/1.2).');
  if (base === rama) throw new ErrorKit('uso', `La base del PR (${base}) es la misma rama actual.`);
  const borrador = flags.draft === true;

  const push = estadoPush(ctx, rama);
  const avisos = [];
  if (!huRama) avisos.push(`La rama ${rama} no sigue la convención ${ctx.feature.prefijo}<id>_<Nombre> o ${ctx.dummy.prefijo}<id>_<Nombre>.`);
  const faltaPush = !push.upstream
    ? `La rama ${rama} no está en el remoto: empújala con git push -u origin ${rama} (la guardia de push lo permite con el gate en verde).`
    : push.sinEmpujar > 0 ? `Hay ${push.sinEmpujar} commit(s) sin empujar a ${push.upstream}: empújalos antes del PR.` : null;

  const comando = ['gh', 'pr', 'create', `--base=${base}`, `--head=${push.remota ?? rama}`, `--title=${titulo}`, '--body-file=<archivo temporal con el cuerpo>', ...(borrador ? ['--draft'] : [])];
  if (flags['dry-run']) {
    if (faltaPush) avisos.push(faltaPush);
    return emitir({ dryRun: true, accion: 'crear PR', hu: Number(id), rama, base, titulo, cuerpo, borrador, comando, avisos });
  }
  if (faltaPush) throw new ErrorKit('uso', faltaPush);

  const head = push.remota ?? rama;
  const abiertos = ghJson(ctx, ['pr', 'list', `--head=${head}`, '--state=open', `--json=${CAMPOS_PR_ABIERTO}`, '--limit=10'], `buscar un PR abierto de ${head}`);
  if (Array.isArray(abiertos) && abiertos.length) {
    const pr = abiertos[0];
    // borrador es el estado real del PR que ya existe, no el --draft pedido ahora.
    const esBorrador = pr.isDraft === true;
    const distintaBase = pr.baseRefName && pr.baseRefName !== base ? ` Su base es ${pr.baseRefName}, no ${base}: si no es la correcta, lo corrige el dev en GitHub.` : '';
    const distintoBorrador = esBorrador === borrador ? ''
      : esBorrador ? ' Es un borrador: cuando esté listo, el dev lo marca listo para revisión en GitHub.'
        : ' Se pidió --draft, pero el PR no es borrador: si debe serlo, lo cambia el dev en GitHub.';
    return emitir({
      numero: Number(pr.number), url: pr.url, rama, base: pr.baseRefName ?? base, borrador: esBorrador, creado: false,
      aviso: `La rama ${head} ya tiene el PR #${pr.number} abierto: no se creó otro.${distintaBase}${distintoBorrador}`,
      ...(avisos.length ? { avisos } : {}),
    });
  }

  const dir = mkdtempSync(join(tmpdir(), 'hu-pr-'));
  try {
    const archivo = join(dir, 'cuerpo.md');
    writeFileSync(archivo, cuerpo, 'utf8');
    const r = gh(ctx, ['pr', 'create', `--base=${base}`, `--head=${head}`, `--title=${titulo}`, `--body-file=${archivo}`, ...(borrador ? ['--draft'] : [])]);
    if (r.codigo !== 0) throw errorDeGh(r, `crear el PR de ${head} hacia ${base}`);
    const url = `${r.stdout}\n${r.stderr}`.match(/https?:\/\/\S+\/pull\/\d+/)?.[0] ?? null;
    const partes = partesDeUrl(url);
    if (!partes) throw new ErrorKit('servicio', `gh pr create no devolvió la url del PR: ${primeraLinea(r.stdout, r.stderr)}`);
    return emitir({ numero: partes.numero, url, rama, base, borrador, creado: true, ...(avisos.length ? { avisos } : {}) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function cmdEstado(flags) {
  const ctx = contexto(flags);
  const pr = prBasico(ctx, exigirNumeroPr(flags.pr));
  const checks = checksDe(ctx, pr.numero);
  const hilos = hilosDe(ctx, pr);
  return emitir({
    numero: pr.numero,
    url: pr.url,
    titulo: pr.title ?? null,
    estado: ESTADO_PR[pr.state] ?? (pr.state ? String(pr.state).toLowerCase() : null),
    borrador: pr.isDraft === true,
    rama: pr.headRefName ?? null,
    base: pr.baseRefName ?? null,
    revision: REVISION[pr.reviewDecision] ?? null,
    checks,
    resumenChecks: resumirChecks(checks),
    hilosSinResolver: hilos.filter((h) => !h.resuelto).length,
  });
}

async function cmdHilos(flags) {
  const ctx = contexto(flags);
  const pr = prBasico(ctx, exigirNumeroPr(flags.pr));
  const hilos = hilosDe(ctx, pr);
  return emitir(flags['sin-resolver'] ? hilos.filter((h) => !h.resuelto) : hilos);
}

async function cmdResponder(flags) {
  const hilo = flags.hilo;
  if (typeof hilo !== 'string' || !/^[A-Za-z0-9_=-]{4,200}$/.test(hilo)) throw new ErrorKit('uso', '--hilo debe ser el id de un hilo de revisión (el campo id de pr.mjs hilos).');
  const numero = exigirNumeroPr(flags.pr);
  const ctx = contexto(flags);
  const crudo = leerArchivo(flags.archivo, '--archivo');
  const texto = (await sinComentarios(crudo)).trim();
  if (!texto) throw new ErrorKit('uso', crudo.trim() ? 'La respuesta solo tiene comentarios <!-- -->: no queda nada que publicar.' : 'La respuesta está vacía.');
  await validarPublicable(ctx.datos, [{ campo: 'respuesta', texto }]);
  const resolver = flags.resolver === true;
  if (flags['dry-run']) {
    return emitir({ dryRun: true, accion: 'responder hilo', hilo, respuesta: texto, resolver, operaciones: ['addPullRequestReviewThreadReply', ...(resolver ? ['resolveReviewThread'] : [])] });
  }

  const pr = prBasico(ctx, numero);
  const nodo = graphql(ctx, pr.host, Q_HILO, { hilo }, `leer el hilo ${hilo}`)?.node;
  if (!nodo || nodo.__typename !== 'PullRequestReviewThread') throw new ErrorKit('no-existe', `El hilo ${hilo} no existe o no es un hilo de revisión.`);
  if (Number(nodo.pullRequest?.number) !== pr.numero) {
    throw new ErrorKit('uso', `El hilo ${hilo} es del PR #${nodo.pullRequest?.number}, no del #${pr.numero}: pasa --pr con el PR correcto.`);
  }
  // Reintento: si el último comentario del hilo es tuyo y dice lo mismo, la respuesta ya está publicada.
  const ultimo = nodo.comments?.nodes?.at?.(-1);
  const yaRespondido = ultimo?.viewerDidAuthor === true && Boolean(ultimo.id) && mismoTexto(ultimo.body, texto);
  let comentario;
  if (yaRespondido) comentario = { id: ultimo.id, url: ultimo.url ?? null };
  else {
    const respuesta = graphql(ctx, pr.host, M_RESPONDER, { hilo, cuerpo: texto }, `responder el hilo ${hilo}`);
    comentario = respuesta?.addPullRequestReviewThreadReply?.comment;
    if (!comentario?.id) throw new ErrorKit('servicio', `GitHub no devolvió el comentario creado en el hilo ${hilo}.`);
  }
  let resuelto = nodo.isResolved === true;
  if (resolver && !resuelto) {
    try {
      const r = graphql(ctx, pr.host, M_RESOLVER, { hilo }, `resolver el hilo ${hilo}`);
      resuelto = r?.resolveReviewThread?.thread?.isResolved === true;
    } catch (e) {
      // La respuesta ya salió: el error lo dice y trae su id y su url, para que nadie la publique otra vez.
      if (e instanceof ErrorKit) {
        e.message += ` Ojo: la respuesta ya se publicó; no la repitas (comentario ${comentario.id}). El hilo lo resuelve el dev en GitHub o, corregida la causa, se repite este mismo comando, que no vuelve a publicar la respuesta.`;
        Object.assign(e.extra, { hilo, pr: pr.numero, comentarioId: comentario.id, url: comentario.url ?? null, respondido: true, resuelto: false });
      }
      throw e;
    }
  }
  return emitir({ hilo, pr: pr.numero, comentarioId: comentario.id, url: comentario.url ?? null, resuelto, ...(yaRespondido ? { yaRespondido: true } : {}) });
}

const mismoTexto = (a, b) => String(a ?? '').replace(/\r\n?/g, '\n').trim() === String(b ?? '').replace(/\r\n?/g, '\n').trim();

// ───────────────────────────── main ─────────────────────────────

const BOOLEANOS = new Set(['draft', 'dry-run', 'resolver', 'sin-resolver']);

// Las opciones de cada comando (además de --root y --config) y su uso. Ninguno lleva argumentos sueltos.
const OPCIONES_DE = {
  crear: { opciones: ['hu', 'titulo', 'archivo', 'base', 'draft', 'dry-run'], uso: 'Uso: pr.mjs crear --hu <id> --titulo "<t>" --archivo <md> [--base <ref>] [--draft] [--dry-run] [--root <dir>] [--config <archivo>]' },
  estado: { opciones: ['pr'], uso: 'Uso: pr.mjs estado [--pr <n>] [--root <dir>] [--config <archivo>]' },
  hilos: { opciones: ['pr', 'sin-resolver'], uso: 'Uso: pr.mjs hilos [--pr <n>] [--sin-resolver] [--root <dir>] [--config <archivo>]' },
  responder: { opciones: ['hilo', 'archivo', 'resolver', 'pr', 'dry-run'], uso: 'Uso: pr.mjs responder --hilo <id> --archivo <md> [--resolver] [--pr <n>] [--dry-run] [--root <dir>] [--config <archivo>]' },
};

const normalizarOpcion = (k) => k.toLowerCase().replace(/[-_\s]/g, '');

// Rechaza (uso, exit 1, antes de llamar a gh) lo que el comando no conoce: una opción desconocida o de otro
// comando (--dryrun, --dry_run), una bandera con valor (--dry-run=true, --draft=true), una opción sin valor
// o repetida y cualquier argumento suelto. Así una errata nunca convierte una simulación en una escritura.
// parseArgs (entorno.mjs) nunca toma como valor algo que empieza con "--": cada uno de esos es una opción.
function validarArgs(comando, argv, { posicionales, flags }) {
  const { opciones, uso } = OPCIONES_DE[comando];
  const conocidas = [...opciones, 'root', 'config'];
  const vistas = new Set();
  for (const a of argv) {
    if (!a.startsWith('--') || a.length <= 2) continue;
    const igual = a.indexOf('=');
    const clave = igual > 0 ? a.slice(2, igual) : a.slice(2);
    if (!conocidas.includes(clave)) {
      const parecida = clave && conocidas.find((c) => normalizarOpcion(c) === normalizarOpcion(clave));
      throw new ErrorKit('uso', `Opción desconocida para ${comando}: --${clave}.${parecida ? ` ¿Quisiste decir --${parecida}?` : ''} No se llamó a gh. ${uso}`);
    }
    if (vistas.has(clave)) throw new ErrorKit('uso', `La opción --${clave} está repetida. ${uso}`);
    vistas.add(clave);
    if (BOOLEANOS.has(clave) && igual > 0) throw new ErrorKit('uso', `--${clave} no lleva valor: escríbela sola (--${clave}). No se llamó a gh. ${uso}`);
  }
  for (const [clave, valor] of Object.entries(flags)) {
    if (!BOOLEANOS.has(clave) && (valor === true || valor === '')) throw new ErrorKit('uso', `Falta el valor de --${clave}. ${uso}`);
  }
  if (posicionales.length) throw new ErrorKit('uso', `Argumento de más: ${posicionales.join(' ')}. Un texto con espacios va entre comillas. ${uso}`);
}

export async function main(argv) {
  const [comando, ...resto] = argv;
  try {
    if (!Object.hasOwn(OPCIONES_DE, comando ?? '')) throw new ErrorKit('uso', USO);
    const args = parseArgs(resto, BOOLEANOS);
    validarArgs(comando, resto, args);
    const { flags } = args;
    switch (comando) {
      case 'crear': return await cmdCrear(flags);
      case 'estado': return await cmdEstado(flags);
      case 'hilos': return await cmdHilos(flags);
      case 'responder': return await cmdResponder(flags);
      default: throw new ErrorKit('uso', USO);
    }
  } catch (e) {
    return emitirError(e);
  }
}

if (esPrincipal(import.meta.url)) await main(process.argv.slice(2));
