// Test-lock del kit HU (hook preToolUse, en todos los repos): el agente no edita, mueve ni borra los tests que
// aprobó el dev. Un test aprobado se congela con `locks.mjs congelar` en .ai/locks/hu-<id>.sha256 (formato de
// sha256sum, el que valida el paso locks del gate).
//
// Qué se protege:
// - cada archivo listado en <raíz>/.ai/locks/*.sha256, donde <raíz> es la carpeta que tiene .ai/locks (la del
//   perfil del kit), buscada hacia arriba desde la ruta que se toca, sin salir del repo git;
// - los propios archivos de lock y los baselines: todo lo que esté bajo .ai/locks/ o .ai/baselines/, también
//   un archivo nuevo. El perfil (.ai/repo-profile.json) no: lo escribe /hu:repo-preparar.
//
// Qué se revisa:
// - Las herramientas que editan, crean, mueven o borran archivos (create_file, replace_string_in_file,
//   multi_replace_string_in_file, apply_patch, create, edit, write_file, move_file, delete_file…): las rutas de
//   sus argumentos y, en un parche, las de sus encabezados. Las de lectura (read_file, view, grep…) pasan.
// - La terminal: rm, del, Remove-Item, mv, Move-Item, Rename-Item, cp y Copy-Item (destino), Set-Content,
//   Add-Content, Out-File, Clear-Content, New-Item, tee, truncate, dd of=, sed -i y perl -i, git rm, git mv,
//   git checkout y git restore, y las redirecciones (> y >>). Borrar o mover una carpeta que contiene algo
//   protegido también cuenta. Sigue los cd, Push-Location, -C de git y los textos de bash -c, cmd /c o
//   powershell -Command, y salta las asignaciones de PowerShell ($null = New-Item …).
//   La terminal conserva la carpeta entre llamadas (run_in_terminal, la sesión de PowerShell de la CLI), así
//   que una ruta relativa sin comodines también se compara como sufijo de las rutas protegidas (relativas a su
//   raíz): con la terminal en tests/, `Remove-Item a.test.mjs` se niega si tests/a.test.mjs está congelado.
//   No se compara así una ruta absoluta, ni después de un cd a una ruta absoluta en el mismo comando: para
//   tocar otro archivo con el mismo nombre, el agente usa su ruta absoluta.
//   Con node -e, python -c y parecidos, y con [IO.File]:: de PowerShell, se niega el código que escribe, mueve
//   o borra un archivo protegido: se miran los destinos de las llamadas que escriben (writeFileSync,
//   WriteAllText, os.remove…), no cualquier mención. Si un destino no se ve (está en una variable), cuenta
//   cualquier mención de un archivo protegido en el código.
//
// Límites conocidos: un script propio que edita el test, un formateador (dotnet format, prettier --write) que
// reescribe la carpeta, un git checkout de una carpeta entera o un comodín relativo a una carpeta que la
// terminal conserva (Remove-Item *.test.mjs) no se ven. Es la red del caso normal: el paso locks del gate
// compara los hashes y falla si un archivo congelado cambió.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WIN = process.platform === 'win32';
const MAX_SUBIDAS = 64;

const PIE_LOCK = 'Repara el código de producción. Si el test está mal, avísale al dev: solo él lo descongela (quita su línea del lock).';
const PIE_KIT = 'Los archivos de .ai/locks y .ai/baselines los cambia solo el dev; para congelar tests aprobados se usa node <plugin>/scripts/locks.mjs congelar.';
export const denegarLock = (motivo) => ({ permissionDecision: 'deny', permissionDecisionReason: `[Kit HU] Tests congelados: ${motivo}` });

// ───────────────────────────── rutas ─────────────────────────────

const existe = (abs) => { try { fs.accessSync(abs); return true; } catch { return false; } };
const esDir = (abs) => { try { return fs.statSync(abs).isDirectory(); } catch { return false; } };
const aPosix = (p) => p.split(path.sep).join('/');
const comparable = (p) => (WIN ? p.toLowerCase() : p);
// Una ruta dentro de .ai/locks o .ai/baselines (o esas carpetas).
const RUTA_KIT = /(?:^|\/)\.ai\/(?:locks|baselines)(?:\/|$)/i;

// Clave para comparar rutas: absoluta, real (sin enlaces ni nombres cortos de Windows), con / y, en Windows,
// en minúsculas. Si la ruta no existe, se usa la carpeta real que la contiene.
export function clave(abs) {
  let p = path.resolve(abs);
  try { p = fs.realpathSync.native(p); } catch {
    try { p = path.join(fs.realpathSync.native(path.dirname(p)), path.basename(p)); } catch { /* queda resuelta */ }
  }
  return comparable(aPosix(p));
}

// Ruta de la llamada a absoluta: ~, rutas de Git Bash (/c/…), file:// y relativas a la carpeta.
function aAbsoluta(ruta, dir) {
  let r = String(ruta).trim();
  if (!r) return null;
  if (/^file:\/\//i.test(r)) { try { r = fileURLToPath(r); } catch { return null; } }
  else if (/^[a-z][\w+.-]+:\/\//i.test(r)) return null; // otra URL
  if (r === '~' || r.startsWith('~/') || r.startsWith('~\\')) r = path.join(os.homedir(), r.slice(1));
  if (WIN) r = r.replace(/^\/([a-zA-Z])(?=\/|$)/, (_, d) => `${d.toUpperCase()}:`);
  return path.resolve(dir, r);
}

// Raíces con .ai/locks o .ai/baselines: se buscan hacia arriba desde cada ruta que se toca (desde la ruta
// misma, por si es la raíz o una carpeta que la contiene), sin salir del repo git.
function nuevoContexto() {
  return { visitadas: new Set(), raices: [] };
}

function leerLocks(dirRaiz) {
  const archivos = new Map();
  const locksDir = path.join(dirRaiz, '.ai', 'locks');
  let nombres = [];
  try { nombres = fs.readdirSync(locksDir).filter((f) => f.endsWith('.sha256')).sort(); } catch { return archivos; }
  for (const lf of nombres) {
    let buf;
    try { buf = fs.readFileSync(path.join(locksDir, lf)); } catch { continue; }
    if (buf[0] === 0xff || buf[0] === 0xfe) continue; // UTF-16: el gate lo marca como error
    for (const raw of buf.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
      if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
      // Mismo formato que el paso locks del gate: "<hash>  <ruta>" o "<hash> *<ruta>"; con "\" inicial, escapada.
      const m = raw.match(/^(\\?)([0-9a-fA-F]{64}) [ *](.+)$/);
      if (!m) continue;
      let ruta = m[1] ? m[3].replace(/\\(\\|n)/g, (_, c) => (c === 'n' ? '\n' : '\\')) : m[3];
      ruta = ruta.replace(/\\/g, '/').replace(/^\.\//, '');
      if (WIN) ruta = ruta.replace(/^\/([a-zA-Z])\//, (_, d) => `${d.toUpperCase()}:/`);
      const abs = path.isAbsolute(ruta) ? ruta : path.join(dirRaiz, ruta);
      archivos.set(clave(abs), { ruta, lock: `.ai/locks/${lf}` });
    }
  }
  return archivos;
}

function cargarRaiz(dir) {
  const locks = path.join(dir, '.ai', 'locks');
  const baselines = path.join(dir, '.ai', 'baselines');
  const kit = [locks, baselines].filter(esDir);
  if (!kit.length) return null;
  return { dir, archivos: leerLocks(dir), kit: kit.map(clave) };
}

function buscarRaices(abs, ctx) {
  let dir = path.resolve(abs);
  for (let i = 0; i < MAX_SUBIDAS; i++) {
    const k = comparable(dir);
    if (ctx.visitadas.has(k)) return;
    ctx.visitadas.add(k);
    const r = cargarRaiz(dir);
    if (r) ctx.raices.push(r);
    if (existe(path.join(dir, '.git'))) return; // no se sale del repo
    const arriba = path.dirname(dir);
    if (arriba === dir) return;
    dir = arriba;
  }
}

const mostrarKit = (abs) => {
  const p = aPosix(path.resolve(abs));
  const i = p.search(/\.ai\/(?:locks|baselines)(?:\/|$)/i);
  return i >= 0 ? p.slice(i) : p;
};

// ¿La ruta está protegida? Devuelve { tipo, ruta, lock?, dir? } o null. Con `ancestros`, una carpeta que
// contiene algo protegido también cuenta (borrar o mover la carpeta).
function proteccion(abs, ctx, { ancestros = false } = {}) {
  buscarRaices(abs, ctx);
  const k = clave(abs);
  if (RUTA_KIT.test(k)) return { tipo: 'kit', ruta: mostrarKit(abs) };
  const prefijo = k.endsWith('/') ? k : `${k}/`;
  for (const r of ctx.raices) {
    const e = r.archivos.get(k);
    if (e) return { tipo: 'lock', ...e };
    if (!ancestros) continue;
    for (const d of r.kit) if (d.startsWith(prefijo)) return { tipo: 'contiene-kit', dir: aPosix(abs), ruta: d.slice(d.search(/\.ai\//)) };
    for (const [ka, ea] of r.archivos) if (ka.startsWith(prefijo)) return { tipo: 'contiene', dir: aPosix(abs), ...ea };
  }
  return null;
}

// Comodines (* ? [..]) de bash y PowerShell sobre una clave.
function globARegex(patron) {
  let re = '';
  for (let i = 0; i < patron.length; i++) {
    const c = patron[i];
    if (c === '*') { if (patron[i + 1] === '*') { re += '.*'; i++; } else re += '[^/]*'; continue; }
    if (c === '?') { re += '[^/]'; continue; }
    if (c === '[') {
      const fin = patron.indexOf(']', i + 2);
      if (fin > 0) { re += `[${patron.slice(i + 1, fin).replace(/[\\^]/g, '\\$&').replace(/^!/, '^')}]`; i = fin; continue; }
    }
    re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, WIN ? 'i' : '');
}

const tieneComodin = (t) => /[*?]|\[[^\]]+\]/.test(t);

function proteccionGlob(abs, ctx, { ancestros = false } = {}) {
  const p = aPosix(path.resolve(abs));
  const partes = p.split('/');
  const j = partes.findIndex((s) => tieneComodin(s));
  if (j < 0) return proteccion(abs, ctx, { ancestros });
  const fijo = partes.slice(0, j).join('/') || '/';
  buscarRaices(fijo, ctx);
  const re = globARegex(`${clave(fijo).replace(/\/$/, '')}/${comparable(partes.slice(j).join('/'))}`);
  if (RUTA_KIT.test(p)) return { tipo: 'kit', ruta: mostrarKit(p) };
  for (const r of ctx.raices) {
    for (const d of r.kit) {
      if (re.test(d)) return { tipo: 'kit', ruta: d.slice(d.search(/\.ai\//)) };
      if (ancestros && [...ancestrosDe(d, r.dir)].some((a) => re.test(a))) return { tipo: 'contiene-kit', dir: p, ruta: d.slice(d.search(/\.ai\//)) };
    }
    for (const [ka, ea] of r.archivos) {
      if (re.test(ka)) return { tipo: 'lock', ...ea };
      if (ancestros && [...ancestrosDe(ka, r.dir)].some((a) => re.test(a))) return { tipo: 'contiene', dir: p, ...ea };
    }
  }
  return null;
}

function* ancestrosDe(k, dirRaiz) {
  const tope = clave(dirRaiz);
  let a = k;
  for (let i = 0; i < MAX_SUBIDAS; i++) {
    const corte = a.lastIndexOf('/');
    if (corte <= 0) return;
    a = a.slice(0, corte);
    if (a.length < tope.length) return;
    yield a;
  }
}

function motivo(p) {
  if (p.tipo === 'sufijo') return `\`${p.texto}\` puede ser \`${p.ruta}\` (la terminal conserva la carpeta entre llamadas), congelado en ${p.lock}: el dev aprobó ese test y el agente no lo edita, mueve ni borra. Si es otro archivo, usa su ruta absoluta. ${PIE_LOCK}`;
  if (p.tipo === 'sufijo-contiene') return `\`${p.texto}\` puede ser una carpeta que contiene \`${p.ruta}\` (la terminal conserva la carpeta entre llamadas), congelado en ${p.lock}. Si es otra carpeta, usa su ruta absoluta. ${PIE_LOCK}`;
  if (p.tipo === 'lock') return `\`${p.ruta}\` está congelado en ${p.lock}: el dev aprobó ese test y el agente no lo edita, mueve ni borra. ${PIE_LOCK}`;
  if (p.tipo === 'contiene') return `\`${p.dir}\` contiene \`${p.ruta}\`, congelado en ${p.lock}. ${PIE_LOCK}`;
  if (p.tipo === 'contiene-kit') return `\`${p.dir}\` contiene ${p.ruta}. ${PIE_KIT}`;
  return `\`${p.ruta}\` es un archivo de lock o de baseline del kit. ${PIE_KIT}`;
}

// ───────────────────────────── herramientas de edición ─────────────────────────────

const SHELL_HERRAMIENTA = /terminal|shell|bash|powershell|pwsh|cmd|exec|run/i;
const CLAVES_COMANDO = ['command', 'cmd', 'commandLine', 'script'];
const VERBOS_EDICION = new Set(['create', 'edit', 'write', 'replace', 'insert', 'delete', 'remove', 'rename', 'move',
  'patch', 'apply', 'append', 'update', 'save', 'overwrite', 'truncate', 'copy', 'put', 'upsert', 'modify', 'change']);
const VERBOS_LECTURA = new Set(['get', 'list', 'search', 'read', 'query', 'show', 'find', 'fetch', 'view', 'describe',
  'grep', 'glob', 'open', 'diff', 'test', 'run']);
const VERBOS_BORRADO = new Set(['delete', 'remove', 'rename', 'move']);
const CLAVES_RUTA = new Set(['filepath', 'file_path', 'path', 'paths', 'filepaths', 'file_paths', 'file', 'files', 'target',
  'target_file', 'targetfile', 'destination', 'dest', 'source', 'src', 'oldpath', 'newpath', 'old_path', 'new_path', 'uri',
  'notebookpath', 'notebook_path', 'dirpath', 'dir_path', 'directory', 'from', 'to']);
const CLAVES_ORIGEN = new Set(['source', 'src', 'from']);
const ES_PARCHE = /^(?:\*\*\* Begin Patch|diff --git |--- )/;
const RUTAS_PARCHE = [
  /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm,
  /^\*\*\* Move to: (.+)$/gm,
  /^(?:\+\+\+|---) (?:[ab]\/)?(.+)$/gm,
  /^diff --git (\S+) (\S+)$/gm,
];

const tokensNombre = (nombre) => nombre.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

function parsear(args) {
  if (typeof args !== 'string') return args;
  try { return JSON.parse(args); } catch { return args; }
}

// 'borrar' (borra, mueve o renombra), 'copiar', 'editar' o null (lee, o no se sabe).
function claseHerramienta(nombre, args) {
  if (args && typeof args === 'object' && /^view/i.test(String(args.command ?? ''))) return null; // str_replace_editor view
  for (const t of tokensNombre(nombre)) {
    if (VERBOS_LECTURA.has(t)) return null;
    if (VERBOS_BORRADO.has(t)) return 'borrar';
    if (t === 'copy') return 'copiar';
    if (VERBOS_EDICION.has(t)) return 'editar';
  }
  return null;
}

function rutasDeParche(texto) {
  const rutas = [];
  for (const re of RUTAS_PARCHE) for (const m of texto.matchAll(re)) rutas.push(...m.slice(1).map((r) => r.trim().replace(/^[ab]\//, '')));
  return rutas.filter((r) => r && r !== '/dev/null');
}

// Rutas que toca una herramienta de edición: las de sus claves de ruta y las de los encabezados de un parche
// (en input, patch o diff: el contenido de un archivo que empieza con "--- " no es un parche).
const CLAVES_PARCHE = new Set(['input', 'patch', 'diff']);
export function rutasDe(args, clase = 'editar') {
  const rutas = [];
  const visitar = (v, clave) => {
    const k = clave?.toLowerCase();
    if (typeof v === 'string') {
      if (k && CLAVES_PARCHE.has(k) && ES_PARCHE.test(v.trimStart())) { rutas.push(...rutasDeParche(v)); return; }
      if (k && CLAVES_RUTA.has(k) && !(clase === 'copiar' && CLAVES_ORIGEN.has(k))) rutas.push(v);
      return;
    }
    if (Array.isArray(v)) { for (const x of v) visitar(x, clave); return; }
    if (v && typeof v === 'object') for (const [kk, x] of Object.entries(v)) visitar(x, kk);
  };
  visitar(parsear(args), null);
  return rutas;
}

// ───────────────────────────── terminal ─────────────────────────────

const BORRAR = new Set(['rm', 'del', 'erase', 'rd', 'rmdir', 'remove-item', 'ri', 'unlink', 'shred', 'trash', 'trash-put']);
const MOVER = new Set(['mv', 'move', 'move-item', 'mi', 'ren', 'rename', 'rename-item', 'rni']);
const COPIAR = new Set(['cp', 'copy', 'copy-item', 'cpi', 'xcopy', 'robocopy', 'rsync', 'install', 'scp']);
const ESCRIBIR = new Set(['set-content', 'sc', 'add-content', 'ac', 'out-file', 'clear-content', 'clc', 'new-item', 'ni',
  'tee', 'tee-object', 'truncate', 'export-csv', 'export-clixml', 'dd']);
const EN_SITIO = new Set(['sed', 'perl', 'ruby']);
const CODIGO = new Map([['node', ['-e', '--eval', '-p', '--print']], ['deno', ['eval']], ['bun', ['-e', '--eval']],
  ['python', ['-c']], ['python3', ['-c']], ['py', ['-c']], ['ruby', ['-e']], ['perl', ['-e', '-E']], ['php', ['-r']]]);
const CAMBIO_DIR = new Set(['cd', 'chdir', 'pushd', 'push-location', 'set-location', 'sl']);
const ENVOLTORIOS = new Set(['env', 'sudo', 'command', 'nohup', 'time', 'exec', 'noglob', 'call', '.']);
const SHELL_EXE = /^(?:bash|sh|zsh|dash|pwsh|powershell|cmd)$/i;
const FLAG_SHELL = /^(?:\/c|\/k|-c|-command|-commandwithargs)$/i;
// Asignación de PowerShell antes del comando: `$null = New-Item …`, `[void]$r = …`.
const VARIABLE_PS = /^(?:\[[^\]]*\])*\$[\w:]+$/;
const ASIGNACION = /^[+\-*/]?=$/;
const GIT_CON_VALOR = new Set(['-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--exec-path']);
// Código que escribe, mueve o borra archivos (JavaScript, Python, .NET, PowerShell).
const API_ESCRITURA = /\b(?:writeFile|appendFile|unlink|rmSync|rmdir|rename|copyFile|cpSync|truncate|createWriteStream|write_text|write_bytes|WriteAll(?:Text|Lines|Bytes)|AppendAll(?:Text|Lines)|Remove-Item|Set-Content|Out-File|Add-Content|Clear-Content|Move-Item|Rename-Item|Copy-Item)\w*|\brm\s*\(|\bos\.(?:remove|unlink|rename|replace)\b|\bshutil\.(?:move|copy\w*|rmtree)\b|\b(?:File|Directory)(?:\.|\]::)(?:Delete|Move|Copy|Replace|Create|Open(?:Write)?)\b|\bopen(?:Sync)?\s*\([^)]*,\s*['"][^'"]*[wax+]/i;
const DOTNET_ARCHIVO = /\[(?:System\.)?IO\.(?:File|Directory|FileInfo)\]::/i;

// Segmentos (por ; | & y saltos de línea, fuera de comillas) con sus palabras. `2>&1` queda en una palabra.
function segmentos(comando) {
  const segs = [];
  let palabras = [];
  let actual = '';
  let hay = false;
  let citada = false;
  let comilla = null;
  const cerrarPalabra = () => {
    if (hay) palabras.push({ texto: actual, citada });
    actual = ''; hay = false; citada = false;
  };
  const cerrarSegmento = () => {
    cerrarPalabra();
    if (palabras.length) segs.push(palabras);
    palabras = [];
  };
  for (let i = 0; i < comando.length; i++) {
    const c = comando[i];
    if (comilla) {
      if (c === comilla) { comilla = null; continue; }
      if (comilla === '"' && (c === '\\' || c === '`') && comando[i + 1] === '"') { actual += comando[++i]; continue; }
      actual += c;
      continue;
    }
    if (c === '"' || c === "'") { comilla = c; hay = true; citada = true; continue; }
    if ((c === '\\' || c === '`') && (comando[i + 1] === '\n' || (comando[i + 1] === '\r' && comando[i + 2] === '\n'))) {
      i += comando[i + 1] === '\r' ? 2 : 1;
      cerrarPalabra();
      continue;
    }
    if (c === '&' && actual.endsWith('>')) { actual += c; continue; }
    if (';|&\n\r(){}'.includes(c)) { cerrarSegmento(); continue; }
    if (/\s/.test(c)) { cerrarPalabra(); continue; }
    actual += c;
    hay = true;
  }
  cerrarSegmento();
  return segs;
}

const baseCmd = (t) => t.split(/[\\/]/).pop().toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');
const esVariable = (t) => /\$/.test(t);
// Opciones: -x, --xx, y los modificadores de cmd (/q, /s, /f:x). Una ruta absoluta de bash (/home/…) no.
const esOpcion = (t) => t.startsWith('-') || /^\/[A-Za-z?](?::\S*)?$/.test(t);

// Argumentos posicionales (posibles rutas) de un comando: sin opciones; -Param:valor da valor.
function posicionales(palabras) {
  const out = [];
  let todo = false;
  for (const w of palabras) {
    const t = w.texto;
    if (!todo && t === '--') { todo = true; continue; }
    if (!todo) {
      const pegado = t.match(/^-\w[\w-]*:(.+)$/);
      if (pegado) { out.push(pegado[1]); continue; }
      if (esOpcion(t)) continue;
    }
    if (!t || esVariable(t) || /^[A-Za-z][\w+.-]*:\/\//.test(t)) continue;
    out.push(t);
  }
  return out;
}

// Texto normalizado para buscar menciones de rutas en código.
const normalTexto = (t) => comparable(t.replace(/\\\\/g, '/').replace(/\\/g, '/'));

function mencionaProtegido(texto, dir, ctx) {
  buscarRaices(dir, ctx);
  const t = normalTexto(texto);
  if (/\.ai\/(?:locks|baselines)(?:\/|\b)/i.test(t)) return { tipo: 'kit', ruta: t.match(/\.ai\/(?:locks|baselines)[^\s'"`)]*/i)[0] };
  const dirK = clave(dir);
  for (const r of ctx.raices) {
    for (const [k, e] of r.archivos) {
      const formas = [comparable(e.ruta), k, comparable(path.posix.relative(dirK, k))].filter((f) => f && f.length > 2);
      if (formas.some((f) => t.includes(f))) return { tipo: 'lock', ...e };
    }
  }
  return null;
}

// ───────────────────────────── código que escribe ─────────────────────────────

// Llamadas que escriben, mueven o borran, y cuáles de sus argumentos son rutas. Las sueltas se reconocen por el
// nombre; las calificadas, por el módulo o la clase (os.remove, shutil.move, File.Delete). 'receptor': la ruta
// es el objeto de la llamada, como en Path('x').write_text('').
const ESCRITURA_SUELTA = new Map([
  ...['writefile', 'writefilesync', 'appendfile', 'appendfilesync', 'unlink', 'unlinksync', 'rm', 'rmsync', 'rmdir', 'rmdirsync',
    'truncate', 'truncatesync', 'createwritestream', 'writealltext', 'writealllines', 'writeallbytes', 'appendalltext', 'appendalllines',
    'open', 'opensync'].map((n) => [n, [0]]),
  ['rename', [0, 1]], ['renamesync', [0, 1]], ['copyfile', [1]], ['copyfilesync', [1]], ['cp', [1]], ['cpsync', [1]],
  ['write_text', 'receptor'], ['write_bytes', 'receptor'],
]);
const ESCRITURA_CALIFICADA = new Map([
  ['os.remove', [0]], ['os.unlink', [0]], ['os.rmdir', [0]], ['os.removedirs', [0]], ['os.rename', [0, 1]], ['os.replace', [0, 1]],
  ['shutil.move', [0, 1]], ['shutil.copy', [1]], ['shutil.copy2', [1]], ['shutil.copyfile', [1]], ['shutil.copytree', [1]], ['shutil.rmtree', [0]],
  ['file.delete', [0]], ['file.move', [0, 1]], ['file.copy', [1]], ['file.replace', [0, 1]], ['file.create', [0]], ['file.open', [0]],
  ['file.openwrite', [0]], ['directory.delete', [0]], ['directory.move', [0, 1]],
]);
const CMDLET_ESCRITURA = /\b(?:Remove-Item|Set-Content|Out-File|Add-Content|Clear-Content|Move-Item|Rename-Item|Copy-Item)\b/i;
const MODO_ESCRITURA = /^\s*['"`][^'"`]*[wax+]/;
const NOMBRE_LLAMADA = /((?:\[[\w.]+\]|[A-Za-z_$][\w$]*)(?:\s*(?:\.|::)\s*[A-Za-z_$][\w$]*)*)\s*$/;

// Llamadas de un código (JavaScript, Python… o PowerShell con estilo 'ps'), fuera de los textos entre comillas:
// { nombre, calificado, receptor (la llamada de la que es método), args: [{ inicio, fin }], fin }.
function llamadas(codigo, estilo) {
  const todas = [];
  const pila = [];
  const cerradas = new Map();
  let comilla = null;
  for (let i = 0; i < codigo.length; i++) {
    const c = codigo[i];
    if (comilla) {
      if (estilo === 'ps') {
        if (c === comilla && codigo[i + 1] === comilla) { i++; continue; }
        if (comilla === '"' && c === '`') { i++; continue; }
      } else if (c === '\\') { i++; continue; }
      if (c === comilla) comilla = null;
      continue;
    }
    if (c === '"' || c === "'" || (c === '`' && estilo !== 'ps')) { comilla = c; continue; }
    if (c === '(') {
      const antes = codigo.slice(Math.max(0, i - 300), i);
      const m = antes.match(NOMBRE_LLAMADA);
      const partes = m ? m[1].replace(/[[\]\s]/g, '').split(/\.|::/).map((x) => x.toLowerCase()) : [];
      let receptor = null;
      if (m) {
        const previo = codigo.slice(0, i - antes.length + m.index).trimEnd();
        const sinPunto = previo.endsWith('::') ? previo.slice(0, -2) : previo.endsWith('.') ? previo.slice(0, -1) : null;
        if (sinPunto !== null && sinPunto.trimEnd().endsWith(')')) receptor = cerradas.get(sinPunto.trimEnd().length - 1) ?? null;
      }
      const e = { tipo: '(', nombre: partes.at(-1) ?? '', calificado: partes.slice(-2).join('.'), receptor, args: [{ inicio: i + 1, fin: null }], fin: null };
      pila.push(e);
      todas.push(e);
      continue;
    }
    if (c === '[' || c === '{') { pila.push({ tipo: c }); continue; }
    if (c === ',') {
      const tope = pila.at(-1);
      if (tope?.tipo === '(') { tope.args.at(-1).fin = i; tope.args.push({ inicio: i + 1, fin: null }); }
      continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      const abre = c === ')' ? '(' : c === ']' ? '[' : '{';
      let j = pila.length - 1;
      while (j >= 0 && pila[j].tipo !== abre) j--;
      if (j < 0) continue;
      const e = pila[j];
      pila.length = j;
      if (e.tipo === '(') { e.args.at(-1).fin = i; e.fin = i; cerradas.set(i, e); }
    }
  }
  for (const e of todas) {
    for (const a of e.args) a.fin ??= codigo.length;
    e.fin ??= codigo.length;
  }
  return todas;
}

// Destinos de las escrituras de un código: el texto de los argumentos que son rutas. `oculto`: alguna
// escritura tiene la ruta en una variable (o es un cmdlet dentro del código), así que no se ve adónde escribe.
export function destinosDeEscritura(codigo, estilo = 'codigo') {
  const destinos = [];
  let oculto = estilo !== 'ps' && CMDLET_ESCRITURA.test(codigo);
  for (const e of llamadas(codigo, estilo)) {
    const indices = ESCRITURA_CALIFICADA.get(e.calificado) ?? ESCRITURA_SUELTA.get(e.nombre);
    if (!indices) continue;
    const textos = e.args.map((a) => codigo.slice(a.inicio, a.fin));
    const args = textos.length === 1 && !textos[0].trim() ? [] : textos;
    // open() sin un modo de escritura ('w', 'a', 'x', '+') lee.
    if ((e.nombre === 'open' || e.nombre === 'opensync') && e.calificado !== 'file.open'
      && !args.some((t, j) => (j > 0 || e.receptor) && MODO_ESCRITURA.test(t))) continue;
    if (e.receptor) destinos.push(codigo.slice(e.receptor.args[0].inicio, e.receptor.fin));
    if (indices === 'receptor') {
      if (!e.receptor) oculto = true;
      continue;
    }
    for (const k of indices) {
      const t = args[k];
      if (t === undefined || !/['"`]/.test(t)) oculto = true;
      else destinos.push(t);
    }
  }
  return { destinos, oculto };
}

// ¿El código escribe, mueve o borra un archivo protegido? Se miran los destinos de sus escrituras; si alguno no
// se ve, cualquier mención de un archivo protegido cuenta.
function codigoProtegido(codigo, estilo, dir, ctx) {
  const { destinos, oculto } = destinosDeEscritura(codigo, estilo);
  if (oculto) return mencionaProtegido(codigo, dir, ctx);
  return primero(destinos, (d) => mencionaProtegido(d, dir, ctx));
}

// Revisa un comando de terminal. Devuelve la protección que tocaría, o null. `incierto`: la carpeta de la
// terminal puede no ser `cwd` (la terminal la conserva entre llamadas), hasta un cd a una ruta absoluta.
function revisarComando(comando, cwd, ctx, profundidad = 0, incierto = true) {
  let dir = cwd;
  let inc = incierto;
  if (DOTNET_ARCHIVO.test(comando) && API_ESCRITURA.test(comando)) {
    const p = codigoProtegido(comando, 'ps', dir, ctx);
    if (p) return p;
  }
  for (const seg of segmentos(comando)) {
    const p = revisarSegmento(seg, dir, ctx, profundidad, inc, (nuevo, absoluta) => { dir = nuevo; if (absoluta) inc = false; });
    if (p) return p;
  }
  return null;
}

const esRutaAbsoluta = (t) => path.isAbsolute(t) || /^[a-zA-Z]:/.test(t) || t === '~' || /^~[\\/]/.test(t) || /^file:\/\//i.test(t);

function revisarSegmento(seg, dir, ctx, profundidad, incierto, cambiarDir) {
  const textos = seg.map((w) => w.texto);
  let k = 0;
  while (k < textos.length) {
    const t = textos[k];
    if (ENVOLTORIOS.has(t.toLowerCase()) || /^[A-Za-z_]\w*=/.test(t) || ASIGNACION.test(t)) { k++; continue; }
    if (VARIABLE_PS.test(t) && ASIGNACION.test(textos[k + 1] ?? '')) { k += 2; continue; }
    break;
  }
  if (k >= textos.length) return null;
  const cmd = baseCmd(textos[k]);
  const args = seg.slice(k + 1);
  const abs = (t) => aAbsoluta(t, dir);
  const exacta = (t) => revisarRuta(abs(t), t, ctx, false, incierto);
  const conCarpeta = (t) => revisarRuta(abs(t), t, ctx, true, incierto);

  // Redirecciones: > archivo, >> archivo, 2>archivo, x>archivo (fuera de comillas).
  for (let i = 0; i < seg.length; i++) {
    const w = seg[i];
    if (w.citada || !w.texto.includes('>')) continue;
    const m = w.texto.match(/^.*?(?:\d|\*)?>>?\|?(.*)$/);
    const destino = m?.[1] ? m[1] : seg[i + 1]?.texto;
    if (!destino || destino.startsWith('&') || esVariable(destino)) continue;
    const p = exacta(destino);
    if (p) return p;
  }

  if (CAMBIO_DIR.has(cmd)) {
    const destino = posicionales(args)[0];
    if (destino && destino !== '-') cambiarDir(abs(destino) ?? dir, esRutaAbsoluta(destino));
    return null;
  }
  if (profundidad < 3 && SHELL_EXE.test(cmd)) {
    for (const w of args) {
      if (!w.citada) continue;
      const p = revisarComando(w.texto, dir, ctx, profundidad + 1, incierto);
      if (p) return p;
    }
    const j = args.findIndex((w) => FLAG_SHELL.test(w.texto));
    const resto = j >= 0 ? args.slice(j + 1) : [];
    if (resto.some((w) => !w.citada)) {
      const texto = resto.map((w) => (w.citada ? `"${w.texto}"` : w.texto)).join(' ');
      const p = revisarComando(texto, dir, ctx, profundidad + 1, incierto);
      if (p) return p;
    }
    return null;
  }
  if (cmd === 'iex' || cmd === 'invoke-expression') {
    for (const w of args) {
      const p = revisarComando(w.texto, dir, ctx, profundidad + 1, incierto);
      if (p) return p;
    }
    return null;
  }
  if (BORRAR.has(cmd)) return primero(posicionales(args), conCarpeta);
  if (MOVER.has(cmd)) {
    const pos = posicionales(args);
    return primero(pos, conCarpeta) ?? destinoConNombre(pos, abs, ctx);
  }
  if (COPIAR.has(cmd)) {
    const pos = posicionales(args);
    if (pos.length < 2) return null;
    return exacta(pos.at(-1)) ?? destinoConNombre(pos, abs, ctx);
  }
  if (ESCRIBIR.has(cmd)) {
    const pos = cmd === 'dd' ? textos.slice(k + 1).filter((t) => /^of=/i.test(t)).map((t) => t.slice(3)) : posicionales(args);
    return primero(pos, exacta);
  }
  if (EN_SITIO.has(cmd) && args.some((w) => /^-[A-Za-z]*i/.test(w.texto) || /^--in-place/.test(w.texto))) {
    return primero(posicionales(args), exacta);
  }
  if (cmd === 'git') return revisarGit(args, dir, ctx, incierto);
  const flagsCodigo = CODIGO.get(cmd);
  if (flagsCodigo) {
    for (let i = 0; i < args.length; i++) {
      if (!flagsCodigo.includes(args[i].texto)) continue;
      const codigo = args[i + 1]?.texto ?? '';
      if (API_ESCRITURA.test(codigo)) {
        const p = codigoProtegido(codigo, 'codigo', dir, ctx);
        if (p) return p;
      }
    }
  }
  return null;
}

// Una ruta de la terminal: primero tal cual (un archivo puede llamarse [id].test.ts), si tiene comodines como
// patrón y, si la carpeta de la terminal es incierta, como sufijo de las rutas protegidas.
function revisarRuta(abs, texto, ctx, ancestros, incierto = false) {
  if (!abs) return null;
  return proteccion(abs, ctx, { ancestros })
    ?? (tieneComodin(texto) ? proteccionGlob(abs, ctx, { ancestros }) : null)
    ?? (incierto ? proteccionSufijo(texto, ctx, ancestros) : null);
}

// La terminal conserva la carpeta entre llamadas: una ruta relativa puede ser un archivo protegido aunque desde
// payload.cwd no lo sea. Se compara como sufijo de las rutas protegidas, relativas a su raíz (con ancestros,
// también como carpeta que las contiene). Sin comodines: `rm *` en una carpeta cualquiera no cuenta.
function proteccionSufijo(texto, ctx, ancestros) {
  let rel = String(texto).trim().replace(/\\/g, '/');
  if (!rel || tieneComodin(rel) || esRutaAbsoluta(rel) || rel.startsWith('/') || /^[a-z][\w+.-]+:\/\//i.test(rel)) return null;
  rel = rel.replace(/^(?:\.{1,2}\/+)+/, '').replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  if (!rel || rel.split('/').some((s) => s === '.' || s === '..')) return null;
  const fin = `/${comparable(rel)}`;
  for (const r of ctx.raices) {
    const raiz = clave(r.dir).replace(/\/$/, '');
    const relativa = (k) => (k.startsWith(`${raiz}/`) ? k.slice(raiz.length) : null);
    for (const [k, e] of r.archivos) {
      const rk = relativa(k);
      if (!rk) continue;
      if (rk.endsWith(fin)) return { tipo: 'sufijo', texto, ...e };
      if (ancestros && rk.includes(`${fin}/`)) return { tipo: 'sufijo-contiene', texto, ...e };
    }
    for (const d of r.kit) {
      const rk = relativa(d);
      if (rk && (rk.endsWith(fin) || (ancestros && rk.includes(`${fin}/`)))) return { tipo: 'kit', ruta: rk.slice(1) };
      // Con la terminal en .ai/locks: `Remove-Item hu-7.sha256`.
      if (existe(path.join(d, rel))) return { tipo: 'kit', ruta: mostrarKit(path.join(d, rel)) };
    }
  }
  return null;
}

function primero(lista, fn) {
  for (const t of lista) {
    const p = fn(t);
    if (p) return p;
  }
  return null;
}

// mv a.test.mjs tests/ o cp x tests/: el destino es una carpeta y el archivo conserva su nombre.
function destinoConNombre(pos, abs, ctx) {
  if (pos.length < 2) return null;
  const destino = abs(pos.at(-1));
  if (!destino || !esDir(destino)) return null;
  for (const origen of pos.slice(0, -1)) {
    if (tieneComodin(origen)) continue;
    const p = proteccion(path.join(destino, path.basename(origen)), ctx);
    if (p) return p;
  }
  return null;
}

// git rm y git mv (también de una carpeta), git checkout y git restore de un archivo protegido.
function revisarGit(args, dir, ctx, incierto) {
  let i = 0;
  let base = dir;
  let inc = incierto;
  while (i < args.length) {
    const t = args[i].texto;
    if (t === '-C') {
      const destino = args[i + 1]?.texto ?? '.';
      base = aAbsoluta(destino, base) ?? base;
      if (esRutaAbsoluta(destino)) inc = false;
      i += 2;
      continue;
    }
    if (GIT_CON_VALOR.has(t)) { i += 2; continue; }
    if (t.startsWith('-')) { i++; continue; }
    break;
  }
  const sub = args[i]?.texto;
  if (!sub) return null;
  const resto = posicionales(args.slice(i + 1));
  const ancestros = sub === 'rm' || sub === 'mv';
  if (!ancestros && sub !== 'checkout' && sub !== 'restore') return null;
  return primero(resto, (t) => revisarRuta(aAbsoluta(t, base), t, ctx, ancestros, inc));
}

export function comandosTerminal(payload) {
  const nombre = String(payload?.toolName ?? payload?.tool_name ?? '');
  const args = parsear(payload?.toolArgs ?? payload?.tool_input);
  const esShell = SHELL_HERRAMIENTA.test(nombre);
  if (typeof args === 'string') return esShell ? [args] : [];
  if (!args || typeof args !== 'object') return [];
  const claves = esShell ? [...CLAVES_COMANDO, 'input'] : CLAVES_COMANDO;
  return claves.map((k) => args[k]).filter((v) => typeof v === 'string' && v.trim());
}

// ───────────────────────────── decisión ─────────────────────────────

// Devuelve la denegación, o null si la llamada no toca ningún archivo protegido.
export function decidirTestLock(payload, cwd = process.cwd()) {
  const herramienta = String(payload?.toolName ?? payload?.tool_name ?? '');
  const crudo = payload?.toolArgs ?? payload?.tool_input;
  const args = parsear(crudo);
  const ctx = nuevoContexto();
  for (const comando of comandosTerminal(payload)) {
    const p = revisarComando(comando, cwd, ctx);
    if (p) return denegarLock(motivo(p));
  }
  if (SHELL_HERRAMIENTA.test(herramienta)) return null;
  const clase = claseHerramienta(herramienta, args);
  if (!clase) return null;
  const rutas = typeof args === 'string' ? (ES_PARCHE.test(args.trimStart()) ? rutasDeParche(args) : []) : rutasDe(args, clase);
  for (const ruta of rutas) {
    const abs = aAbsoluta(ruta, cwd);
    if (!abs) continue;
    const p = proteccion(abs, ctx, { ancestros: clase === 'borrar' });
    if (p) return denegarLock(motivo(p));
  }
  return null;
}
