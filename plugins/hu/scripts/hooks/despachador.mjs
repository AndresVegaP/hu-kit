#!/usr/bin/env node
// Despachador de los hooks del kit HU: la única entrada que registra hooks.json.
// Uso: node despachador.mjs <evento>
//
// - preToolUse: la llamada pasa por las reglas en este orden, y la primera que deniega gana:
//     1. no-env (archivos .env y, en el mismo módulo, la regla de secretos);
//     2. sql-solo-lectura (MCP de SQLcl y sql, sqlplus o sqlcl en la terminal);
//     3. filtro-ado (ADO se escribe solo con ado.mjs, que valida el texto con el filtro de publicación);
//     4. filtro-github (GitHub se escribe solo con pr.mjs, por la misma razón);
//     5. test-lock (los tests congelados en .ai/locks, los locks y los baselines no se tocan);
//     6. guardia de push (git push solo con el gate en verde).
//   Cada regla se carga con un import dinámico. Falla cerrado: si el JSON no se puede leer, o una regla no
//   carga o lanza un error, decide un respaldo sobre el texto crudo, que deniega si menciona un .env, un
//   token o la carpeta de secretos, git push, SQL con palabras de escritura, una escritura en ADO o en GitHub,
//   o los locks y baselines del kit. Si el respaldo no deniega, siguen las demás reglas.
// - sessionStart: solo en un repo git del kit (perfil .ai/repo-profile(.proposed).json entre la carpeta y la
//   raíz del repo, o rama feature/<id>_… o dummy/<id>_…) inyecta una línea corta de contexto. Lee los
//   archivos de git directamente, sin correr git ni el gate, para que sea barato. Fuera del kit, {}.
// - agentStop: si la HU de la rama está en la fase dev (su estado.json) y el build o los tests están en rojo,
//   devuelve {"decision":"block","reason":"[Kit HU] …"} para que el agente siga reparando, hasta 3 veces por
//   sesión (ver agent-stop.mjs). Fuera de esa fase, o ante cualquier error, {}: nunca deja al agente atrapado.
// - Cualquier otro evento: {}.
// - Con HU_KIT_DEBUG=1 agrega un registro JSONL en <COPILOT_PLUGIN_DATA, CLAUDE_PLUGIN_DATA o el temporal
//   del sistema>/hu-kit/debug.jsonl: evento, hora, herramienta, decisión y motivo recortado. Nunca valores de
//   variables de entorno; los tokens que aparezcan se redactan. Un fallo al registrar no cambia la decisión.
//
// Siempre imprime un único JSON y sale con código 0: en preToolUse, un error del comando equivale a denegar
// todas las herramientas, y un timeout deja pasar.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const evento = process.argv[2] ?? 'desconocido';
const RAMA_HU = /^(?:feature|dummy)\/(\d+)_/i;
const MAX_STDIN = 2_000_000;

const REGLAS = [
  { nombre: 'no-env', archivo: './no-env.mjs', decidir: (m, payload) => m.decidirNoEnv(payload) },
  { nombre: 'sql-solo-lectura', archivo: './sql-solo-lectura.mjs', decidir: (m, payload) => m.decidirSql(payload) },
  { nombre: 'filtro-ado', archivo: './filtro-ado.mjs', decidir: (m, payload) => m.decidirAdo(payload) },
  { nombre: 'filtro-github', archivo: './filtro-github.mjs', decidir: (m, payload) => m.decidirGithub(payload) },
  { nombre: 'test-lock', archivo: './tests-congelados.mjs', decidir: (m, payload, cwd) => m.decidirTestLock(payload, cwd) },
  { nombre: 'guardia-push', archivo: './guardia-push.mjs', decidir: (m, payload, cwd) => m.decidirPush(payload, cwd) },
];

// ───────────────────────────── entrada ─────────────────────────────

function leerStdin(ms = 1500) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let datos = '';
    let listo = false;
    const fin = () => { if (!listo) { listo = true; clearTimeout(t); resolve(datos); } };
    const t = setTimeout(fin, ms);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { datos += c; if (datos.length > MAX_STDIN) fin(); });
    process.stdin.on('end', fin);
    process.stdin.on('error', fin);
  });
}

function campo(obj, ...claves) {
  for (const k of claves) if (obj && typeof obj === 'object' && obj[k] !== undefined) return obj[k];
  return undefined;
}

function redactar(s) {
  return String(s)
    // También los tokens cortados (un mensaje de error de JSON.parse cita solo un trozo).
    .replace(/gh[pousr]_[A-Za-z0-9]{4,}/g, '[REDACTADO]')
    .replace(/github_pat_[A-Za-z0-9_]{4,}/g, '[REDACTADO]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTADO]')
    .replace(/((?:bearer|basic)\s+)[A-Za-z0-9+/=._-]{8,}/gi, '$1[REDACTADO]')
    .replace(/(https?:\/\/)[^\s/@"']+@/gi, '$1[REDACTADO]@')
    .replace(/((?:password|passwd|pwd|secret|token|apikey|api_key|pat)\s*[=:]\s*)[^\s"',;]+/gi, '$1[REDACTADO]')
    // PAT de Azure DevOps (52 caracteres en base32, o el formato nuevo de 84) y otras cadenas largas.
    .replace(/(?<![A-Za-z0-9])[a-z2-7]{52}(?![A-Za-z0-9])/g, '[REDACTADO]')
    .replace(/(?<![A-Za-z0-9])[A-Za-z0-9]{60,}(?![A-Za-z0-9])/g, '[REDACTADO]');
}

// Primero redacta y después recorta: un token cortado a la mitad ya no se reconocería.
const recortar = (v, n = 200) => {
  const s = redactar(String(v ?? ''));
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

// ───────────────────────────── preToolUse ─────────────────────────────

const deny = (motivo) => ({ permissionDecision: 'deny', permissionDecisionReason: motivo });
const borde = (lista) => new RegExp(`(?:^|[^a-z0-9])(?:${lista.join('|')})(?=[^a-z0-9]|$)`, 'i');
const SQL_CRUDO = /sql/i;
const SQL_ESCRITURA_CRUDO = /(?<![\w$#])(?:INSERT|UPDATE|DELETE|MERGE|UPSERT|CREATE|ALTER|DROP|TRUNCATE|RENAME|GRANT|REVOKE|COMMENT|BEGIN|DECLARE|CALL|EXEC|EXECUTE|COMMIT|FLASHBACK|PURGE|LOCK|ANALYZE|AUDIT|HOST|LIQUIBASE|LOAD|DATAPUMP)(?![\w$#])|(?:^|[\s"'\\])@@?[\w./\\"]/i;
const ADO_CRUDO = /(?:^|[^a-z0-9])(?:ado|azdo)(?=[^a-z0-9]|$)|azure[-_]?devops|wit_|work[_-]?items?|(?<![\w-])az\s+(?:boards|repos|pipelines|devops|artifacts)(?![\w-])|dev\.azure\.com|visualstudio\.com/i;
const ADO_ESCRITURA_CRUDO = borde(['create', 'update', 'add', 'link', 'unlink', 'delete', 'remove', 'close', 'set', 'assign',
  'comment', 'post', 'move', 'run', 'queue', 'approve', 'reject', 'merge', 'complete', 'abandon', 'upload', 'patch', 'put', 'publish']);
const GITHUB_CRUDO = /(?:^|[^a-z0-9.-])gh(?:\.exe)?(?=[^a-z0-9.-]|$)|github/i;
const GITHUB_ESCRITURA_CRUDO = borde(['create', 'edit', 'comment', 'review', 'merge', 'close', 'ready', 'reopen', 'delete', 'update',
  'add', 'reply', 'resolve', 'submit', 'push', 'fork', 'mutation', 'post', 'patch', 'put', 'upload', 'set', 'remove', 'rename',
  'transfer', 'lock', 'unlock', 'write', 'rerun', 'cancel', 'approve', 'dismiss']);
// En el texto crudo, las barras invertidas de Windows vienen escapadas (\\) dentro del JSON.
const LOCKS_CRUDO = /\.ai[\\/]+(?:locks|baselines)(?![\w-])/i;
const SECRETO_CRUDO = /HU_ADO_PAT|AZURE_DEVOPS_EXT_PAT|SYSTEM_ACCESSTOKEN|get-access-token|(?<![\w.-])gh(?:\.exe)?\s+auth\s+token|--show-token|\.hu-kit(?![\w-])|(?<![\w$])env:|printenv|GetEnvironmentVariables|HKCU|HKEY_CURRENT_USER/i;

// Respaldo de preToolUse cuando la llamada no se pudo leer o una regla falló: mejor bloquear de más que
// dejar pasar sin revisar un .env, un token, un push, un cambio en la BD, una escritura en ADO o en GitHub, o
// un cambio en los locks del kit.
function respaldoPreToolUse(crudo, motivo) {
  const porQue = `no se pudo revisar la llamada (${recortar(motivo, 120)})`;
  if (/\.env\b/i.test(crudo)) {
    return deny(`[Kit HU] Regla no-env: ${porQue}, así que se bloquea toda acción que mencione .env.`);
  }
  if (SECRETO_CRUDO.test(crudo)) {
    return deny(`[Kit HU] Regla de secretos: ${porQue}, así que se bloquea toda acción que mencione tokens, el entorno o la carpeta de secretos. Los scripts del kit (ado.mjs) los usan sin mostrarlos.`);
  }
  if (/\bgit\b[\s\S]*\bpush\b/i.test(crudo)) {
    return deny(`[Kit HU] Push bloqueado: ${porQue}. Si de todos modos hay que empujar, que lo haga el dev a mano.`);
  }
  if (SQL_CRUDO.test(crudo) && SQL_ESCRITURA_CRUDO.test(crudo)) {
    return deny(`[Kit HU] SQL de solo lectura: ${porQue} y menciona SQL con palabras de escritura. El kit solo permite consultas (SELECT, DESCRIBE). Cualquier cambio en la BD lo hace un humano.`);
  }
  if (ADO_CRUDO.test(crudo) && ADO_ESCRITURA_CRUDO.test(crudo)) {
    return deny(`[Kit HU] Escritura directa en ADO: ${porQue} y parece una escritura en ADO. En el kit, ADO se escribe solo con los comandos de ado.mjs (task-crear, actualizar, comentar, testcase-crear), que validan el texto con el filtro de publicación y aceptan --dry-run.`);
  }
  if (GITHUB_CRUDO.test(crudo) && GITHUB_ESCRITURA_CRUDO.test(crudo)) {
    return deny(`[Kit HU] Escritura directa en GitHub: ${porQue} y parece una escritura en GitHub. En el kit, GitHub se escribe solo con pr.mjs (crear, responder), que valida el texto con el filtro de publicación y acepta --dry-run.`);
  }
  if (LOCKS_CRUDO.test(crudo)) {
    return deny(`[Kit HU] Tests congelados: ${porQue} y menciona .ai/locks o .ai/baselines, que cambia solo el dev.`);
  }
  return {};
}

// Pasa la llamada por las reglas. Devuelve { salida, regla, error }.
async function decidirPreToolUse(payload, crudo, cwd) {
  let error;
  for (const regla of REGLAS) {
    let d;
    try {
      const modulo = await import(regla.archivo);
      d = await regla.decidir(modulo, payload, cwd);
    } catch (e) {
      const motivo = `${regla.nombre}: ${e?.message ?? e}`;
      error ??= motivo;
      const r = respaldoPreToolUse(crudo, motivo);
      if (r.permissionDecision) return { salida: r, regla: `${regla.nombre} (respaldo)`, error };
      continue;
    }
    if (d?.permissionDecision === 'deny') {
      return { salida: { permissionDecision: 'deny', permissionDecisionReason: String(d.permissionDecisionReason ?? '[Kit HU] Bloqueado.') }, regla: regla.nombre, error };
    }
  }
  return { salida: {}, error };
}

// ───────────────────────────── sessionStart ─────────────────────────────

const existe = (abs) => { try { fs.accessSync(abs); return true; } catch { return false; } };
const leer = (abs) => { try { return fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''); } catch { return null; } };

// Carpeta .git real: la carpeta, o la que nombra el archivo .git de un worktree o submódulo.
function carpetaGit(dotGit, dir) {
  try {
    if (fs.statSync(dotGit).isDirectory()) return dotGit;
  } catch { return null; }
  const m = (leer(dotGit) ?? '').match(/^gitdir:\s*(.+)$/m);
  return m ? path.resolve(dir, m[1].trim()) : null;
}

// Repo git que contiene la carpeta, la rama y el perfil del kit más cercano (sin salir del repo).
function contextoRepo(cwd) {
  let dir = path.resolve(cwd);
  let perfil = null;
  for (;;) {
    if (!perfil) {
      const confirmable = path.join(dir, '.ai', 'repo-profile.json');
      const propuesto = path.join(dir, '.ai', 'repo-profile.proposed.json');
      if (existe(confirmable)) {
        let confirmado = false;
        try { confirmado = JSON.parse(leer(confirmable) ?? '')?.confirmed === true; } catch { /* perfil ilegible: no está confirmado */ }
        perfil = confirmado ? 'confirmado' : 'propuesto';
      } else if (existe(propuesto)) perfil = 'propuesto';
    }
    const dotGit = path.join(dir, '.git');
    if (existe(dotGit)) {
      const gitDir = carpetaGit(dotGit, dir);
      const head = gitDir ? (leer(path.join(gitDir, 'HEAD')) ?? '').trim() : '';
      const rama = head.match(/^ref:\s*refs\/heads\/(.+)$/)?.[1] ?? null;
      return { raiz: dir, rama, separado: Boolean(head) && !rama, perfil };
    }
    const arriba = path.dirname(dir);
    if (arriba === dir) return null;
    dir = arriba;
  }
}

function decidirSessionStart(cwd) {
  const repo = contextoRepo(cwd);
  if (!repo) return {};
  const hu = repo.rama?.match(RAMA_HU)?.[1] ?? null;
  if (!repo.perfil && !hu) return {};
  const rama = repo.rama ? recortar(repo.rama, 80) : null;
  const textoRama = rama ? `Rama ${rama}${hu ? ` (HU ${hu})` : ' (sin HU)'}.` : (repo.separado ? 'HEAD separado (sin rama).' : 'Sin rama.');
  const perfil = repo.perfil ?? 'ausente';
  const pista = perfil === 'confirmado' ? '' : ` (${perfil === 'ausente' ? 'créalo' : 'confírmalo'} con /hu:repo-preparar)`;
  return {
    additionalContext: `[Kit HU] Kit activo. ${textoRama} Perfil: ${perfil}${pista}. Usa /hu:estado para ver en qué paso estás y el siguiente comando.`,
  };
}

// ───────────────────────────── agentStop ─────────────────────────────

// Nunca deja al agente atrapado: ante un error, {} (termina).
async function decidirStop(payload, cwd, info) {
  try {
    const { decidirAgentStop } = await import('./agent-stop.mjs');
    const d = decidirAgentStop(payload, cwd, info);
    return d?.decision === 'block' ? { decision: 'block', reason: String(d.reason ?? '[Kit HU] Los tests están en rojo.') } : {};
  } catch (e) {
    info.error = e?.message ?? String(e);
    return {};
  }
}

// ───────────────────────────── depuración ─────────────────────────────

function registrarDepuracion(registro) {
  if (process.env.HU_KIT_DEBUG !== '1') return;
  try {
    const raizDatos = process.env.COPILOT_PLUGIN_DATA || process.env.CLAUDE_PLUGIN_DATA || os.tmpdir();
    const dir = path.join(raizDatos, 'hu-kit');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'debug.jsonl'), `${JSON.stringify(registro)}\n`);
  } catch (e) {
    process.stderr.write(`[hu-kit] no pude registrar la depuración: ${e?.code ?? e?.message ?? e}\n`);
  }
}

// ───────────────────────────── principal ─────────────────────────────

let crudoLeido = '';

async function main() {
  const crudo = await leerStdin();
  crudoLeido = crudo;
  let payload = {};
  let errorJson;
  if (crudo.trim()) { try { payload = JSON.parse(crudo); } catch (e) { errorJson = `JSON inválido o incompleto: ${e.message}`; } }
  const cwdPayload = campo(payload, 'cwd');
  const cwd = typeof cwdPayload === 'string' && cwdPayload ? cwdPayload : process.cwd();

  let salida = {};
  let regla;
  let error = errorJson;
  const info = {};
  if (evento === 'preToolUse') {
    if (!errorJson && (payload === null || typeof payload !== 'object' || Array.isArray(payload))) {
      error = 'la llamada no es un objeto JSON';
    }
    if (error) salida = respaldoPreToolUse(crudo, error);
    else ({ salida, regla, error } = await decidirPreToolUse(payload, crudo, cwd));
  } else if (evento === 'sessionStart') {
    try { salida = decidirSessionStart(cwd); } catch (e) { error = e?.message ?? String(e); salida = {}; }
  } else if (evento === 'agentStop' && !errorJson && payload && typeof payload === 'object' && !Array.isArray(payload)) {
    salida = await decidirStop(payload, cwd, info);
    error ??= info.error;
  }

  // Un fallo al registrar nunca cambia la decisión.
  try {
    registrarDepuracion({
      ts: new Date().toISOString(),
      evento,
      toolName: recortar(campo(payload, 'toolName', 'tool_name') ?? '', 120) || undefined,
      decision: salida.permissionDecision ?? salida.decision ?? (salida.additionalContext ? 'contexto' : 'pasa'),
      regla,
      hu: info.hu,
      detalle: info.motivo || info.gate ? recortar([info.motivo, info.gate && `gate: ${info.gate}`].filter(Boolean).join('; ')) : undefined,
      motivo: salida.permissionDecisionReason || salida.reason ? recortar(salida.permissionDecisionReason ?? salida.reason) : undefined,
      error: error ? recortar(error) : undefined,
    });
  } catch { /* sin efecto */ }
  return JSON.stringify(salida);
}

// Se imprime un único objeto JSON y se sale con 0 después de vaciar stdout.
main()
  .catch((e) => {
    process.stderr.write(`[hu-kit] error: ${e?.message ?? e}\n`);
    if (evento !== 'preToolUse') return '{}';
    try { return JSON.stringify(respaldoPreToolUse(crudoLeido, e?.message ?? String(e))); } catch { return '{}'; }
  })
  .then((texto) => process.stdout.write(texto, () => process.exit(0)));
