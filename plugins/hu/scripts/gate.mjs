#!/usr/bin/env node
// Gate determinista: responde "¿esto está bien?" sin LLM y sin dependencias (Node >= 26).
// Vive en el plugin `hu` del kit HU (<plugin>/scripts/gate.mjs) y trabaja sobre el repo abierto.
// Viene de la fábrica Clean-Architecture_Agent (kit/.ai/scripts/gate.mjs).
//
//   node <plugin>/scripts/gate.mjs --mode fast|full [--project <nombre>] [--hu <id>] [--base <ref>] [--out <archivo>]
//        [--only <paso>[,<paso>...]] [--timeout <segundos por paso>] [--root .] [--profile <p>] [--config <equipo.json>]
//   node <plugin>/scripts/gate.mjs --fingerprint [--out <archivo>] [--root .] [--profile <p>]
//        → { head, diffSha256, tree } del árbol de trabajo: si no coinciden con los del reporte, el reporte es viejo.
//   node <plugin>/scripts/gate.mjs --fingerprint --rev <commit> [--root .] [--profile <p>]
//        → { commit, tree } de un commit. `tree` es la huella de contenido: un commit con exactamente lo que
//          verificó el gate tiene el mismo `tree` que el reporte, aunque el gate corriera antes del commit.
//          La usa la guardia de push (scripts/hooks/guardia-push.mjs).
//
// Pasos fast: locks, suppressions, build, format, lint, test (+ architecture en .NET), openapi, contrato.
// Pasos full: los de fast + coverage, e2e, stryker, semgrep, gitleaks (una herramienta opcional ausente queda skipped).
//
// contrato: el contrato de un endpoint que ya existía en la base no se cambia nunca. Por cada openapiSpecs del
//   perfil compara el spec con su versión en el merge-base (git show <merge-base>:<ruta>). Con oasdiff en el PATH
//   usa `oasdiff changelog -f json`, donde solo pasa la entrada endpoint-added. Sin oasdiff, en specs JSON usa el
//   comparador propio: cada operación (ruta + método) que existía tiene que seguir siendo equivalente, con los
//   $ref locales resueltos (también los de discriminator.mapping y, en OpenAPI 3.1, con las claves hermanas de
//   $ref), sin textos de documentación ni orden de claves, y con lo que hereda de afuera: parámetros del path
//   item, seguridad global, la ruta de servers (3.x) o basePath, consumes y produces (Swagger 2.0). Compara por
//   pares de nodos (bisimulación): un grafo de schemas muy conectado no explota, y en el gate corre en un hilo con
//   más pila. Un spec YAML sin oasdiff da error. Un spec que no estaba en la base pasa.
// coverage: corre commands.coverage del proyecto y lee coverageReport (Cobertura XML, lcov.info o el
//   coverage-summary.json de Istanbul; admite globs). Con varios reportes (uno por proyecto de tests de .NET, y
//   cada uno trae todos los ensamblados que carga) los une por archivo y línea: una línea cuenta una vez y está
//   cubierta si tiene hits en alguno. Si alguno no trae el detalle por línea (coverage-summary.json), da error y
//   pide un reporte combinado. Falla si la cobertura de líneas queda bajo coverageMin del proyecto o, si no lo
//   tiene, bajo gate.coberturaMinima de equipo.json (90 por defecto). equipo.json es el del plugin
//   (config/equipo.json), o el que indiquen --config o HU_EQUIPO_CONFIG.
//
// Los nombres de proyecto del perfil son únicos: si hay repetidos, el gate da config-error.
// Cada paso: { id, project?, status: pass|fail|error|skipped, exitCode, durationMs, reason?, tail?, failures? }.
//   fail = el código no cumple (lo repara el agente) · error = configuración o entorno (lo resuelve un humano).
//   Es error, por ejemplo, un comando que no existe o un ejecutable que Windows bloqueó (Control de
//   aplicaciones o Smart App Control): eso no lo arregla tocar el código, lo resuelve el dev o TI.
//   `test` es obligatorio: da error, no skipped, si el perfil no tiene commands.test, si un proyecto .NET
//   no tiene ningún .csproj de tests o si el comando no ejecuta ningún test. Sin tests no hay gate en
//   verde (y la guardia de push no deja empujar).
//
// Base del diff (supresiones, contrato, semgrep, gitleaks y el --since de Stryker.NET): --base si se pasa. Si no,
// la primera que exista de las ramas del equipo, ramas.feature.base y ramas.dummy.base de equipo.json (por
// defecto develop y main). Una rama con el prefijo de ramas.dummy.prefijo (dummy/) sale de ramas.dummy.base y
// cualquier otra (también feature/*, HEAD suelto o sin rama) de ramas.feature.base; después va la del otro tipo.
// De cada una, primero origin/<base> y después <base>. Con las bases por defecto:
//   dummy/*        → origin/main, main, origin/develop, develop
//   cualquier otra → origin/develop, develop, origin/main, main
// Si el equipo cambió las bases y no existe ninguna, develop y main del kit quedan de respaldo, con un aviso en
// `avisos` del reporte; también hay aviso si la base es la del otro tipo. El diff es contra el merge-base de esa
// base y HEAD: solo cuenta lo que agregó la rama. Sin ninguna de esas ramas, los pasos del diff quedan skipped
// ("sin base: …"; pasar --base). Si equipo.json no se puede leer o sus ramas no son válidas, dan error.
//
// Salida: JSON compacto en stdout y el mismo reporte en --out, en <carpeta de la HU>/_ai/gate-report.json
// (--hu) o en .ai/gate-report.json. Exit 0 todo pasa · 1 algún fail · 2 algún error, o falta perfil o
// configuración. Como repo.mjs, funciona desde cualquier carpeta del workspace y las rutas de salida son
// relativas a la raíz. Los comandos salen del perfil confirmado y corren con cwd = raíz del proyecto.
//
// Se puede importar sin ejecutar la CLI (los tests usan el comparador de contratos y los lectores de cobertura).

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, mkdirSync, mkdtempSync, rmSync, copyFileSync, accessSync, realpathSync, utimesSync, constants } from 'node:fs';
import { join, relative, resolve, sep, posix, dirname, isAbsolute, delimiter, extname } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir, homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_SCRIPT = join(SCRIPT_DIR, 'repo.mjs');
// El lint vive en la skill api-practices del mismo plugin. Las otras rutas son las del kit anterior
// (copiado dentro de cada repo), por compatibilidad.
const LINT_OPENAPI = 'skills/api-practices/scripts/lint-openapi.mjs';
const LINT_OPENAPI_LEGACY = '.claude/skills/api-practices/scripts/lint-openapi.mjs';
const WIN = process.platform === 'win32';
// Configuración del equipo (gate.coberturaMinima). --config o HU_EQUIPO_CONFIG apuntan a otro archivo.
const EQUIPO_POR_DEFECTO = resolve(SCRIPT_DIR, '..', 'config', 'equipo.json');
const COBERTURA_MINIMA_POR_DEFECTO = 90;

export const FAST_STEPS = ['locks', 'suppressions', 'build', 'format', 'lint', 'test', 'architecture', 'openapi', 'contrato'];
export const FULL_STEPS = [...FAST_STEPS, 'coverage', 'e2e', 'stryker', 'semgrep', 'gitleaks'];
// Si falla el build, estos pasos del mismo proyecto no aportan nada: quedan skipped.
const NEEDS_BUILD = new Set(['test', 'architecture', 'coverage', 'e2e', 'stryker']);

const DEFAULT_TIMEOUT_S = 900;
const MAX_TIMEOUT_S = 2_147_483; // setTimeout admite hasta 2^31-1 ms
const TAIL_LINES = 40;
const MAX_LINE = 300;
const MAX_FAILURES = 10;
const MAX_FINDINGS = 40;
const KEEP_BYTES = 2 * 1024 * 1024;
const CLOSE_GRACE_MS = 2000;
const NOT_FOUND = new Set([127, 9009]); // sh (127) y lotes de cmd (9009)
// cmd.exe sale con 1 y un mensaje traducido cuando no encuentra un comando (p. ej. el binario de un script npm).
const CMD_NOT_RECOGNIZED = /is not recognized as an internal or external command|no se reconoce como un comando interno o externo|não é reconhecido como um comando interno|n'est pas reconnu en tant que commande interne|non è riconosciuto come comando interno|ist entweder falsch geschrieben oder/i;
const LEAKS_EXIT = 3; // gitleaks usa 1 para leaks y para errores: --exit-code los separa
// Windows bloqueó un ejecutable que lanzó el comando: Control de aplicaciones (WDAC) o Smart App Control
// (Win32 4551, HRESULT 0x800711C7) o una directiva de grupo, AppLocker o SRP (Win32 1260). En el piloto
// (2026-11-26) le pasó al .exe de los tests de integración. El mensaje sale en el idioma de Windows, y si
// cmd lo escribe en su página de códigos, la vocal con tilde llega como U+FFFD: por eso "bloque." y "est.".
const BLOQUEO_WINDOWS = new RegExp([
  String.raw`Win32Exception \((?:4551|1260)\)`,
  String.raw`0x800711C7`,
  String.raw`An Application Control policy has blocked this file`,
  String.raw`Una directiva de Control de aplicaciones bloque. este archivo`,
  String.raw`This program is blocked by group policy`,
  String.raw`Este programa est. bloqueado por una directiva de grupo`,
].join('|'), 'i');
const MOTIVO_BLOQUEO = 'Windows bloqueó un ejecutable que lanzó el comando (Control de aplicaciones, Smart App Control o una directiva de grupo). '
  + 'Es un bloqueo del entorno, no un fallo del código: no se repara cambiando el código. Lo resuelve el dev o TI, autorizando ese ejecutable en la directiva.';

// Entorno fijo para los subprocesos: sin colores, sin prompts, en inglés y sin procesos de MSBuild o
// VBCSCompiler que sobrevivan al build (son los que dejan pipes abiertos y procesos huérfanos).
const CHILD_ENV = {
  CI: 'true', NO_COLOR: '1', DOTNET_NOLOGO: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_CLI_UI_LANGUAGE: 'en',
  MSBUILDDISABLENODEREUSE: '1', UseSharedCompilation: 'false', SEMGREP_ENABLE_VERSION_CHECK: '0',
};
const DROPPED_ENV = new Set([...Object.keys(CHILD_ENV), 'FORCE_COLOR'].map((k) => (WIN ? k.toUpperCase() : k)));

// Supresiones que no pueden entrar en el diff. `tests`: solo cuenta en archivos de test (evita falsos
// positivos como el .skip() de Mongoose o TypeORM; el .Skip() de LINQ no coincide porque se distingue mayúscula).
const SUPPRESSIONS = [
  { id: '#pragma warning disable', re: /#pragma\s+warning\s+disable\b/, in: ['cs'] },
  { id: 'SuppressMessage', re: /SuppressMessage(?:Attribute)?\b/, in: ['cs'] },
  { id: 'ExcludeFromCodeCoverage', re: /\bExcludeFromCodeCoverage(?:Attribute)?\b/, in: ['cs'] },
  { id: '#nullable disable', re: /#nullable\s+disable\b/, in: ['cs'] },
  { id: 'ReSharper disable', re: /\/\/\s*ReSharper\s+disable\b/, in: ['cs', 'js'] },
  { id: 'Skip =', re: /\bSkip\s*=\s*[@$]*"|\bSkip(?:Unless|When)\s*=|\[[^\]]*\bSkip\s*=/, in: ['cs'], tests: true },
  { id: '[Ignore', re: /\[\s*Ignore\b|,\s*Ignore\s*[(\]]/, in: ['cs'], tests: true },
  { id: '<NoWarn>', re: /<NoWarn\b|\bNoWarn\s*=\s*"/, in: ['msbuild'] },
  { id: 'TreatWarningsAsErrors>false', re: /<TreatWarningsAsErrors\b[^>]*>\s*false\b/i, in: ['msbuild'] },
  { id: 'severidad rebajada', re: /\.severity\s*=\s*(none|silent|suggestion)\b/i, in: ['editorconfig'] },
  { id: 'eslint-disable', re: /\beslint-disable\b/, in: ['js'] },
  { id: '@ts-ignore', re: /@ts-ignore\b/, in: ['js'] },
  { id: '@ts-nocheck', re: /@ts-nocheck\b/, in: ['js'] },
  { id: '@ts-expect-error', re: /@ts-expect-error\b/, in: ['js'] },
  { id: 'coverage ignore', re: /\b(istanbul|c8|v8)\s+ignore\b/, in: ['js'] },
  { id: '.only(', re: /\.only(?:\.each)?\s*\(/, in: ['js'], tests: true },
  { id: '.skip(', re: /\.skip(?:\.each|If)?\s*\(/, in: ['js'], tests: true },
  { id: 'xit(/xdescribe(', re: /\bx(?:it|describe|test)\s*\(/, in: ['js'], tests: true },
  { id: 'NOSONAR', re: /\bNOSONAR\b/, in: 'any' },
  { id: 'nosemgrep', re: /\bnosemgrep\b/, in: 'any' },
  { id: 'gitleaks:allow', re: /gitleaks:allow\b/, in: 'any' },
];
const LANGS = [
  ['cs', /\.(cs|razor|cshtml)$/i],
  ['js', /\.(js|jsx|ts|tsx|mjs|cjs|mts|cts|vue|svelte)$/i],
  ['msbuild', /\.(csproj|vbproj|fsproj|props|targets)$/i],
  ['editorconfig', /(^|\/)\.editorconfig$|\.globalconfig$/i],
];
const DOC_FILE = /\.(md|markdown|txt|rst|adoc)$/i;
// El propio kit (.ai, .claude, .github) contiene estos patrones como texto y lo protegen los locks y hooks.
const KIT_DIR = /^\.(ai|claude|github)\//;
const TEST_DIR = /(^|[.\-_])(tests?|specs?|e2e|__tests__)([.\-_]|$)/i;
const TEST_DIR_PASCAL = /[a-z]Tests?([.\-_]|$)/;
const TEST_FILE = /\.(test|spec|e2e|e2e-spec)\.[cm]?[jt]sx?$|Tests?\.cs$/;
const ARCH_TESTS = /(^|[.\-_])arch(itecture)?[.\-_]?tests?\.csproj$/i;
// Salidas de las herramientas que corre el gate: no entran en la huella ni en el escaneo del diff.
const TOOL_OUTPUTS = ['**/gate-report.json', '**/StrykerOutput/**', '**/.stryker-tmp/**', '**/TestResults/**'];
const PROJECT_OUTPUTS = ['reports/stryker-incremental.json', 'reports/mutation/**', 'coverage/**'];
// Configuración del kit, no código del producto: el perfil puede quedar local (sin versionar) y no debe
// entrar en el diff ni en la huella. Si contara, el commit con el código verificado nunca coincidiría con
// el reporte (piloto del 2026-11-26). Los locks y los baselines de .ai/ sí cuentan: son decisiones versionadas.
const KIT_FILES = ['**/.ai/repo-profile.json', '**/.ai/repo-profile.proposed.json'];

const STRYKER_JS_CONFIGS = ['stryker', '.stryker'].flatMap((b) => ['conf', 'config'].flatMap((m) => ['json', 'js', 'mjs', 'cjs'].map((e) => `${b}.${m}.${e}`)));
const STRYKER_NET_CONFIGS = ['stryker-config.json', 'stryker-config.yaml', 'stryker-config.yml'];
const SEMGREP_CONFIGS = ['.semgrep.yml', '.semgrep.yaml', '.semgrep'];

// Patrón de ansi-regex: CSI, OSC y demás secuencias de escape.
const ANSI = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

// ───────────────────────────── utilidades ─────────────────────────────

const toPosix = (p) => p.split(sep).join('/');
const list = (v) => (v === undefined || v === true ? [] : [].concat(v));
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const clip = (s, n = MAX_LINE) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const isUnder = (file, dir) => dir === '.' || file === dir || file.startsWith(`${dir}/`);

function readText(abs) {
  try { return readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''); } catch { return null; }
}

function readJson(abs) {
  const text = readText(abs);
  if (text == null) return null;
  try { return JSON.parse(text); } catch { return null; }
}

const isDir = (abs) => { try { return statSync(abs).isDirectory(); } catch { return false; } };

const VALUE_FLAGS = ['mode', 'project', 'hu', 'base', 'out', 'timeout', 'root', 'profile', 'rev', 'config'];
const BOOLEAN_FLAGS = new Set(['fingerprint']);
const KNOWN_FLAGS = new Set([...VALUE_FLAGS, ...BOOLEAN_FLAGS, 'only']);

// Acepta "--clave valor" y "--clave=valor". Los repetidos se acumulan (--only a --only b). Todo lo demás
// (flags desconocidas o argumentos sueltos) se devuelve en `unknown`: un error de tipeo no se ignora en silencio.
function parseArgs(argv) {
  const flags = {};
  const unknown = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { unknown.push(a); continue; }
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    let value;
    if (eq > 0) value = a.slice(eq + 1);
    else {
      const next = argv[i + 1];
      value = BOOLEAN_FLAGS.has(key) || next === undefined || next.startsWith('--') ? true : (i++, next);
    }
    if (!KNOWN_FLAGS.has(key)) { unknown.push(`--${key}`); continue; }
    flags[key] = key in flags ? [].concat(flags[key], value) : value;
  }
  return { flags, unknown };
}

const ROOT_MARKERS = ['.ai/repo-profile.json', '.ai/repo-profile.proposed.json', '.ai/scripts/repo.mjs', '.ai/scripts/gate.mjs'];

function discoverRoot(start) {
  let dir = resolve(start);
  for (;;) {
    if (ROOT_MARKERS.some((m) => existsSync(join(dir, m)))) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function stripAnsi(text) {
  return text.replace(ANSI, '').replace(CONTROL, '');
}

// Líneas limpias: sin ANSI y, en las barras de progreso que reescriben con "\r", solo lo último que se ve.
function cleanLines(text) {
  return stripAnsi(text.replace(/\r\n/g, '\n')).split('\n')
    .map((l) => { const s = l.replace(/\r+$/, ''); return s.slice(s.lastIndexOf('\r') + 1).trimEnd(); });
}

// Las rutas absolutas del workspace se acortan a relativas: en .NET cada línea repite la raíz completa.
function relativize(text, root) {
  const prefixes = [...new Set([root, toPosix(root)])].map((p) => (p.endsWith(sep) || p.endsWith('/') ? p : `${p}${p.includes('\\') ? '\\' : '/'}`));
  return prefixes.reduce((t, p) => t.replace(new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), WIN ? 'gi' : 'g'), ''), text);
}

function tailOf(text) {
  const lines = cleanLines(text);
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.slice(-TAIL_LINES).map((l) => clip(l));
}

function executableIn(dir, name) {
  const pathext = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  // En Windows solo se ejecutan extensiones de PATHEXT; "node.exe" ya la trae.
  const exts = !WIN ? [''] : pathext.some((e) => name.toLowerCase().endsWith(e.toLowerCase())) ? [''] : pathext;
  for (const ext of exts) {
    const p = resolve(dir, name + ext);
    try {
      if (!statSync(p).isFile()) continue;
      if (!WIN) accessSync(p, constants.X_OK);
      return p;
    } catch { /* siguiente */ }
  }
  return null;
}

function which(name) {
  for (const dir of (process.env.PATH || '').split(delimiter).filter(Boolean)) {
    const found = executableIn(dir.replace(/^"|"$/g, ''), name);
    if (found) return found;
  }
  return null;
}

const SHELL_BUILTINS = new Set(('. : [ alias assoc bg break call cd chdir cls color command continue copy date del dir echo eval exec exit '
  + 'export false fg for ftype getopts goto hash if jobs kill md mkdir mklink move path pause popd printf prompt pushd pwd rd read '
  + 'readonly rem ren rename return rmdir set setlocal endlocal shift start test time times title trap true type ulimit umask '
  + 'unalias unset ver verify vol wait').split(' '));

// Segmentos de un comando separados por &&, ||, |, ; o & fuera de comillas.
function commandSegments(command) {
  const segments = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) { if (c === quote) quote = null; current += c; continue; }
    if (c === '"' || (!WIN && c === "'")) { quote = c; current += c; continue; }
    // "2>&1" es una redirección, no un separador.
    if (c === '&' && /[<>]$/.test(current)) { current += c; continue; }
    if ('&|;'.includes(c)) { segments.push(current); current = ''; if (command[i + 1] === c) i++; continue; }
    current += c;
  }
  segments.push(current);
  return segments.map((s) => s.trim().replace(/^\(+\s*/, '')).filter(Boolean);
}

// Primer ejecutable de cada segmento que no existe (motivo) o null. `cmd /c` devuelve 1 (no 9009) y un
// mensaje traducido cuando no encuentra el comando: por eso se verifica antes de ejecutar.
function missingExecutable(command, cwd) {
  let dirChanged = false;
  for (const segment of commandSegments(command)) {
    const m = segment.match(/^"([^"]+)"|^'([^']+)'|^([^\s<>()]+)/);
    const token = m?.[1] ?? m?.[2] ?? m?.[3];
    if (!token || token.includes('=') || token.includes('%') || token.includes('$')) continue;
    const lower = token.toLowerCase();
    if (SHELL_BUILTINS.has(lower)) { if (['cd', 'chdir', 'pushd', 'popd'].includes(lower)) dirChanged = true; continue; }
    if (WIN && /^\.\.?\//.test(token)) return `${token} (cmd.exe no ejecuta rutas que empiezan con ./)`;
    if (/[\\/]/.test(token)) {
      if (!dirChanged && !executableIn(cwd, token)) return token;
      continue;
    }
    if (WIN && !dirChanged && executableIn(cwd, token)) continue;
    if (!which(token)) return token;
  }
  return null;
}

// Un .cmd/.bat en Windows solo corre con shell; el resto se ejecuta directo, sin pasar por el shell.
function toolInvocation(exe, args) {
  if (WIN && /\.(cmd|bat)$/i.test(exe)) {
    const q = (a) => (/[\s"&|<>^()%!]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a);
    return { file: [exe, ...args].map(q).join(' '), args: [], shell: true };
  }
  return { file: exe, args, shell: false };
}

// ───────────────────────────── procesos ─────────────────────────────

const running = new Set();
const tempDirs = new Set();

function makeTemp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

function removeTemp(dir) {
  rmSync(dir, { recursive: true, force: true });
  tempDirs.delete(dir);
}

// true = terminado · false = taskkill no pudo · null = no se pudo ejecutar taskkill.
function taskkill(pid) {
  const exe = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'taskkill.exe') : 'taskkill';
  const r = spawnSync(exe, ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  return r.error ? null : r.status === 0;
}

function killTree(child) {
  if (!child.pid) return;
  if (WIN) { if (taskkill(child.pid) === null) child.kill(); } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

// El hijo ya salió pero algo sigue reteniendo su salida: descendientes vivos (un servidor en segundo plano,
// `start /b` ...). En Linux siguen en su grupo de procesos; en Windows se buscan por ParentProcessId y fecha
// de creación (para no tocar un proceso ajeno si el PID se reutilizó). Devuelve cuántos terminó.
function killLeftovers(child, startedAt, exitedAt) {
  if (!WIN) {
    try { process.kill(-child.pid, 'SIGKILL'); return 1; } catch { return 0; }
  }
  const ps = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
  const query = `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${Number(child.pid)}' | ForEach-Object { "$($_.ProcessId) $($_.CreationDate.ToUniversalTime().ToString('o'))" }`;
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', query], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  let killed = 0;
  for (const line of String(r.stdout ?? '').split(/\r?\n/)) {
    const [pid, created] = line.trim().split(' ');
    const t = Date.parse(created);
    if (!/^\d+$/.test(pid ?? '') || !(t >= startedAt - 2000 && t <= exitedAt + 2000)) continue;
    if (taskkill(pid) === true) killed++;
  }
  return killed;
}

// Solo la CLI: importar el módulo no debe cambiar cómo el proceso que lo importa responde a Ctrl+C.
function registrarSenales() {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', ...(WIN ? ['SIGBREAK'] : [])]) {
    process.on(signal, () => {
      for (const child of running) killTree(child);
      for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
      process.exit(130);
    });
  }
}

function childEnv(extra = {}) {
  const inherited = Object.entries(process.env).filter(([k]) => !DROPPED_ENV.has(WIN ? k.toUpperCase() : k));
  return { ...Object.fromEntries(inherited), ...CHILD_ENV, ...extra };
}

// Ejecuta y guarda solo los últimos KEEP_BYTES de salida (stdout y stderr en orden de llegada). Termina
// con 'exit' y espera 'close' a lo sumo CLOSE_GRACE_MS: si un descendiente retiene el pipe, se lo termina.
// Con `stdout: true` devuelve además el stdout completo por separado (para herramientas que imprimen JSON).
function runProcess(file, args, { cwd, timeoutMs, shell = false, env = {}, root = null, stdout = false }) {
  return new Promise((done) => {
    const started = Date.now();
    const chunks = [];
    const outChunks = [];
    let size = 0;
    const keep = (b) => {
      chunks.push(b);
      size += b.length;
      while (size > KEEP_BYTES && chunks.length > 1) size -= chunks.shift().length;
    };
    let finished = false;
    let timedOut = false;
    let child;
    const finish = (exitCode, signal, spawnError = null, leftovers = 0) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      running.delete(child);
      const output = Buffer.concat(chunks).toString('utf8');
      done({
        exitCode, signal, timedOut, spawnError, leftovers, durationMs: Date.now() - started, output: root ? relativize(output, root) : output,
        ...(stdout ? { stdout: Buffer.concat(outChunks).toString('utf8') } : {}),
      });
    };
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    try {
      child = spawn(file, args, {
        cwd, shell, windowsHide: true, detached: !WIN, env: childEnv(env), stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish(null, null, err);
      return;
    }
    running.add(child);
    child.stdout.on('data', (b) => { keep(b); if (stdout) outChunks.push(b); });
    child.stderr.on('data', keep);
    child.on('error', (err) => finish(null, null, err));
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      const exitedAt = Date.now();
      const grace = setTimeout(() => {
        const leftovers = killLeftovers(child, started, exitedAt);
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal, null, leftovers);
      }, CLOSE_GRACE_MS);
      child.on('close', () => { clearTimeout(grace); finish(code, signal); });
    });
  });
}

function git(cwd, args, { buffer = false, input = '', env = {} } = {}) {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', '--no-optional-locks', ...args], {
    cwd, input, encoding: buffer ? 'buffer' : 'utf8', maxBuffer: 1024 * 1024 * 1024, windowsHide: true, timeout: 120_000,
    env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', ...env },
  });
  const stderr = String(r.stderr ?? '');
  const lastError = stderr.trim().split('\n').filter((l) => /fatal|error/i.test(l)).pop() ?? stderr.trim().split('\n').pop() ?? '';
  return { ok: !r.error && r.status === 0, out: r.stdout, stderr, lastError: r.error ? r.error.message : lastError, missing: r.error?.code === 'ENOENT' };
}

// ───────────────────────────── diff y huella ─────────────────────────────

// Ruta de git entre comillas (caracteres especiales) → texto; los escapes octales son bytes UTF-8.
function unquoteGitPath(p) {
  if (!p.startsWith('"')) return p;
  const bytes = [];
  const s = p.slice(1, -1);
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\') { bytes.push(...Buffer.from(s[i], 'utf8')); continue; }
    const c = s[++i];
    if (/[0-7]/.test(c)) { bytes.push(parseInt(s.slice(i, i + 3), 8)); i += 2; }
    else bytes.push(({ n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 })[c] ?? c.charCodeAt(0));
  }
  return Buffer.from(bytes).toString('utf8');
}

// Líneas agregadas de un `git diff -U0`: Map archivo → [{ line, text }]. Cuenta las líneas de cada hunk
// para no confundir un contenido "++ x" (que se ve como "+++ x") con una cabecera.
function parseAddedLines(diff, added) {
  let file = null;
  let addLeft = 0;
  let delLeft = 0;
  let line = 0;
  for (const raw of diff.split('\n')) {
    const l = raw.replace(/\r$/, '');
    if (addLeft > 0 || delLeft > 0) {
      if (l[0] === '+') { if (file) added.get(file).push({ line, text: l.slice(1) }); line++; addLeft--; continue; }
      if (l[0] === '-') { delLeft--; continue; }
      if (l[0] === ' ') { line++; addLeft--; delLeft--; continue; }
      if (l[0] === '\\') continue;
      addLeft = 0; delLeft = 0;
    }
    if (l.startsWith('diff --git ')) { file = null; continue; }
    if (l.startsWith('+++ ')) {
      // Si la ruta tiene espacios, git agrega un TAB separador al final (un TAB real del nombre va escapado).
      const p = unquoteGitPath(l.slice(4).replace(/\t$/, ''));
      file = p === '/dev/null' ? null : p.replace(/^b\//, '');
      if (file && !added.has(file)) added.set(file, []);
      continue;
    }
    const h = l.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (h) {
      delLeft = h[1] === undefined ? 1 : Number(h[1]);
      line = Number(h[2]);
      addLeft = h[3] === undefined ? 1 : Number(h[3]);
    }
  }
  return added;
}

function isBinary(buf) {
  return buf.subarray(0, 8000).includes(0);
}

// Globs excluidos de la huella y del escaneo: el reporte, las salidas de las herramientas que corre el gate
// (también el coverageReport de cada proyecto, que el paso coverage regenera) y la carpeta _ai de las HU
// (plan.json, progress.md... cambian después de cada gate sin tocar código).
function diffExcludes(root, profile, outAbs) {
  const out = [...TOOL_OUTPUTS, ...KIT_FILES, `**/${profile?.docs?.aiSubdir || '_ai'}/**`];
  for (const p of profile?.projects ?? []) {
    const r = (p.root ?? '.').replace(/\/+$/, '');
    out.push(...PROJECT_OUTPUTS.map((g) => (r === '.' ? g : `${r}/${g}`)));
    const report = typeof p.coverageReport === 'string' ? toPosix(p.coverageReport.trim()).replace(/^(\.\/)+/, '') : '';
    if (report && !isAbsolute(report) && !report.split('/').includes('..')) out.push(r === '.' ? report : `${r}/${report}`);
  }
  if (outAbs) {
    const rel = relative(root, outAbs);
    if (rel && !isAbsolute(rel) && !rel.startsWith('..')) out.push(toPosix(rel));
  }
  return [...new Set(out)];
}

// Saca del índice temporal `env` las rutas excluidas (-f: es un índice temporal). Las exclusiones nunca van a
// `git add`: si una empieza con una carpeta que existe y está en .gitignore (coverage/** en Node), git sale con 1
// aunque el pathspec sea de exclusión. Por eso se agrega todo y después se quitan.
function quitarExcluidos(root, excludes, env) {
  const rm = git(root, ['rm', '-r', '-f', '-q', '--cached', '--ignore-unmatch', '--', ...excludes.map((e) => `:(glob)${e}`)], { env });
  return rm.ok ? null : `git rm --cached falló: ${rm.lastError}`;
}

// Huella de contenido: id del árbol de git de la carpeta del workspace, sin las rutas excluidas. Para el árbol
// de trabajo equivale a lo que dejaría un `git add -A` + commit; para un commit (`rev`), a su contenido. Si el
// gate verificó el árbol de trabajo y después se commitea tal cual, los dos ids coinciden. Usa un índice
// temporal propio (el real no se toca); como `git add`, deja en .git/objects los blobs y árboles que calcula.
// Copia el índice de git conservando su fecha. Git usa la fecha del índice para reconocer las entradas
// "racy" (archivos cambiados en el mismo segundo en que se escribió el índice) y comparar su contenido. Una
// copia con fecha nueva hace que git confíe en stat y no vea un archivo reescrito con el mismo tamaño en ese
// segundo: la huella saldría igual a la del commit sin el cambio, y la guardia de push lo dejaría pasar.
function copiarIndice(origen, destino) {
  copyFileSync(origen, destino);
  const st = statSync(origen);
  utimesSync(destino, st.atime, st.mtime);
}

function contentTree(root, excludes, tmp, { rev = null, baseIndex = null } = {}) {
  const env = { GIT_INDEX_FILE: join(tmp, rev ? 'rev-index' : 'tree-index') };
  if (rev) {
    const r = git(root, ['read-tree', rev], { env });
    if (!r.ok) return { error: `git read-tree falló: ${r.lastError}` };
  } else {
    if (baseIndex && existsSync(baseIndex)) copiarIndice(baseIndex, env.GIT_INDEX_FILE);
    const a = git(root, ['add', '-A', '--', '.'], { env });
    if (!a.ok) return { error: `git add falló: ${a.lastError}` };
  }
  // Los archivos dentro de las rutas excluidas no cuentan, tampoco los trackeados.
  const rm = quitarExcluidos(root, excludes, env);
  if (rm) return { error: rm };
  const prefix = git(root, ['rev-parse', '--show-prefix']);
  if (!prefix.ok) return { error: `git rev-parse --show-prefix falló: ${prefix.lastError}` };
  const p = prefix.out.trim();
  const w = git(root, ['write-tree', ...(p ? [`--prefix=${p}`] : [])], { env });
  if (!w.ok) return { error: `git write-tree falló: ${w.lastError}` };
  return { tree: w.out.trim() };
}

// Ramas del equipo (ramas.feature y ramas.dummy de equipo.json), con los valores por defecto del kit.
const RAMAS_POR_DEFECTO = { feature: { prefijo: 'feature/', base: 'develop' }, dummy: { prefijo: 'dummy/', base: 'main' } };
// Una ref que nunca pasa por un shell y no puede ser una opción de git.
const REF_VALIDA = /^[^-\s][^\s\u0000-\u001F]{0,254}$/;

function ramasDelEquipo(equipo) {
  if (equipo.error) return { error: equipo.error };
  const out = {};
  for (const tipo of ['feature', 'dummy']) {
    const r = equipo.json?.ramas?.[tipo];
    const base = r?.base ?? RAMAS_POR_DEFECTO[tipo].base;
    const prefijo = r?.prefijo ?? RAMAS_POR_DEFECTO[tipo].prefijo;
    if (typeof base !== 'string' || !REF_VALIDA.test(base)) return { error: `ramas.${tipo}.base no es una rama válida en la configuración del equipo (${JSON.stringify(base)})` };
    if (typeof prefijo !== 'string' || !prefijo.trim()) return { error: `ramas.${tipo}.prefijo no es válido en la configuración del equipo (${JSON.stringify(prefijo)})` };
    out[tipo] = { base, prefijo };
  }
  return out;
}

// Candidatas a base del diff, en orden, según la rama actual (ver la cabecera). Las del equipo: una rama con el
// prefijo de ramas.dummy sale de ramas.dummy.base y el resto de ramas.feature.base (después, la del otro tipo).
// Las de respaldo (develop y main del kit) solo cuentan si no existe ninguna del equipo.
function baseCandidates(branch, ramas) {
  const dummy = Boolean(branch) && branch.toLowerCase().startsWith(ramas.dummy.prefijo.toLowerCase());
  const tipos = dummy ? ['dummy', 'feature'] : ['feature', 'dummy'];
  const expandir = (bases) => [...new Set(bases)].flatMap((b) => [`origin/${b}`, b]);
  const propia = expandir([ramas[tipos[0]].base]);
  const equipo = expandir(tipos.map((t) => ramas[t].base));
  const respaldo = expandir(tipos.map((t) => RAMAS_POR_DEFECTO[t].base)).filter((c) => !equipo.includes(c));
  return { tipo: tipos[0], propia, equipo, respaldo };
}

const enumerar = (lista) => (lista.length > 1 ? `${lista.slice(0, -1).join(', ')} ni ${lista.at(-1)}` : lista.join(''));

// Estado de git del workspace: rama, head, base validada, merge-base, líneas agregadas desde la base y huella
// del árbol de trabajo. Se usa un índice temporal con los archivos sin trackear en "intent-to-add": así un
// archivo movido sin `git mv` se detecta como renombre y la huella no cambia por hacer (o no) `git add`.
// El índice real no se toca. `failure` = git existe pero falló (p. ej. safe.directory): eso es error, no skipped.
function gitContext(root, flags, excludes, { fingerprintOnly = false, ramas = null } = {}) {
  const ctx = { available: false, head: null, branch: null, base: null, mergeBase: null, diffSha256: null, tree: null, treeError: null, added: null, reason: null, failure: null, configError: null, avisos: [] };
  const top = git(root, ['rev-parse', '--show-toplevel']);
  if (!top.ok) {
    if (top.missing) ctx.reason = 'git no está instalado';
    else if (/not a git repository/i.test(top.stderr)) ctx.reason = 'el workspace no está en un repositorio git';
    else ctx.failure = `git falló: ${top.lastError}`;
    if (typeof flags.base === 'string') ctx.configError = `--base ${flags.base} requiere git: ${ctx.reason ?? ctx.failure}.`;
    return ctx;
  }
  ctx.available = true;
  const head = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  ctx.head = head.ok ? head.out.trim() : null;
  // Rama actual (también sin commits todavía); null con HEAD suelto.
  const branch = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  ctx.branch = branch.ok ? branch.out.trim() || null : null;
  const emptyTree = git(root, ['hash-object', '-t', 'tree', '--stdin']).out?.trim();
  const pathspec = ['--', '.', ...excludes.map((e) => `:(exclude,glob)${e}`)];
  const diffArgs = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', '--relative'];

  const tmp = makeTemp('gate-git-');
  try {
    const index = join(tmp, 'index');
    const realIndex = git(root, ['rev-parse', '--git-path', 'index']);
    const realIndexAbs = realIndex.ok ? resolve(root, realIndex.out.trim()) : null;
    if (realIndexAbs && existsSync(realIndexAbs)) copiarIndice(realIndexAbs, index);
    const env = { GIT_INDEX_FILE: index };
    // Sin las exclusiones (ver quitarExcluidos); en `git diff` sí van.
    const ita = git(root, ['add', '--intent-to-add', '--', '.'], { env });
    if (!ita.ok) { ctx.failure = `git add --intent-to-add falló: ${ita.lastError}`; return ctx; }
    const rm = quitarExcluidos(root, excludes, env);
    if (rm) { ctx.failure = rm; return ctx; }

    const wt = git(root, [...diffArgs, '--binary', ctx.head ?? emptyTree, ...pathspec], { buffer: true, env });
    if (!wt.ok) { ctx.failure = `git diff falló: ${wt.lastError}`; return ctx; }
    ctx.diffSha256 = sha256(wt.out);
    const t = contentTree(root, excludes, tmp, { baseIndex: realIndexAbs });
    ctx.tree = t.tree ?? null;
    ctx.treeError = t.error ?? null;
    if (fingerprintOnly) return ctx;

    if (typeof flags.base === 'string') {
      if (!REF_VALIDA.test(flags.base)) { ctx.configError = `--base inválido: ${JSON.stringify(flags.base)}`; return ctx; }
      const r = git(root, ['rev-parse', '--verify', '--quiet', `${flags.base}^{commit}`]);
      if (!r.ok) { ctx.configError = `--base ${flags.base} no existe en el repositorio (git rev-parse --verify).`; return ctx; }
      ctx.base = { ref: flags.base, sha: r.out.trim() };
    } else {
      const equipo = ramas ?? RAMAS_POR_DEFECTO;
      // Sin la configuración del equipo no se sabe de qué rama salió esta: lo resuelve un humano (o --base).
      if (equipo.error) { ctx.failure = `${equipo.error}. Sin eso no se sabe la base del diff: corrige equipo.json o pasa --base.`; return ctx; }
      const { tipo, propia, equipo: delEquipo, respaldo } = baseCandidates(ctx.branch, equipo);
      for (const candidate of [...delEquipo, ...respaldo]) {
        const r = git(root, ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`]);
        if (r.ok) { ctx.base = { ref: candidate, sha: r.out.trim() }; break; }
      }
      if (!ctx.base) { ctx.reason = `sin base: no existe ${enumerar([...delEquipo, ...respaldo])} (pasar --base)`; return ctx; }
      const otro = tipo === 'dummy' ? 'feature' : 'dummy';
      if (respaldo.includes(ctx.base.ref)) {
        ctx.avisos.push(`La base del diff es ${ctx.base.ref}, de respaldo: no existe ${enumerar(delEquipo)} (ramas.feature.base y ramas.dummy.base de equipo.json). `
          + 'Si la rama no salió de ahí, revisa equipo.json o pasa --base.');
      } else if (!propia.includes(ctx.base.ref)) {
        ctx.avisos.push(`No existe ${enumerar(propia)} (ramas.${tipo}.base de equipo.json): la base del diff es ${ctx.base.ref} (ramas.${otro}.base). `
          + 'Si la rama no salió de ahí, pasa --base.');
      }
    }
    if (ctx.head) {
      const mb = git(root, ['merge-base', ctx.base.sha, ctx.head]);
      ctx.mergeBase = mb.ok ? mb.out.trim() : ctx.base.sha;
    } else {
      ctx.mergeBase = emptyTree;
    }
    // -w: reindentar o pasar de CRLF a LF no convierte en "nuevas" las supresiones que ya estaban.
    const d = git(root, [...diffArgs, '-U0', '-w', ctx.mergeBase, ...pathspec], { env });
    if (!d.ok) { ctx.failure = `git diff falló: ${d.lastError}`; return ctx; }
    ctx.added = parseAddedLines(d.out, new Map());
    return ctx;
  } finally {
    removeTemp(tmp);
  }
}

// ───────────────────────────── pasos ─────────────────────────────

const stepBase = (id, project) => (project ? { id, project: project.name } : { id });
const skipped = (id, project, reason) => ({ ...stepBase(id, project), status: 'skipped', exitCode: null, durationMs: 0, reason });
const errored = (id, project, reason, extra = {}) => ({ ...stepBase(id, project), status: 'error', exitCode: null, durationMs: 0, ...extra, reason });

// Pasos que dependen del diff: sin git o sin base quedan skipped; si git falló, error.
function diffUnavailable(id, g) {
  return g.failure ? errored(id, null, g.failure) : skipped(id, null, g.reason);
}

function langOf(file) {
  return LANGS.find(([, re]) => re.test(file))?.[0] ?? null;
}

function isTestFile(file, testDirs) {
  const segs = file.split('/');
  const base = segs.pop();
  return TEST_FILE.test(base) || segs.some((s) => TEST_DIR.test(s) || TEST_DIR_PASCAL.test(s)) || testDirs.some((d) => isUnder(file, d));
}

function stepLocks(root) {
  const started = Date.now();
  const dir = join(root, '.ai', 'locks');
  const lockFiles = isDir(dir) ? readdirSync(dir).filter((f) => f.endsWith('.sha256')).sort() : [];
  if (!lockFiles.length) return skipped('locks', null, 'no hay .ai/locks/*.sha256');
  const broken = []; // problemas del lock en sí: los resuelve un humano (error)
  const changed = []; // archivos bloqueados alterados o borrados (fail)
  let checked = 0;
  for (const lf of lockFiles) {
    const buf = readFileSync(join(dir, lf));
    if (buf[0] === 0xff || buf[0] === 0xfe || isBinary(buf)) { broken.push(`.ai/locks/${lf}: no es texto UTF-8 (¿UTF-16 de PowerShell?)`); continue; }
    buf.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).forEach((raw, i) => {
      if (!raw.trim() || raw.trimStart().startsWith('#')) return;
      // Formato de sha256sum: "<hash>  <ruta>" o "<hash> *<ruta>"; con "\" inicial la ruta viene escapada.
      const m = raw.match(/^(\\?)([0-9a-fA-F]{64}) [ *](.+)$/);
      if (!m) { broken.push(`.ai/locks/${lf}:${i + 1}: línea inválida (formato de sha256sum: "<hash>  <ruta>")`); return; }
      let path = m[1] ? m[3].replace(/\\(\\|n)/g, (_, c) => (c === 'n' ? '\n' : '\\')) : m[3];
      path = path.replace(/\\/g, '/').replace(/^\.\//, '');
      // Git Bash escribe /c/Users/... para C:\Users\...
      if (WIN) path = path.replace(/^\/([a-zA-Z])\//, (_, d) => `${d.toUpperCase()}:/`);
      const abs = isAbsolute(path) ? path : join(root, path);
      checked++;
      let content;
      try { content = readFileSync(abs); } catch { changed.push(`${path}: falta (bloqueado en ${lf})`); return; }
      const expected = m[2].toLowerCase();
      if (sha256(content) === expected) return;
      // Tolerancia a core.autocrlf: el mismo archivo con LF o con CRLF.
      if (!isBinary(content)) {
        const lf1 = content.toString('latin1').replace(/\r\n/g, '\n');
        if (sha256(Buffer.from(lf1, 'latin1')) === expected || sha256(Buffer.from(lf1.replace(/\n/g, '\r\n'), 'latin1')) === expected) return;
      }
      changed.push(`${path}: el hash no coincide (bloqueado en ${lf})`);
    });
  }
  const step = { id: 'locks', status: 'pass', exitCode: 0, durationMs: Date.now() - started };
  if (broken.length) {
    return { ...step, status: 'error', exitCode: null, reason: `${plural(broken.length, 'problema', 'problemas')} en los archivos de lock (los corrige un humano)`, tail: [...broken, ...changed].slice(0, MAX_FINDINGS).map((p) => clip(p)) };
  }
  if (changed.length) {
    return { ...step, status: 'fail', exitCode: 1, reason: `${plural(changed.length, 'archivo bloqueado cambió o falta', 'archivos bloqueados cambiaron o faltan')} (de ${checked})`, tail: changed.slice(0, MAX_FINDINGS).map((p) => clip(p)) };
  }
  return step;
}

function stepSuppressions(ctx) {
  const g = ctx.git;
  const started = Date.now();
  if (!g.added) return diffUnavailable('suppressions', g);
  const findings = [];
  for (const [file, lines] of g.added) {
    if (KIT_DIR.test(file) || DOC_FILE.test(file)) continue;
    const lang = langOf(file);
    const test = isTestFile(file, ctx.testDirs);
    const rules = SUPPRESSIONS.filter((s) => (s.in === 'any' || s.in.includes(lang)) && (!s.tests || test));
    for (const { line, text } of lines) {
      for (const s of rules) if (s.re.test(text)) findings.push(`${file}:${line}: [${s.id}] ${clip(text.trim(), 160)}`);
    }
  }
  const step = { id: 'suppressions', status: findings.length ? 'fail' : 'pass', exitCode: findings.length ? 1 : 0, durationMs: Date.now() - started };
  if (findings.length) {
    step.reason = `${plural(findings.length, 'supresión nueva', 'supresiones nuevas')} en el diff contra ${g.base.ref}`;
    step.tail = findings.slice(0, MAX_FINDINGS);
  }
  return step;
}

// ── extracción de tests fallidos (solo formatos verificados; si no hay certeza, no se reporta nada) ──

// Microsoft.Testing.Platform (dotnet test en .NET 10):
//   failed Ns.Clase.Metodo(x: 1) (12ms)
//     from C:\...\Tests.dll (net10.0|x64)
//     Assert.Equal() Failure: Values differ        ← mensaje (2 espacios)
//       at Ns.Clase.Metodo() in ...                ← stack (4 espacios)
function mtpFailures(lines) {
  const out = [];
  for (let i = 0; i < lines.length && out.length < MAX_FAILURES; i++) {
    const m = lines[i].match(/^failed (.+?)(?: \(((?:\d+(?:ms|s|m|h) ?)+)\))?$/);
    if (!m || !/^ {2}from /.test(lines[i + 1] ?? '')) continue;
    const msg = [];
    for (let j = i + 2; j < lines.length && msg.length < 4 && /^ {2}\S/.test(lines[j]); j++) msg.push(lines[j].trim());
    out.push({ test: m[1], message: clip(msg.join(' | ').replace(/^Xunit\.MicrosoftTestingPlatform\.XunitException: /, '')) });
  }
  return out;
}

// VSTest (dotnet test clásico):
//     Failed Ns.Clase.Metodo [5 ms]
//     Error Message:
//      Assert.Equal() Failure ...
//     Stack Trace:
function vstestFailures(lines) {
  const out = [];
  for (let i = 0; i < lines.length && out.length < MAX_FAILURES; i++) {
    const m = lines[i].match(/^ {2}Failed (.+) \[[^\]]+\]$/);
    if (!m || !/^ {2}Error Message:$/.test(lines[i + 1] ?? '')) continue;
    const msg = [];
    for (let j = i + 2; j < lines.length && msg.length < 4; j++) {
      if (!lines[j].trim() || /^ {2}(Stack Trace:|Standard Output Messages:|Failed |Passed |Skipped )/.test(lines[j])) break;
      msg.push(lines[j].trim());
    }
    out.push({ test: m[1], message: clip(msg.join(' | ')) });
  }
  return out;
}

// Vitest: sección "⎯⎯ Failed Tests N ⎯⎯" con bloques " FAIL  archivo > suite > test" y el error debajo.
// Los errores idénticos se agrupan: varias líneas FAIL seguidas comparten el mismo mensaje.
function vitestFailures(lines) {
  const start = lines.findIndex((l) => /^⎯+ Failed (Tests|Suites) \d+ ⎯+$/.test(l.trim()));
  if (start < 0) return [];
  const out = [];
  let group = [];
  for (let i = start + 1; i < lines.length && out.length < MAX_FAILURES; i++) {
    const m = lines[i].match(/^ FAIL {2}(.+)$/);
    if (m) { group.push(m[1].trim()); continue; }
    if (!group.length || !lines[i].trim()) continue;
    for (const test of group) if (out.length < MAX_FAILURES) out.push({ test, message: clip(lines[i].trim()) });
    group = [];
  }
  return out;
}

function parseFailures(output) {
  const lines = cleanLines(output);
  for (const parser of [mtpFailures, vstestFailures, vitestFailures]) {
    const found = parser(lines);
    if (found.length) return found;
  }
  return [];
}

// Salidas de un comando de tests que no ejecutó ningún test. Con exit 0 (node:test sin archivos) o con
// exit 1 (placeholder de npm init, dotnet test sin proyectos de test, vitest o jest sin tests): no es que
// el código falle, es que no hay tests. Eso lo resuelve un humano, así que es error.
const NO_TESTS = /No test projects were found|Error: no test specified|No test files found|No tests found/i;
const ZERO_TESTS = /^\s*(?:ℹ|#) tests 0\s*$/m;

// Un comando que salió mal porque Windows bloqueó uno de sus ejecutables (ver BLOQUEO_WINDOWS).
const bloqueadoPorWindows = (r) => !r.spawnError && !r.timedOut && r.exitCode !== 0 && BLOQUEO_WINDOWS.test(stripAnsi(r.output));

// Tail que siempre muestra la línea del bloqueo: en .NET suele quedar arriba, seguida de muchas líneas de stack.
function tailDelBloqueo(output) {
  const tail = tailOf(output);
  const linea = cleanLines(output).find((l) => BLOQUEO_WINDOWS.test(l));
  if (!linea || tail.includes(clip(linea))) return tail;
  return [clip(linea), ...tail.slice(-(TAIL_LINES - 1))];
}

function fromProcess(base, r, { command, failures = false, tests = false } = {}) {
  const step = { ...base, status: 'pass', exitCode: r.exitCode, durationMs: r.durationMs };
  if (command) step.command = command;
  if (r.leftovers) step.reason = `se terminaron ${plural(r.leftovers, 'proceso que seguía', 'procesos que seguían')} vivo${r.leftovers === 1 ? '' : 's'} al terminar el comando`;
  if (r.spawnError) return { ...step, status: 'error', exitCode: null, reason: `no se pudo ejecutar: ${r.spawnError.message}` };
  if (r.timedOut) return { ...step, status: 'fail', exitCode: null, reason: 'timeout', tail: tailOf(r.output) };
  // Antes que todo lo demás: con el ejecutable bloqueado, la salida (tests en rojo, "no tests") no dice nada del código.
  if (bloqueadoPorWindows(r)) return { ...step, status: 'error', reason: MOTIVO_BLOQUEO, tail: tailDelBloqueo(r.output) };
  if (tests && (r.exitCode === 0 ? ZERO_TESTS.test(r.output) : NO_TESTS.test(r.output))) {
    return { ...step, status: 'error', reason: `el comando de tests no ejecutó ningún test. ${SIN_TESTS}`, tail: tailOf(r.output) };
  }
  if (r.exitCode === 0) return step;
  const tail = tailOf(r.output);
  if (NOT_FOUND.has(r.exitCode) || (WIN && r.exitCode === 1 && tail.some((l) => CMD_NOT_RECOGNIZED.test(l)))) {
    return { ...step, status: 'error', reason: 'comando no encontrado', tail };
  }
  step.status = 'fail';
  if (r.exitCode === null) step.reason = `terminó por la señal ${r.signal}`;
  step.tail = tail;
  if (failures) {
    const found = parseFailures(r.output);
    if (found.length) step.failures = found;
  }
  return step;
}

async function runShell(ctx, base, command, cwd, opts = {}) {
  const missing = missingExecutable(command, cwd);
  if (missing) return { ...base, status: 'error', exitCode: null, durationMs: 0, command, reason: `comando no encontrado: ${missing}` };
  const r = await runProcess(command, [], { cwd, shell: true, timeoutMs: ctx.timeoutMs, root: ctx.root });
  return fromProcess(base, r, { command, failures: opts.failures, tests: opts.tests });
}

async function commandStep(ctx, id, project, command, opts = {}) {
  if (!command) return skipped(id, project, `sin commands.${id} en el perfil`);
  return runShell(ctx, stepBase(id, project), command, project.cwd, opts);
}

// El paso test es obligatorio: sin comando, o en .NET sin ningún proyecto de tests, da error (no skipped).
const SIN_TESTS = 'Todo proyecto necesita tests para que el gate pase: corrígelo con /hu:repo-preparar, o saca el proyecto del perfil si no tiene código que probar.';

async function stepTest(ctx, project) {
  const command = project.commands?.test;
  if (!command) return errored('test', project, `sin commands.test en el perfil. ${SIN_TESTS}`);
  const csprojs = project.stack === 'dotnet' && Array.isArray(project.csprojs) ? project.csprojs : [];
  if (csprojs.length && !csprojs.some((c) => c.kind === 'test')) {
    return errored('test', project, `el perfil no tiene ningún proyecto de tests (.csproj de tests) en ${project.name}, así que dotnet test no correría ningún test. ${SIN_TESTS}`);
  }
  return commandStep(ctx, 'test', project, command, { failures: true, tests: true });
}

// .NET: los tests de arquitectura corren con `test` si la solución los incluye y el comando no apunta a otro
// proyecto. Si no, van en su propio paso (commands.architecture del perfil, o dotnet test sobre el csproj).
function architecturePlan(ctx, project) {
  if (project.stack !== 'dotnet') return { covered: [], command: project.commands?.architecture ?? null };
  const archs = (project.csprojs ?? []).filter((c) => c.kind === 'test' && ARCH_TESTS.test(posix.basename(c.path)));
  const cmd = (project.commands?.test ?? '').toLowerCase();
  const slnText = project.entry && /\.(sln|slnx)$/i.test(project.entry) ? (readText(join(ctx.root, project.entry)) ?? '').toLowerCase().replace(/\\/g, '/') : '';
  const covered = [];
  const missing = [];
  for (const a of archs) {
    const name = posix.basename(a.path).toLowerCase();
    const dir = posix.basename(posix.dirname(a.path)).toLowerCase();
    const byCommand = cmd && (cmd.includes(name) || cmd.includes(dir));
    const bySolution = cmd && !/\.csproj\b|--project\b/.test(cmd) && slnText.includes(name);
    (byCommand || bySolution ? covered : missing).push(a);
  }
  if (project.commands?.architecture) return { covered: covered.map((a) => posix.basename(a.path, '.csproj')), command: project.commands.architecture };
  const rel = (p) => posix.relative(project.root === '.' ? '' : project.root, p);
  const command = missing.length
    ? missing.map((a) => (project.testRunner === 'mtp' ? `dotnet test --project "${rel(a.path)}" -c Release` : `dotnet test "${rel(a.path)}" -c Release`)).join(' && ')
    : null;
  return { covered: covered.map((a) => posix.basename(a.path, '.csproj')), command };
}

function lintScript(root) {
  const candidates = [resolve(SCRIPT_DIR, '..', LINT_OPENAPI), join(root, LINT_OPENAPI_LEGACY), resolve(SCRIPT_DIR, '../..', LINT_OPENAPI_LEGACY)];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  return null;
}

async function stepOpenapi(ctx, project) {
  const specs = project.openapiSpecs ?? [];
  if (!specs.length) return skipped('openapi', project, 'sin openapiSpecs en el perfil');
  const base = stepBase('openapi', project);
  const script = lintScript(ctx.root);
  if (!script) return errored('openapi', project, `no se encontró ${LINT_OPENAPI} (skill api-practices)`);
  const args = [script, ...specs.flatMap((s) => ['--spec', resolve(ctx.root, s)]), '--profile', ctx.profileAbs];
  const r = await runProcess(process.execPath, args, { cwd: ctx.root, timeoutMs: ctx.timeoutMs });
  const step = fromProcess(base, r);
  if (r.timedOut || bloqueadoPorWindows(r)) return step;
  // stdout y stderr llegan mezclados: el reporte es la última línea que es un objeto JSON.
  let json = null;
  for (const line of r.output.split('\n').reverse()) {
    try { json = JSON.parse(line); if (json && typeof json === 'object') break; } catch { /* no es JSON */ }
    json = null;
  }
  // Solo un reporte 'fail' de lint-openapi es una falla del contrato; cualquier otra salida distinta de 0
  // (exit 2, excepción sin reporte) es un problema de configuración o de la herramienta.
  if (r.exitCode !== 0 && json?.status !== 'fail') {
    return { ...step, status: 'error', reason: `lint-openapi: ${json?.error ?? `terminó sin reporte (exit ${r.exitCode})`}` };
  }
  if (step.status === 'fail' && json?.violations) {
    step.reason = `${plural(json.counts?.blocking ?? json.violations.length, 'violación que bloquea', 'violaciones que bloquean')} (lint-openapi)`;
    step.tail = json.violations.map((v) => clip(`${v.spec}:${v.line} [${v.zone}] ${v.rule} ${v.path}: ${v.message}${v.hint ? ` (${v.hint})` : ''}`));
  }
  return step;
}

// ───────────────────────────── contrato ─────────────────────────────
//
// El contrato de un endpoint que ya existe tiene clientes y no se cambia nunca: solo se agregan endpoints.
// Con oasdiff manda su changelog; sin oasdiff, el comparador propio compara cada operación que ya estaba en la
// base con la misma operación del spec nuevo.

const METODOS_HTTP = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
// Textos de documentación: cambiarlos no cambia lo que manda o recibe un cliente (oasdiff changelog tampoco
// los cuenta). Solo se ignoran como palabras de OpenAPI: una propiedad llamada "description" sí cuenta.
const CLAVES_DOC = new Set(['description', 'summary', 'title', 'example', 'examples', 'externalDocs', '$comment']);
// Booleanos cuyo valor por defecto es false: declarar false o no declararlo es lo mismo.
const FALSO_POR_DEFECTO = new Set(['deprecated', 'required', 'nullable', 'readOnly', 'writeOnly', 'allowEmptyValue', 'allowReserved', 'uniqueItems']);
// Objetos cuyas claves son nombres (propiedades, códigos de estado, media types, headers...) y no palabras de
// OpenAPI. El número es cuántos niveles de nombres hay (un callback es nombre → expresión → path item).
const MAPAS_DE_NOMBRES = new Map([
  ['properties', 1], ['patternProperties', 1], ['$defs', 1], ['definitions', 1], ['dependentSchemas', 1],
  ['responses', 1], ['content', 1], ['headers', 1], ['encoding', 1], ['links', 1], ['variables', 1],
  ['mapping', 1], ['callbacks', 2],
]);
// En la raíz de una operación: parámetros efectivos ("in:name" → parámetro) y seguridad efectiva (requisito →
// esquema → definición).
const NIVELES_OPERACION = new Map([['parameters', 1], ['security', 2]]);
// Listas en las que el orden no cambia el contrato.
const LISTAS_SIN_ORDEN = new Set(['enum', 'required', 'tags', 'type', 'allOf', 'anyOf', 'oneOf']);
// Nombre de un schema de components: un valor de discriminator.mapping que no es un $ref.
const NOMBRE_DE_SCHEMA = /^[A-Za-z0-9._-]+$/;
const MAX_NODOS_CONTRATO = 2_000_000;
const MAX_DIFERENCIAS = 3;

class ErrorContrato extends Error {}

const esObjeto = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const esEscalar = (x) => x === null || typeof x !== 'object';
const porTexto = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);

// JSON Pointer local ("#/components/schemas/Poliza") → nodo, o undefined si no existe.
function apuntar(doc, ref) {
  if (ref === '#') return doc;
  if (!ref.startsWith('#/')) return undefined;
  let nodo = doc;
  for (const crudo of ref.slice(2).split('/')) {
    let parte = crudo;
    try { parte = decodeURIComponent(crudo); } catch { /* se usa tal cual */ }
    parte = parte.replace(/~1/g, '/').replace(/~0/g, '~');
    if (nodo === null || typeof nodo !== 'object' || !Object.prototype.hasOwnProperty.call(nodo, parte)) return undefined;
    nodo = nodo[parte];
  }
  return nodo;
}

// Lo que el comparador no puede seguir ($ref externo, roto o una cadena de $ref en ciclo) queda como una hoja,
// que se compara por su texto.
const HOJAS = new WeakSet();
const hoja = (x) => { HOJAS.add(x); return x; };
const esRef = (n) => esObjeto(n) && typeof n.$ref === 'string' && !HOJAS.has(n);
// Fuera de un mapa de nombres no cuentan los textos de documentación ni los false por defecto.
const ignorada = (clave, valor) => CLAVES_DOC.has(clave) || (valor === false && FALSO_POR_DEFECTO.has(clave));
const igualesPlano = (a, b) => (esEscalar(a) || esEscalar(b) ? a === b : HOJAS.has(a) && HOJAS.has(b) && JSON.stringify(a) === JSON.stringify(b));

// Un lado de la comparación: el spec, su versión y los avisos de lo que no se pudo seguir.
function ladoDe(doc) {
  const version = typeof doc?.openapi === 'string' ? doc.openapi.trim() : '';
  return { doc, v31: /^3\.[1-9]/.test(version), v2: typeof doc?.swagger === 'string', avisos: new Set(), envolturas: new WeakMap() };
}

// Destino de un nodo $ref: sigue la cadena de $ref locales hasta un nodo que no es $ref. En OpenAPI 3.1 (JSON
// Schema 2020-12) las claves hermanas de $ref también aplican (default, enum, maxLength...): un $ref con hermanos
// que no son documentación queda como { ...hermanos, $ref: <su destino> }, siempre el mismo objeto para el mismo
// nodo. En 3.0 y en Swagger 2.0 los hermanos de $ref no cuentan.
function destino(lado, nodo) {
  const vistas = new Set();
  let actual = nodo;
  for (;;) {
    if (lado.v31) {
      const hermanos = Object.keys(actual).filter((k) => k !== '$ref' && !ignorada(k, actual[k]));
      if (hermanos.length) {
        let envoltura = lado.envolturas.get(actual);
        if (!envoltura) {
          envoltura = Object.fromEntries(hermanos.map((k) => [k, actual[k]]));
          envoltura.$ref = { $ref: actual.$ref };
          lado.envolturas.set(actual, envoltura);
        }
        return envoltura;
      }
    }
    const ref = actual.$ref;
    if (!ref.startsWith('#')) {
      lado.avisos.add(`$ref externo sin resolver (se compara el texto del $ref): ${ref}`);
      return hoja({ $ref: ref });
    }
    if (vistas.has(ref)) return hoja({ $refEnCiclo: true });
    vistas.add(ref);
    const d = apuntar(lado.doc, ref);
    if (d === undefined) {
      lado.avisos.add(`$ref que no existe en el spec: ${ref}`);
      return hoja({ $refRoto: ref });
    }
    if (!esRef(d)) return d;
    actual = d;
  }
}

// discriminator.mapping: valor del discriminador → schema. Cada destino (un $ref o el nombre de un schema de
// components) se compara resuelto, no como texto: con la herencia por allOf de NSwag y Swashbuckle
// (UseAllOfForInheritance) el endpoint referencia solo la base y los subtipos se alcanzan únicamente por aquí.
// Un valor del mapping es el nombre de un schema de components o, si no lo es, una referencia (local o externa).
// Sin punto, es un nombre aunque ese schema no exista: así se avisa como $ref roto.
function conMappingResuelto(lado, discriminador) {
  if (!esObjeto(discriminador) || !esObjeto(discriminador.mapping)) return discriminador;
  const mapping = {};
  for (const [valor, ref] of Object.entries(discriminador.mapping)) {
    if (typeof ref !== 'string') { mapping[valor] = ref; continue; }
    const comoNombre = `#/components/schemas/${ref}`;
    const esNombre = NOMBRE_DE_SCHEMA.test(ref) && (!ref.includes('.') || apuntar(lado.doc, comoNombre) !== undefined);
    mapping[valor] = { $ref: esNombre ? comoNombre : ref };
  }
  return { ...discriminador, mapping };
}

const nombresDe = (v) => (esObjeto(v) ? Object.keys(v).sort() : v);
const unirRuta = (ruta, rel) => (!rel ? ruta : !ruta ? rel : rel.startsWith('[') ? `${ruta}${rel}` : `${ruta}.${rel}`);

// Comparador por equivalencia de grafos (bisimulación). Recorre pares (nodo de la base, nodo nuevo) con los $ref
// resueltos. Un par de destinos que ya está en curso se da por igual: así terminan los ciclos y renombrar un schema
// no cambia nada. Cada par se compara una vez y su resultado se reutiliza, así que el costo crece con el tamaño del
// spec y no con la cantidad de caminos (un grafo de schemas muy conectado no explota). Un "iguales" que se apoyó en
// un par todavía en curso es provisional: si ese par resulta distinto, se descarta y se vuelve a calcular.
// Las diferencias de cada par se guardan relativas a él (hasta MAX_DIFERENCIAS) y se prefijan con la ruta de llegada.
function crearComparador(ladoA, ladoB) {
  const ids = new WeakMap();
  let siguienteId = 0;
  const idDe = (o) => {
    let n = ids.get(o);
    if (n === undefined) ids.set(o, n = siguienteId++);
    return n;
  };
  const resueltos = new Map(); // par → diferencias relativas, definitivas ([] = iguales)
  const enCurso = new Map(); // par → nivel en la pila
  const provisionales = new Map(); // par → { depende, creado }: iguales mientras el par de ese nivel siga en curso
  const cubetas = []; // nivel → [par, entrada] provisionales que dependen de ese nivel
  const registro = []; // [par, entrada] provisionales, en orden de creación
  let nivel = 0;
  let reloj = 0;
  let nodos = 0;

  function comparar(a, b, nombres, sinOrden, ruta, difs, limite, marco, niveles = null) {
    if (difs.length >= limite) return;
    if (++nodos > MAX_NODOS_CONTRATO) {
      throw new ErrorContrato(`el spec es demasiado grande para el comparador propio (más de ${MAX_NODOS_CONTRATO} nodos comparados): instala oasdiff`);
    }
    if (!nombres) {
      const refA = esRef(a);
      const refB = esRef(b);
      if (refA || refB) return compararPar(refA ? destino(ladoA, a) : a, refB ? destino(ladoB, b) : b, ruta, difs, limite, marco);
    }
    if (Array.isArray(a) && Array.isArray(b)) return (sinOrden ? compararSinOrden : compararEnOrden)(a, b, ruta, difs, limite, marco);
    if (!esObjeto(a) || !esObjeto(b) || HOJAS.has(a) || HOJAS.has(b)) {
      if (!igualesPlano(a, b)) difs.push({ tipo: 'cambió', ruta });
      return;
    }
    const cuenta = (o, k) => Object.prototype.hasOwnProperty.call(o, k) && (nombres > 0 || !ignorada(k, o[k]));
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (difs.length >= limite) return;
      const enA = cuenta(a, k);
      const enB = cuenta(b, k);
      if (!enA && !enB) continue;
      const r = ruta ? `${ruta}.${k}` : k;
      if (!enB) { difs.push({ tipo: 'se quitó', ruta: r }); continue; }
      if (!enA) { difs.push({ tipo: 'se agregó', ruta: r }); continue; }
      let va = a[k];
      let vb = b[k];
      // Los scopes de OAuth2 son nombre → descripción: cuenta el nombre, no el texto.
      if (!nombres && k === 'scopes') { va = nombresDe(va); vb = nombresDe(vb); }
      if (!nombres && k === 'discriminator') { va = conMappingResuelto(ladoA, va); vb = conMappingResuelto(ladoB, vb); }
      const hijo = nombres ? nombres - 1 : niveles?.get(k) ?? MAPAS_DE_NOMBRES.get(k) ?? 0;
      comparar(va, vb, hijo, !nombres && LISTAS_SIN_ORDEN.has(k), r, difs, limite, marco);
    }
  }

  function compararEnOrden(a, b, ruta, difs, limite, marco) {
    if (a.length !== b.length) { difs.push({ tipo: 'cambió', ruta }); return; }
    for (let i = 0; i < a.length && difs.length < limite; i++) comparar(a[i], b[i], 0, false, `${ruta}[${i}]`, difs, limite, marco);
  }

  // Lista sin orden: cada elemento de la base se empareja con uno igual del nuevo; los que quedan sin pareja se
  // comparan en orden para el detalle (con su índice en la base).
  function compararSinOrden(a, b, ruta, difs, limite, marco) {
    if (a.length !== b.length) { difs.push({ tipo: 'cambió', ruta }); return; }
    if (a.every(esEscalar) && b.every(esEscalar)) {
      const texto = (lista) => lista.map((x) => JSON.stringify(x)).sort().join('\u0000');
      if (texto(a) !== texto(b)) difs.push({ tipo: 'cambió', ruta });
      return;
    }
    const libres = b.map((_, j) => j);
    const sinPareja = [];
    for (let i = 0; i < a.length; i++) {
      const k = libres.findIndex((j) => sonIguales(a[i], b[j], marco));
      if (k >= 0) libres.splice(k, 1);
      else sinPareja.push(i);
    }
    sinPareja.forEach((i, n) => comparar(a[i], b[libres[n]], 0, false, `${ruta}[${i}]`, difs, limite, marco));
  }

  // ¿Iguales? Solo un "sí" hereda las dependencias: un "no" no depende de lo que se dio por igual.
  function sonIguales(a, b, marco) {
    const propio = { depende: Infinity };
    const difs = [];
    comparar(a, b, 0, false, '', difs, 1, propio);
    if (difs.length) return false;
    marco.depende = Math.min(marco.depende, propio.depende);
    return true;
  }

  function compararPar(a, b, ruta, difs, limite, marco) {
    if (esEscalar(a) || esEscalar(b) || HOJAS.has(a) || HOJAS.has(b)) {
      if (!igualesPlano(a, b)) difs.push({ tipo: 'cambió', ruta });
      return;
    }
    const par = `${idDe(a)}:${idDe(b)}`;
    let relativas = resueltos.get(par);
    if (!relativas) {
      const dependencia = enCurso.get(par) ?? provisionales.get(par)?.depende;
      if (dependencia !== undefined) { marco.depende = Math.min(marco.depende, dependencia); return; }
      relativas = abrirPar(par, a, b, marco);
    }
    for (const d of relativas) {
      if (difs.length >= limite) break;
      difs.push({ tipo: d.tipo, ruta: unirRuta(ruta, d.ruta) });
    }
  }

  function abrirPar(par, a, b, marco) {
    const mio = nivel++;
    const abierto = ++reloj;
    enCurso.set(par, mio);
    cubetas[mio] = [];
    const propio = { depende: Infinity };
    const relativas = [];
    try {
      comparar(a, b, 0, false, '', relativas, MAX_DIFERENCIAS, propio);
    } finally {
      enCurso.delete(par);
      nivel--;
    }
    const dependientes = cubetas[mio];
    cubetas[mio] = [];
    if (relativas.length) {
      // Distinto (eso no depende de nada). Lo que se dio por igual mientras este par estaba en curso pudo
      // apoyarse en él: se descarta.
      resueltos.set(par, relativas);
      while (registro.length && registro.at(-1)[1].creado > abierto) {
        const [otro, entrada] = registro.pop();
        if (provisionales.get(otro) === entrada) provisionales.delete(otro);
      }
      return relativas;
    }
    if (propio.depende >= mio) {
      // Igual sin apoyarse en pares más abajo en la pila: definitivo, y también lo que dependía solo de este.
      resueltos.set(par, relativas);
      for (const [otro, entrada] of dependientes) {
        if (provisionales.get(otro) === entrada) { provisionales.delete(otro); resueltos.set(otro, []); }
      }
      return relativas;
    }
    const d = propio.depende;
    const entrada = { depende: d, creado: ++reloj };
    provisionales.set(par, entrada);
    registro.push([par, entrada]);
    cubetas[d].push([par, entrada]);
    for (const dep of dependientes) {
      if (provisionales.get(dep[0]) === dep[1]) { dep[1].depende = d; cubetas[d].push(dep); }
    }
    marco.depende = Math.min(marco.depende, d);
    return relativas;
  }

  // Diferencias legibles entre dos operaciones ("se agregó responses.200.content..."), hasta MAX_DIFERENCIAS.
  function compararOperacion(a, b) {
    const difs = [];
    comparar(a, b, 0, false, '', difs, MAX_DIFERENCIAS, { depende: Infinity }, NIVELES_OPERACION);
    return difs.map((d) => `${d.tipo} ${d.ruta || 'la operación'}`);
  }

  return { compararOperacion };
}

// Parámetros efectivos de una operación: los del path item más los propios (que mandan), por "in:name".
function parametrosEfectivos(lado, item, op) {
  const porClave = new Map();
  for (const lista of [item.parameters, op.parameters]) {
    for (const p of Array.isArray(lista) ? lista : []) {
      let real = esRef(p) ? destino(lado, p) : p;
      if (esObjeto(real) && esRef(real.$ref)) real = destino(lado, real.$ref); // 3.1: $ref con hermanos
      const clave = esObjeto(real) && !HOJAS.has(real) && typeof real.in === 'string' ? `${real.in}:${real.name}` : JSON.stringify(p);
      porClave.set(clave, p);
    }
  }
  return Object.fromEntries([...porClave].sort(porTexto));
}

// Seguridad efectiva: la de la operación o, si no declara, la global. Requisito ("esquema(scopes) + ...") →
// esquema → su definición. Sin seguridad, o con `security: []`, queda vacía.
function seguridadEfectiva(lado, op) {
  const { doc } = lado;
  const requisitos = Array.isArray(op.security) ? op.security : Array.isArray(doc.security) ? doc.security : [];
  const esquemas = esObjeto(doc.components?.securitySchemes) ? doc.components.securitySchemes : esObjeto(doc.securityDefinitions) ? doc.securityDefinitions : {};
  const out = {};
  for (const req of requisitos) {
    const nombres = Object.keys(esObjeto(req) ? req : {}).sort();
    const clave = nombres.map((n) => {
      const scopes = (Array.isArray(req[n]) ? req[n] : []).map(String).sort();
      return scopes.length ? `${n}(${scopes.join(', ')})` : n;
    }).join(' + ') || 'sin autenticación';
    out[clave] = Object.fromEntries(nombres.map((n) => [n, Object.prototype.hasOwnProperty.call(esquemas, n) ? esquemas[n] : null]));
  }
  return out;
}

// Ruta de una URL: sin la barra final, con "/" al principio. Vacía es "/".
function normalizarRuta(ruta) {
  let r = ruta.trim().replace(/[?#].*$/, '').replace(/^\.(?=\/|$)/, '');
  if (!r.startsWith('/')) r = `/${r}`;
  return r.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
}

// Rutas base de servers (OpenAPI 3.x): sin el esquema ni el host, que cambian por entorno, y con las variables en
// su valor por defecto. Sin servers es "/".
function rutasDeServidores(servers) {
  const rutas = servers.map((s) => {
    const url = esObjeto(s) && typeof s.url === 'string' ? s.url : '';
    const variables = esObjeto(s?.variables) ? s.variables : {};
    const conValores = url.replace(/\{([^}]*)\}/g, (m, nombre) => (esObjeto(variables[nombre]) && variables[nombre].default !== undefined ? String(variables[nombre].default) : m));
    const sinHost = /^(?:[^/:?#]*:)?\/\/[^/?#]*(.*)$/.exec(conValores.trim());
    return normalizarRuta(sinHost ? sinHost[1] : conValores);
  });
  return rutas.length ? [...new Set(rutas)].sort() : ['/'];
}

// Media types efectivos de Swagger 2.0: los de la operación o, si no declara, los globales.
const mediaTypes = (deLaOperacion, globales) => [...new Set((Array.isArray(deLaOperacion) ? deLaOperacion : Array.isArray(globales) ? globales : []).map(String))].sort();

// Las rutas se emparejan sin el nombre de sus parámetros: /polizas/{id} y /polizas/{polizaId} son el mismo
// endpoint para un cliente (el cambio de nombre se ve en los parámetros).
const claveDeRuta = (ruta) => ruta.replace(/\{[^}]*\}/g, '{}');

// Operaciones de un spec (OpenAPI 3.x o Swagger 2.0): Map "GET /ruta/{}" → { metodo, ruta, nodo }. `nodo` es la
// operación con lo que hereda de afuera: los parámetros del path item, la seguridad global, la ruta base de
// servers (3.x: los de la operación, los del path item o los globales) o de basePath (2.0) y, en 2.0, consumes
// (solo si la operación tiene cuerpo) y produces efectivos.
function operacionesDe(lado) {
  const { doc } = lado;
  const ops = new Map();
  const paths = esObjeto(doc?.paths) ? doc.paths : {};
  for (const ruta of Object.keys(paths)) {
    let item = paths[ruta];
    if (esRef(item)) {
      if (!item.$ref.startsWith('#')) { lado.avisos.add(`path item con $ref externo sin resolver (sus operaciones no se comparan): ${ruta} → ${item.$ref}`); continue; }
      const d = apuntar(doc, item.$ref);
      if (d === undefined) lado.avisos.add(`$ref que no existe en el spec: ${item.$ref}`);
      item = d;
    }
    if (!esObjeto(item)) continue;
    for (const metodo of METODOS_HTTP) {
      const op = item[metodo];
      if (!esObjeto(op)) continue;
      const { parameters, security, servers, ...resto } = op;
      const parametros = parametrosEfectivos(lado, item, op);
      const nodo = { ...resto, parameters: parametros, security: seguridadEfectiva(lado, op) };
      if (lado.v2) {
        delete nodo.consumes;
        nodo.basePath = typeof doc.basePath === 'string' ? normalizarRuta(doc.basePath) : '/';
        nodo.produces = mediaTypes(op.produces, doc.produces);
        if (Object.keys(parametros).some((k) => /^(body|formData):/.test(k))) nodo.consumes = mediaTypes(op.consumes, doc.consumes);
      } else {
        nodo.servers = rutasDeServidores([op.servers, item.servers, doc.servers].find((s) => Array.isArray(s) && s.length) ?? []);
      }
      ops.set(`${metodo.toUpperCase()} ${claveDeRuta(ruta)}`, { metodo: metodo.toUpperCase(), ruta, nodo });
    }
  }
  return ops;
}

// Comparador propio. Toda operación de `base` tiene que seguir en `nuevo` y ser equivalente; las operaciones que
// solo están en `nuevo` son endpoints nuevos y pasan.
//   → { cambios: [{ tipo: 'quitado'|'cambiado', operacion, ruta, detalle }], iguales, nuevos: ['GET /x'], avisos }
export function compararContratos(base, nuevo) {
  const ladoA = ladoDe(base);
  const ladoB = ladoDe(nuevo);
  const a = operacionesDe(ladoA);
  const b = operacionesDe(ladoB);
  const comparador = crearComparador(ladoA, ladoB);
  const cambios = [];
  let iguales = 0;
  for (const [clave, op] of a) {
    const otra = b.get(clave);
    if (!otra) {
      cambios.push({ tipo: 'quitado', operacion: op.metodo, ruta: op.ruta, detalle: 'se quitó el endpoint' });
      continue;
    }
    let difs;
    try {
      difs = comparador.compararOperacion(op.nodo, otra.nodo);
    } catch (e) {
      if (e instanceof RangeError) throw new ErrorContrato('el spec anida schemas a demasiada profundidad para el comparador propio: instala oasdiff');
      throw e;
    }
    if (difs.length) cambios.push({ tipo: 'cambiado', operacion: op.metodo, ruta: op.ruta, detalle: difs.join('; ') });
    else iguales++;
  }
  const nuevos = [...b].filter(([clave]) => !a.has(clave)).map(([, op]) => `${op.metodo} ${op.ruta}`);
  return { cambios, iguales, nuevos, avisos: [...new Set([...ladoA.avisos, ...ladoB.avisos])] };
}

// Contenido de un archivo en un commit, o { existe: false } si no estaba. `rev:./ruta` es relativo al cwd.
function contenidoEnRev(root, rev, rel) {
  const objeto = git(root, ['rev-parse', '--verify', '--quiet', `${rev}:./${rel}`]);
  if (!objeto.ok) return { existe: false };
  const r = git(root, ['cat-file', 'blob', objeto.out.trim()], { buffer: true });
  if (!r.ok) return { error: `git cat-file falló: ${r.lastError}` };
  return { existe: true, texto: r.out.toString('utf8').replace(/^\uFEFF/, '') };
}

// Entradas de `oasdiff changelog -f json`: un array (o { changes: [...] }); sin cambios puede no imprimir nada.
function entradasOasdiff(texto) {
  const limpio = stripAnsi(texto).trim();
  if (!limpio || limpio === 'null') return [];
  try {
    const json = JSON.parse(limpio);
    if (Array.isArray(json)) return json;
    if (Array.isArray(json?.changes)) return json.changes;
  } catch { /* no es JSON */ }
  return null;
}

async function contratoDeSpec(ctx, spec, { oasdiff, tmp, indice }) {
  const rel = toPosix(isAbsolute(spec) ? relative(ctx.root, spec) : spec).replace(/^(\.\/)+/, '');
  const abs = resolve(ctx.root, rel);
  const actual = readText(abs);
  if (actual == null) return { error: `${rel}: no existe (openapiSpecs del perfil)` };
  const base = contenidoEnRev(ctx.root, ctx.git.mergeBase, rel);
  if (base.error) return { error: `${rel}: ${base.error}` };
  if (!base.existe) return { sinBase: rel };

  if (oasdiff) {
    const archivoBase = join(tmp, `base-${indice}${extname(rel) || '.json'}`);
    writeFileSync(archivoBase, base.texto);
    const inv = toolInvocation(oasdiff, ['changelog', archivoBase, abs, '-f', 'json']);
    const r = await runProcess(inv.file, inv.args, { cwd: ctx.root, shell: inv.shell, timeoutMs: ctx.timeoutMs, root: ctx.root, stdout: true });
    if (r.spawnError) return { error: `oasdiff no se pudo ejecutar: ${r.spawnError.message}` };
    if (r.timedOut) return { error: `${rel}: oasdiff no terminó a tiempo (timeout)`, tail: tailOf(r.output) };
    if (bloqueadoPorWindows(r)) return { error: `oasdiff: ${MOTIVO_BLOQUEO}`, tail: tailDelBloqueo(r.output) };
    const entradas = r.exitCode === 0 ? entradasOasdiff(r.stdout) : null;
    if (!entradas) {
      return { error: `${rel}: oasdiff changelog terminó con ${r.exitCode}${r.exitCode === 0 ? ' sin un JSON que se pueda leer' : ''} (error de la herramienta o del spec)`, tail: tailOf(r.output) };
    }
    const cambios = [];
    const nuevos = [];
    for (const e of entradas) {
      const op = [e?.operation, e?.path].filter(Boolean).join(' ');
      if (e?.id === 'endpoint-added') nuevos.push(op || rel);
      else cambios.push(`${rel}: ${op ? `${op}: ` : ''}[${e?.id ?? 'sin id'}] ${String(e?.text ?? '').replace(/\s+/g, ' ').trim()}`);
    }
    return { cambios, nuevos };
  }

  if (/\.ya?ml$/i.test(rel)) {
    return { error: `${rel} es YAML y oasdiff no está en el PATH: el comparador propio solo lee JSON. Instala oasdiff (github.com/oasdiff/oasdiff) o versiona el contrato en JSON.` };
  }
  let docBase;
  try { docBase = JSON.parse(base.texto); } catch (e) {
    return { error: `${rel}: la versión de ${ctx.git.base.ref} no es JSON válido (${e.message})` };
  }
  let docActual;
  try { docActual = JSON.parse(actual); } catch (e) {
    return { cambios: [`${rel}: no es JSON válido (${e.message})`], nuevos: [] };
  }
  const c = await compararEnHilo(docBase, docActual);
  if (c.error) return { error: `${rel}: ${c.error}` };
  const r = c.resultado;
  return {
    cambios: r.cambios.map((x) => `${rel}: ${x.operacion} ${x.ruta}: ${x.detalle}`),
    nuevos: r.nuevos,
    iguales: r.iguales,
    avisos: r.avisos.map((x) => `${rel}: ${x}`),
  };
}

// El comparador recorre el grafo de schemas en profundidad. En el gate corre en un hilo con más pila que el
// principal: un modelo legacy con cientos de entidades que se referencian entre sí no se queda sin pila.
const PILA_COMPARADOR_MB = 256;

function compararEnHilo(base, nuevo) {
  return new Promise((listo) => {
    let hilo;
    try {
      hilo = new Worker(fileURLToPath(import.meta.url), { workerData: { tarea: 'contrato', base, nuevo }, resourceLimits: { stackSizeMb: PILA_COMPARADOR_MB } });
    } catch (e) {
      listo({ error: `el comparador propio no pudo arrancar: ${e.message}` });
      return;
    }
    hilo.once('message', listo);
    hilo.once('error', (e) => listo({ error: `el comparador propio falló: ${e.message}` }));
    hilo.once('exit', (codigo) => listo({ error: `el comparador propio terminó sin resultado (código ${codigo})` }));
  });
}

function hiloDelComparador() {
  try {
    parentPort.postMessage({ resultado: compararContratos(workerData.base, workerData.nuevo) });
  } catch (e) {
    parentPort.postMessage({ error: e instanceof ErrorContrato ? e.message : `el comparador propio falló: ${e?.stack ?? e}` });
  }
}

async function stepContrato(ctx, project) {
  const specs = project.openapiSpecs ?? [];
  if (!specs.length) return skipped('contrato', project, 'sin openapiSpecs en el perfil');
  const g = ctx.git;
  if (!g.mergeBase) return g.failure ? errored('contrato', project, g.failure) : skipped('contrato', project, g.reason ?? 'sin base del diff (pasar --base)');
  const started = Date.now();
  const oasdiff = which('oasdiff');
  const errores = [];
  const tailErrores = [];
  const cambios = [];
  const nuevos = [];
  const avisos = [];
  const sinBase = [];
  let iguales = 0;
  const tmp = makeTemp('gate-contrato-');
  try {
    for (const [indice, spec] of specs.entries()) {
      const r = await contratoDeSpec(ctx, spec, { oasdiff, tmp, indice });
      if (r.error) { errores.push(r.error); tailErrores.push(...(r.tail ?? [])); continue; }
      if (r.sinBase) { sinBase.push(r.sinBase); continue; }
      cambios.push(...r.cambios);
      nuevos.push(...r.nuevos);
      avisos.push(...(r.avisos ?? []));
      iguales += r.iguales ?? 0;
    }
  } finally {
    removeTemp(tmp);
  }
  const base = g.base.ref;
  const step = { ...stepBase('contrato', project), status: 'pass', exitCode: 0, durationMs: Date.now() - started, herramienta: oasdiff ? 'oasdiff' : 'comparador' };
  if (nuevos.length) step.nuevos = nuevos.slice(0, MAX_FINDINGS).map((n) => clip(n));
  if (avisos.length) step.avisos = avisos.slice(0, MAX_FINDINGS).map((a) => clip(a));
  if (errores.length) {
    return {
      ...step, status: 'error', exitCode: null,
      reason: `${plural(errores.length, 'spec no se pudo comparar', 'specs no se pudieron comparar')} con ${base} (lo resuelve un humano)${cambios.length ? `; además, ${plural(cambios.length, 'cambio', 'cambios')} en endpoints existentes` : ''}`,
      tail: [...errores, ...cambios, ...tailErrores].slice(0, MAX_FINDINGS).map((l) => clip(l)),
    };
  }
  if (cambios.length) {
    return {
      ...step, status: 'fail', exitCode: 1,
      reason: `${plural(cambios.length, 'cambio', 'cambios')} en endpoints que ya existían en ${base}: su contrato no se cambia, solo se agregan endpoints nuevos`,
      tail: cambios.slice(0, MAX_FINDINGS).map((l) => clip(l)),
    };
  }
  const partes = [];
  if (sinBase.length < specs.length) {
    partes.push(oasdiff ? `oasdiff: sin cambios en los endpoints que ya existían en ${base}` : `${plural(iguales, 'endpoint existente', 'endpoints existentes')} sin cambios contra ${base}`);
  }
  if (nuevos.length) partes.push(plural(nuevos.length, 'endpoint nuevo', 'endpoints nuevos'));
  if (sinBase.length) partes.push(`${sinBase.join(', ')} no ${sinBase.length === 1 ? 'estaba' : 'estaban'} en ${base} (todo es nuevo)`);
  step.reason = partes.join('; ');
  return step;
}

// ───────────────────────────── cobertura ─────────────────────────────
//
// Cobertura de líneas del reporte que deja commands.coverage. Formatos: Cobertura XML (lines-covered sobre
// lines-valid, o line-rate), lcov.info (LH sobre LF) y el coverage-summary.json de Istanbul (total.lines.pct).

// Un reporte con fecha anterior al comando es de otra corrida (con un margen por la resolución del disco).
const TOLERANCIA_MTIME_MS = 2000;
const MAX_ARCHIVOS_COBERTURA = 200_000;
const DIRS_SIN_COBERTURA = new Set(['node_modules', '.git']);

const atributoXml = (attrs, nombre) => {
  const m = attrs.match(new RegExp(`(?:^|\\s)${nombre}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
  return m ? (m[1] ?? m[2]) : null;
};

const ENTIDADES_XML = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const textoXml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] !== '#') return ENTIDADES_XML[e.toLowerCase()] ?? m;
  const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : m;
});
const rutaPosix = (r) => r.replace(/\\/g, '/');
// Ruta absoluta en cualquier sistema: /x, C:/x o \\servidor\x (ya con /).
const esRutaAbsoluta = (r) => /^(?:[a-zA-Z]:)?\//.test(r);

// Detalle por archivo y línea: Map archivo → Map línea → hits. Una línea repetida (las de <methods> repiten
// las de la clase; un archivo con varias clases) se queda con más hits.
function sumarLinea(archivos, archivo, linea, hits) {
  let lineas = archivos.get(archivo);
  if (!lineas) archivos.set(archivo, lineas = new Map());
  lineas.set(linea, Math.max(lineas.get(linea) ?? 0, hits));
}

// <class filename> con sus <line number hits>. El filename es relativo a <source>: con una sola source se une
// aquí; con varias, la que corresponde se elige después, con el disco (resolverRutasCobertura).
function detalleCobertura(texto) {
  const fuentes = [...texto.matchAll(/<source>([^<]*)<\/source>/g)].map((m) => rutaPosix(textoXml(m[1]).trim()).replace(/\/+$/, '')).filter(Boolean);
  const archivos = new Map();
  let archivo = null;
  for (const m of texto.matchAll(/<class\b([^>]*?)(\/?)>|<\/class\s*>|<line\b([^>]*?)\/?>/g)) {
    if (m[0].startsWith('</')) { archivo = null; continue; }
    if (m[3] === undefined) {
      const f = atributoXml(m[1], 'filename');
      archivo = m[2] || f == null || !f.trim() ? null : rutaPosix(textoXml(f.trim()));
      if (archivo && !esRutaAbsoluta(archivo) && fuentes.length === 1) archivo = `${fuentes[0]}/${archivo}`;
      continue;
    }
    if (!archivo) continue;
    const numero = Number(atributoXml(m[3], 'number'));
    const hits = Number(atributoXml(m[3], 'hits'));
    if (Number.isInteger(numero) && Number.isFinite(hits)) sumarLinea(archivos, archivo, numero, hits);
  }
  return archivos.size ? { archivos, ...(fuentes.length > 1 ? { fuentes } : {}) } : {};
}

export function parsearCobertura(texto) {
  const raiz = /<coverage\b([^>]*)>/.exec(texto);
  if (!raiz) return { error: 'no es un reporte Cobertura (no tiene el elemento <coverage>)' };
  const numero = (nombre) => {
    const v = atributoXml(raiz[1], nombre);
    return v == null || !v.trim() ? NaN : Number(v);
  };
  const cubiertas = numero('lines-covered');
  const validas = numero('lines-valid');
  if (Number.isFinite(cubiertas) && Number.isFinite(validas)) {
    if (validas <= 0) return { error: 'el reporte Cobertura no tiene líneas medibles (lines-valid en 0)' };
    return { formato: 'cobertura', cubiertas, totales: validas, porcentaje: (100 * cubiertas) / validas, ...detalleCobertura(texto) };
  }
  const tasa = numero('line-rate');
  if (Number.isFinite(tasa)) return { formato: 'cobertura', porcentaje: tasa * 100, ...detalleCobertura(texto) };
  return { error: 'el reporte Cobertura no trae lines-covered y lines-valid ni line-rate' };
}

// LH sobre LF de todos los registros; si el reporte no trae LF, cuenta las líneas DA. El detalle sale de SF y DA.
export function parsearLcov(texto) {
  let lf = 0;
  let lh = 0;
  let conLf = false;
  let da = 0;
  let daCubiertas = 0;
  const archivos = new Map();
  let archivo = null;
  for (const linea of texto.split(/\r?\n/)) {
    let m = /^(LF|LH):\s*(\d+)\s*$/.exec(linea);
    if (m) {
      if (m[1] === 'LF') { lf += Number(m[2]); conLf = true; } else lh += Number(m[2]);
      continue;
    }
    m = /^SF:(.+)$/.exec(linea);
    if (m) { archivo = rutaPosix(m[1].trim()) || null; continue; }
    if (/^end_of_record\s*$/.test(linea)) { archivo = null; continue; }
    m = /^DA:\s*(\d+)\s*,\s*(-?\d+)/.exec(linea);
    if (m) {
      da++;
      if (Number(m[2]) > 0) daCubiertas++;
      if (archivo) sumarLinea(archivos, archivo, Number(m[1]), Number(m[2]));
    }
  }
  if (!conLf && !da) return { error: 'no es un reporte lcov (no tiene registros LF y LH ni DA)' };
  const [cubiertas, totales] = conLf ? [lh, lf] : [daCubiertas, da];
  if (totales <= 0) return { error: 'el reporte lcov no tiene líneas medibles (LF en 0)' };
  return { formato: 'lcov', cubiertas, totales, porcentaje: (100 * cubiertas) / totales, ...(archivos.size ? { archivos } : {}) };
}

export function parsearIstanbul(texto) {
  let json;
  try { json = JSON.parse(texto); } catch (e) { return { error: `no es JSON válido (${e.message})` }; }
  const lineas = json?.total?.lines;
  if (!esObjeto(lineas)) return { error: 'no es un coverage-summary.json de Istanbul (falta total.lines: usa el reporter json-summary)' };
  const porcentaje = typeof lineas.pct === 'number' ? lineas.pct : Number.NaN;
  if (!Number.isFinite(porcentaje)) return { error: 'el coverage-summary.json no tiene líneas medibles (total.lines.pct no es un número)' };
  const conteos = Number.isFinite(lineas.total) && Number.isFinite(lineas.covered) && lineas.total > 0 ? { cubiertas: lineas.covered, totales: lineas.total } : {};
  return { formato: 'istanbul', porcentaje, ...conteos };
}

// Elige el lector por la extensión o, si no la tiene, por el contenido.
export function leerReporteCobertura(texto, nombre = '') {
  const t = String(texto).replace(/^\uFEFF/, '');
  const inicio = t.trimStart();
  if (/\.xml$/i.test(nombre) || (!/\.(info|json)$/i.test(nombre) && inicio.startsWith('<'))) return parsearCobertura(t);
  if (/\.json$/i.test(nombre) || (!/\.info$/i.test(nombre) && inicio.startsWith('{'))) return parsearIstanbul(t);
  return parsearLcov(t);
}

// Clave de un archivo para unir reportes: separadores /, sin ./ ni .., y sin distinguir mayúsculas en Windows.
function claveDeArchivo(ruta) {
  const r = posix.normalize(rutaPosix(ruta)).replace(/(.)\/+$/, '$1');
  return WIN ? r.toLowerCase() : r;
}

const SIN_DETALLE = 'Genera un solo reporte combinado (por ejemplo con ReportGenerator, -reporttypes:Cobertura, o con el reporter lcov) y apunta coverageReport a él.';

// Varios reportes (p. ej. uno por proyecto de tests de .NET, y cada uno trae todos los ensamblados que carga):
// unión por archivo y línea. Una línea cuenta una vez y está cubierta si tiene hits en algún reporte. Sumar
// los totales contaría varias veces las mismas líneas. Un reporte sin el detalle por línea no se puede unir:
// error. Con un solo reporte, su total. Cada parte: { formato, porcentaje, cubiertas?, totales?, archivos?, reporte? }.
export function combinarCobertura(partes) {
  if (partes.length === 1) {
    const { archivos, fuentes, reporte, ...total } = partes[0];
    return total;
  }
  const formato = [...new Set(partes.map((p) => p.formato))].join('+');
  const sinDetalle = partes.findIndex((p) => !(p.archivos instanceof Map));
  if (sinDetalle >= 0) {
    const p = partes[sinDetalle];
    return { error: `${p.reporte ?? `el reporte ${sinDetalle + 1}`} no trae el detalle por línea (${p.formato}): con ${partes.length} reportes hace falta para no contar dos veces las mismas líneas. ${SIN_DETALLE}` };
  }
  const union = new Map();
  for (const p of partes) {
    for (const [archivo, lineas] of p.archivos) {
      const clave = claveDeArchivo(archivo);
      let u = union.get(clave);
      if (!u) union.set(clave, u = new Map());
      for (const [linea, hits] of lineas) u.set(linea, u.get(linea) === true || hits > 0);
    }
  }
  let totales = 0;
  let cubiertas = 0;
  for (const lineas of union.values()) for (const cubierta of lineas.values()) { totales++; if (cubierta) cubiertas++; }
  if (!totales) return { error: `los ${partes.length} reportes no tienen líneas medibles` };
  return { formato, cubiertas, totales, porcentaje: (100 * cubiertas) / totales, combinacion: `unión por archivo y línea de ${partes.length} reportes` };
}

// Rutas relativas del detalle → absolutas, para unir reportes. Cobertura con varias <source>: la source en la
// que existe el archivo. lcov (SF relativo a la carpeta en la que corrieron los tests): la carpeta más cercana al
// reporte, hasta la raíz del proyecto, en la que existe el archivo; así src/index.ts de dos paquetes de un
// monorepo no se mezclan. Si no existe en ninguna, la primera source o la raíz del proyecto.
function resolverRutasCobertura(parte, reporteAbs, raizProyecto) {
  if (!(parte.archivos instanceof Map)) return parte;
  const fuentes = (parte.fuentes ?? []).filter(esRutaAbsoluta);
  const raiz = toPosix(raizProyecto);
  const bases = [...fuentes];
  let d = toPosix(dirname(reporteAbs));
  bases.push(d);
  while (d !== raiz && isUnder(d, raiz) && posix.dirname(d) !== d) bases.push(d = posix.dirname(d));
  bases.push(raiz);
  const respaldo = fuentes[0] ?? raiz;
  const archivos = new Map();
  for (const [ruta, lineas] of parte.archivos) {
    const abs = esRutaAbsoluta(ruta) ? ruta : posix.join(bases.find((b) => existsSync(join(b, ruta))) ?? respaldo, ruta);
    for (const [linea, hits] of lineas) sumarLinea(archivos, abs, linea, hits);
  }
  return { ...parte, archivos };
}

const redondear = (n) => Math.round(n * 100) / 100;
const textoPorcentaje = (n) => `${String(redondear(n)).replace('.', ',')} %`;

function globARegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, WIN ? 'i' : '');
}

function archivosBajo(base) {
  const out = [];
  const pendientes = [''];
  while (pendientes.length) {
    const rel = pendientes.pop();
    let entradas;
    try { entradas = readdirSync(join(base, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of entradas) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!DIRS_SIN_COBERTURA.has(e.name)) pendientes.push(r); } else if (e.isFile()) {
        out.push(r);
        if (out.length >= MAX_ARCHIVOS_COBERTURA) return out;
      }
    }
  }
  return out;
}

// Reportes que coinciden con coverageReport (ruta o glob relativo a la raíz del proyecto) y que dejó esta corrida.
function reportesDeCobertura(project, desde) {
  const absoluto = toPosix(resolve(project.cwd, toPosix(String(project.coverageReport).trim())));
  let candidatos;
  if (!/[*?]/.test(absoluto)) candidatos = [absoluto];
  else {
    const segs = absoluto.split('/');
    const i = segs.findIndex((s) => /[*?]/.test(s));
    const base = `${segs.slice(0, i).join('/')}/`;
    const re = globARegex(segs.slice(i).join('/'));
    candidatos = archivosBajo(base).filter((rel) => re.test(rel)).map((rel) => `${base}${rel}`);
  }
  return candidatos.filter((f) => {
    try { const s = statSync(f); return s.isFile() && s.mtimeMs >= desde - TOLERANCIA_MTIME_MS; } catch { return false; }
  }).sort();
}

// equipo.json: el del plugin, o el que indiquen --config o HU_EQUIPO_CONFIG. Las claves ausentes usan los
// valores por defecto; un archivo indicado a mano que no existe, o un JSON roto, es un error de configuración.
function rutaEquipo(flags) {
  if (typeof flags.config === 'string') return { ruta: resolve(flags.config), origen: '--config' };
  const variable = (process.env.HU_EQUIPO_CONFIG ?? '').trim();
  if (variable) return { ruta: resolve(variable), origen: 'HU_EQUIPO_CONFIG' };
  return { ruta: EQUIPO_POR_DEFECTO, origen: null };
}

function leerEquipo(ctx) {
  if (ctx.equipoLeido) return ctx.equipoLeido;
  const { ruta, origen } = ctx.equipo;
  const texto = readText(ruta);
  if (texto == null) {
    ctx.equipoLeido = origen ? { error: `No existe la configuración del equipo que indica ${origen}: ${toPosix(ruta)}` } : { json: {} };
  } else {
    try { ctx.equipoLeido = { json: JSON.parse(texto) }; } catch (e) {
      ctx.equipoLeido = { error: `La configuración del equipo (${toPosix(ruta)}) no es JSON válido: ${e.message}` };
    }
  }
  return ctx.equipoLeido;
}

const porcentajeValido = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;

function coberturaMinima(ctx, project) {
  if (project.coverageMin !== undefined && project.coverageMin !== null) {
    if (!porcentajeValido(project.coverageMin)) return { error: `coverageMin inválido en el perfil (${JSON.stringify(project.coverageMin)}): debe ser un número entre 0 y 100.` };
    return { valor: project.coverageMin, origen: 'coverageMin del perfil' };
  }
  const equipo = leerEquipo(ctx);
  if (equipo.error) return { error: equipo.error };
  const v = equipo.json?.gate?.coberturaMinima;
  if (v === undefined || v === null) return { valor: COBERTURA_MINIMA_POR_DEFECTO, origen: 'mínimo por defecto del kit' };
  if (!porcentajeValido(v)) return { error: `gate.coberturaMinima inválido en la configuración del equipo (${JSON.stringify(v)}): debe ser un número entre 0 y 100.` };
  return { valor: v, origen: 'gate.coberturaMinima de equipo.json' };
}

const SIN_REPORTE = 'Corrígelo con /hu:repo-preparar: coverageReport es la ruta (relativa a la raíz del proyecto; admite globs) del reporte que deja commands.coverage, en Cobertura XML, lcov.info o coverage-summary.json.';

async function stepCoverage(ctx, project) {
  const command = project.commands?.coverage;
  if (!command) return skipped('coverage', project, 'sin commands.coverage en el perfil');
  const minimo = coberturaMinima(ctx, project);
  if (minimo.error) return errored('coverage', project, minimo.error, { command });
  if (typeof project.coverageReport !== 'string' || !project.coverageReport.trim()) {
    return errored('coverage', project, `falta coverageReport en el perfil. ${SIN_REPORTE}`, { command });
  }
  const desde = Date.now();
  const step = await runShell(ctx, stepBase('coverage', project), command, project.cwd, { failures: true, tests: true });
  if (step.status !== 'pass') return step;
  const previo = step.reason ? ` · ${step.reason}` : '';
  const reportes = reportesDeCobertura(project, desde);
  if (!reportes.length) {
    return { ...step, status: 'error', reason: `commands.coverage terminó bien pero no dejó ${project.coverageReport} (no existe o es de una corrida anterior). ${SIN_REPORTE}${previo}` };
  }
  const partes = [];
  for (const f of reportes) {
    const texto = readText(f);
    const r = texto == null ? { error: 'no se pudo leer' } : leerReporteCobertura(texto, f);
    const nombre = toPosix(relative(ctx.root, f));
    if (r.error) return { ...step, status: 'error', reason: `${nombre}: ${r.error}${previo}` };
    partes.push(reportes.length > 1 ? resolverRutasCobertura({ ...r, reporte: nombre }, f, project.cwd) : r);
  }
  const total = combinarCobertura(partes);
  if (total.error) return { ...step, status: 'error', reason: `${total.error}${previo}` };
  const lineas = redondear(total.porcentaje);
  step.cobertura = {
    lineas, minimo: minimo.valor, origenMinimo: minimo.origen, formato: total.formato,
    reportes: reportes.slice(0, MAX_FINDINGS).map((f) => toPosix(relative(ctx.root, f))),
    ...(total.combinacion ? { combinacion: total.combinacion } : {}),
  };
  if (lineas < minimo.valor) {
    step.status = 'fail';
    step.reason = `cobertura de líneas ${textoPorcentaje(lineas)}, bajo el mínimo de ${textoPorcentaje(minimo.valor)} (${minimo.origen})${previo}`;
  } else {
    step.reason = `cobertura de líneas ${textoPorcentaje(lineas)} (mínimo ${textoPorcentaje(minimo.valor)})${previo}`;
  }
  return step;
}

// Nombres de proyecto que aparecen más de una vez en el perfil.
export function nombresRepetidos(projects) {
  const veces = new Map();
  for (const p of projects ?? []) veces.set(p?.name, (veces.get(p?.name) ?? 0) + 1);
  return [...veces].filter(([, n]) => n > 1).map(([nombre]) => String(nombre));
}

function findUpFile(from, stop, rels) {
  let dir = from;
  for (;;) {
    for (const r of rels) if (existsSync(join(dir, r))) return join(dir, r);
    if (dir === stop || dirname(dir) === dir) return null;
    dir = dirname(dir);
  }
}

async function stepStryker(ctx, project) {
  const base = stepBase('stryker', project);
  if (project.stack === 'node') {
    const config = STRYKER_JS_CONFIGS.find((c) => existsSync(join(project.cwd, c)));
    if (!config) return skipped('stryker', project, 'sin configuración de StrykerJS (stryker.config.* o stryker.conf.*)');
    const bin = findUpFile(project.cwd, ctx.root, WIN ? ['node_modules/.bin/stryker.cmd'] : ['node_modules/.bin/stryker']);
    if (!bin) return skipped('stryker', project, 'StrykerJS no está instalado (node_modules/.bin/stryker)');
    const inv = toolInvocation(bin, ['run', '--incremental']);
    const r = await runProcess(inv.file, inv.args, { cwd: project.cwd, shell: inv.shell, timeoutMs: ctx.timeoutMs, root: ctx.root });
    return fromProcess(base, r, { command: 'stryker run --incremental' });
  }
  const dirs = [project.cwd, ...(project.csprojs ?? []).filter((c) => c.kind === 'test').map((c) => dirname(join(ctx.root, c.path)))];
  const cfgDir = dirs.find((d) => STRYKER_NET_CONFIGS.some((c) => existsSync(join(d, c))));
  if (!cfgDir) return skipped('stryker', project, 'sin configuración de Stryker.NET (stryker-config.json|yaml)');
  const manifest = findUpFile(cfgDir, ctx.root, ['.config/dotnet-tools.json', 'dotnet-tools.json']);
  const tools = (manifest && readJson(manifest)?.tools) || {};
  const entry = Object.entries(tools).find(([k]) => k.toLowerCase() === 'dotnet-stryker')?.[1];
  if (entry?.version) {
    // Declarada en el manifiesto pero sin `dotnet tool restore`: es la herramienta la que falta, no el código.
    const packages = process.env.NUGET_PACKAGES || join(homedir(), '.nuget', 'packages');
    if (!isDir(join(packages, 'dotnet-stryker', String(entry.version).toLowerCase()))) {
      return skipped('stryker', project, `dotnet-stryker ${entry.version} está en el manifiesto pero sin restaurar (dotnet tool restore)`);
    }
  } else if (!which('dotnet-stryker')) {
    return skipped('stryker', project, 'dotnet-stryker no está instalado');
  }
  // mergeBase es un sha validado por git (hex), no el texto de --base.
  const command = `dotnet stryker${ctx.git.mergeBase && /^[0-9a-f]{40,64}$/.test(ctx.git.mergeBase) ? ` --since:${ctx.git.mergeBase}` : ''}`;
  return runShell(ctx, base, command, cfgDir);
}

// Archivos cambiados que existen, en grupos que no superen el largo de una línea de comandos de cmd.exe.
function changedFileChunks(ctx) {
  const files = [...ctx.git.added.keys()].filter((f) => existsSync(join(ctx.root, f)));
  const chunks = [];
  let current = [];
  let len = 0;
  for (const f of files) {
    if (current.length && len + f.length > 6000) { chunks.push(current); current = []; len = 0; }
    current.push(f);
    len += f.length + 3;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

const addedSet = (ctx, file) => new Set((ctx.git.added.get(file) ?? []).map((a) => a.line));

// Semgrep sobre los archivos cambiados, reportando solo hallazgos en líneas agregadas. No se usa
// --baseline-commit porque aborta si hay cambios sin stage, que es justo el estado del gate. Sin --error,
// semgrep sale con 0 aunque haya hallazgos: cualquier otro código (o un JSON ausente) es un error.
async function stepSemgrep(ctx) {
  const exe = which('semgrep');
  if (!exe) return skipped('semgrep', null, 'semgrep no está instalado');
  if (!ctx.git.added) return diffUnavailable('semgrep', ctx.git);
  const chunks = changedFileChunks(ctx);
  if (!chunks.length) return skipped('semgrep', null, 'sin archivos cambiados');
  const config = SEMGREP_CONFIGS.map((c) => join(ctx.root, c)).find((c) => existsSync(c)) ?? 'p/default';
  const command = `semgrep scan --config ${config}`;
  const tmp = makeTemp('gate-semgrep-');
  const started = Date.now();
  const findings = [];
  try {
    for (const [i, files] of chunks.entries()) {
      const out = join(tmp, `r${i}.json`);
      const inv = toolInvocation(exe, ['scan', '--config', config, '--json', '--output', out, '--metrics', 'off', '--disable-version-check', '--quiet', ...files]);
      const r = await runProcess(inv.file, inv.args, { cwd: ctx.root, shell: inv.shell, timeoutMs: ctx.timeoutMs, root: ctx.root });
      const json = r.exitCode === 0 ? readJson(out) : null;
      if (!json) {
        const step = fromProcess(stepBase('semgrep'), r, { command });
        if (r.timedOut || step.status === 'error') return step;
        return { ...step, status: 'error', reason: `semgrep terminó con ${r.exitCode}${r.exitCode === 0 ? ' sin reporte JSON' : ''} (error de configuración, de red o de la herramienta)`, tail: tailOf(r.output) };
      }
      for (const res of json.results ?? []) {
        const file = toPosix(res.path ?? '').replace(/^\.\//, '');
        const lines = addedSet(ctx, file);
        const from = res.start?.line ?? 0;
        const to = res.end?.line ?? from;
        let hit = false;
        for (let l = from; l <= to && !hit; l++) hit = lines.has(l);
        if (hit) findings.push(clip(`${file}:${from}: ${res.check_id} ${String(res.extra?.message ?? '').replace(/\s+/g, ' ')}`));
      }
    }
  } finally {
    removeTemp(tmp);
  }
  const step = { id: 'semgrep', status: findings.length ? 'fail' : 'pass', exitCode: 0, durationMs: Date.now() - started, command };
  if (findings.length) {
    step.reason = `${plural(findings.length, 'hallazgo nuevo', 'hallazgos nuevos')} en líneas agregadas`;
    step.tail = findings.slice(0, MAX_FINDINGS);
  }
  return step;
}

// Gitleaks sobre un espejo que contiene solo las líneas agregadas, en su número de línea original: así
// se conservan rutas, allowlists de .gitleaks.toml y .gitleaksignore, sin escanear la deuda anterior.
async function stepGitleaks(ctx) {
  const exe = which('gitleaks');
  if (!exe) return skipped('gitleaks', null, 'gitleaks no está instalado');
  if (!ctx.git.added) return diffUnavailable('gitleaks', ctx.git);
  const entries = [...ctx.git.added].filter(([, lines]) => lines.length);
  if (!entries.length) return skipped('gitleaks', null, 'sin líneas agregadas');
  const tmp = makeTemp('gate-gitleaks-');
  try {
    const mirror = join(tmp, 'src');
    try {
      for (const [file, lines] of entries) {
        const content = new Array(lines[lines.length - 1].line).fill('');
        for (const { line, text } of lines) content[line - 1] = text;
        mkdirSync(dirname(join(mirror, file)), { recursive: true });
        writeFileSync(join(mirror, file), content.join('\n'));
      }
    } catch (err) {
      return errored('gitleaks', null, `no se pudo preparar el espejo de líneas agregadas: ${err.message}`);
    }
    const report = join(tmp, 'report.json');
    const args = ['dir', '.', '--no-banner', '--redact', '--log-level', 'error', '--exit-code', String(LEAKS_EXIT), '--report-format', 'json', '--report-path', report];
    const config = join(ctx.root, '.gitleaks.toml');
    if (existsSync(config)) args.push('--config', config);
    const ignore = join(ctx.root, '.gitleaksignore');
    if (existsSync(ignore)) args.push('--gitleaks-ignore-path', ignore);
    const inv = toolInvocation(exe, args);
    const r = await runProcess(inv.file, inv.args, { cwd: mirror, shell: inv.shell, timeoutMs: ctx.timeoutMs });
    const step = fromProcess(stepBase('gitleaks'), r, { command: 'gitleaks dir (líneas agregadas)' });
    if (r.exitCode === LEAKS_EXIT) {
      const leaks = readJson(report) ?? [];
      step.reason = `${plural(leaks.length, 'secreto detectado', 'secretos detectados')} en líneas agregadas`;
      step.tail = leaks.slice(0, MAX_FINDINGS).map((l) => clip(`${toPosix(String(l.File ?? '')).replace(/^\.\//, '')}:${l.StartLine}: ${l.RuleID} (${l.Description ?? ''})`));
      return step;
    }
    if (step.status === 'fail' && r.exitCode !== null) return { ...step, status: 'error', reason: `gitleaks terminó con ${r.exitCode} (error de ejecución o de configuración)` };
    return step;
  } finally {
    removeTemp(tmp);
  }
}

// ───────────────────────────── main ─────────────────────────────

let reportTarget = null; // dónde escribir incluso si el gate se cae con una excepción

function writeReport(outAbs, report, { mustExist = false } = {}) {
  if (!outAbs) return;
  if (mustExist && !isDir(dirname(outAbs))) return;
  mkdirSync(dirname(outAbs), { recursive: true });
  writeFileSync(outAbs, `${JSON.stringify(report)}\n`);
}

function emit(report, code, outAbs, writeOpts) {
  writeReport(outAbs, report, writeOpts);
  process.stdout.write(`${JSON.stringify(report)}\n`);
  process.exitCode = code;
}

const progress = (msg) => { if (process.stderr.isTTY) process.stderr.write(`${msg}\n`); };

function resolveHuDir(root, id, profileAbs) {
  if (!existsSync(REPO_SCRIPT)) return { error: `No se encontró ${toPosix(REPO_SCRIPT)} (necesario para --hu).` };
  const r = spawnSync(process.execPath, [REPO_SCRIPT, 'hu-dir', String(id), '--root', root, '--profile', profileAbs], { encoding: 'utf8', windowsHide: true });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* sin JSON */ }
  if (json?.status === 'existing') return { aiDir: json.aiDir };
  return { error: `No se pudo ubicar la carpeta de la HU ${id}: ${json?.reason ?? json?.error ?? json?.status ?? 'repo.mjs hu-dir falló'}`, huDir: json };
}

export async function main(argv = process.argv.slice(2)) {
  const { flags, unknown } = parseArgs(argv);
  const root = typeof flags.root === 'string' ? resolve(flags.root) : (discoverRoot(process.cwd()) ?? process.cwd());
  const wsRel = (abs) => toPosix(relative(root, abs)) || '.';
  const outFlag = typeof flags.out === 'string' ? resolve(root, flags.out) : null;
  const profilePath = typeof flags.profile === 'string' ? flags.profile : '.ai/repo-profile.json';
  const profileAbs = resolve(root, profilePath);
  reportTarget = { path: outFlag ?? join(root, '.ai', 'gate-report.json'), mustExist: !outFlag };

  const started = Date.now();
  const report = { mode: typeof flags.mode === 'string' ? flags.mode : undefined, status: 'config-error', workspace: toPosix(root) };
  // El reporte de error también se escribe, para no dejar un gate-report.json viejo en verde. Sin --out ni
  // carpeta de HU, solo si el workspace ya tiene .ai/ (no se crea .ai/ en una carpeta cualquiera).
  const configError = (error, extra = {}) => emit({ ...report, error, ...extra }, 2, reportTarget.path, { mustExist: reportTarget.mustExist });

  if (unknown.length) return configError(`Argumentos desconocidos: ${unknown.join(' ')}`);
  const badFlag = VALUE_FLAGS.find((k) => k in flags && typeof flags[k] !== 'string');
  if (badFlag) return configError(`--${badFlag} requiere un único valor.`);

  if ('rev' in flags && !flags.fingerprint) return configError('--rev solo se usa con --fingerprint.');
  if (flags.fingerprint) {
    const excludes = diffExcludes(root, readJson(profileAbs), outFlag);
    const noPrint = (error) => emit({ status: 'config-error', error }, 2);
    if (typeof flags.rev === 'string') {
      // Nunca pasa por un shell y no puede ser una opción de git.
      if (!/^[^-\s][^\s\u0000-\u001F]{0,254}$/.test(flags.rev)) return noPrint(`--rev inválido: ${JSON.stringify(flags.rev)}`);
      const c = git(root, ['rev-parse', '--verify', '--quiet', `${flags.rev}^{commit}`]);
      if (!c.ok) return noPrint(`--rev ${flags.rev} no es un commit del repositorio${c.missing ? ' (git no está instalado)' : ''}.`);
      const commit = c.out.trim();
      const tmp = makeTemp('gate-rev-');
      try {
        const t = contentTree(root, excludes, tmp, { rev: commit });
        if (!t.tree) return noPrint(`Sin huella del commit ${commit}: ${t.error}.`);
        return emit({ workspace: toPosix(root), rev: flags.rev, commit, tree: t.tree }, 0);
      } finally {
        removeTemp(tmp);
      }
    }
    const g = gitContext(root, {}, excludes, { fingerprintOnly: true });
    if (!g.diffSha256) return noPrint(`Sin huella: ${g.failure ?? g.reason}.`);
    return emit({ workspace: toPosix(root), head: g.head, diffSha256: g.diffSha256, tree: g.tree, ...(g.treeError ? { treeError: g.treeError } : {}) }, 0);
  }

  if (flags.mode !== 'fast' && flags.mode !== 'full') return configError('Uso: gate.mjs --mode fast|full [--project <nombre>] [--hu <id>] [--base <ref>] [--out <archivo>] [--only <paso>] [--timeout <s>] [--config <equipo.json>]');
  const modeSteps = flags.mode === 'full' ? FULL_STEPS : FAST_STEPS;
  const only = list(flags.only).flatMap((s) => String(s).split(',')).map((s) => s.trim()).filter(Boolean);
  const unknownSteps = only.filter((s) => !modeSteps.includes(s));
  if (unknownSteps.length) return configError(`--only: ${unknownSteps.join(', ')} no es un paso de --mode ${flags.mode} (${modeSteps.join(', ')}).`);
  if (list(flags.only).length && !only.length) return configError('--only requiere al menos un paso.');
  // `test` incluye los tests de arquitectura.
  const selected = new Set(only.length ? [...only, ...(only.includes('test') ? ['architecture'] : [])] : modeSteps);
  const timeoutS = flags.timeout === undefined ? DEFAULT_TIMEOUT_S : Number(flags.timeout);
  if (!Number.isFinite(timeoutS) || timeoutS <= 0 || timeoutS > MAX_TIMEOUT_S) return configError(`--timeout inválido: ${flags.timeout} (entre 1 y ${MAX_TIMEOUT_S} segundos)`);

  if (!existsSync(profileAbs)) {
    const proposed = existsSync(join(root, '.ai', 'repo-profile.proposed.json'));
    return configError(proposed
      ? 'Solo hay un perfil propuesto (.ai/repo-profile.proposed.json). Un humano debe revisarlo y guardarlo como .ai/repo-profile.json con "confirmed": true.'
      : `No existe el perfil ${profilePath}. Ejecutar 'repo.mjs detect' y que un humano lo confirme.`);
  }
  const profile = readJson(profileAbs);
  if (!profile || !Array.isArray(profile.projects)) return configError(`El perfil ${profilePath} no es JSON válido.`);
  if (profile.confirmed !== true) return configError('El perfil no está confirmado por un humano (confirmed=false). No se infiere nada sin confirmación.');
  report.profile = wsRel(profileAbs);
  // --project y los pasos del reporte identifican al proyecto por su nombre: tiene que ser único.
  const repetidos = nombresRepetidos(profile.projects);
  if (repetidos.length) {
    return configError(`El perfil tiene nombres de proyecto repetidos (${repetidos.join(', ')}): cada proyecto necesita un nombre único para --project y para el reporte. Corrígelo con /hu:repo-preparar (repo.mjs detect ya propone nombres únicos).`);
  }

  let projects = profile.projects;
  if (typeof flags.project === 'string') {
    projects = projects.filter((p) => p.name === flags.project);
    if (!projects.length) return configError(`No hay un proyecto "${flags.project}" en el perfil (${profile.projects.map((p) => p.name).join(', ') || 'ninguno'}).`);
  }
  if (!projects.length) return configError('El perfil no tiene proyectos.');
  projects = projects.map((p) => ({ ...p, cwd: resolve(root, p.root ?? '.') }));
  const missingRoot = projects.find((p) => !isDir(p.cwd));
  if (missingRoot) return configError(`No existe la carpeta del proyecto ${missingRoot.name}: ${missingRoot.root}`);

  let outAbs = outFlag;
  report.hu = flags.hu ?? null;
  if (!outAbs && report.hu) {
    const hu = resolveHuDir(root, report.hu, profileAbs);
    if (hu.error) return configError(hu.error, hu.huDir ? { huDir: hu.huDir } : {});
    outAbs = resolve(root, hu.aiDir, 'gate-report.json');
    reportTarget = { path: outAbs, mustExist: false };
  }
  outAbs ??= join(root, '.ai', 'gate-report.json');

  // equipo.json da las bases del diff (ramas.*.base) y el mínimo de cobertura; se lee una vez.
  const equipo = { equipo: rutaEquipo(flags) };
  const ramas = typeof flags.base === 'string' ? null : ramasDelEquipo(leerEquipo(equipo));
  const g = gitContext(root, flags, diffExcludes(root, profile, outFlag), { ramas });
  if (g.configError) return configError(g.configError);
  // Carpetas de los proyectos de test del perfil (confirmadas por un humano): todo lo que hay dentro es test.
  const testDirs = profile.projects.flatMap((p) => (p.csprojs ?? []).filter((c) => c.kind === 'test').map((c) => posix.dirname(c.path)));
  const ctx = { root, profileAbs, timeoutMs: timeoutS * 1000, git: g, testDirs, ...equipo };

  Object.assign(report, {
    status: 'pass', partial: only.length ? true : undefined, projects: projects.map((p) => p.name),
    branch: g.branch, base: g.base?.ref ?? null, mergeBase: g.mergeBase, head: g.head, diffSha256: g.diffSha256, tree: g.tree,
    ...(g.treeError ? { treeError: g.treeError } : {}), ...(g.avisos.length ? { avisos: g.avisos } : {}), out: wsRel(outAbs),
  });

  const steps = [];
  const add = (step) => {
    steps.push(step);
    progress(`gate · ${step.id}${step.project ? ` (${step.project})` : ''}: ${step.status}${step.reason ? ` — ${step.reason}` : ''} [${(step.durationMs / 1000).toFixed(1)} s]`);
    return step;
  };

  if (selected.has('locks')) add(stepLocks(root));
  if (selected.has('suppressions')) add(stepSuppressions(ctx));
  for (const project of projects) {
    let buildFailed = false;
    const run = async (id, fn) => {
      if (buildFailed && NEEDS_BUILD.has(id)) return add(skipped(id, project, 'el build falló'));
      return add(await fn());
    };
    const arch = architecturePlan(ctx, project);
    // --only architecture sin paso propio: si los tests de arquitectura corren dentro de test, se corre test.
    const runTest = selected.has('test') || (selected.has('architecture') && !arch.command && arch.covered.length > 0);
    if (selected.has('build')) {
      const build = await run('build', () => commandStep(ctx, 'build', project, project.commands?.build));
      buildFailed = build.status === 'fail' || build.status === 'error';
    }
    if (selected.has('format')) await run('format', () => commandStep(ctx, 'format', project, project.commands?.format));
    if (selected.has('lint')) await run('lint', () => commandStep(ctx, 'lint', project, project.commands?.lint));
    if (runTest) {
      const test = await run('test', () => stepTest(ctx, project));
      if (arch.covered.length && test.status !== 'skipped') test.architectureTests = arch.covered;
    }
    if (selected.has('architecture')) {
      if (arch.command) await run('architecture', () => commandStep(ctx, 'architecture', project, arch.command, { failures: true }));
      else if (only.includes('architecture') && !arch.covered.length) add(skipped('architecture', project, 'sin tests de arquitectura (ni *.ArchitectureTests ni commands.architecture)'));
    }
    if (selected.has('openapi')) await run('openapi', () => stepOpenapi(ctx, project));
    if (selected.has('contrato')) await run('contrato', () => stepContrato(ctx, project));
    if (selected.has('coverage')) await run('coverage', () => stepCoverage(ctx, project));
    if (selected.has('e2e')) await run('e2e', () => commandStep(ctx, 'e2e', project, project.commands?.e2e, { failures: true }));
    if (selected.has('stryker')) await run('stryker', () => stepStryker(ctx, project));
  }
  if (selected.has('semgrep')) add(await stepSemgrep(ctx));
  if (selected.has('gitleaks')) add(await stepGitleaks(ctx));

  const count = (s) => steps.filter((x) => x.status === s).length;
  report.summary = { pass: count('pass'), fail: count('fail'), error: count('error'), skipped: count('skipped') };
  report.status = report.summary.error ? 'error' : report.summary.fail ? 'fail' : 'pass';
  report.durationMs = Date.now() - started;
  report.steps = steps;
  progress(`gate · ${report.status} en ${(report.durationMs / 1000).toFixed(1)} s → ${report.out}`);
  emit(report, report.summary.error ? 2 : report.summary.fail ? 1 : 0, outAbs);
}

function esPrincipal() {
  try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

// Un hilo hereda process.argv: sin isMainThread, el hilo del comparador volvería a correr el gate.
if (!isMainThread && workerData?.tarea === 'contrato') hiloDelComparador();
else if (isMainThread && esPrincipal()) {
  registrarSenales();
  main().catch((err) => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    const report = { status: 'config-error', error: `Error interno del gate: ${err?.stack ?? err}` };
    try { emit(report, 2, reportTarget?.path, { mustExist: reportTarget?.mustExist ?? true }); } catch {
      process.stdout.write(`${JSON.stringify(report)}\n`);
      process.exitCode = 2;
    }
  });
}
