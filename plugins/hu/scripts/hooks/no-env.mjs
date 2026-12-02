// Regla no-env del kit HU (hook preToolUse, en todos los repos): el agente no lee, muestra ni modifica
// archivos .env. Se permiten .env.example, .env.sample, .env.template y .env.dist.
//
// Qué se revisa:
// - Todos los valores de la llamada (rutas, comandos, patrones, globs), salvo la prosa que la acompaña
//   (explicaciones, títulos, mensajes) y, solo en las herramientas de edición conocidas, el contenido
//   que se escribe: un README o un script que mencionan ".env" no tocan ningún .env. En cualquier otra
//   herramienta (MCP incluidas) también se revisa el contenido, porque puede ser código que se ejecuta.
// - De un parche de apply_patch, solo las rutas de los encabezados.
// - Los comandos de terminal, enteros (incluidos los textos entre comillas y los heredocs).
// - Un nombre .env cuenta con cualquier sufijo (.env.local, .env.development.local, .env.local.bak),
//   con punto final (Windows lo ignora), con comodines (.env*, .e*) y sin importar qué lo rodea.
// - Buscar en archivos ignorados (includeIgnoredFiles) se bloquea: así se leería un .env del .gitignore.
//
// Regla de secretos (en el mismo hook, con los mismos textos revisables que el .env): el agente no ve tokens
// ni credenciales. Se niega cualquier ruta o comando que nombre HU_ADO_PAT, AZURE_DEVOPS_EXT_PAT,
// SYSTEM_ACCESSTOKEN, `az account get-access-token`, `gh auth token`, `gh auth status --show-token` o la
// carpeta de secretos del kit (~/.hu-kit/secretos, también ~/.hu-kit sola o con comodines). En los comandos de
// terminal, además, los volcados de todo el entorno y las variables de usuario del registro (HKCU\Environment),
// donde puede estar el PAT. Los scripts del kit (ado.mjs y pr.mjs) usan los tokens sin mostrarlos.
//
// Volcados del entorno: se mira la estructura del comando (segmentos y palabras, fuera de comillas), no el
// texto suelto, para que "feat(env): …" en un commit o un título no cuente. Cuentan:
// - Get-ChildItem, gci, dir, ls, Get-Item o Get-Content sobre la unidad Env: entera (Env:, Env:\, Env:/, con
//   comodines o entre comillas);
// - env, printenv, set, export, declare o typeset solos (o con las opciones que listan: export -p, declare -px),
//   también tras sudo, una asignación de PowerShell ($x = …), bash -c, pwsh -Command o cmd /c; en cmd, además,
//   set con un prefijo de un token (cmd /c set HU);
// - process.env u os.environ enteros en el código de node -e/-p, python -c y parecidos (también entre comillas
//   o en un REPL), y [Environment]::GetEnvironmentVariables() en cualquier parte.
//
// Límite conocido: no frena a un agente que quiera esquivarla, por ejemplo escribiendo primero un script
// que lee el .env y ejecutándolo después. Es la red del caso normal, junto con la regla del agente.

// Candidatos: ".env" que no sea parte de otra palabra (process.env, config.env), con su sufijo, y los
// comodines cortos que también lo abarcan (.e*, .en?, .e[n]...).
const RE_CANDIDATO = /(?<![\w.$-])\.(?:env[\w.\-*?[\]]*|en?[*?[][\w.\-*?[\]]*)/gi;
const PLANTILLA = /^\.env\.(?:example|sample|template|dist)$/i;

export const MOTIVO = '[Kit HU] Regla no-env: el agente no puede leer, mostrar ni modificar archivos .env. Si necesitas una variable, pídele al dev que confirme que existe, sin ver su valor.';
export const MOTIVO_SECRETOS = '[Kit HU] Regla de secretos: el agente no puede ver tokens ni credenciales. Los scripts del kit (ado.mjs y pr.mjs) los usan sin mostrarlos.';

// Nombres de tokens (en Windows las variables no distinguen mayúsculas), el token de az, el de gh (gh auth token
// y gh auth status con --show-token o -t) y la carpeta de secretos del kit: ~/.hu-kit/secretos, ~/.hu-kit con
// un comodín o la carpeta sola (listarla o entrar). ~/.hu-kit/config.json o la marca .hu-kit-copia no cuentan.
const RE_SECRETO = /(?<![A-Za-z0-9])(?:HU_ADO_PAT|AZURE_DEVOPS_EXT_PAT|SYSTEM_ACCESSTOKEN)(?![A-Za-z0-9])|get-access-token|(?<![\w.-])gh(?:\.exe)?['"]?\s+auth\s+(?:token(?![\w-])|status(?=[^;&|\n]*\s(?:--show-token|-t)(?![\w-])))|\.hu-kit(?:[\\/]+(?:secretos|[^\s"'`\\/]*[*?[])|[\\/]*(?![^\s"'`;|&)]))|HK(?:CU|EY_CURRENT_USER):?[\\/]+Environment(?![\w-])/i;
const CLAVES_COMANDO = ['command', 'cmd', 'commandLine', 'script'];
const SHELL_HERRAMIENTA = /terminal|shell|bash|powershell|pwsh|cmd|exec|run/i;

// Prosa: nunca es una ruta ni algo que se ejecute (VS Code, Copilot CLI y MCP). En minúsculas.
const CLAVES_PROSA = new Set(['explanation', 'description', 'message', 'title', 'body', 'commitmessage']);
// Contenido que se escribe en un archivo: solo cuenta como contenido en las herramientas de edición.
const CLAVES_CONTENIDO = new Set([
  'content', 'contents', 'file_text', 'filetext', 'code',
  'newstring', 'oldstring', 'new_string', 'old_string', 'new_str', 'old_str', 'newtext', 'oldtext',
]);
// Herramientas de edición: las integradas de VS Code (con el nombre que ve el modelo o el id interno
// copilot_*) y de la Copilot CLI, y las de escritura del MCP de GitHub. Los nombres exactos que llegan al
// hook se ven con HU_KIT_DEBUG=1 (el despachador registra toolName); un nombre que no esté aquí se revisa entero.
const HERRAMIENTA_EDICION = /^(?:create_file|replace_string_in_file|multi_replace_string_in_file|insert_edit_into_file|edit_file|create|edit|str_replace_editor|str_replace_based_edit_tool|write_file|copilot_(?:createFile|replaceString|multiReplaceString|insertEdit|editFile))$|(?:^|[_.\-/])(?:create_or_update_file|push_files)$/i;
const HERRAMIENTA_PARCHE = /(?:^|[_.\-/])(?:apply_patch|applyPatch)$/i;
const ES_PARCHE = /^(?:\*\*\* Begin Patch|diff --git |--- )/;
const RUTAS_PARCHE = [
  /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm,
  /^\*\*\* Move to: (.+)$/gm,
  /^(?:\+\+\+|---) (?:[ab]\/)?(.+)$/gm,
  /^diff --git (\S+) (\S+)$/gm,
];

function parsear(args) {
  if (typeof args !== 'string') return args;
  try { return JSON.parse(args); } catch { return args; }
}

function rutasDeParche(texto) {
  const rutas = [];
  for (const re of RUTAS_PARCHE) for (const m of texto.matchAll(re)) rutas.push(...m.slice(1).map((r) => r.trim()));
  return rutas;
}

// ¿El texto nombra un .env que no sea una plantilla?
export function mencionaEnv(texto) {
  for (const m of String(texto).matchAll(RE_CANDIDATO)) {
    const nombre = m[0].replace(/\.+$/, '');
    if (!PLANTILLA.test(nombre)) return true;
  }
  return false;
}

// Textos de la llamada que se revisan. `herramienta` es el nombre de la herramienta (toolName o tool_name).
export function textosRevisables(args, herramienta = '') {
  const edicion = HERRAMIENTA_EDICION.test(herramienta);
  const parche = HERRAMIENTA_PARCHE.test(herramienta);
  const textos = [];
  const visitar = (v, clave) => {
    if (typeof v === 'string') {
      const k = clave?.toLowerCase();
      if (k && CLAVES_PROSA.has(k)) return;
      if (k && edicion && CLAVES_CONTENIDO.has(k)) return;
      if (parche && ES_PARCHE.test(v.trimStart())) { textos.push(...rutasDeParche(v)); return; }
      textos.push(v);
    } else if (Array.isArray(v)) {
      for (const x of v) visitar(x, clave);
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) visitar(x, k);
    }
  };
  visitar(parsear(args), null);
  return textos;
}

const busquedaEnIgnorados = (args) => {
  const a = parsear(args);
  return Boolean(a && typeof a === 'object' && (a.includeIgnoredFiles === true || a.include_ignored_files === true));
};

// ¿El texto nombra un token o la carpeta de secretos?
export const mencionaSecreto = (texto) => RE_SECRETO.test(String(texto));

// Comandos de terminal de la llamada: el campo command o parecido; en las herramientas de terminal, también
// input (escribir en una sesión abierta) y un toolArgs en texto.
function comandosTerminal(args, herramienta) {
  const a = parsear(args);
  const esShell = SHELL_HERRAMIENTA.test(herramienta);
  if (typeof a === 'string') return esShell ? [a] : [];
  if (!a || typeof a !== 'object') return [];
  const claves = esShell ? [...CLAVES_COMANDO, 'input'] : CLAVES_COMANDO;
  return claves.map((k) => a[k]).filter((v) => typeof v === 'string' && v.trim());
}

// ───────────────────────────── volcados del entorno ─────────────────────────────

// Segmentos (por ; | & ( ) { } y saltos de línea, fuera de comillas) con sus palabras. Las redirecciones (>, >>,
// 2>&1, <…) quedan como palabras marcadas, y su destino también: no son argumentos del comando.
function segmentos(comando) {
  const segs = [];
  let palabras = [];
  let actual = '';
  let hay = false;
  let citada = false;
  let comilla = null;
  let destino = false;
  const cerrarPalabra = () => {
    if (hay) { palabras.push({ texto: actual, citada, redir: destino }); destino = false; }
    actual = ''; hay = false; citada = false;
  };
  const cerrarSegmento = () => {
    cerrarPalabra();
    destino = false;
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
    if (c === '>' || c === '<') {
      // 2>, *>, >>, >|, 2>&1: el número o el * de adelante es parte de la redirección.
      const prefijo = !citada && /^(?:\d|\*)?$/.test(actual) ? actual : null;
      if (prefijo === null) cerrarPalabra();
      let r = `${prefijo ?? ''}${c}`;
      while (comando[i + 1] === '>') r += comando[++i];
      if (comando[i + 1] === '&' && /[\d-]/.test(comando[i + 2] ?? '')) {
        r += comando[++i] + comando[++i];
        palabras.push({ texto: r, citada: false, redir: true });
      } else {
        if (comando[i + 1] === '|') r += comando[++i];
        palabras.push({ texto: r, citada: false, redir: true });
        destino = true;
      }
      actual = ''; hay = false; citada = false;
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

const baseCmd = (t) => t.split(/[\\/]/).pop().toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');
const ENVOLTORIOS = new Set(['sudo', 'command', 'builtin', 'nohup', 'time', 'exec', 'noglob', 'call', '.', 'start', 'start-process', 'saps']);
const SHELL_EXE = /^(?:bash|sh|zsh|dash|pwsh|powershell|cmd)$/;
const FLAG_SHELL = /^(?:\/c|\/k|-c|-command|-commandwithargs)$/i;
const VARIABLE_PS = /^(?:\[[^\]]*\])*\$[\w:]+$/;
const ASIGNACION = /^[+\-*/]?=$/;
// Comandos que listan una unidad de PowerShell, y la unidad Env: entera (sin un nombre de variable concreto).
const LISTAR = new Set(['get-childitem', 'gci', 'dir', 'ls', 'get-item', 'gi', 'get-content', 'gc', 'cat', 'type']);
const UNIDAD_ENV = /^(?:-\w+:)?env:[\\/]?(?:[^\\/]*[*?][^\\/]*)?$/i;
// Código que vuelca el entorno entero: process.env u os.environ sin una variable concreta detrás.
const CODIGO_VOLCADO = [/process\.env\s*(?=[),;'"\]}\r\n]|$)/, /os\.environ\s*(?=[),;'"\]}\r\n]|$)/];
const GET_ENV_VARS = /GetEnvironmentVariables\s*\(/i;
// Intérpretes: la opción tras la que va el código, y las opciones que llevan un valor (para llegar a la del
// código). Lo que sigue al script ya son sus argumentos.
const JS = { codigo: /^(?:-[a-z]*[ep][a-z]*|--eval|--print)$/, valor: new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--input-type', '--env-file', '--title']) };
const PY = { codigo: /^-[a-zA-Z]*c$/, valor: new Set(['-X', '-W']) };
const INTERPRETES = new Map([['node', JS], ['nodejs', JS], ['bun', JS], ['tsx', JS], ['ts-node', JS],
  ['deno', { codigo: /^eval$/, valor: new Set() }], ['python', PY], ['python3', PY], ['py', PY],
  ['ruby', { codigo: /^-[a-zA-Z]*e$/, valor: new Set(['-r', '-I']) }], ['perl', { codigo: /^-[a-zA-Z]*[eE]$/, valor: new Set(['-M', '-I']) }],
  ['php', { codigo: /^-r$/, valor: new Set(['-d', '-c']) }]]);
// Nombres de los tokens: en cmd, `set <prefijo>` muestra todas las variables que empiezan así.
const TOKENS = ['HU_ADO_PAT', 'AZURE_DEVOPS_EXT_PAT', 'SYSTEM_ACCESSTOKEN'];

const vuelcaEnCodigo = (codigo) => CODIGO_VOLCADO.some((re) => re.test(codigo));
const opcion = (t) => /^-/.test(t) || /^\/[a-z?]$/i.test(t);

// ¿El comando de terminal vuelca el entorno entero? `enCmd`: el texto lo ejecuta cmd (cmd /c …).
export function vuelcaEntorno(comando, enCmd = false, profundidad = 0) {
  if (GET_ENV_VARS.test(comando)) return true;
  for (const seg of segmentos(comando)) {
    if (segmentoVuelca(seg, enCmd, profundidad)) return true;
  }
  return false;
}

function segmentoVuelca(seg, enCmd, profundidad) {
  let k = 0;
  while (k < seg.length) {
    const t = seg[k].texto;
    if (seg[k].redir) { k++; continue; }
    if (!seg[k].citada && (ENVOLTORIOS.has(t.toLowerCase()) || /^[A-Za-z_]\w*=/.test(t) || ASIGNACION.test(t))) { k++; continue; }
    if (VARIABLE_PS.test(t) && ASIGNACION.test(seg[k + 1]?.texto ?? '')) { k += 2; continue; }
    break;
  }
  if (k >= seg.length) return false;
  const palabra = seg[k].texto;
  // En un REPL (write_powershell a una sesión con node o python): `process.env` u `os.environ` solos.
  if (vuelcaEnCodigo(palabra)) return true;
  const cmd = baseCmd(palabra);
  const resto = seg.slice(k + 1);
  const args = resto.filter((w) => !w.redir);

  if (SHELL_EXE.test(cmd) || cmd === 'iex' || cmd === 'invoke-expression') {
    if (profundidad >= 3) return false;
    const interno = cmd === 'cmd';
    for (const w of resto) if (w.citada && vuelcaEntorno(w.texto, interno, profundidad + 1)) return true;
    const j = resto.findIndex((w) => !w.citada && FLAG_SHELL.test(w.texto));
    const tras = j >= 0 ? resto.slice(j + 1) : (cmd === 'iex' || cmd === 'invoke-expression' ? resto : []);
    if (tras.some((w) => !w.citada)) {
      return vuelcaEntorno(tras.map((w) => (w.citada ? `"${w.texto}"` : w.texto)).join(' '), interno, profundidad + 1);
    }
    return false;
  }
  if (LISTAR.has(cmd)) return args.some((w) => UNIDAD_ENV.test(w.texto));
  if (cmd === 'env') {
    // env [opciones] [VAR=valor…] [comando]: sin comando, imprime todo el entorno.
    let i = 0;
    while (i < args.length) {
      const t = args[i].texto;
      if (t === '-u' || t === '--unset' || t === '-C' || t === '--chdir') { i += 2; continue; }
      if (opcion(t) || /^[A-Za-z_]\w*=/.test(t)) { i++; continue; }
      break;
    }
    if (i >= args.length) return true;
    return segmentoVuelca(args.slice(i), enCmd, profundidad);
  }
  if (cmd === 'printenv') return args.every((w) => opcion(w.texto));
  if (cmd === 'set') {
    if (!args.length) return true;
    // cmd: `set HU` muestra HU_ADO_PAT. bash (set -e) y PowerShell (set x 1) no listan nada.
    return enCmd && args.length === 1 && !args[0].texto.includes('=') && !opcion(args[0].texto)
      && TOKENS.some((n) => n.startsWith(args[0].texto.toUpperCase()));
  }
  if (cmd === 'export') return args.every((w) => w.texto === '-p');
  if (cmd === 'declare' || cmd === 'typeset') {
    return args.every((w) => opcion(w.texto)) && (!args.length || args.some((w) => /^-[a-z]*[px]/i.test(w.texto)));
  }
  const interprete = INTERPRETES.get(cmd);
  if (interprete) {
    for (let i = 0; i < args.length; i++) {
      const t = args[i].texto;
      if (interprete.codigo.test(t)) {
        if (vuelcaEnCodigo(args[i + 1]?.texto ?? '')) return true;
        i++;
        continue;
      }
      if (interprete.valor.has(t)) { i++; continue; }
      if (opcion(t)) continue;
      break; // el script: lo que sigue son sus argumentos
    }
  }
  return false;
}

// Regla de secretos: la denegación, o null si la llamada no nombra tokens ni vuelca el entorno.
export function decidirSecretos(payload) {
  const herramienta = String(payload?.toolName ?? payload?.tool_name ?? '');
  const args = payload?.toolArgs ?? payload?.tool_input;
  const volcado = comandosTerminal(args, herramienta).some((c) => vuelcaEntorno(c));
  if (volcado || textosRevisables(args, herramienta).some(mencionaSecreto)) {
    return { permissionDecision: 'deny', permissionDecisionReason: MOTIVO_SECRETOS };
  }
  return null;
}

// Devuelve la denegación, o null si la llamada no toca ningún .env ni nombra un secreto.
export function decidirNoEnv(payload) {
  const herramienta = String(payload?.toolName ?? payload?.tool_name ?? '');
  const args = payload?.toolArgs ?? payload?.tool_input;
  if (busquedaEnIgnorados(args) || textosRevisables(args, herramienta).some(mencionaEnv)) {
    return { permissionDecision: 'deny', permissionDecisionReason: MOTIVO };
  }
  return decidirSecretos(payload);
}
