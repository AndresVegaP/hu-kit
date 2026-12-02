// Filtro de GitHub del kit HU (hook preToolUse, en todos los repos): el agente no escribe directo en GitHub.
// El PR, sus comentarios y las respuestas a los hilos se publican con pr.mjs (/hu:entregar y /hu:pr), que
// valida el texto con el filtro de publicación (lib/publicable.mjs) y acepta --dry-run. Así el único camino
// hacia GitHub es ese. Lo que corre adentro de `node …/pr.mjs` (su gh como proceso hijo) el hook no lo ve.
//
// Qué se niega:
// - Las herramientas MCP de GitHub que escriben: el nombre trae "github" y su primer verbo es de escritura
//   (create_pull_request, add_issue_comment, merge_pull_request, update_issue, pull_request_review_write,
//   push_files…). Las de lectura pasan (get_pull_request, list_issues, search_code, pull_request_read…).
//   También las que delegan en el agente de Copilot (request_copilot_review, copilot-coding-agent), una
//   herramienta de GitHub con un método HTTP de escritura en los argumentos y una mutación de GraphQL.
// - En la terminal:
//   · gh pr create|edit|comment|review|merge|close|ready|reopen|update-branch|revert|lock|unlock;
//   · gh issue create|comment|edit|close|reopen|delete|transfer|pin|unpin|lock|unlock|develop;
//   · lo mismo para release, label, repo, gist, secret, variable, workflow, run, cache, project, ssh-key,
//     gpg-key y agent-task (las lecturas como view, list, status, diff, checks o checkout pasan);
//   · gh api con -X/--method POST, PATCH, PUT o DELETE, o con -f, -F o --input sin -X GET (gh manda POST);
//   · gh api graphql con una mutación, o con la consulta en un archivo (no se puede revisar);
//   · gh alias set|import: un atajo esconde el comando real;
//   · curl, wget, Invoke-RestMethod, Invoke-WebRequest o código contra api.github.com con un método de
//     escritura (o datos con curl), y las mutaciones contra su endpoint de GraphQL.
//
// Límites conocidos: un alias de gh creado a mano, un script propio que llama a la API, una URL armada en una
// variable o un GitHub Enterprise con otro host no se ven. Es la red del caso normal; las barreras reales
// son la protección de ramas y los permisos del token.

const PIE = 'En el kit, GitHub se escribe solo con pr.mjs (crear, responder; /hu:entregar y /hu:pr), que valida el texto con el filtro de publicación y acepta --dry-run.';
export const denegarGithub = (motivo) => ({ permissionDecision: 'deny', permissionDecisionReason: `[Kit HU] Escritura directa en GitHub: ${motivo}. ${PIE}` });

// ───────────────────────────── herramientas MCP ─────────────────────────────

export const MARCA_GITHUB = /github/i;
const VERBOS_ESCRITURA = new Set(['create', 'update', 'add', 'delete', 'remove', 'merge', 'close', 'reopen', 'comment',
  'reply', 'submit', 'resolve', 'unresolve', 'dismiss', 'approve', 'edit', 'write', 'push', 'fork', 'star', 'unstar',
  'run', 'rerun', 'cancel', 'trigger', 'assign', 'unassign', 'lock', 'unlock', 'pin', 'unpin', 'transfer', 'mark',
  'manage', 'set', 'enable', 'disable', 'upload', 'publish', 'patch', 'put', 'post', 'upsert', 'save', 'rename',
  'archive', 'unarchive', 'sync', 'link', 'unlink', 'move', 'convert', 'revert', 'ready']);
const VERBOS_LECTURA = new Set(['get', 'list', 'search', 'read', 'query', 'show', 'find', 'fetch', 'download', 'export',
  'view', 'describe', 'diff', 'status', 'browse', 'watch']);
const DELEGA_EN_COPILOT = /(?:request|assign)[_-]?copilot|copilot[_-]?coding[_-]?agent/i;
const METODOS_ESCRITURA = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const CLAVES_METODO = new Set(['method', 'httpmethod', 'http_method']);
// Una mutación de GraphQL: `mutation {`, `mutation Nombre(` o `mutation($id: ID!)`. "mutation testing" no.
export const MUTACION = /(?<![\w$])mutation(?:\s+\w+)?\s*[({]/i;

// Palabras del nombre de una herramienta: separa por símbolos y por camelCase.
const tokens = (nombre) => nombre.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// ¿El nombre de la herramienta escribe? Decide el primer verbo conocido (de lectura o de escritura).
export function nombreEscribe(nombre) {
  if (DELEGA_EN_COPILOT.test(nombre)) return true;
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

// Escritura en los argumentos de una herramienta de GitHub genérica: un método HTTP o una mutación.
function escrituraEnArgs(args) {
  if (!args || typeof args !== 'object') return null;
  let motivo = null;
  const visitar = (v, clave) => {
    if (motivo) return;
    if (Array.isArray(v)) { for (const x of v) visitar(x, clave); return; }
    if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) visitar(x, k); return; }
    if (typeof v !== 'string') return;
    if (clave && CLAVES_METODO.has(clave.toLowerCase()) && METODOS_ESCRITURA.has(v.trim().toUpperCase())) motivo = `hace una llamada ${v.trim().toUpperCase()}`;
    else if (MUTACION.test(v)) motivo = 'manda una mutación de GraphQL';
  };
  visitar(args, null);
  return motivo;
}

// ───────────────────────────── terminal ─────────────────────────────

const CLAVES_COMANDO = ['command', 'cmd', 'commandLine', 'script'];
const SHELL_HERRAMIENTA = /terminal|shell|bash|powershell|pwsh|cmd|exec|run/i;
// Lo que puede ir antes de `gh` en un segmento: envoltorios, shells, opciones y asignaciones.
const ANTES_DE_GH = new Set(['env', 'sudo', 'command', 'nohup', 'time', 'exec', 'call', 'start', 'start-process', 'saps',
  'invoke-expression', 'iex', 'cmd', 'bash', 'sh', 'zsh', 'pwsh', 'powershell', '.', '=', 'noglob']);
const SHELL_EXE = /^(?:bash|sh|zsh|dash|pwsh|powershell|cmd)$/i;

// Subcomandos de gh que escriben, por grupo. Los demás (view, list, status, diff, checks, checkout…) leen.
const ESCRITURA_GH = new Map(Object.entries({
  pr: ['create', 'edit', 'comment', 'review', 'merge', 'close', 'ready', 'reopen', 'update-branch', 'revert', 'lock', 'unlock'],
  issue: ['create', 'comment', 'edit', 'close', 'reopen', 'delete', 'transfer', 'pin', 'unpin', 'lock', 'unlock', 'develop'],
  release: ['create', 'edit', 'delete', 'upload', 'delete-asset'],
  label: ['create', 'edit', 'delete', 'clone'],
  repo: ['create', 'edit', 'delete', 'rename', 'archive', 'unarchive', 'sync', 'fork'],
  gist: ['create', 'edit', 'delete', 'rename'],
  secret: ['set', 'delete', 'remove'],
  variable: ['set', 'delete'],
  workflow: ['run', 'enable', 'disable'],
  run: ['rerun', 'cancel', 'delete'],
  cache: ['delete'],
  project: ['create', 'edit', 'delete', 'close', 'copy', 'link', 'unlink', 'mark-template', 'field-create', 'field-delete',
    'item-add', 'item-archive', 'item-create', 'item-delete', 'item-edit'],
  'ssh-key': ['add', 'delete'],
  'gpg-key': ['add', 'delete'],
  'agent-task': ['create'],
}).map(([g, subs]) => [g, new Set(subs)]));
// Subcomandos con un tercer nivel que escribe (gh repo deploy-key add, gh repo autolink create).
const TERCER_NIVEL = new Map([['deploy-key', new Set(['add', 'delete'])], ['autolink', new Set(['create', 'delete'])]]);
// Grupos que no son del núcleo de gh (extensiones): se mira si el subcomando es un verbo de escritura.
const VERBOS_EXTENSION = new Set(['create', 'edit', 'comment', 'delete', 'merge', 'close', 'update', 'add', 'remove', 'set', 'push', 'publish', 'review']);
// Opciones que pueden ir antes del subcomando y llevan valor.
const OPCIONES_GRUPO = new Set(['-R', '--repo', '--hostname']);
const OPCIONES_API_CON_VALOR = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview']);

const HOST_GITHUB = /(?:^|[/@.\s'"])(?:api|uploads)\.github\.com|github\.com\/api\//i;
const URL_GITHUB = /(?:https?:\/\/)?[\w.-]*(?:api\.github\.com|uploads\.github\.com|github\.com\/api)[^\s"'`]*/gi;
const URL_GRAPHQL = /\/graphql(?:[/?#]|$)/i;
const CLIENTE_HTTP = /(?<![\w-])(?:invoke-restmethod|invoke-webrequest|irm|iwr|curl(?:\.exe)?|wget(?:\.exe)?)(?![\w-])|\bfetch\s*\(|\b(?:requests|httpx|axios|urllib|octokit)\b|webclient|httpclient/i;
const CLIENTE_HTTP_CORTO = /(?<![\w-])(?:curl(?:\.exe)?|wget(?:\.exe)?)(?![\w-])/i;
// El cuerpo de la llamada viene de un archivo o de una variable: no se puede revisar.
const CUERPO_OCULTO = /(?<![\w-])(?:-d|--data(?:-binary|-raw|-urlencode)?|--json|-F|--form)(?:\s+|=)?['"]?@|(?<![\w-])-(?:InFile|Body)\s+\$/i;

export function comandosTerminal(payload) {
  const nombre = String(payload?.toolName ?? payload?.tool_name ?? '');
  const args = parsear(payload?.toolArgs ?? payload?.tool_input);
  const esShell = SHELL_HERRAMIENTA.test(nombre);
  if (typeof args === 'string') return esShell ? [args] : [];
  if (!args || typeof args !== 'object') return [];
  const claves = esShell ? [...CLAVES_COMANDO, 'input'] : CLAVES_COMANDO;
  return claves.map((k) => args[k]).filter((v) => typeof v === 'string' && v.trim());
}

// Segmentos (separados por ; | & y saltos de línea, fuera de comillas) con sus palabras. Cada palabra sabe si
// iba entre comillas: el título de un PR que dice "gh pr merge" es una sola palabra, no un comando.
export function segmentos(comando) {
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
    // Continuación de línea de bash (\) y de PowerShell (`).
    if ((c === '\\' || c === '`') && (comando[i + 1] === '\n' || (comando[i + 1] === '\r' && comando[i + 2] === '\n'))) {
      i += comando[i + 1] === '\r' ? 2 : 1;
      cerrarPalabra();
      continue;
    }
    if (';|&\n\r(){}'.includes(c)) { cerrarSegmento(); continue; }
    if (/\s/.test(c)) { cerrarPalabra(); continue; }
    actual += c;
    hay = true;
  }
  cerrarSegmento();
  return segs;
}

const base = (t) => t.split(/[\\/]/).pop().toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');

function indiceGh(textos) {
  for (let k = 0; k < textos.length; k++) {
    const t = textos[k];
    if (base(t) === 'gh') return k;
    if (ANTES_DE_GH.has(base(t)) || /^[-/]/.test(t) || /^[A-Za-z_]\w*=/.test(t) || /^\$[\w:]+$/.test(t)) continue;
    return -1;
  }
  return -1;
}

// Clasifica el valor de un método HTTP: el método si escribe, 'un método en una variable' si no se ve, o null.
function clasificarMetodo(v) {
  const valor = String(v ?? '').replace(/^['"]+|['"]+$/g, '');
  if (METODOS_ESCRITURA.has(valor.toUpperCase())) return valor.toUpperCase();
  if (valor.startsWith('$')) return 'un método en una variable';
  return null;
}

function revisarGhApi(resto) {
  let metodo = null;
  let campos = false;
  let entrada = false;
  let consultaEnArchivo = false;
  let endpoint = null;
  for (let i = 0; i < resto.length; i++) {
    const w = resto[i];
    let m;
    if (w === '-X' || w === '--method') { metodo = resto[++i] ?? ''; continue; }
    if ((m = w.match(/^(?:-X|--method=)(.+)$/))) { metodo = m[1]; continue; }
    if (w === '-f' || w === '-F' || w === '--field' || w === '--raw-field') {
      const v = resto[++i] ?? '';
      campos = true;
      if ((w === '-F' || w === '--field') && /=@/.test(v)) consultaEnArchivo = true;
      continue;
    }
    if ((m = w.match(/^-([fF])(.+)$/)) || (m = w.match(/^--(raw-field|field)=(.+)$/))) {
      campos = true;
      if ((m[1] === 'F' || m[1] === 'field') && /=@/.test(m[2])) consultaEnArchivo = true;
      continue;
    }
    if (w === '--input') { entrada = true; i++; continue; }
    if (w.startsWith('--input=')) { entrada = true; continue; }
    if (OPCIONES_API_CON_VALOR.has(w)) { i++; continue; }
    if (w.startsWith('-')) continue;
    endpoint ??= w;
  }
  const ep = (endpoint ?? '').toLowerCase().replace(/[?#].*$/, '');
  if (ep === 'graphql' || /\/graphql$/.test(ep)) {
    if (resto.some((w) => MUTACION.test(w))) return '`gh api graphql` con una mutación escribe en GitHub';
    if (entrada || consultaEnArchivo) return '`gh api graphql` con la consulta en un archivo no se puede revisar (podría ser una mutación)';
    return null;
  }
  const escritura = clasificarMetodo(metodo);
  if (escritura) return `\`gh api --method ${escritura}\` escribe en GitHub`;
  if (metodo !== null) return null; // -X GET explícito: lee aunque lleve campos
  if (campos || entrada) return '`gh api` con -f, -F o --input manda un POST, que escribe en GitHub';
  return null;
}

// Motivo por el que se niega un `gh …` de un segmento, o null.
function revisarGh(textos) {
  const k = indiceGh(textos);
  if (k < 0) return null;
  const resto = textos.slice(k + 1);
  const pos = [];
  for (let i = 0; i < resto.length && pos.length < 3; i++) {
    const w = resto[i];
    if (w === '--') break;
    if (w.startsWith('-')) { if (OPCIONES_GRUPO.has(w)) i++; continue; }
    pos.push(w.toLowerCase());
  }
  const [grupo, sub, tercero] = pos;
  if (!grupo) return null;
  if (grupo === 'api') return revisarGhApi(resto.slice(resto.findIndex((w) => w.toLowerCase() === 'api') + 1));
  if (grupo === 'alias' && (sub === 'set' || sub === 'import')) return `\`gh alias ${sub}\` crea un atajo que esconde el comando real`;
  if (!sub) return null;
  const escribe = ESCRITURA_GH.get(grupo);
  if (escribe?.has(sub) || (TERCER_NIVEL.get(sub)?.has(tercero) && grupo === 'repo')) {
    const cmd = TERCER_NIVEL.has(sub) ? `${grupo} ${sub} ${tercero}` : `${grupo} ${sub}`;
    const extra = grupo === 'pr' && sub === 'merge' ? ' (el merge de un PR lo hace siempre un humano)' : '';
    return `\`gh ${cmd}\` escribe en GitHub${extra}`;
  }
  if (!escribe && !['alias', 'auth', 'extension', 'ext', 'config', 'completion', 'help', 'browse', 'status', 'search', 'codespace', 'cs', 'org', 'ruleset', 'attestation', 'copilot'].includes(grupo)
    && VERBOS_EXTENSION.has(sub)) {
    return `\`gh ${grupo} ${sub}\` parece una escritura en GitHub`;
  }
  return null;
}

// Cada `gh …` del comando, también adentro de `bash -c "…"` o `powershell -Command "…"`.
function revisarSegmentos(comando, profundidad = 0) {
  for (const seg of segmentos(comando)) {
    const textos = seg.map((w) => w.texto);
    const m = revisarGh(textos);
    if (m) return m;
    const primero = textos.find((t) => !/^[A-Za-z_]\w*=/.test(t)) ?? '';
    if (profundidad < 3 && SHELL_EXE.test(base(primero))) {
      for (const w of seg) {
        if (!w.citada || !/(?<![\w.-])gh(?:\.exe)?(?![\w.-])/i.test(w.texto)) continue;
        const interno = revisarSegmentos(w.texto, profundidad + 1);
        if (interno) return interno;
      }
    }
  }
  return null;
}

// Método de escritura de una llamada HTTP (Invoke-RestMethod, curl, wget o código), o null.
function metodoHttp(comando) {
  for (const m of comando.matchAll(/(?<![\w-])(?:-method|--request|--method)(?:\s*[:=]\s*|\s+)['"]?([$\w]+)/gi)) {
    const metodo = clasificarMetodo(m[1]);
    if (metodo) return metodo;
  }
  for (const m of comando.matchAll(/\bmethod\s*[:=]\s*['"](\w+)['"]/gi)) {
    const metodo = clasificarMetodo(m[1]);
    if (metodo) return metodo;
  }
  const llamada = comando.match(/\.(post|put|patch|delete|request)(?:async)?\s*\(/i) ?? comando.match(/\.Upload(?:String|Data|File|Values)(?:Async)?\s*\(/i);
  if (llamada) return llamada[1] && llamada[1].toLowerCase() !== 'request' ? llamada[1].toUpperCase() : 'POST';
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
  if (!HOST_GITHUB.test(comando) || !CLIENTE_HTTP.test(comando)) return null;
  const urls = [...comando.matchAll(URL_GITHUB)].map((m) => m[0]);
  if (urls.length && urls.every((u) => URL_GRAPHQL.test(u))) {
    if (MUTACION.test(comando)) return 'una mutación de GraphQL contra la API de GitHub';
    if (CUERPO_OCULTO.test(comando)) return 'una consulta de GraphQL a GitHub con el cuerpo en un archivo o una variable (no se puede revisar)';
    return null;
  }
  const metodo = metodoHttp(comando);
  return metodo ? `una llamada ${metodo} a la API de GitHub` : null;
}

// Motivo por el que se niega un comando de terminal que escribe en GitHub, o null.
export function revisarTerminalGithub(comando) {
  if (!/(?<![\w.-])gh(?:\.exe)?(?![\w.-])|github\.com/i.test(comando)) return null;
  return revisarSegmentos(comando) ?? revisarHttp(comando.replace(/[\\`]\r?\n/g, ' '));
}

// ───────────────────────────── decisión ─────────────────────────────

// Devuelve la denegación, o null si la llamada solo lee GitHub (o no es de GitHub).
export function decidirGithub(payload) {
  const herramienta = String(payload?.toolName ?? payload?.tool_name ?? '');
  const args = parsear(payload?.toolArgs ?? payload?.tool_input);
  if (MARCA_GITHUB.test(herramienta)) {
    if (nombreEscribe(herramienta)) return denegarGithub(`\`${herramienta}\` escribe en GitHub`);
    const m = escrituraEnArgs(args);
    if (m) return denegarGithub(`\`${herramienta}\` ${m}`);
  }
  for (const comando of comandosTerminal(payload)) {
    const m = revisarTerminalGithub(comando);
    if (m) return denegarGithub(m);
  }
  return null;
}
