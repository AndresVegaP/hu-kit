#!/usr/bin/env node
// Entorno del dev para el kit HU (/hu:entorno): qué herramientas hay, en qué versión y con qué sesión, y qué
// le falta a la configuración de ADO. Solo lee: no instala, no inicia sesión y no cambia nada.
//
//   node <plugin>/scripts/entorno.mjs [--config <archivo>]
//
// Revisa, en este orden: node (>= 26), git, gh (y si tiene sesión), az (y si tiene sesión), bru (Bruno CLI),
// sql (SQLcl >= 25.2), oasdiff, dotnet (>= 10) y pwsh (PowerShell >= 7). Cada herramienta sale como
// {nombre, presente, version, necesariaPara, ok, minimo, ruta, instalar, sesion?}. `ok` es presente y con la
// versión mínima; la sesión va aparte. No ejecuta nada interactivo: stdin cerrado y un timeout por comando.
//
// ado: {configurado, faltan, organizacion, proyecto, autenticacion, config}. Usa config/equipo.json (o
// --config, o HU_EQUIPO_CONFIG), HU_ADO_ORG y HU_ADO_PROJECT, y la autenticación: un PAT en HU_ADO_PAT o
// AZURE_DEVOPS_EXT_PAT (solo se mira si existe; su valor nunca se lee para mostrarlo) o la sesión de az.
//
// Este módulo también es la base común de pr.mjs y bruno.mjs. Exporta:
// - ErrorKit, emitir, redactar, parseArgs y esPrincipal: errores con causa, salida JSON y argumentos;
// - leerEquipo y dato: config/equipo.json con valores por defecto para las claves ausentes;
// - buscarEjecutable, invocacion, ejecutar y ejecutarAsync: corren una herramienta sin shell. En Windows un
//   .cmd o .bat solo corre con cmd.exe: cada argumento se escapa para cmd y para el %* del .cmd, y se niega
//   un argumento con saltos de línea (cmd.exe corta el comando ahí).
//
// Salida: JSON en stdout. Exit 0 si pudo responder, aunque falten herramientas (lo dice `ok`) · 1 uso ·
// 2 configuración (equipo.json ilegible o inexistente cuando se pidió uno).

import { readFileSync, realpathSync, statSync, lstatSync, accessSync, constants } from 'node:fs';
import { delimiter, dirname, join, normalize, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const CONFIG_POR_DEFECTO = resolve(SCRIPT_DIR, '../config/equipo.json');
const WIN = process.platform === 'win32';
const TIMEOUT_MS = 30_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const MAX_DETALLE = 300;

// ───────────────────────────── errores y salida ─────────────────────────────

const SALIDA_POR_CAUSA = {
  uso: 1, 'no-existe': 1,
  configuracion: 2, autenticacion: 2, entorno: 2, permiso: 2, red: 2, servicio: 2, interno: 2,
  publicable: 3,
};

// Error con causa: decide el código de salida y lo que la skill le explica al dev.
export class ErrorKit extends Error {
  constructor(causa, mensaje, extra = {}) {
    super(mensaje);
    this.causa = causa;
    this.extra = extra;
  }

  get codigo() { return SALIDA_POR_CAUSA[this.causa] ?? 2; }
}

// Tokens de GitHub, de ADO y cabeceras con credenciales: nunca salen, ni en un mensaje de error.
export function redactar(texto) {
  return String(texto ?? '')
    .replace(/gh[pousr]_[A-Za-z0-9]{8,}/g, '[REDACTADO]')
    .replace(/github_pat_[A-Za-z0-9_]{8,}/g, '[REDACTADO]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTADO]')
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._~-]{16,}/gi, '$1 [REDACTADO]')
    .replace(/(https?:\/\/)[^\s/@"']+@/gi, '$1[REDACTADO]@')
    .replace(/(?<![A-Za-z0-9])[a-z2-7]{52}(?![A-Za-z0-9])/g, '[REDACTADO]');
}

export const recortar = (s, n = MAX_DETALLE) => {
  const t = redactar(String(s ?? '')).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

// Primera línea útil de una salida (la de error de una herramienta), redactada y recortada.
export function primeraLinea(...salidas) {
  for (const s of salidas) {
    const l = String(s ?? '').split(/\r?\n/).map((x) => x.trim()).find(Boolean);
    if (l) return recortar(l);
  }
  return '';
}

// Toda salida de los scripts pasa por aquí: un único JSON compacto por stdout.
export function emitir(obj, codigo = 0) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exitCode = codigo;
  return obj;
}

export function emitirError(e) {
  if (e instanceof ErrorKit) return emitir({ error: redactar(e.message), causa: e.causa, ...e.extra }, e.codigo);
  return emitir({ error: `Error inesperado: ${redactar(e?.message ?? e)}`, causa: 'interno' }, 2);
}

// --clave valor, --clave=valor y banderas sin valor (las de `booleanos`). El resto, posicionales.
export function parseArgs(argv, booleanos = new Set()) {
  const posicionales = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--') && a.length > 2) {
      const igual = a.indexOf('=');
      const clave = igual > 0 ? a.slice(2, igual) : a.slice(2);
      if (igual > 0) { flags[clave] = a.slice(igual + 1); continue; }
      const siguiente = argv[i + 1];
      if (booleanos.has(clave) || siguiente === undefined || siguiente.startsWith('--')) flags[clave] = true;
      else { flags[clave] = siguiente; i++; }
    } else posicionales.push(a);
  }
  return { posicionales, flags };
}

// Se ejecuta solo como script; al importarlo (tests, otros scripts) no corre nada.
export function esPrincipal(urlModulo) {
  try {
    const a = realpathSync(process.argv[1] ?? '');
    const b = realpathSync(fileURLToPath(urlModulo));
    return WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

// ───────────────────────────── configuración del equipo ─────────────────────────────

const variable = (nombre) => (process.env[nombre] ?? '').trim() || null;
export const textoONull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

// config/equipo.json. --config o HU_EQUIPO_CONFIG mandan; si apuntan a un archivo que no existe es un error.
// Sin ellos, el del plugin; si no está, la configuración vacía y cada lector usa sus valores por defecto.
export function leerEquipo(flags = {}) {
  const explicita = typeof flags.config === 'string' ? resolve(flags.config)
    : variable('HU_EQUIPO_CONFIG') ? resolve(variable('HU_EQUIPO_CONFIG')) : null;
  const ruta = explicita ?? CONFIG_POR_DEFECTO;
  let texto;
  try { texto = readFileSync(ruta, 'utf8'); } catch {
    if (explicita) throw new ErrorKit('configuracion', `No existe la configuración del equipo (${ruta}).`, { config: ruta });
    return { ruta: null, datos: {} };
  }
  if (texto.charCodeAt(0) === 0xfeff) texto = texto.slice(1); // BOM que agrega el Bloc de notas
  let datos;
  try { datos = JSON.parse(texto); } catch (e) {
    throw new ErrorKit('configuracion', `La configuración del equipo (${ruta}) no es JSON válido: ${e.message}`, { config: ruta });
  }
  if (!datos || typeof datos !== 'object' || Array.isArray(datos)) {
    throw new ErrorKit('configuracion', `La configuración del equipo (${ruta}) debe ser un objeto JSON.`, { config: ruta });
  }
  return { ruta, datos };
}

// Valor de una clave con puntos ("pr.base") si existe y es del mismo tipo que el valor por defecto.
export function dato(datos, ruta, porDefecto) {
  let v = datos;
  for (const parte of ruta.split('.')) {
    if (!v || typeof v !== 'object') return porDefecto;
    v = v[parte];
  }
  if (v === undefined || v === null) return porDefecto;
  if (porDefecto === null || porDefecto === undefined) return v;
  if (Array.isArray(porDefecto)) return Array.isArray(v) ? v : porDefecto;
  if (typeof v !== typeof porDefecto) return porDefecto;
  if (typeof v === 'string' && !v.trim()) return porDefecto;
  return typeof v === 'string' ? v.trim() : v;
}

// ───────────────────────────── ejecutables ─────────────────────────────

function esArchivoEjecutable(p) {
  try {
    if (!statSync(p).isFile()) return false;
    if (!WIN) accessSync(p, constants.X_OK);
    return true;
  } catch (e) {
    // En Windows, los alias de ejecución de aplicaciones (por ejemplo WindowsApps\pwsh.exe, de PowerShell 7
    // instalado como MSIX o desde la Microsoft Store) son puntos de reanálisis que stat no sigue (EACCES),
    // aunque se pueden ejecutar. Se reconocen con lstat y access.
    if (WIN && ['EACCES', 'EPERM', 'UNKNOWN'].includes(e?.code)) {
      try {
        const l = lstatSync(p);
        if (l.isSymbolicLink() || l.isFile()) { accessSync(p); return true; }
      } catch { /* no está */ }
    }
    return false;
  }
}

// Extensiones que se prueban en Windows: las de PATHEXT que se pueden lanzar (.com, .exe, .bat, .cmd).
function extensiones(nombre, env) {
  if (!WIN) return [''];
  const pathext = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.trim().toLowerCase())
    .filter((e) => ['.com', '.exe', '.bat', '.cmd'].includes(e));
  if (pathext.some((e) => nombre.toLowerCase().endsWith(e))) return [''];
  return pathext.length ? pathext : ['.com', '.exe', '.bat', '.cmd'];
}

const rutaPath = (env) => String(env.PATH ?? env.Path ?? env.path ?? '');

// Ruta absoluta del ejecutable, buscado en el PATH (y PATHEXT en Windows), o null. Una ruta se usa tal cual.
export function buscarEjecutable(nombre, env = process.env) {
  if (!nombre) return null;
  if (/[\\/]/.test(nombre)) {
    for (const ext of extensiones(nombre, env)) if (esArchivoEjecutable(resolve(nombre + ext))) return resolve(nombre + ext);
    return null;
  }
  const exts = extensiones(nombre, env);
  for (const dir of rutaPath(env).split(delimiter).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    for (const ext of exts) {
      const p = join(dir, nombre + ext);
      if (esArchivoEjecutable(p)) return p;
    }
  }
  return null;
}

// Metacaracteres de cmd.exe: fuera de comillas se escapan con ^.
const META_CMD = /([()\][%!^"`<>&|;, *?])/g;

export const escaparComandoCmd = (ruta) => normalize(ruta).replace(META_CMD, '^$1');

// Un argumento para un .cmd o .bat: primero las reglas de comillas de CommandLineToArgvW (las barras antes de
// una comilla se duplican y la comilla se escapa), después ^ ante cada metacaracter, dos veces: una para el
// cmd /c que lanza el .cmd y otra para el %* con que el .cmd se lo pasa a su programa. Ninguna comilla
// queda sin escapar, así que cmd nunca entra en modo comillas y & | < > % ! no se interpretan.
export function escaparArgumentoCmd(arg) {
  let a = String(arg);
  a = a.replace(/(\\*)"/g, '$1$1\\"');
  a = a.replace(/(\\*)$/, '$1$1');
  a = `"${a}"`;
  return a.replace(META_CMD, '^$1').replace(META_CMD, '^$1');
}

// Cómo lanzar `exe` con `args` sin shell. En Windows un .cmd o .bat pasa por cmd.exe con todo escapado.
export function invocacion(exe, args) {
  if (WIN && /\.(?:cmd|bat)$/i.test(exe)) {
    for (const a of args) {
      if (/[\r\n\0]/.test(String(a))) throw new ErrorKit('interno', `Un argumento para ${exe} tiene un salto de línea y cmd.exe lo cortaría: el texto va en un archivo.`);
    }
    const linea = [escaparComandoCmd(exe), ...args.map(escaparArgumentoCmd)].join(' ');
    const cmd = process.env.ComSpec || join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    return { archivo: cmd, args: ['/d', '/v:off', '/s', '/c', `"${linea}"`], verbatim: true };
  }
  return { archivo: exe, args: args.map(String), verbatim: false };
}

function resultado(base, r) {
  const codigoError = r.error?.code ?? null;
  return {
    ...base,
    codigo: typeof r.status === 'number' ? r.status : null,
    stdout: String(r.stdout ?? ''),
    stderr: String(r.stderr ?? ''),
    timeout: codigoError === 'ETIMEDOUT',
    error: codigoError && codigoError !== 'ETIMEDOUT' ? `${codigoError}: ${r.error.message}` : null,
  };
}

// Corre una herramienta del PATH y espera. Devuelve {encontrado, ruta, codigo, stdout, stderr, timeout, error}.
// Nunca lanza por un código de salida distinto de 0: eso lo decide quien llama.
export function ejecutar(nombre, args = [], { cwd, env = process.env, timeoutMs = TIMEOUT_MS } = {}) {
  const exe = buscarEjecutable(nombre, env);
  if (!exe) return { encontrado: false, ruta: null, codigo: null, stdout: '', stderr: '', timeout: false, error: null };
  const inv = invocacion(exe, args);
  const r = spawnSync(inv.archivo, inv.args, {
    cwd, env, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: MAX_BUFFER,
    windowsVerbatimArguments: inv.verbatim, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return resultado({ encontrado: true, ruta: exe }, r);
}

function matarArbol(hijo) {
  if (!hijo.pid) return;
  if (WIN) {
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    const r = spawnSync(taskkill, ['/pid', String(hijo.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    if (r.error) hijo.kill();
  } else {
    hijo.kill('SIGKILL');
  }
}

// Igual que ejecutar, pero sin bloquear: entorno.mjs revisa todas las herramientas en paralelo.
export function ejecutarAsync(nombre, args = [], { cwd, env = process.env, timeoutMs = TIMEOUT_MS } = {}) {
  const exe = buscarEjecutable(nombre, env);
  if (!exe) return Promise.resolve({ encontrado: false, ruta: null, codigo: null, stdout: '', stderr: '', timeout: false, error: null });
  let inv;
  try { inv = invocacion(exe, args); } catch (e) { return Promise.reject(e); }
  return new Promise((ok) => {
    let stdout = '';
    let stderr = '';
    let vencido = false;
    let terminado = false;
    const hijo = spawn(inv.archivo, inv.args, {
      cwd, env, windowsHide: true, windowsVerbatimArguments: inv.verbatim, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const fin = (status, error) => {
      if (terminado) return;
      terminado = true;
      clearTimeout(reloj);
      ok(resultado({ encontrado: true, ruta: exe }, { status, stdout, stderr, error: vencido ? { code: 'ETIMEDOUT', message: 'timeout' } : error }));
    };
    const reloj = setTimeout(() => { vencido = true; matarArbol(hijo); fin(null, null); }, timeoutMs);
    hijo.stdout.setEncoding('utf8').on('data', (d) => { if (stdout.length < MAX_BUFFER) stdout += d; });
    hijo.stderr.setEncoding('utf8').on('data', (d) => { if (stderr.length < MAX_BUFFER) stderr += d; });
    hijo.on('error', (e) => fin(null, e));
    hijo.on('close', (code) => fin(code, null));
  });
}

// ───────────────────────────── versiones ─────────────────────────────

export function extraerVersion(texto) {
  return String(texto ?? '').match(/(\d+(?:\.\d+)+)/)?.[1] ?? String(texto ?? '').match(/\bv?(\d+)\b/)?.[1] ?? null;
}

// <0, 0 o >0 como a frente a b, por partes numéricas ("25.2.0.0" frente a "25.2" da 0).
export function compararVersiones(a, b) {
  const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

// ───────────────────────────── revisión ─────────────────────────────

const instalar = (windows, otro) => (WIN ? windows : otro);

// El orden es el de la salida. `sesion`: comando que sale con 0 si hay sesión (no imprime datos de la cuenta).
const HERRAMIENTAS = [
  {
    nombre: 'git', args: ['--version'], obligatoria: true,
    necesariaPara: 'ramas, commits, el gate y el push',
    instalar: instalar('winget install --id Git.Git -e', 'https://git-scm.com/downloads'),
  },
  {
    nombre: 'gh', args: ['--version'], sesion: ['auth', 'status'],
    necesariaPara: 'el PR, sus hilos y su pipeline: /hu:entregar y /hu:pr (pr.mjs)',
    instalar: instalar('winget install --id GitHub.cli -e y después gh auth login', 'https://cli.github.com y después gh auth login'),
  },
  {
    nombre: 'az', args: ['version', '--output', 'json'], sesion: ['account', 'show', '--output', 'none'],
    version: (out) => { try { return JSON.parse(out)['azure-cli'] ?? null; } catch { return null; } },
    necesariaPara: 'leer y escribir en ADO con az login en vez de un PAT (ado.mjs)',
    instalar: instalar('winget install --id Microsoft.AzureCLI -e y después az login', 'https://learn.microsoft.com/cli/azure/install-azure-cli y después az login'),
  },
  {
    nombre: 'bru', args: ['--version'],
    necesariaPara: 'las colecciones de Bruno en local y contra QA: /hu:dev y /hu:qa (bruno.mjs)',
    instalar: 'npm install -g @usebruno/cli',
  },
  {
    nombre: 'sql', args: ['-V'], minimo: '25.2', reconoce: /sqlcl/i,
    necesariaPara: 'consultas de solo lectura a Oracle con SQLcl (plugin hu-oracle)',
    instalar: 'descarga SQLcl 25.2 o superior desde oracle.com/database/sqldeveloper/technologies/sqlcl y agrega su carpeta bin al PATH',
  },
  {
    nombre: 'oasdiff', args: ['--version'],
    necesariaPara: 'el paso contrato del gate con specs YAML (con specs JSON basta el comparador propio)',
    instalar: 'descarga el binario de github.com/oasdiff/oasdiff/releases y agrégalo al PATH',
  },
  {
    nombre: 'dotnet', args: ['--version'], minimo: '10',
    necesariaPara: 'build y tests de los repos .NET 10',
    instalar: instalar('winget install --id Microsoft.DotNet.SDK.10 -e', 'https://dotnet.microsoft.com/download'),
  },
  {
    nombre: 'pwsh', args: ['--version'], minimo: '7',
    necesariaPara: 'la Copilot CLI en Windows',
    instalar: instalar('winget install --id Microsoft.PowerShell -e', 'https://aka.ms/powershell'),
  },
];

const VARIABLES_PAT = ['HU_ADO_PAT', 'AZURE_DEVOPS_EXT_PAT'];

// Versión mínima de Node del kit (la misma que engines en package.json y que el CI).
export const NODE_MINIMO = '26';

function revisarNode() {
  const version = process.versions.node;
  const ok = compararVersiones(version, NODE_MINIMO) >= 0;
  return {
    nombre: 'node', presente: true, version, necesariaPara: 'todos los scripts del kit', ok, minimo: NODE_MINIMO,
    ruta: process.execPath, instalar: instalar('winget install --id OpenJS.NodeJS.LTS -e', 'https://nodejs.org'),
  };
}

async function revisarHerramienta(h, opciones) {
  const base = { nombre: h.nombre, presente: false, version: null, necesariaPara: h.necesariaPara, ok: false, minimo: h.minimo ?? null, ruta: null, instalar: h.instalar };
  const r = await ejecutarAsync(h.nombre, h.args, opciones);
  if (!r.encontrado) return { ...base, ...(h.sesion ? { sesion: null } : {}) };
  const salida = `${r.stdout}\n${r.stderr}`;
  const version = h.version ? h.version(r.stdout) : extraerVersion(salida);
  const item = { ...base, presente: true, ruta: r.ruta, version };
  if (r.timeout) item.detalle = `${h.nombre} ${h.args.join(' ')} no respondió a tiempo`;
  else if (r.error) item.detalle = `no se pudo ejecutar: ${recortar(r.error)}`;
  else if (r.codigo !== 0 && !version) item.detalle = primeraLinea(r.stderr, r.stdout) || `salió con código ${r.codigo}`;
  if (h.reconoce && !h.reconoce.test(salida)) item.reconocida = false;
  item.ok = Boolean(version) && !r.timeout && !r.error && item.reconocida !== false
    && (!h.minimo || compararVersiones(version, h.minimo) >= 0);
  if (h.sesion) {
    if (r.timeout || r.error) item.sesion = null;
    else {
      const s = await ejecutarAsync(h.nombre, h.sesion, opciones);
      item.sesion = s.timeout || s.error ? null : s.codigo === 0;
    }
  }
  return item;
}

function revisarAdo(flags, az) {
  const { ruta, datos } = leerEquipo(flags);
  const organizacion = variable('HU_ADO_ORG') ?? textoONull(dato(datos, 'ado.organization', null));
  const proyecto = variable('HU_ADO_PROJECT') ?? textoONull(dato(datos, 'ado.project', null));
  const conPat = VARIABLES_PAT.find((n) => variable(n));
  const autenticacion = conPat ? 'pat' : az?.sesion === true ? 'az' : null;
  const faltan = [];
  if (!organizacion) faltan.push('ado.organization (en config/equipo.json o HU_ADO_ORG)');
  if (!proyecto) faltan.push('ado.project (en config/equipo.json o HU_ADO_PROJECT)');
  if (!autenticacion) faltan.push('autenticación: az login, o un PAT en HU_ADO_PAT');
  return {
    ado: {
      configurado: faltan.length === 0,
      faltan,
      organizacion,
      proyecto,
      autenticacion,
      ...(conPat ? { variable: conPat } : {}),
      config: ruta,
    },
    datos,
  };
}

function avisosDe(herramientas, ado, datos) {
  const avisos = [];
  const por = Object.fromEntries(herramientas.map((h) => [h.nombre, h]));
  const falta = (h) => `${h.nombre} no está en el PATH: hace falta para ${h.necesariaPara}. Instálalo con: ${h.instalar}.`;
  if (!por.node.ok) avisos.push(`Node ${por.node.version}: el kit necesita Node ${NODE_MINIMO} o superior (${por.node.instalar}).`);
  for (const h of herramientas.filter((x) => x.nombre !== 'node')) {
    if (!h.presente) { avisos.push(falta(h)); continue; }
    if (h.detalle) avisos.push(`${h.nombre}: ${h.detalle}.`);
    if (h.reconocida === false) avisos.push(`El ${h.nombre} del PATH (${h.ruta}) no parece ser el esperado: ${h.necesariaPara}.`);
    else if (h.version && h.minimo && compararVersiones(h.version, h.minimo) < 0) {
      avisos.push(`${h.nombre} ${h.version} es anterior a la mínima (${h.minimo}): ${h.instalar}.`);
    }
  }
  if (por.gh.presente && por.gh.sesion === false) avisos.push('gh no tiene sesión: corre gh auth login (sin sesión no hay PR).');
  if (por.az.presente && por.az.sesion === false && ado.autenticacion !== 'pat') avisos.push('az no tiene sesión: corre az login, o define un PAT en HU_ADO_PAT.');
  if (!ado.configurado) avisos.push(`A la configuración de ADO le falta: ${ado.faltan.join('; ')}.`);
  if (dato(datos, 'ado.testPlan.planId', null) === null || dato(datos, 'ado.testPlan.suiteId', null) === null) {
    avisos.push('ado.testPlan (planId y suiteId) está vacío: /hu:qa crea los test cases, pero sin plan ni suite no los agrega a una suite.');
  }
  if (!dato(datos, 'calidad.qaUrlBase', '')) avisos.push('calidad.qaUrlBase está vacío: el test case de Bruno toma la URL de environments/qa.bru o de --url-base.');
  for (const clave of ['sonarUrl', 'veracodeUrl']) {
    if (!dato(datos, `calidad.${clave}`, '')) avisos.push(`calidad.${clave} está vacío: el cierre de la HU no podrá enlazar ${clave === 'sonarUrl' ? 'SonarQube' : 'Veracode'}.`);
  }
  return avisos;
}

export async function revisarEntorno(flags = {}, opciones = {}) {
  const node = revisarNode();
  const resto = await Promise.all(HERRAMIENTAS.map((h) => revisarHerramienta(h, { timeoutMs: 20_000, ...opciones })));
  const herramientas = [node, ...resto];
  const { ado, datos } = revisarAdo(flags, resto.find((h) => h.nombre === 'az'));
  const obligatorias = herramientas.filter((h) => h.nombre === 'node' || HERRAMIENTAS.find((x) => x.nombre === h.nombre)?.obligatoria);
  return {
    ok: obligatorias.every((h) => h.ok),
    plataforma: `${process.platform}-${process.arch}`,
    herramientas,
    ado,
    avisos: avisosDe(herramientas, ado, datos),
  };
}

// ───────────────────────────── main ─────────────────────────────

const USO = 'Uso: node entorno.mjs [--config <archivo>]';

export async function main(argv) {
  const { posicionales, flags } = parseArgs(argv);
  try {
    const desconocidas = Object.keys(flags).filter((k) => k !== 'config');
    if (posicionales.length || desconocidas.length || flags.config === true) {
      throw new ErrorKit('uso', `Argumento desconocido o incompleto: ${[...posicionales, ...desconocidas.map((k) => `--${k}`)].join(' ') || '--config'}. ${USO}`);
    }
    return emitir(await revisarEntorno(flags));
  } catch (e) {
    return emitirError(e);
  }
}

if (esPrincipal(import.meta.url)) await main(process.argv.slice(2));
