#!/usr/bin/env node
// Estado de la HU del kit HU (/hu:estado): en qué fase está la HU del repo abierto y cuál es el siguiente
// comando. También registra las fases (marcar), que usan los demás comandos del flujo.
//
//   node <plugin>/scripts/estado.mjs [--root <dir>] [--hu <id>] [--pr-json <archivo>] [--sin-pr] [--config <archivo>]
//        → lectura. La HU sale de la rama (feature/<id>_… o dummy/<id>_…) o de --hu.
//   node <plugin>/scripts/estado.mjs marcar <fase> [--hu <id>] [--json '<objeto>' | --json-archivo <archivo>]
//        [--reemplazar] [--root <dir>] [--config <archivo>]
//        → mezcla los datos en <carpeta de la HU>/_ai/estado.json, con la forma {hu, fases: {<fase>: {ts, ...datos}}}.
//
// Fases, en orden: preanalisis, activada, analisis, plan, dev, entregada, qa y cerrada. Datos típicos:
// activada {rama, base, tipo, sp, tasks: {analisis: [ids]}}; plan {tasks: {desarrollo: [ids]}}; dev {inicio};
// entregada {pr: {numero, url}, prAnteriores: [...]}; qa {testCases: [ids], tasks: {documentacion: [ids],
// certificacion: [ids]}}; cerrada {}. `marcar` no valida los datos de cada fase: los guarda.
// - `ts` es la primera vez que se marcó la fase y lo pone el script; si se vuelve a marcar, agrega
//   `actualizado`. Los objetos se mezclan clave por clave y las listas se unen sin repetir (dos repos,
//   dos tasks). Con --reemplazar, los datos de esa fase se reemplazan enteros (se conserva `ts`).
// - --json-archivo sirve para la PowerShell 5.1, que le quita las comillas al JSON de --json.
// - Solo escribe estado.json, dentro de la carpeta _ai de la HU, que está fuera de git.
//
// Lectura: no crea carpetas, no escribe archivos y no toca el índice de git. Lee:
// - la rama y, si sigue la convención de ramas de config/equipo.json, el id de la HU (o --hu);
// - el perfil del kit (.ai/repo-profile.json o el propuesto), buscado como la guardia de push;
// - la carpeta de la HU con `repo.mjs hu-dir <id>` (sin --create), sus documentos y su _ai/estado.json;
// - el último reporte del gate (el de la carpeta _ai de la HU o .ai/gate-report.json, el más reciente) y si
//   su huella `tree` coincide con el árbol de trabajo (gate.mjs --fingerprint) y con HEAD (--fingerprint --rev);
// - git: cambios sin commitear, upstream y commits sin empujar, y la URL del remoto (para el componente);
// - en la fase entregada, el PR: de --pr-json (la salida de `pr.mjs estado`) o corriendo `pr.mjs estado`, que
//   solo lee GitHub. Si el PR registrado se cerró sin merge y estás en la rama de la HU, consulta también el PR
//   de la rama (`pr.mjs estado` sin --pr): si es otro, abierto o fusionado, sale ese, con reemplazaA {numero,
//   url, estado} = el registrado. Con --pr-json no consulta nada más; con --sin-pr no consulta el PR.
// La huella, como un `git add`, deja en .git/objects los blobs que calcula; no cambia nada más.
//
// Salida de la lectura: JSON con repo, workspace, componente, rama, hu {id, tipo, enRama}, base, perfil,
// carpetaHu, documentos, fases, archivoEstado, gate, git, pr (en la fase entregada), husEnCurso (sin HU),
// avisos y siguiente {paso, comando, motivo}. comando es null cuando no hay nada que correr: en fin (HU
// cerrada) y en esperar (el PR espera la aprobación y el merge de un humano). Si una parte falla, su campo lo
// dice con el motivo y el script sigue.
// - componente {nombre, origen}: el nombre del repo para los títulos y comentarios de ADO ("Análisis
//   <componente>: …"). origen "remoto": el último segmento de la URL del remoto, sin .git, igual en cualquier
//   clon o worktree; "carpeta": sin remoto, el nombre de la carpeta del repo (se confirma con el dev).
// - base {rama, origen, gate, pr, prConBase} (null si no se sabe el tipo de la HU ni está activada): la rama de
//   la que sale la HU, de fases.activada.base (origen "activada") o de ramas.<tipo>.base (origen "config").
//   gate es el ref que va en --base de gate.mjs (origin/<rama> o <rama>, el que exista), o null si el gate la
//   elige solo (la de su tipo: ramas.feature.base o ramas.dummy.base de config/equipo.json, como gate.mjs). pr
//   es la base del PR y prConBase dice si pr.mjs crear necesita --base <pr> (una dummy desde un release:
//   release/x.y).
// Salida de marcar: {ok, hu, fase, archivo, fases, avisos}.
// Exit 0 ok · 1 error de uso, o la HU no tiene carpeta (marcar) · 2 configuración o error interno.
//
// El siguiente paso sale de esta lógica, en orden (el primero que aplica):
//   sin repo git                                  → abrir el repo de la HU
//   sin perfil, propuesto o sin confirmar         → /hu:repo-preparar
//   sin HU (ni rama de HU ni --hu)                → /hu:preanalisis <id> (y avisa de las HU en curso del repo)
//   sin carpeta de la HU o sin 00-preanalisis.md  → /hu:preanalisis <id>
//   cerrada                                       → fin (comando null)
//   qa                                            → /hu:cerrar <id>
//   entregada: el merge lo hace un humano, y QA va después del merge y del despliegue a QA
//     PR que no se pudo leer (o --sin-pr)         → /hu:pr <id>, con el motivo
//     PR registrado cerrado y otro PR en la rama  → /hu:pr <id>: registra el PR nuevo (marcar entregada)
//     PR fusionado                                → /hu:qa <id>
//     PR cerrado sin merge                        → /hu:pr <id>: ofrece un PR nuevo hacia base.pr
//     PR abierto con hilos sin resolver, cambios
//       pedidos, o checks en rojo o pendientes    → /hu:pr <id>
//     PR abierto, limpio y en verde               → esperar (comando null): falta la aprobación y el merge,
//                                                   que hace un humano; si llegan comentarios, /hu:pr <id>
//   activada, analisis, plan o dev, fuera de la
//        rama de la HU                            → git switch <rama de la HU>
//   plan (sin dev)                                → /hu:dev <id>
//   dev: sin reporte del gate o gate en fail      → /hu:dev <id> (el agente repara el código)
//   dev: gate en error, parcial, incompleto o que
//        no coincide con el árbol de trabajo      → /hu:gate fast --hu <id>, o full si el árbol está limpio
//                                                   y lo que sigue es un push
//   dev: gate en verde sobre el árbol, no sobre HEAD → commit con tipo(scope): [<id>] - Mensaje (si el gate fue
//                                                   fast, el motivo avisa que antes del push va el full)
//   dev: rama remota con commits que no tienes    → git pull
//   dev: hay que empujar y el gate = HEAD es fast → /hu:gate full --hu <id> (la guardia de push exige full)
//   dev: commits sin empujar y gate full = HEAD   → git push (la guardia de push lo permite)
//   dev: todo empujado y el gate = HEAD           → /hu:entregar <id> (entregar corre su propio gate full)
//   analisis                                      → /hu:plan <id>
//   activada                                      → /hu:analisis <id>
//   preanálisis (sin activar)                     → /hu:activar <id>
// Cada /hu:gate sugerido lleva --base <base.gate> si la HU sale de una base que el gate no elige solo.
// Un reporte "incompleto" es uno que la guardia de push tampoco aceptaría: sin todos los proyectos del
// perfil, sin un paso test en pass por proyecto o sin huella.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EQUIPO_POR_DEFECTO, ErrorFlujo, configEquipoOPorDefecto, huDeRama, salidaDe, validarId } from './rama.mjs';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const GATE = path.join(SCRIPTS, 'gate.mjs');
const REPO = path.join(SCRIPTS, 'repo.mjs');
const PR = path.join(SCRIPTS, 'pr.mjs');

export const FASES = ['preanalisis', 'activada', 'analisis', 'plan', 'dev', 'entregada', 'qa', 'cerrada'];
export const ARCHIVO_ESTADO = 'estado.json';
const MODOS_VALIDOS = new Set(['fast', 'full']);
// Documentos de trabajo de la HU, en su carpeta. La lógica solo usa el preanálisis; el resto es informativo.
const PREANALISIS = '00-preanalisis.md';
const DOCUMENTOS = [PREANALISIS, '01-analisis.md', '02-todo.md', '03-cierre.md'];
const MAX_ARCHIVOS = 10;
const MAX_HUS = 10;
const MAX_TEXTO = 300;
const TIMEOUT_GIT_MS = 20_000;
const TIMEOUT_NODE_MS = 60_000;
const TIMEOUT_PR_MS = 60_000;

const USO = 'Uso: node estado.mjs [--root <dir>] [--hu <id>] [--pr-json <archivo>] [--sin-pr] | node estado.mjs marcar <fase> [--hu <id>] [--json \'<objeto>\' | --json-archivo <archivo>] [--reemplazar] [--root <dir>]';

// ───────────────────────────── utilidades ─────────────────────────────

const aPosix = (p) => p.split(path.sep).join('/');
const relativo = (raiz, abs) => aPosix(path.relative(raiz, abs)) || '.';
const recortar = (s) => (s.length > MAX_TEXTO ? `${s.slice(0, MAX_TEXTO)}…` : s);
const mayus = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;
const existe = (abs) => { try { fs.accessSync(abs); return true; } catch { return false; } };
const esDir = (abs) => { try { return fs.statSync(abs).isDirectory(); } catch { return false; } };
const real = (p) => { try { return fs.realpathSync.native(path.resolve(p)); } catch { return path.resolve(p); } };
const mtimeDe = (abs) => { try { return fs.statSync(abs).mtimeMs; } catch { return null; } };
const esObjeto = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function leerJson(abs) {
  try { return JSON.parse(fs.readFileSync(abs, 'utf8').replace(/^﻿/, '')); } catch { return null; }
}

function git(dir, args) {
  const r = spawnSync('git', ['-C', dir, '-c', 'core.quotepath=false', '--no-optional-locks', ...args], {
    encoding: 'utf8', windowsHide: true, timeout: TIMEOUT_GIT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
  const err = r.error
    ? (r.error.code === 'ETIMEDOUT' ? `git ${args[0]} tardó más de ${TIMEOUT_GIT_MS / 1000} s` : r.error.message)
    : recortar(String(r.stderr ?? '').trim());
  return { ok: !r.error && r.status === 0, out: String(r.stdout ?? '').trimEnd(), err };
}

// Corre un script del plugin (gate.mjs, repo.mjs, pr.mjs) como proceso hijo y devuelve su JSON o { error }.
function nodeJson(script, args, cwd, timeout = TIMEOUT_NODE_MS) {
  const nombre = path.basename(script);
  const r = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout });
  if (r.error?.code === 'ETIMEDOUT') return { error: `${nombre} tardó más de ${timeout / 1000} s` };
  try { return JSON.parse(r.stdout); } catch {
    const stderr = String(r.stderr ?? '').trim();
    return { error: r.error?.message ?? (stderr ? recortar(stderr) : `${nombre} no devolvió JSON (exit ${r.status})`) };
  }
}

// Raíz del workspace del kit: la carpeta con .ai/repo-profile*.json más cercana, sin salir del repo git.
// Es la misma búsqueda que hace la guardia de push. La usa también contexto.mjs.
export function raizKit(desde, top) {
  const tope = real(top);
  let dir = real(desde);
  for (;;) {
    for (const nombre of ['repo-profile.json', 'repo-profile.proposed.json']) {
      if (existe(path.join(dir, '.ai', nombre))) return { raiz: dir, perfil: path.join(dir, '.ai', nombre), confirmable: nombre === 'repo-profile.json' };
    }
    const arriba = path.dirname(dir);
    if (dir.toLowerCase() === tope.toLowerCase() || arriba === dir) return { raiz: tope, perfil: null, confirmable: false };
    dir = arriba;
  }
}

// ───────────────────────────── fases ─────────────────────────────

// La fase más avanzada que tiene datos, o null.
export function ultimaFase(fases) {
  if (!esObjeto(fases)) return null;
  for (let i = FASES.length - 1; i >= 0; i--) if (esObjeto(fases[FASES[i]])) return FASES[i];
  return null;
}

// Mezcla `nuevo` sobre `previo`: objetos clave por clave, listas unidas sin repetir, el resto lo reemplaza.
export function mezclar(previo, nuevo) {
  if (Array.isArray(previo) && Array.isArray(nuevo)) {
    const vistos = new Set(previo.map((x) => JSON.stringify(x)));
    return [...previo, ...nuevo.filter((x) => { const k = JSON.stringify(x); if (vistos.has(k)) return false; vistos.add(k); return true; })];
  }
  if (esObjeto(previo) && esObjeto(nuevo)) {
    const out = { ...previo };
    for (const [k, v] of Object.entries(nuevo)) out[k] = k in previo ? mezclar(previo[k], v) : v;
    return out;
  }
  return nuevo;
}

// Lee <aiDir>/estado.json: { estado } o { error } si existe y no sirve, o {} si no existe.
export function leerEstadoHu(abs) {
  if (!existe(abs)) return {};
  const estado = leerJson(abs);
  if (!esObjeto(estado)) return { error: `${ARCHIVO_ESTADO} no es JSON válido` };
  if (estado.fases !== undefined && !esObjeto(estado.fases)) return { error: `${ARCHIVO_ESTADO} tiene "fases" y no es un objeto` };
  return { estado };
}

// ───────────────────────────── partes del estado ─────────────────────────────

// Carpeta de la HU con `repo.mjs hu-dir <id>` (sin --create). La usa también contexto.mjs.
export function carpetaDeLaHu(id, raiz, perfilAbs, perfil) {
  const sin = (estado, motivo, extra = {}) => ({ ruta: null, existe: false, estado, motivo, ...extra });
  if (perfil !== 'confirmado') return sin('sin-perfil', 'sin perfil confirmado no se puede ubicar la carpeta de la HU.');
  const r = nodeJson(REPO, ['hu-dir', id, '--root', raiz, '--profile', perfilAbs], raiz);
  if (r.status === 'existing') return { ruta: r.path, existe: true, estado: 'existe', aiDir: r.aiDir };
  // Sin --iteration, hu-dir solo ubica una carpeta que ya existe: si la pide, la carpeta todavía no está.
  if (r.status === 'needs-input' && /--iteration/.test(r.reason ?? '')) return sin('no-existe', r.reason);
  if (r.status === 'needs-input') return sin('perfil-incompleto', r.reason ?? 'el perfil no dice dónde van las carpetas de las HU.');
  if (r.status === 'ambiguous') {
    const candidatos = r.candidates ?? [];
    return sin('ambigua', `hay ${candidatos.length} carpetas para la HU ${id}: ${candidatos.join(', ')}.`, { candidatos });
  }
  return sin('error', `repo.mjs hu-dir falló: ${r.error ?? r.reason ?? r.status ?? 'sin respuesta'}.`);
}

function documentosDe(raiz, carpeta) {
  const docs = {};
  for (const nombre of DOCUMENTOS) docs[nombre] = Boolean(carpeta?.existe && existe(path.join(raiz, carpeta.ruta, nombre)));
  return docs;
}

function resumenFallas(reporte) {
  const malos = (reporte.steps ?? []).filter((s) => s.status === 'fail' || s.status === 'error');
  if (!malos.length) return reporte.error ? ` (${recortar(String(reporte.error).trim().replace(/\.+$/, ''))})` : '';
  return ` (${malos.slice(0, 5).map((s) => `${s.id}${s.project ? ` de ${s.project}` : ''}: ${s.status}`).join('; ')})`;
}

// Por qué un reporte no sirve para seguir (null = sirve). Son las mismas condiciones que revisa la guardia de
// push antes de comparar la huella: en verde, completo, con tests en pass en cada proyecto y con huella.
export function problemaDelReporte(reporte, perfil, rel) {
  if (!reporte) return `El reporte del gate (${rel}) no es JSON válido.`;
  if (reporte.status !== 'pass') {
    const quien = reporte.status === 'fail'
      ? 'Un paso en fail lo repara el agente en el código.'
      : 'Un paso en error es de configuración o entorno: lo resuelve el dev antes de repetir el gate.';
    return `El último gate (${rel}) terminó en ${reporte.status ?? 'un estado desconocido'}${resumenFallas(reporte)}. ${quien}`;
  }
  if (!MODOS_VALIDOS.has(reporte.mode)) return `El reporte del gate (${rel}) no dice en qué modo corrió.`;
  if (reporte.partial) return `El último gate (${rel}) fue parcial (--only): hay que correrlo completo.`;
  const proyectos = reporte.projects ?? [];
  const faltan = (perfil?.projects ?? []).map((p) => p.name).filter((n) => !proyectos.includes(n));
  if (faltan.length) return `El último gate (${rel}) no verificó ${faltan.join(', ')} (se corrió con --project): hay que correrlo sobre todo el workspace.`;
  const sinTests = [];
  for (const n of new Set(proyectos)) {
    const tests = (reporte.steps ?? []).filter((s) => s.id === 'test' && s.project === n);
    const malo = tests.find((s) => s.status !== 'pass');
    if (malo) sinTests.push(`${n}: ${malo.status}${malo.reason ? `, ${malo.reason}` : ''}`);
    else if (tests.length < proyectos.filter((x) => x === n).length) sinTests.push(`${n}: sin paso test`);
  }
  if (sinTests.length) return `El último gate (${rel}) no corrió en verde los tests de todos los proyectos (${sinTests.join('; ')}).`;
  if (!reporte.tree) return `El reporte del gate (${rel}) no tiene la huella de contenido${reporte.treeError ? ` (${reporte.treeError})` : ' (es de un gate anterior a la versión 0.3 del plugin)'}.`;
  return null;
}

function gateDe(raiz, carpeta, perfil, perfilArgs, head) {
  const g = { reporte: null, fecha: null, status: null, mode: null, partial: false, coincideTrabajo: null, coincideHead: null, problema: null };
  const candidatos = [];
  if (carpeta?.existe && carpeta.aiDir) candidatos.push(path.resolve(raiz, carpeta.aiDir, 'gate-report.json'));
  candidatos.push(path.join(raiz, '.ai', 'gate-report.json'));
  // El último reporte es el más reciente; si empatan, el de la HU (sort es estable).
  const existentes = candidatos.map((abs) => ({ abs, mtime: mtimeDe(abs) })).filter((c) => c.mtime !== null).sort((a, b) => b.mtime - a.mtime);
  if (!existentes.length) {
    g.problema = 'No hay reporte del gate para esta HU.';
    return g;
  }
  const { abs, mtime } = existentes[0];
  g.reporte = relativo(raiz, abs);
  g.fecha = new Date(mtime).toISOString();
  const reporte = leerJson(abs);
  g.status = reporte?.status ?? null;
  g.mode = reporte?.mode ?? null;
  g.partial = reporte?.partial === true;
  g.problema = problemaDelReporte(reporte, perfil, g.reporte);
  if (!reporte?.tree) return g;

  const motivos = [];
  const trabajo = nodeJson(GATE, ['--fingerprint', '--root', raiz, ...perfilArgs], raiz);
  if (trabajo.tree) g.coincideTrabajo = trabajo.tree === reporte.tree;
  else motivos.push(`no pude calcular la huella del árbol de trabajo: ${trabajo.error ?? trabajo.treeError ?? 'gate.mjs no respondió'}`);
  if (!head) {
    motivos.push('el repo no tiene commits, así que no hay HEAD con qué comparar');
  } else {
    const h = nodeJson(GATE, ['--fingerprint', '--rev', head, '--root', raiz, ...perfilArgs], raiz);
    if (h.tree) g.coincideHead = h.tree === reporte.tree;
    else motivos.push(`no pude calcular la huella de HEAD: ${h.error ?? 'gate.mjs no respondió'}`);
  }
  if (motivos.length) g.motivo = `${motivos.join('; ')}.`;
  return g;
}

// Archivos del kit que no son del producto: no cuentan como cambios (la huella del gate tampoco los cuenta).
function excluidos(aiSubdir) {
  return ['**/.ai/repo-profile.json', '**/.ai/repo-profile.proposed.json', '**/gate-report.json', `**/${aiSubdir}/**`]
    .map((g) => `:(exclude,glob)${g}`);
}

function gitDe(top, rama, aiSubdir) {
  const g = { head: null, limpio: null, cambios: null, archivos: [], upstream: null, sinEmpujar: null, atrasados: null, remoto: null };
  const motivos = [];
  const head = git(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (head.ok) g.head = head.out;
  else motivos.push('el repo no tiene commits');

  const st = git(top, ['status', '--porcelain=v1', '--untracked-files=all', '--', '.', ...excluidos(aiSubdir)]);
  if (st.ok) {
    const lineas = st.out.split('\n').filter((l) => l.trim());
    g.limpio = lineas.length === 0;
    g.cambios = lineas.length;
    g.archivos = lineas.slice(0, MAX_ARCHIVOS).map((l) => l.trim());
  } else {
    motivos.push(`git status falló: ${st.err}`);
  }

  const remotos = git(top, ['remote']);
  const lista = remotos.ok ? remotos.out.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  if (rama && g.head) {
    const u = git(top, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
    if (u.ok && u.out) {
      g.upstream = u.out;
      const r = git(top, ['config', '--get', `branch.${rama}.remote`]);
      g.remoto = r.ok && r.out ? r.out : null;
      // Izquierda: commits del upstream que no están en HEAD; derecha: commits de HEAD sin empujar.
      const c = git(top, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD']);
      const [atrasados, adelantados] = c.ok ? c.out.split(/\s+/).map(Number) : [];
      if (Number.isInteger(atrasados) && Number.isInteger(adelantados)) {
        g.atrasados = atrasados;
        g.sinEmpujar = adelantados;
      } else {
        motivos.push(`no pude contar los commits sin empujar: ${c.err || c.out}`);
      }
    }
  }
  if (!g.upstream) {
    g.remoto = lista.includes('origin') ? 'origin' : (lista[0] ?? null);
    if (!lista.length) motivos.push('el repo no tiene remoto configurado');
    if (g.head) {
      // Sin upstream, cuenta los commits de HEAD que no están en ninguna rama remota.
      const c = git(top, ['rev-list', '--count', 'HEAD', '--not', '--remotes']);
      if (c.ok && /^\d+$/.test(c.out)) g.sinEmpujar = Number(c.out);
    }
  }
  if (motivos.length) g.motivo = `${motivos.join('; ')}.`;
  return g;
}

// Checks del PR: lo que no está en verde ni en rojo cuenta como pendiente (en curso, en cola, esperando).
// pr.mjs estado los da en español (pasa, falla, pendiente, omitido, cancelado); también se aceptan los de gh.
const CHECK_ROJO = /fail|fall[aoó]|error|cancel|timed?[_ ]?out|action[_ ]?required|startup|reject|rechaz/i;
const CHECK_VERDE = /^(?:pasa|pas[oó]|omitido|exitoso|pass(?:ed)?|success(?:ful)?|succeeded|ok|skip(?:ped|ping)?|neutral|completed?)$/i;
// Estado del PR: pr.mjs da abierto, cerrado o fusionado; gh, OPEN, CLOSED o MERGED.
const PR_FUSIONADO = /^(?:fusionado|integrado|merged)$/i;
const PR_CERRADO = /^(?:cerrado|closed)$/i;
const CAMBIOS_PEDIDOS = /^(?:cambios-pedidos|changes[_-]requested)$/i;

// Resumen de la salida de `pr.mjs estado` ({numero, url, estado, borrador, revision, checks [{nombre, estado,
// url}], hilosSinResolver}).
export function resumenPr(json) {
  if (!esObjeto(json)) return { error: 'la salida de pr.mjs estado no es un objeto JSON' };
  if (json.error) return { error: recortar(String(json.error)) };
  if (!Array.isArray(json.checks) || typeof json.hilosSinResolver !== 'number') {
    return { error: 'la salida de pr.mjs estado no trae checks y hilosSinResolver' };
  }
  const checksFallidos = [];
  const checksPendientes = [];
  for (const c of json.checks) {
    const estado = String(c?.estado ?? '').trim();
    const nombre = String(c?.nombre ?? 'sin nombre');
    if (CHECK_ROJO.test(estado)) checksFallidos.push(nombre);
    else if (!CHECK_VERDE.test(estado)) checksPendientes.push(nombre);
  }
  return {
    numero: json.numero ?? null, url: json.url ?? null, estado: json.estado ?? null,
    ...(json.borrador !== undefined ? { borrador: json.borrador === true } : {}),
    ...(json.revision != null ? { revision: String(json.revision) } : {}),
    hilosSinResolver: json.hilosSinResolver, checks: json.checks.length, checksFallidos, checksPendientes,
  };
}

function prDe(raiz, fases, opciones, enRama) {
  if (typeof opciones.prJson === 'string') {
    const abs = path.resolve(opciones.prJson);
    if (!existe(abs)) return { error: `no existe --pr-json ${aPosix(abs)}` };
    const json = leerJson(abs);
    return json === null ? { error: `--pr-json ${aPosix(abs)} no es JSON válido` } : resumenPr(json);
  }
  if (opciones.sinPr) return { error: 'no se consultó (--sin-pr)' };
  if (!existe(PR)) return { error: 'pr.mjs no está en el plugin' };
  const numero = fases?.entregada?.pr?.numero ?? null;
  if (!numero && !enRama) return { error: 'estado.json no tiene el número del PR (entregada.pr.numero) y no estás en la rama de la HU' };
  const registrado = resumenPr(nodeJson(PR, ['estado', ...(numero ? ['--pr', String(numero)] : [])], raiz, TIMEOUT_PR_MS));
  // Un PR registrado que se cerró sin merge puede tener reemplazo: el PR de la rama de la HU (gh da primero el
  // abierto). Si es otro y no está cerrado, manda ese; reemplazaA dice cuál era el registrado.
  if (numero && enRama && !registrado.error && PR_CERRADO.test(String(registrado.estado ?? '').trim())) {
    const deRama = resumenPr(nodeJson(PR, ['estado'], raiz, TIMEOUT_PR_MS));
    if (!deRama.error && deRama.numero != null && deRama.numero !== registrado.numero && !PR_CERRADO.test(String(deRama.estado ?? '').trim())) {
      return { ...deRama, reemplazaA: { numero: registrado.numero, url: registrado.url, estado: registrado.estado } };
    }
  }
  return registrado;
}

// Base de la HU: la rama de la que salió (fases.activada.base, que /hu:activar copia del `base` de rama.mjs
// crear) o, si no está, la de su tipo en config/equipo.json. gate.mjs elige solo la de su tipo
// (ramas.feature.base o ramas.dummy.base, la misma configuración), y pr.mjs crear apunta a pr.base (feature) o
// ramas.dummy.base (dummy): con otra base, hay que pasársela con --base. gate es el ref para el --base del
// gate (null: no hace falta), pr la base del PR y prConBase si pr.mjs crear necesita --base.
export function baseDeLaHu(fases, tipo, op = {}, refExiste = () => false) {
  const t = tipo === 'dummy' ? 'dummy' : 'feature';
  const ramas = op.ramas ?? EQUIPO_POR_DEFECTO.ramas;
  const deTipo = ramas[t]?.base ?? EQUIPO_POR_DEFECTO.ramas[t].base;
  const deActivada = typeof fases?.activada?.base === 'string' ? fases.activada.base.trim().replace(/^origin\//, '') : '';
  const rama = deActivada || deTipo;
  const prPorDefecto = t === 'dummy' ? deTipo : (op.prBase ?? EQUIPO_POR_DEFECTO.pr.base);
  const pr = deActivada && deActivada !== deTipo ? deActivada : prPorDefecto;
  const gate = rama === deTipo ? null : ([`origin/${rama}`, rama].find(refExiste) ?? rama);
  return { rama, origen: deActivada ? 'activada' : 'config', gate, pr, prConBase: pr !== prPorDefecto };
}

// Nombre del repo para los títulos y comentarios de ADO: el último segmento de la URL del remoto, sin .git.
// Pura. null si no hay URL.
export function nombreDeRemoto(url) {
  const ultimo = String(url ?? '').trim().replace(/[?#].*$/, '').replace(/[\\/]+$/, '').split(/[\\/:]/).pop() ?? '';
  let nombre = ultimo.replace(/\.git$/i, '');
  try { nombre = decodeURIComponent(nombre); } catch { /* queda tal cual */ }
  return nombre.trim() || null;
}

// Componente: el nombre del repo en el remoto, que es el mismo en cualquier clon o worktree; sin remoto, el de
// la carpeta del repo (origen "carpeta": la skill lo confirma con el dev antes de publicarlo).
function componenteDe(top, remoto) {
  const r = remoto ? git(top, ['remote', 'get-url', remoto]) : null;
  const nombre = r?.ok ? nombreDeRemoto(r.out) : null;
  return nombre ? { nombre, origen: 'remoto' } : { nombre: path.basename(top), origen: 'carpeta' };
}

// HU del repo con estado.json y una fase distinta de cerrada (para cuando no estás en la rama de ninguna).
function husEnCurso(raiz, perfil) {
  const docs = perfil?.docs;
  if (typeof docs?.root !== 'string' || typeof docs?.huDir?.regex !== 'string') return [];
  let re;
  try { re = new RegExp(docs.huDir.regex); } catch { return []; }
  const aiSubdir = docs.aiSubdir || '_ai';
  const out = [];
  const visitar = (dir, nivel) => {
    if (nivel > 3 || out.length >= MAX_HUS) return;
    let entradas;
    try { entradas = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entradas.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory() || out.length >= MAX_HUS) continue;
      const abs = path.join(dir, ent.name);
      const m = ent.name.match(re);
      if (!m?.[1]) { visitar(abs, nivel + 1); continue; }
      const { estado } = leerEstadoHu(path.join(abs, aiSubdir, ARCHIVO_ESTADO));
      const fase = ultimaFase(estado?.fases);
      if (fase && fase !== 'cerrada') out.push({ id: m[1], fase, rama: estado.fases.activada?.rama ?? null, ruta: relativo(raiz, abs) });
    }
  };
  visitar(path.resolve(raiz, docs.root), 1);
  return out;
}

// ───────────────────────────── decisión ─────────────────────────────

const paso = (id, comando, motivo) => ({ paso: id, comando, motivo });

const EN_FASE = { activada: 'está activada', analisis: 'está en análisis', plan: 'está en plan', dev: 'está en desarrollo' };

// Activada, análisis, plan y desarrollo se trabajan en la rama de la HU: fuera de ella, el paso es cambiarse
// (null = está en su rama).
function fueraDeRama(e, id, fase) {
  if (e.hu.enRama !== false) return null;
  const ramaHu = typeof e.fases?.activada?.rama === 'string' ? e.fases.activada.rama : null;
  const donde = e.rama ? `estás en ${e.rama}` : 'no estás en ninguna rama (HEAD desacoplado)';
  return paso('rama', ramaHu ? `git switch ${ramaHu}` : `Cambiar a la rama de la HU ${id}`,
    `La HU ${id} ${EN_FASE[fase]} y se trabaja en su rama${ramaHu ? ` (${ramaHu})` : ''}, pero ${donde}.`);
}

// Base del PR de la HU: la de e.base (la rama de la que salió) o, sin ella, la de la configuración.
function basePr(e, op) {
  if (e.base?.pr) return { rama: e.base.pr, conBase: e.base.prConBase === true };
  const rama = e.hu?.tipo === 'dummy' ? (op.ramas?.dummy?.base ?? EQUIPO_POR_DEFECTO.ramas.dummy.base) : (op.prBase ?? EQUIPO_POR_DEFECTO.pr.base);
  return { rama, conBase: false };
}

// Hay que empujar: la rama no está en el remoto, tiene commits sin empujar o no se pudieron contar.
const hayQueEmpujar = (gi) => !gi.upstream || gi.sinEmpujar === null || gi.sinEmpujar === undefined || gi.sinEmpujar > 0;

// Plan y desarrollo: en la rama de la HU, tests primero y después gate, commit y push hasta /hu:entregar.
// El gate que se sugiere es fast mientras se desarrolla, y full cuando lo que sigue es un push: la guardia de
// push exige el gate full (cobertura, Semgrep y gitleaks además de lo de fast). Con una base que el gate no
// elige solo (una dummy desde un release), el comando lleva --base.
function decidirDev(e, id, op) {
  const f = e.fases ?? {};
  const fuera = fueraDeRama(e, id, f.dev ? 'dev' : 'plan');
  if (fuera) return fuera;
  if (!f.dev) {
    return paso('dev', `/hu:dev ${id}`, 'El plan está cerrado: /hu:dev empieza por los tests (en rojo), tú los revisas y después va el código hasta el gate en verde.');
  }

  const g = e.gate ?? {};
  const gi = e.git ?? {};
  const conBase = e.base?.gate ? ` --base ${e.base.gate}` : '';
  const gateEn = (modo) => `/hu:gate ${modo} --hu ${id}${conBase}`;
  const gate = gateEn(gi.limpio === true && hayQueEmpujar(gi) ? 'full' : 'fast');
  if (!g.reporte) return paso('dev', `/hu:dev ${id}`, 'El desarrollo está en curso y todavía no hay gate para esta HU: /hu:dev sigue con tests primero hasta el gate en verde.');
  if (g.problema && g.status === 'fail') return paso('dev', `/hu:dev ${id}`, g.problema);
  if (g.problema) return paso('gate', gate, g.problema);
  if (g.coincideTrabajo === false) {
    return paso('gate', gate, `El último gate en verde (${g.reporte}) verificó un contenido distinto del árbol de trabajo: hubo cambios después del gate.`);
  }
  if (g.coincideTrabajo !== true) return paso('gate', gate, `No pude comparar el último gate con el árbol de trabajo (${g.motivo ?? 'sin huella'}).`);

  if (g.coincideHead !== true) {
    if (gi.head && g.coincideHead === null) return paso('revisar', 'Revisar el error y volver a correr /hu:estado', `No pude comparar el último gate con HEAD (${g.motivo ?? 'sin huella'}).`);
    const lista = gi.archivos?.length ? ` (${gi.archivos.join(', ')}${gi.cambios > gi.archivos.length ? ` y ${gi.cambios - gi.archivos.length} más` : ''})` : '';
    // Un commit con exactamente lo verificado tiene la misma huella; pero para empujar, la guardia exige el full.
    const despues = g.mode === 'full'
      ? 'No hace falta repetir el gate: un commit con exactamente lo verificado tiene la misma huella.'
      : `El gate fue ${g.mode ?? 'de un modo desconocido'}: después del commit y antes del push, corre ${gateEn('full')} (la guardia de push exige el gate full).`;
    return paso('commit', `git commit -m "tipo(scope): [${id}] - Mensaje"`,
      `El gate en verde verificó el árbol de trabajo, pero HEAD todavía no tiene ese contenido${lista}. Agrega con git add solo los archivos del cambio y commitea con el formato tipo(scope): [${id}] - Mensaje. ${despues}`);
  }

  const full = gateEn('full');
  if (gi.atrasados > 0) {
    return paso('actualizar', 'git pull', `La rama remota ${gi.upstream} tiene ${plural(gi.atrasados, 'commit', 'commits')} que no están en tu rama. Tráelos con git pull, vuelve a correr ${full} y después empuja.`);
  }
  if (!gi.upstream && !gi.remoto) return paso('remoto', 'git remote add origin <url-del-repo>', 'El gate en verde coincide con HEAD, pero el repo no tiene remoto: sin remoto no hay push ni PR.');
  if (hayQueEmpujar(gi) && g.mode !== 'full') {
    return paso('gate', full, `El gate en verde (${g.reporte}) coincide con HEAD, pero es ${g.mode ?? 'de un modo desconocido'}: la guardia de push exige el gate full, que además corre cobertura, Semgrep y gitleaks. Córrelo y después empuja.`);
  }
  if (!gi.upstream) {
    const cuantos = gi.sinEmpujar > 0 ? ` (${plural(gi.sinEmpujar, 'commit', 'commits')} sin empujar)` : '';
    return paso('push', `git push -u ${gi.remoto} ${e.rama}`, `El gate full en verde coincide con HEAD y la rama ${e.rama} todavía no está en el remoto${cuantos}. La guardia de push lo permite.`);
  }
  if (gi.sinEmpujar === null || gi.sinEmpujar === undefined) {
    return paso('push', 'git push', `El gate full en verde coincide con HEAD, pero no pude contar los commits sin empujar (${gi.motivo ?? 'sin datos'}). Si hay alguno, la guardia de push lo permite.`);
  }
  if (gi.sinEmpujar > 0) {
    return paso('push', 'git push', `Hay ${plural(gi.sinEmpujar, 'commit', 'commits')} sin empujar a ${gi.upstream} y el gate full en verde coincide con HEAD: la guardia de push lo permite.`);
  }
  const pr = basePr(e, op);
  const conBasePr = pr.conBase ? ` (pr.mjs crear con --base ${pr.rama})` : '';
  return paso('entregar', `/hu:entregar ${id}`, `Todo está empujado a ${gi.upstream} y el gate en verde coincide con HEAD: /hu:entregar abre el PR hacia ${pr.rama} con AB#${id}${conBasePr}.`);
}

// Entregada: el PR decide. En el flujo del equipo el merge lo hace un humano, y QA va después del merge y del
// despliegue a QA: un PR limpio y en verde todavía no lleva a /hu:qa, espera la aprobación y el merge.
function decidirPr(e, id, op) {
  const pr = e.pr;
  const numero = pr?.numero ?? e.fases?.entregada?.pr?.numero ?? null;
  const cual = numero ? `El PR #${numero}` : 'El PR de la HU';
  if (!pr || pr.error) {
    return paso('pr', `/hu:pr ${id}`, `La HU ${id} está entregada, pero no pude leer el estado del PR (${pr?.error ?? 'sin datos'}): /hu:pr revisa los hilos y el pipeline.`);
  }
  const estado = String(pr.estado ?? '').trim();
  // El registrado se cerró y la rama tiene otro PR: antes que nada, /hu:pr registra el nuevo en estado.json.
  if (pr.reemplazaA) {
    return paso('pr', `/hu:pr ${id}`, `El PR registrado #${pr.reemplazaA.numero} se cerró sin merge y la rama de la HU tiene el PR #${pr.numero} (${estado}): /hu:pr lo registra en la HU y sigue con él.`);
  }
  if (PR_FUSIONADO.test(estado)) {
    return paso('qa', `/hu:qa ${id}`, `${cual} ya está fusionado: con el despliegue a QA hecho, /hu:qa corre Bruno contra QA, crea los test cases vinculados a la HU y las tasks de documentación y certificación.`);
  }
  if (PR_CERRADO.test(estado)) {
    return paso('pr', `/hu:pr ${id}`, `${cual} se cerró sin merge. /hu:pr te ofrece abrir un PR nuevo desde la rama de la HU hacia ${basePr(e, op).rama} o registrar otro PR de la rama; reabrir el cerrado lo hace un humano en GitHub.`);
  }
  const pendientes = [];
  if (CAMBIOS_PEDIDOS.test(pr.revision ?? '')) pendientes.push('cambios pedidos en la revisión');
  if (pr.hilosSinResolver > 0) pendientes.push(plural(pr.hilosSinResolver, 'hilo de revisión sin resolver', 'hilos de revisión sin resolver'));
  if (pr.checksFallidos?.length) pendientes.push(`checks en rojo (${pr.checksFallidos.join(', ')})`);
  if (pr.checksPendientes?.length) pendientes.push(`checks pendientes (${pr.checksPendientes.join(', ')})`);
  if (pendientes.length) return paso('pr', `/hu:pr ${id}`, `${cual} tiene ${pendientes.join(' y ')}: /hu:pr te muestra los hilos y el pipeline antes de responder.`);
  const borrador = pr.borrador === true ? ' Está en borrador: antes de aprobarlo, un humano lo marca como listo para revisión.' : '';
  return paso('esperar', null, `${cual} está listo: falta la aprobación y el merge, que hace un humano; si llegan comentarios, /hu:pr ${id}.${borrador}`);
}

// Siguiente paso a partir del estado. Pura: no lee nada del disco. `op` trae la convención de ramas y la base
// del PR de config/equipo.json (por defecto, los valores del kit).
export function decidirSiguiente(e, op = {}) {
  const ramas = op.ramas ?? EQUIPO_POR_DEFECTO.ramas;
  if (!e.repo) {
    return paso('repo', 'Abrir el repo git de la HU', `${mayus(e.git?.motivo ?? 'la carpeta no está en un repositorio git.')} El kit trabaja sobre la rama de la HU de un repo git.`);
  }
  if (e.perfil === 'ausente') {
    return paso('repo-preparar', '/hu:repo-preparar', 'El repo no tiene el perfil del kit (.ai/repo-profile.json). Se prepara una vez por repo y lo confirma el dev.');
  }
  if (e.perfil === 'propuesto') {
    return paso('confirmar-perfil', '/hu:repo-preparar', 'Solo hay un perfil propuesto (.ai/repo-profile.proposed.json). El dev lo revisa y lo confirma con /hu:repo-preparar: sin perfil confirmado, los scripts del kit no deciden nada.');
  }
  if (e.perfil !== 'confirmado') {
    const por = e.perfilMotivo ?? 'no está confirmado por un humano (confirmed=false)';
    return paso('confirmar-perfil', '/hu:repo-preparar', `El perfil .ai/repo-profile.json ${por}. Lo revisa y lo confirma el dev con /hu:repo-preparar.`);
  }
  if (!e.hu) {
    const donde = e.rama ? `La rama actual (${e.rama}) no es de una HU` : 'No estás en ninguna rama (HEAD desacoplado)';
    const enCurso = e.husEnCurso?.length
      ? ` HU en curso en este repo: ${e.husEnCurso.map((h) => `${h.id} (${h.fase}${h.rama ? `, rama ${h.rama}` : ''})`).join('; ')}. Para seguir con una, cámbiate a su rama o corre /hu:estado --hu <id>.`
      : '';
    return paso('preanalisis', '/hu:preanalisis <id>',
      `${donde}. Una HU nueva empieza con /hu:preanalisis <id>; después /hu:activar <id> crea la rama ${ramas.feature.prefijo}<id>_<Nombre> desde ${ramas.feature.base} (o ${ramas.dummy.prefijo}<id>_<Nombre> desde ${ramas.dummy.base} para un ajuste).${enCurso}`);
  }

  const id = e.hu.id;
  const c = e.carpetaHu ?? {};
  if (c.estado === 'ambigua') return paso('revisar', `Dejar una sola carpeta para la HU ${id}`, `${mayus(c.motivo)} Lo resuelve el dev.`);
  if (c.estado === 'perfil-incompleto') return paso('repo-preparar', '/hu:repo-preparar', `No puedo ubicar la carpeta de la HU ${id}: ${c.motivo} Se completa en el perfil con /hu:repo-preparar.`);
  if (c.estado === 'error') return paso('revisar', 'Revisar el error y volver a correr /hu:estado', `No pude ubicar la carpeta de la HU ${id}: ${c.motivo}`);
  if (!c.existe) return paso('preanalisis', `/hu:preanalisis ${id}`, `La HU ${id} todavía no tiene carpeta de trabajo ni preanálisis.`);
  if (!e.documentos?.[PREANALISIS]) return paso('preanalisis', `/hu:preanalisis ${id}`, `La carpeta de la HU (${c.ruta}) no tiene ${PREANALISIS}.`);

  const f = e.fases ?? {};
  const rama = typeof f.activada?.rama === 'string' ? ` (rama ${f.activada.rama})` : '';
  switch (ultimaFase(f)) {
    case 'cerrada':
      return paso('fin', null, `La HU ${id} está cerrada: no queda ningún paso del kit.`);
    case 'qa':
      return paso('cerrar', `/hu:cerrar ${id}`, 'QA está hecho: /hu:cerrar arma el resumen con evidencias, pasa la HU a Accepted y propone la retro.');
    case 'entregada':
      return decidirPr(e, id, op);
    case 'dev':
    case 'plan':
      return decidirDev(e, id, op);
    case 'analisis':
      return fueraDeRama(e, id, 'analisis')
        ?? paso('plan', `/hu:plan ${id}`, 'El análisis está hecho: /hu:plan lo cierra en ADO, crea la task de desarrollo por repo y arma 02-todo.md.');
    case 'activada':
      return fueraDeRama(e, id, 'activada')
        ?? paso('analisis', `/hu:analisis ${id}`, `La HU está activa${rama}: /hu:analisis arma el análisis (criterios, alcance, BD y contratos) y las preguntas para el PO.`);
    default: {
      const ya = e.hu.enRama !== false && e.rama ? ` Ya estás en su rama (${e.rama}).` : '';
      return paso('activar', `/hu:activar ${id}`, `El preanálisis está listo y la HU todavía no está activada: /hu:activar crea la rama, carga los story points, pasa la HU a Active y crea la task de análisis.${ya}`);
    }
  }
}

// ───────────────────────────── armado ─────────────────────────────

export function calcularEstado(desde, opciones = {}) {
  // perfilMotivo solo aparece si el perfil no se puede leer (undefined no sale en el JSON).
  const e = {
    repo: null, workspace: null, componente: null, rama: null, hu: null, base: null, perfil: 'ausente', perfilMotivo: undefined, carpetaHu: null,
    documentos: null, fases: null, archivoEstado: null, gate: null, git: null, pr: undefined, husEnCurso: undefined, avisos: [], siguiente: null,
  };
  const config = configEquipoOPorDefecto({ config: opciones.config });
  if (config.aviso) e.avisos.push(config.aviso);
  const op = { ramas: config.ramas, prBase: config.pr?.base };
  const inicio = path.resolve(desde);
  const fin = () => { e.siguiente = decidirSiguiente(e, op); return e; };

  if (!esDir(inicio)) {
    e.git = { motivo: `no existe la carpeta ${aPosix(inicio)}.` };
    return fin();
  }
  const top = git(inicio, ['rev-parse', '--show-toplevel']);
  if (top.ok && top.out) e.repo = aPosix(top.out);
  const { raiz, perfil: perfilAbs, confirmable } = raizKit(inicio, e.repo ?? inicio);
  e.workspace = aPosix(raiz);

  let perfil = null;
  if (perfilAbs && !confirmable) e.perfil = 'propuesto';
  else if (perfilAbs) {
    perfil = leerJson(perfilAbs);
    if (!perfil || typeof perfil !== 'object') {
      perfil = null;
      e.perfil = 'sin-confirmar';
      e.perfilMotivo = 'no es JSON válido';
    } else {
      e.perfil = perfil.confirmed === true ? 'confirmado' : 'sin-confirmar';
    }
  }

  if (!e.repo) {
    e.git = { motivo: /not a git repository/i.test(top.err) ? 'la carpeta no está en un repositorio git.' : `git falló: ${top.err || 'sin respuesta'}.` };
    return fin();
  }

  const rama = git(e.repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (rama.ok && rama.out) e.rama = rama.out;
  else e.avisos.push('HEAD desacoplado: no estás en ninguna rama.');
  const deRama = huDeRama(e.rama, config);
  if (opciones.hu) {
    if (deRama && deRama.id !== opciones.hu) e.avisos.push(`La rama actual (${e.rama}) es de la HU ${deRama.id}: muestro la HU ${opciones.hu} (--hu).`);
    e.hu = { id: opciones.hu, tipo: deRama?.id === opciones.hu ? deRama.tipo : null, enRama: deRama?.id === opciones.hu };
  } else if (deRama) {
    e.hu = { id: deRama.id, tipo: deRama.tipo, enRama: true };
  }

  if (e.hu) {
    e.carpetaHu = carpetaDeLaHu(e.hu.id, raiz, perfilAbs, e.perfil);
    e.documentos = documentosDe(raiz, e.carpetaHu);
    if (e.carpetaHu.existe && e.carpetaHu.aiDir) {
      const abs = path.resolve(raiz, e.carpetaHu.aiDir, ARCHIVO_ESTADO);
      const { estado, error } = leerEstadoHu(abs);
      if (estado || error) e.archivoEstado = relativo(raiz, abs);
      if (error) e.avisos.push(`${e.archivoEstado}: ${error}. Lo corrige el dev; mientras tanto, la HU queda sin fases.`);
      if (estado) {
        e.fases = estado.fases ?? {};
        if (estado.hu != null && String(estado.hu) !== e.hu.id) e.avisos.push(`${e.archivoEstado} es de la HU ${estado.hu}, no de la ${e.hu.id}.`);
      }
    }
    if (!e.hu.tipo && typeof e.fases?.activada?.rama === 'string') e.hu.tipo = huDeRama(e.fases.activada.rama, config)?.tipo ?? null;
    // Sin tipo (--hu de otra rama) ni fase activada, no se sabe de qué base sale la HU.
    if (e.hu.tipo || esObjeto(e.fases?.activada)) {
      const refExiste = (ref) => git(e.repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).ok;
      e.base = baseDeLaHu(e.fases, e.hu.tipo, op, refExiste);
    }
  } else if (e.perfil === 'confirmado') {
    e.husEnCurso = husEnCurso(raiz, perfil);
  }

  const aiSubdir = perfil?.docs?.aiSubdir || '_ai';
  e.git = gitDe(e.repo, e.rama, aiSubdir);
  e.componente = componenteDe(e.repo, e.git.remoto);
  const perfilArgs = perfilAbs && confirmable ? ['--profile', perfilAbs] : [];
  e.gate = gateDe(raiz, e.carpetaHu, perfil, perfilArgs, e.git.head);
  if (e.hu && e.perfil === 'confirmado' && e.documentos?.[PREANALISIS] && ultimaFase(e.fases) === 'entregada') {
    e.pr = prDe(raiz, e.fases, opciones, e.hu.enRama);
  }
  return fin();
}

// ───────────────────────────── marcar ─────────────────────────────

export function marcarFase(fase, { root = process.cwd(), hu = null, datos = {}, reemplazar = false, config: rutaConfig, ahora = new Date() } = {}) {
  if (!FASES.includes(fase)) throw new ErrorFlujo('uso', `La fase debe ser una de ${FASES.join(', ')} (llegó ${JSON.stringify(fase ?? null)}).`);
  if (!esObjeto(datos)) throw new ErrorFlujo('uso', 'Los datos de la fase deben ser un objeto JSON, por ejemplo {"rama": "feature/12_Nombre"}.');
  const config = configEquipoOPorDefecto({ config: rutaConfig });
  const inicio = path.resolve(root);
  if (!esDir(inicio)) throw new ErrorFlujo('uso', `No existe la carpeta ${aPosix(inicio)}.`);
  const top = git(inicio, ['rev-parse', '--show-toplevel']);
  const repo = top.ok && top.out ? top.out : null;
  const { raiz, perfil: perfilAbs, confirmable } = raizKit(inicio, repo ?? inicio);

  let id = hu != null ? validarId(hu) : null;
  if (!id && repo) {
    const r = git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    id = huDeRama(r.ok ? r.out : null, config)?.id ?? null;
  }
  if (!id) throw new ErrorFlujo('uso', 'Falta --hu <id>: la rama actual no es de una HU.');
  const perfil = perfilAbs && confirmable ? leerJson(perfilAbs) : null;
  if (perfil?.confirmed !== true) {
    throw new ErrorFlujo('configuracion', 'Sin perfil confirmado (.ai/repo-profile.json con "confirmed": true) no se puede ubicar la carpeta de la HU: corre /hu:repo-preparar.');
  }
  const c = carpetaDeLaHu(id, raiz, perfilAbs, 'confirmado');
  if (!c.existe) {
    if (c.estado === 'no-existe') throw new ErrorFlujo('no-existe', `La HU ${id} todavía no tiene carpeta de trabajo: la crea /hu:preanalisis ${id}.`);
    throw new ErrorFlujo('configuracion', `No pude ubicar la carpeta de la HU ${id}: ${c.motivo}`);
  }

  const abs = path.resolve(raiz, c.aiDir, ARCHIVO_ESTADO);
  const archivo = relativo(raiz, abs);
  const { estado: actual, error } = leerEstadoHu(abs);
  if (error) throw new ErrorFlujo('configuracion', `${archivo}: ${error}. Corrígelo (o bórralo para empezar de nuevo) antes de marcar la fase ${fase}.`);
  if (actual?.hu != null && String(actual.hu) !== id) throw new ErrorFlujo('configuracion', `${archivo} es de la HU ${actual.hu}, no de la ${id}.`);

  const marca = ahora.toISOString();
  const { ts: _ts, actualizado: _actualizado, ...limpios } = datos;
  const fases = { ...(actual?.fases ?? {}) };
  const previo = esObjeto(fases[fase]) ? fases[fase] : null;
  if (!previo) fases[fase] = { ts: marca, ...limpios };
  else {
    const { ts, actualizado: _a, ...resto } = previo;
    fases[fase] = { ts: ts ?? marca, ...(reemplazar ? limpios : mezclar(resto, limpios)), actualizado: marca };
  }
  const nuevo = { ...(actual ?? {}), hu: Number(id), fases };

  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(nuevo, null, 2)}\n`);
  fs.renameSync(tmp, abs);

  const avisos = [];
  const conDoc = existe(path.join(raiz, c.ruta, PREANALISIS));
  const faltan = FASES.slice(0, FASES.indexOf(fase)).filter((x) => !esObjeto(fases[x]) && !(x === 'preanalisis' && conDoc));
  if (faltan.length) avisos.push(`Se marcó ${fase} sin ${faltan.join(', ')}.`);
  return { ok: true, hu: Number(id), fase, archivo, fases, avisos };
}

// ───────────────────────────── main ─────────────────────────────

const FLAGS_CON_VALOR = new Set(['root', 'hu', 'json', 'json-archivo', 'pr-json', 'config']);
const FLAGS_BOOLEANAS = new Set(['sin-pr', 'reemplazar']);
const SOLO_MARCAR = ['json', 'json-archivo', 'reemplazar'];
const SOLO_LECTURA = ['pr-json', 'sin-pr'];

function parsear(argv) {
  const posicionales = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { posicionales.push(a); continue; }
    const clave = a.slice(2);
    if (FLAGS_BOOLEANAS.has(clave)) { flags[clave] = true; continue; }
    const valor = argv[i + 1];
    if (!FLAGS_CON_VALOR.has(clave) || typeof valor !== 'string' || valor.startsWith('--')) {
      throw new ErrorFlujo('uso', `Argumento desconocido o incompleto: ${a}. ${USO}`);
    }
    flags[clave] = valor;
    i++;
  }
  return { posicionales, flags };
}

function datosDe(flags) {
  if (flags.json !== undefined && flags['json-archivo'] !== undefined) throw new ErrorFlujo('uso', 'Usa --json o --json-archivo, no los dos.');
  let texto = flags.json;
  if (flags['json-archivo'] !== undefined) {
    try { texto = fs.readFileSync(path.resolve(flags['json-archivo']), 'utf8').replace(/^﻿/, ''); } catch {
      throw new ErrorFlujo('uso', `No existe --json-archivo ${flags['json-archivo']}.`);
    }
  }
  if (texto === undefined) return {};
  let datos;
  try { datos = JSON.parse(texto); } catch (err) {
    throw new ErrorFlujo('uso', `--json no es JSON válido (${err.message}). En la PowerShell 5.1, que le quita las comillas, usa --json-archivo <archivo>.`);
  }
  if (!esObjeto(datos)) throw new ErrorFlujo('uso', '--json debe ser un objeto JSON, por ejemplo {"rama": "feature/12_Nombre"}.');
  return datos;
}

function salir(obj, codigo) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exitCode = codigo;
}

export function main(argv) {
  try {
    const { posicionales, flags } = parsear(argv);
    const hu = flags.hu !== undefined ? validarId(flags.hu) : null;
    if (posicionales[0] === 'marcar') {
      if (posicionales.length !== 2) throw new ErrorFlujo('uso', `Falta la fase (${FASES.join(', ')}). ${USO}`);
      const sobra = SOLO_LECTURA.find((k) => k in flags);
      if (sobra) throw new ErrorFlujo('uso', `--${sobra} no se usa con marcar. ${USO}`);
      const datos = datosDe(flags);
      return salir(marcarFase(posicionales[1], { root: flags.root ?? process.cwd(), hu, datos, reemplazar: Boolean(flags.reemplazar), config: flags.config }), 0);
    }
    if (posicionales.length) throw new ErrorFlujo('uso', `Argumento desconocido: ${posicionales[0]}. ${USO}`);
    const sobra = SOLO_MARCAR.find((k) => k in flags);
    if (sobra) throw new ErrorFlujo('uso', `--${sobra} solo se usa con marcar. ${USO}`);
    return salir(calcularEstado(flags.root ?? process.cwd(), { hu, prJson: flags['pr-json'], sinPr: Boolean(flags['sin-pr']), config: flags.config }), 0);
  } catch (err) {
    if (err instanceof ErrorFlujo) return salir({ error: err.message, causa: err.causa, ...err.extra }, salidaDe(err.causa));
    return salir({ error: `Error interno de estado.mjs: ${err?.message ?? err}`, causa: 'interno' }, 2);
  }
}

// Se ejecuta solo como script; al importarlo (tests, hooks) no corre nada.
function esPrincipal() {
  try {
    const a = fs.realpathSync(process.argv[1] ?? '');
    const b = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (esPrincipal()) main(process.argv.slice(2));
