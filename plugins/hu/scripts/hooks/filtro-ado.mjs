// Filtro de ADO del kit HU (hook preToolUse, en todos los repos): el agente no escribe directo en Azure DevOps.
// Las tasks, los estados, los story points, los comentarios y los test cases se escriben con los comandos de
// ado.mjs (task-crear, actualizar, comentar, testcase-crear), que validan el texto con el filtro de publicación
// (lib/publicable.mjs: sin archivos locales ni contexto de la IA) y aceptan --dry-run. Así el único camino
// hacia ADO es ese. Lo que corre adentro de `node …/ado.mjs` (su REST) el hook no lo ve.
//
// Qué se niega:
// - Las herramientas MCP de ADO que escriben: el nombre trae ado, azure-devops, azuredevops, azdo, wit_ o
//   work_item y un verbo de escritura (create, update, add, link, delete, comment, run…). Se mira el primer
//   verbo del nombre: pipelines_get_run lee (get), wit_add_work_item_comment escribe (add).
// - En la terminal:
//   · az boards, az repos, az pipelines, az devops y az artifacts con un subcomando que escribe
//     (az boards work-item create|update|delete, az boards work-item relation add|remove, az repos pr create…);
//   · az devops invoke con --http-method POST, PATCH, PUT o DELETE, salvo una consulta WIQL (--resource wiql);
//   · Invoke-RestMethod, Invoke-WebRequest, curl, wget o az rest contra dev.azure.com o visualstudio.com con
//     un método de escritura (o datos con curl), salvo WIQL (_apis/wit/wiql).
// Las lecturas pasan.
//
// Límites conocidos: una URL armada en una variable de un comando anterior, un script propio que llama a la
// API o un alias no se ven. Es la red del caso normal; la barrera real son los permisos del token.

export const PIE_ADO = 'En el kit, ADO se escribe solo con los comandos de ado.mjs (task-crear, actualizar, comentar, testcase-crear), que validan el texto con el filtro de publicación y aceptan --dry-run.';
export const denegarAdo = (motivo) => ({ permissionDecision: 'deny', permissionDecisionReason: `[Kit HU] Escritura directa en ADO: ${motivo}. ${PIE_ADO}` });

// ───────────────────────────── herramientas MCP ─────────────────────────────

export const MARCA_ADO = /(?:^|[^a-z0-9])(?:ado|azdo)(?=[^a-z0-9]|$)|azure[-_]?devops|(?:^|[^a-z0-9])wit_|work[_-]?items?(?![a-z0-9])/i;
export const VERBOS_ESCRITURA = new Set(['create', 'update', 'add', 'link', 'unlink', 'delete', 'remove', 'close', 'set',
  'assign', 'comment', 'post', 'move', 'run', 'queue', 'approve', 'reject', 'merge', 'complete', 'abandon', 'upload',
  'publish', 'reply', 'vote', 'edit', 'write', 'patch', 'put', 'upsert', 'save', 'import', 'reactivate']);
const VERBOS_LECTURA = new Set(['get', 'list', 'search', 'read', 'query', 'show', 'find', 'fetch', 'download', 'export', 'view', 'describe']);
const METODOS_ESCRITURA = new Set(['POST', 'PUT', 'PATCH', 'DELETE', 'MERGE']);
const CLAVES_METODO = new Set(['method', 'httpmethod', 'http_method']);

// Palabras del nombre de una herramienta: separa por símbolos y por camelCase.
const tokens = (nombre) => nombre.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// ¿El nombre de la herramienta escribe? Decide el primer verbo conocido (de lectura o de escritura).
export function nombreEscribe(nombre) {
  for (const t of tokens(nombre)) {
    if (VERBOS_LECTURA.has(t)) return false;
    if (VERBOS_ESCRITURA.has(t)) return true;
  }
  return false;
}

function parsear(args) {
  if (typeof args !== 'string') return args;
  try { return JSON.parse(args); } catch { return args; }
}

// Método HTTP de escritura en los argumentos de una herramienta de ADO (un invoke genérico), salvo WIQL.
function metodoEnArgs(args) {
  if (!args || typeof args !== 'object') return null;
  let metodo = null;
  let wiql = false;
  const visitar = (v, clave) => {
    if (Array.isArray(v)) { for (const x of v) visitar(x, clave); return; }
    if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) visitar(x, k); return; }
    if (typeof v !== 'string') return;
    if (/wiql/i.test(v)) wiql = true;
    if (clave && CLAVES_METODO.has(clave.toLowerCase()) && METODOS_ESCRITURA.has(v.trim().toUpperCase())) metodo ??= v.trim().toUpperCase();
  };
  visitar(args, null);
  return wiql ? null : metodo;
}

// ───────────────────────────── terminal ─────────────────────────────

const CLAVES_COMANDO = ['command', 'cmd', 'commandLine', 'script'];
const SHELL_HERRAMIENTA = /terminal|shell|bash|powershell|pwsh|cmd|exec|run/i;
const GRUPOS_AZ = new Set(['boards', 'repos', 'pipelines', 'devops', 'artifacts']);
const VERBOS_AZ = new Set([...VERBOS_ESCRITURA, 'reset', 'rename', 'restore', 'install', 'uninstall', 'enable', 'disable',
  'lock', 'unlock']);
// Lo que puede ir antes de `az` en un segmento: envoltorios, shells, opciones y asignaciones.
const ANTES_DE_AZ = new Set(['env', 'sudo', 'command', 'nohup', 'time', 'exec', 'call', 'start', 'start-process', 'saps',
  'invoke-expression', 'iex', 'cmd', 'bash', 'sh', 'zsh', 'pwsh', 'powershell', '.', '=']);
const HOST_ADO = /dev\.azure\.com|\.visualstudio\.com/i;
const URL_ADO = /(?:https?:\/\/)?[\w.-]*(?:dev\.azure\.com|visualstudio\.com)[^\s"'`]*/gi;
const URL_WIQL = /\/_apis\/wit\/wiql(?:[/?#]|$)/i;
const CLIENTE_HTTP = /(?<![\w-])(?:invoke-restmethod|invoke-webrequest|irm|iwr|curl(?:\.exe)?|wget(?:\.exe)?|xh)(?![\w-])|(?<![\w-])az\s+rest(?![\w-])|\bfetch\s*\(|\b(?:requests|httpx|axios|urllib)\b|webclient|httpclient/i;
const CLIENTE_HTTP_CORTO = /(?<![\w-])(?:curl(?:\.exe)?|wget(?:\.exe)?)(?![\w-])/i;

export function comandosTerminal(payload) {
  const nombre = String(payload?.toolName ?? payload?.tool_name ?? '');
  const args = parsear(payload?.toolArgs ?? payload?.tool_input);
  const esShell = SHELL_HERRAMIENTA.test(nombre);
  if (typeof args === 'string') return esShell ? [args] : [];
  if (!args || typeof args !== 'object') return [];
  const claves = esShell ? [...CLAVES_COMANDO, 'input'] : CLAVES_COMANDO;
  return claves.map((k) => args[k]).filter((v) => typeof v === 'string' && v.trim());
}

// Segmentos (por ; | & paréntesis y saltos de línea) con sus palabras sin comillas. Alcanza para reconocer
// `az <grupo> <subcomando>`: los subcomandos de az nunca van entre comillas.
function segmentos(comando) {
  return comando.split(/[;|&\n\r(){}]+/).map((s) => s.trim().split(/\s+/).map((w) => w.replace(/^['"]+|['"]+$/g, '')).filter(Boolean)).filter((p) => p.length);
}

const base = (t) => t.split(/[\\/]/).pop().toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');

function indiceAz(palabras) {
  for (let k = 0; k < palabras.length; k++) {
    const t = palabras[k];
    if (base(t) === 'az') return k;
    if (ANTES_DE_AZ.has(base(t)) || /^[-/]/.test(t) || /^[A-Za-z_]\w*=/.test(t) || /^\$[\w:]+$/.test(t)) continue;
    return -1;
  }
  return -1;
}

// Valor de una opción de az: --opcion valor o --opcion=valor.
function opcion(palabras, nombre) {
  for (let i = 0; i < palabras.length; i++) {
    const p = palabras[i].toLowerCase();
    if (p === nombre) return palabras[i + 1] ?? '';
    if (p.startsWith(`${nombre}=`)) return palabras[i].slice(nombre.length + 1);
  }
  return null;
}

// Clasifica el valor de un método HTTP: el método si escribe, 'un método en una variable' si no se ve, o null.
function clasificarMetodo(v) {
  const valor = String(v ?? '').replace(/^['"]+|['"]+$/g, '');
  if (METODOS_ESCRITURA.has(valor.toUpperCase())) return valor.toUpperCase();
  if (valor.startsWith('$')) return 'un método en una variable';
  return null;
}

function revisarAz(palabras) {
  const k = indiceAz(palabras);
  if (k < 0) return null;
  const resto = palabras.slice(k + 1);
  const sub = [];
  for (const w of resto) {
    if (w.startsWith('-')) break;
    sub.push(w.toLowerCase());
  }
  if (!GRUPOS_AZ.has(sub[0])) return null;
  if (sub[0] === 'devops' && sub[1] === 'invoke') {
    const metodo = clasificarMetodo(opcion(resto, '--http-method'));
    if (!metodo) return null;
    if ((opcion(resto, '--resource') ?? '').replace(/^['"]+|['"]+$/g, '').toLowerCase() === 'wiql') return null;
    return `\`az devops invoke --http-method ${metodo}\` escribe en ADO`;
  }
  const verbos = sub.slice(1).flatMap((s) => s.split('-'));
  if (verbos.some((v) => VERBOS_AZ.has(v))) return `\`az ${sub.join(' ')}\` escribe en ADO`;
  return null;
}

// Método de escritura de una llamada HTTP (Invoke-RestMethod, curl, wget, az rest o código), o null.
function metodoHttp(comando) {
  // Opciones largas: inequívocas en todo el comando.
  for (const m of comando.matchAll(/(?<![\w-])(?:-method|--request|--method|--http-method)(?:\s*[:=]\s*|\s+)['"]?([$\w]+)/gi)) {
    const metodo = clasificarMetodo(m[1]);
    if (metodo) return metodo;
  }
  // En código (node -e, python -c, PowerShell con .NET).
  for (const m of comando.matchAll(/\bmethod\s*[:=]\s*['"](\w+)['"]/gi)) {
    const metodo = clasificarMetodo(m[1]);
    if (metodo) return metodo;
  }
  const llamada = comando.match(/\.(post|put|patch|delete)(?:async)?\s*\(/i) ?? comando.match(/\.Upload(?:String|Data|File|Values)(?:Async)?\s*\(/i);
  if (llamada) return llamada[1] ? llamada[1].toUpperCase() : 'POST';
  // Opciones cortas de curl y wget: solo en el segmento del propio curl (git branch -d no es un curl -d).
  for (const seg of comando.split(/[;|&\n\r]+/)) {
    if (!CLIENTE_HTTP_CORTO.test(seg)) continue;
    for (const m of seg.matchAll(/(?<![\w-])-X\s*['"]?([$\w]+)/g)) {
      const metodo = clasificarMetodo(m[1]);
      if (metodo) return metodo;
    }
    const datos = /(?<![\w-])(?:-d|-F|-T)(?=\s|['"@{[]|$)|(?<![\w-])--(?:data(?:-raw|-binary|-urlencode|-ascii)?|json|form(?:-string)?|upload-file|post-data|post-file|body-data|body-file)(?=[\s=]|$)/;
    if (datos.test(seg) && !/(?<![\w-])(?:-G|--get)(?![\w-])/.test(seg)) return 'POST (envía datos)';
  }
  return null;
}

function revisarHttp(comando) {
  if (!HOST_ADO.test(comando) || !CLIENTE_HTTP.test(comando)) return null;
  const urls = [...comando.matchAll(URL_ADO)].map((m) => m[0]);
  if (urls.length && urls.every((u) => URL_WIQL.test(u))) return null;
  const metodo = metodoHttp(comando);
  return metodo ? `una llamada ${metodo} a la API de ADO` : null;
}

// Motivo por el que se niega un comando de terminal que escribe en ADO, o null.
export function revisarTerminalAdo(comando) {
  if (!/(?<![\w-])az(?:\.cmd|\.exe)?(?![\w-])|dev\.azure\.com|visualstudio\.com/i.test(comando)) return null;
  const normal = comando.replace(/[\\`]\r?\n/g, ' ');
  for (const palabras of segmentos(normal)) {
    const m = revisarAz(palabras);
    if (m) return m;
  }
  return revisarHttp(normal);
}

// ───────────────────────────── decisión ─────────────────────────────

// Devuelve la denegación, o null si la llamada solo lee ADO (o no es de ADO).
export function decidirAdo(payload) {
  const herramienta = String(payload?.toolName ?? payload?.tool_name ?? '');
  const args = parsear(payload?.toolArgs ?? payload?.tool_input);
  if (MARCA_ADO.test(herramienta)) {
    if (nombreEscribe(herramienta)) return denegarAdo(`\`${herramienta}\` escribe en ADO`);
    const metodo = metodoEnArgs(args);
    if (metodo) return denegarAdo(`\`${herramienta}\` hace una llamada ${metodo}`);
  }
  for (const comando of comandosTerminal(payload)) {
    const m = revisarTerminalAdo(comando);
    if (m) return denegarAdo(m);
  }
  return null;
}
