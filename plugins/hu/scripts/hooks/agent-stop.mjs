// agentStop del kit HU: no deja terminar al agente con los tests en rojo mientras la HU está en desarrollo.
// Lo llama el despachador (despachador.mjs agentStop).
//
// Cuándo actúa: la rama es feature/<id>_… o dummy/<id>_…, el repo tiene un perfil confirmado y el estado de la
// HU (<carpeta de la HU>/_ai/estado.json, que escribe `estado.mjs marcar`) tiene la fase dev y todavía no la
// entregada (ni qa ni cerrada). En cualquier otro caso devuelve {} y el agente termina.
//
// Qué hace:
// 1. Ubica la carpeta de la HU con `repo.mjs hu-dir <id>` (sin --create) o, si no, buscando
//    docs/local/**/HU-<id>/_ai/estado.json.
// 2. Mira los reportes del gate (el de la HU, el de este hook y .ai/gate-report.json), del más nuevo al más
//    viejo: el primero cuya huella `tree` coincide con el árbol de trabajo (gate.mjs --fingerprint) decide. Si
//    tiene build y tests en pass en todos los proyectos del perfil, el agente termina sin correr nada.
// 3. Si no, corre `gate.mjs --mode fast --only build,test --hu <id>` y guarda su reporte en
//    <carpeta de la HU>/_ai/gate-agent-stop.json, para no pisar el reporte completo que usan la guardia de
//    push y /hu:estado. El gate lo escribe primero fuera del workspace (--out en un temporal): un --out dentro
//    de una carpeta que git ignora, como docs/local, deja el reporte sin huella.
// 4. Si algún build o test queda en fail, devuelve {"decision":"block","reason":"[Kit HU] …"} con las fallas.
//    Hasta 3 veces por sesión (contador en <carpeta de la HU>/_ai/agent-stop.json); después deja terminar. El
//    contador se mira antes de todo lo demás: con el tope alcanzado no se corren ni la huella ni el gate, para
//    no repetir build y tests (minutos en un repo .NET) en cada fin de turno.
//    Un error de configuración o de entorno (paso en error), un timeout o un fallo interno no bloquean: eso no
//    lo arregla el agente tocando el código.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATE = path.join(SCRIPTS, 'gate.mjs');
const REPO = path.join(SCRIPTS, 'repo.mjs');

export const MAX_BLOQUEOS = 3;
export const REPORTE_HOOK = 'gate-agent-stop.json';
export const CONTADOR = 'agent-stop.json';
const RAMA_HU = /^(?:feature|dummy)\/(\d+)_/i;
const PASOS_ROJOS = new Set(['build', 'test', 'architecture']);
const FASES_POSTERIORES = ['entregada', 'qa', 'cerrada'];
const TIMEOUT_GIT_MS = 20_000;
const TIMEOUT_NODE_MS = 60_000;
// hooks.json le da 900 s al agentStop: el gate tiene un poco menos, y cada paso, menos todavía.
const TIMEOUT_GATE_MS = 840_000;
const TIMEOUT_PASO_S = 600;
// Sin id de sesión, el contador se reinicia si el último bloqueo tiene más de 6 horas.
const VIGENCIA_SIN_SESION_MS = 6 * 3600_000;
const MAX_SESIONES = 20;
const MAX_PASOS = 4;
const MAX_DETALLE = 220;

// ───────────────────────────── utilidades ─────────────────────────────

const existe = (abs) => { try { fs.accessSync(abs); return true; } catch { return false; } };
const mtimeDe = (abs) => { try { return fs.statSync(abs).mtimeMs; } catch { return null; } };
const real = (p) => { try { return fs.realpathSync.native(path.resolve(p)); } catch { return path.resolve(p); } };

// Sin la marca de orden de bytes (BOM) que deja el Bloc de notas o PowerShell 5.1.
const sinBom = (t) => (t.charCodeAt(0) === 0xfeff ? t.slice(1) : t);

function leerJson(abs) {
  try { return JSON.parse(sinBom(fs.readFileSync(abs, 'utf8'))); } catch { return null; }
}

function git(dir, args) {
  const r = spawnSync('git', ['-C', dir, '--no-optional-locks', ...args], {
    encoding: 'utf8', windowsHide: true, timeout: TIMEOUT_GIT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
  return { ok: !r.error && r.status === 0, out: String(r.stdout ?? '').trim() };
}

function nodeJson(script, args, cwd, timeout = TIMEOUT_NODE_MS) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 64 * 1024 * 1024 });
  if (r.error?.code === 'ETIMEDOUT') return { error: `${path.basename(script)} tardó más de ${Math.round(timeout / 1000)} s` };
  try { return JSON.parse(r.stdout); } catch { return { error: r.error?.message ?? `${path.basename(script)} no devolvió JSON (exit ${r.status})` }; }
}

function redactar(s) {
  return String(s)
    .replace(/gh[pousr]_[A-Za-z0-9]{4,}/g, '[REDACTADO]')
    .replace(/github_pat_[A-Za-z0-9_]{4,}/g, '[REDACTADO]')
    .replace(/((?:bearer|basic)\s+)[A-Za-z0-9+/=._-]{8,}/gi, '$1[REDACTADO]')
    .replace(/(https?:\/\/)[^\s/@"']+@/gi, '$1[REDACTADO]@')
    .replace(/((?:password|passwd|pwd|secret|token|apikey|api_key|pat)\s*[=:]\s*)[^\s"',;]+/gi, '$1[REDACTADO]')
    .replace(/(?<![A-Za-z0-9])[a-z2-7]{52}(?![A-Za-z0-9])/g, '[REDACTADO]');
}
const recortar = (s, n = MAX_DETALLE) => {
  const t = redactar(String(s ?? '')).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

// Raíz del workspace del kit: la carpeta con .ai/repo-profile*.json más cercana, sin salir del repo git.
function raizKit(desde, top) {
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

// ───────────────────────────── carpeta y estado de la HU ─────────────────────────────

// docs/local/**/HU-<id>/_ai/estado.json, hasta 4 niveles bajo docs/local. Si hay varias, la más reciente.
function buscarEstado(raices, id) {
  const nombreHu = new RegExp(`^HU-${id}(?:[-_ ].*)?$`, 'i');
  const hallados = [];
  for (const raiz of raices) {
    const docs = path.join(raiz, 'docs', 'local');
    const pila = [[docs, 0]];
    while (pila.length) {
      const [dir, nivel] = pila.pop();
      let entradas = [];
      try { entradas = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entradas) {
        if (!e.isDirectory()) continue;
        const hijo = path.join(dir, e.name);
        const estado = path.join(hijo, '_ai', 'estado.json');
        if (nombreHu.test(e.name) && existe(estado)) hallados.push({ aiDir: path.join(hijo, '_ai'), mtime: mtimeDe(estado) ?? 0 });
        else if (nivel < 3) pila.push([hijo, nivel + 1]);
      }
    }
  }
  hallados.sort((a, b) => b.mtime - a.mtime);
  return hallados[0]?.aiDir ?? null;
}

function carpetaAi(id, kit, top) {
  if (kit.perfil && kit.confirmable) {
    const r = nodeJson(REPO, ['hu-dir', id, '--root', kit.raiz, '--profile', kit.perfil], kit.raiz);
    if (r?.status === 'existing' && r.aiDir) {
      const abs = path.resolve(kit.raiz, r.aiDir);
      if (existe(path.join(abs, 'estado.json'))) return abs;
    }
  }
  return buscarEstado([...new Set([kit.raiz, real(top)])], id);
}

export function enDesarrollo(estado) {
  const fases = estado?.fases;
  if (!fases || typeof fases !== 'object' || !fases.dev) return false;
  return !FASES_POSTERIORES.some((f) => fases[f]);
}

// ───────────────────────────── reportes del gate ─────────────────────────────

// ¿El reporte tiene build y tests en verde en todos los proyectos del perfil?
export function testsEnVerde(reporte, perfil) {
  if (!reporte || !Array.isArray(reporte.steps) || !reporte.tree) return false;
  const proyectos = (perfil?.projects ?? []).map((p) => p.name);
  const verificados = reporte.projects ?? [];
  if (!proyectos.length || proyectos.some((n) => !verificados.includes(n))) return false;
  if (reporte.steps.some((s) => PASOS_ROJOS.has(s.id) && s.status !== 'pass' && s.status !== 'skipped')) return false;
  for (const n of new Set(verificados)) {
    const tests = reporte.steps.filter((s) => s.id === 'test' && s.project === n);
    if (tests.length < verificados.filter((x) => x === n).length || tests.some((s) => s.status !== 'pass')) return false;
  }
  return true;
}

function reporteVigente(candidatos, perfil, kit) {
  const existentes = candidatos.map((abs) => ({ abs, mtime: mtimeDe(abs) })).filter((c) => c.mtime !== null).sort((a, b) => b.mtime - a.mtime);
  const reportes = existentes.map((c) => ({ ...c, reporte: leerJson(c.abs) })).filter((c) => c.reporte?.tree);
  if (!reportes.some((c) => testsEnVerde(c.reporte, perfil))) return null;
  const huella = nodeJson(GATE, ['--fingerprint', '--root', kit.raiz, '--profile', kit.perfil], kit.raiz);
  if (!huella?.tree) return null;
  const vigente = reportes.find((c) => c.reporte.tree === huella.tree);
  return vigente && testsEnVerde(vigente.reporte, perfil) ? vigente : null;
}

// Corre build y tests de todos los proyectos y guarda el reporte en <aiDir>/gate-agent-stop.json. El gate lo
// escribe en un temporal fuera del workspace: con --out dentro del workspace el gate excluye esa ruta de la
// huella, y si la carpeta está ignorada por git (docs/local) el `git add` de la huella falla y el reporte queda
// sin `tree`. Fuera del workspace no se excluye nada y la huella es la misma que da --fingerprint.
function correrGate(id, kit, aiDir) {
  const destino = path.join(aiDir, REPORTE_HOOK);
  let tmp = null;
  try {
    const t = fs.mkdtempSync(path.join(os.tmpdir(), 'hu-kit-stop-'));
    const rel = path.relative(kit.raiz, t);
    if (rel.startsWith('..') || path.isAbsolute(rel)) tmp = t;
    else fs.rmSync(t, { recursive: true, force: true });
  } catch { /* sin temporal: el gate escribe directo en la carpeta de la HU */ }
  try {
    const out = tmp ? path.join(tmp, REPORTE_HOOK) : destino;
    const reporte = nodeJson(GATE, ['--mode', 'fast', '--only', 'build,test', '--hu', id, '--out', out,
      '--timeout', String(TIMEOUT_PASO_S), '--root', kit.raiz, '--profile', kit.perfil], kit.raiz, TIMEOUT_GATE_MS);
    if (tmp && reporte?.status) {
      try {
        fs.mkdirSync(aiDir, { recursive: true });
        const final = { ...reporte, out: path.relative(kit.raiz, destino).split(path.sep).join('/') };
        fs.writeFileSync(destino, `${JSON.stringify(final)}\n`);
      } catch { /* sin copia: la próxima vez se vuelve a correr */ }
    }
    return reporte;
  } finally {
    if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temporal del sistema */ } }
  }
}

// Pasos en rojo de un reporte: build, test o architecture en fail.
export function pasosEnRojo(reporte) {
  return (reporte?.steps ?? []).filter((s) => PASOS_ROJOS.has(s.id) && s.status === 'fail');
}

function detalleDe(paso) {
  const nombre = `${paso.id}${paso.project ? ` de ${paso.project}` : ''}`;
  // Las fallas del gate son { test, message } (o texto).
  const fallas = (paso.failures ?? []).slice(0, 3)
    .map((f) => (typeof f === 'string' ? f : [f?.test ?? f?.name, f?.message].filter(Boolean).join(': ') || JSON.stringify(f)));
  if (fallas.length) return `${nombre}: ${recortar(fallas.join('; '))}`;
  const cola = (paso.tail ?? []).map((l) => String(l).trim()).filter(Boolean).slice(-2);
  return `${nombre}: ${recortar([paso.reason, ...cola].filter(Boolean).join(' · ') || 'fail')}`;
}

// ───────────────────────────── contador por sesión ─────────────────────────────

function claveSesion(payload) {
  const v = payload?.sessionId ?? payload?.session_id ?? payload?.transcriptPath ?? payload?.transcript_path;
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null;
}

// Bloqueos que ya lleva la sesión (sin id de sesión, 0 si el último tiene más de 6 horas).
function bloqueosDe(datos, sesion, ahora) {
  const sesiones = datos && typeof datos.sesiones === 'object' && datos.sesiones ? datos.sesiones : {};
  const previo = sesiones[sesion ?? 'sin-sesion'];
  const bloqueos = Number.isInteger(previo?.bloqueos) ? previo.bloqueos : 0;
  if (!sesion && previo?.ultimo && ahora - Date.parse(previo.ultimo) > VIGENCIA_SIN_SESION_MS) return 0;
  return bloqueos;
}

// ¿La sesión ya llegó al tope de bloqueos?
export function topeAlcanzado(aiDir, sesion, ahora = Date.now()) {
  return bloqueosDe(leerJson(path.join(aiDir, CONTADOR)), sesion, ahora) >= MAX_BLOQUEOS;
}

// Suma un bloqueo para la sesión. Devuelve el número de este bloqueo, o null si ya se llegó al máximo o no se
// pudo guardar el contador (sin contador no se bloquea: el agente podría quedar atrapado).
function sumarBloqueo(aiDir, sesion, ahora = Date.now()) {
  const abs = path.join(aiDir, CONTADOR);
  const datos = leerJson(abs);
  const sesiones = datos && typeof datos.sesiones === 'object' && datos.sesiones ? datos.sesiones : {};
  const clave = sesion ?? 'sin-sesion';
  const bloqueos = bloqueosDe(datos, sesion, ahora);
  if (bloqueos >= MAX_BLOQUEOS) return null;
  sesiones[clave] = { bloqueos: bloqueos + 1, ultimo: new Date(ahora).toISOString() };
  const recientes = Object.entries(sesiones).sort((a, b) => String(b[1]?.ultimo).localeCompare(String(a[1]?.ultimo))).slice(0, MAX_SESIONES);
  try {
    fs.mkdirSync(aiDir, { recursive: true });
    fs.writeFileSync(abs, `${JSON.stringify({ sesiones: Object.fromEntries(recientes) }, null, 2)}\n`);
  } catch {
    return null;
  }
  return bloqueos + 1;
}

// ───────────────────────────── decisión ─────────────────────────────

// {} (el agente termina) o { decision: 'block', reason }. `info` recibe datos para el registro de depuración.
export function decidirAgentStop(payload, cwd, info = {}) {
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return {};
  const rama = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const id = rama.ok ? rama.out.match(RAMA_HU)?.[1] : null;
  if (!id) return {};
  info.hu = id;
  const kit = raizKit(cwd, top.out);
  const aiDir = carpetaAi(id, kit, top.out);
  if (!aiDir) { info.motivo = 'sin estado.json de la HU'; return {}; }
  const estado = leerJson(path.join(aiDir, 'estado.json'));
  if (!enDesarrollo(estado)) { info.motivo = 'la HU no está en la fase dev'; return {}; }
  if (!kit.perfil || !kit.confirmable) { info.motivo = 'sin perfil confirmado'; return {}; }
  const perfil = leerJson(kit.perfil);
  if (perfil?.confirmed !== true) { info.motivo = 'perfil sin confirmar'; return {}; }

  // Con el tope de avisos alcanzado no se corre nada: el agente termina igual.
  const sesion = claveSesion(payload);
  if (topeAlcanzado(aiDir, sesion)) { info.motivo = `ya se bloqueó ${MAX_BLOQUEOS} veces en esta sesión`; return {}; }

  const candidatos = [path.join(aiDir, 'gate-report.json'), path.join(aiDir, REPORTE_HOOK), path.join(kit.raiz, '.ai', 'gate-report.json')];
  const vigente = reporteVigente(candidatos, perfil, kit);
  if (vigente) { info.motivo = `reporte vigente en verde (${path.basename(vigente.abs)})`; return {}; }

  const reporte = correrGate(id, kit, aiDir);
  info.gate = reporte?.status ?? reporte?.error ?? 'sin respuesta';
  const rojos = pasosEnRojo(reporte);
  if (!rojos.length) return {};

  const n = sumarBloqueo(aiDir, sesion);
  if (n === null) { info.motivo = `ya se bloqueó ${MAX_BLOQUEOS} veces en esta sesión (o no se pudo guardar el contador)`; return {}; }
  const detalle = rojos.slice(0, MAX_PASOS).map(detalleDe).join(' | ');
  const mas = rojos.length > MAX_PASOS ? ` (y ${rojos.length - MAX_PASOS} más)` : '';
  return {
    decision: 'block',
    reason: `[Kit HU] No termines todavía: la HU ${id} está en desarrollo y el build o los tests están en rojo. ${detalle}${mas}. `
      + `Repara el código de producción, sin tocar los tests congelados, y vuelve a correr /hu:gate fast --hu ${id} hasta que pase. `
      + `Aviso ${n} de ${MAX_BLOQUEOS}: si no lo puedes resolver, explícale al dev qué falla y por qué.`,
  };
}
