// Regla de SQL de solo lectura del kit HU (hook preToolUse, en todos los repos): el agente consulta la BD,
// pero no la cambia. Cualquier cambio en la BD lo hace un humano.
//
// Qué se revisa:
// - Las herramientas SQL, sobre todo el MCP de Oracle (SQLcl): run-sql, run-sqlcl y las que tengan "sql" en
//   el nombre (mcp_sqlcl_… en VS Code, sqlcl-… en la Copilot CLI). Se leen los textos de las claves sql,
//   query, statement, command, script, sqlcl y parecidas. Las de conexión (connect, disconnect,
//   list-connections) y schema-information pasan: no ejecutan SQL.
// - La terminal: si el comando invoca sql, sqlplus o sqlcl (también sql.exe o con ruta), solo pasa cuando
//   el SQL se puede leer en el mismo comando (echo "SELECT …" | sql …) y es de solo lectura. Se niega un
//   script (@archivo, < archivo), un heredoc, una sesión interactiva y cualquier caso en que no se pueda
//   determinar el SQL.
//
// Cómo se decide: se quitan los comentarios (-- y /* */) y los literales de texto, se separan las
// sentencias (; y las líneas con solo /) y cada una tiene que empezar por SELECT, WITH (sin DML adentro),
// DESC o DESCRIBE, SHOW, INFO o INFO+, o un SET de formato de SQLcl (SQLFORMAT, PAGESIZE, LINESIZE,
// FEEDBACK…). Todo lo demás se niega, también lo que no se reconoce.
//
// Límites conocidos:
// - Una función con efectos llamada desde un SELECT (una función con PRAGMA AUTONOMOUS_TRANSACTION, un
//   paquete que escribe, una secuencia con NEXTVAL) no se detecta: el texto parece una consulta.
// - En la terminal solo se reconoce el SQL escrito en el mismo comando. Un script que el agente escribió
//   antes, una sesión de terminal abierta a mano o un alias no se ven.
// - Otros clientes (psql, mysql, sqlcmd) y las herramientas de migraciones no se revisan.
// La barrera real es la conexión con un usuario de BD de solo lectura; este hook es la red del caso normal.

const PIE = 'El kit solo permite consultas (SELECT, DESCRIBE). Cualquier cambio en la BD lo hace un humano.';
export const denegarSql = (motivo) => ({ permissionDecision: 'deny', permissionDecisionReason: `[Kit HU] SQL de solo lectura: ${motivo}. ${PIE}` });

// ───────────────────────────── herramientas SQL ─────────────────────────────

const HERRAMIENTA_SQL = /sql/i;
// Conexión y metadatos: no ejecutan SQL del agente.
const HERRAMIENTA_SIN_SQL = /(?:^|[_.\-/])(?:connect|disconnect|list[-_]?connections|schema[-_]information)$/i;
// "sql" a secas es la herramienta integrada de la Copilot CLI: una base SQLite local de la sesión (todos y
// notas del agente), no la BD del equipo. Una herramienta MCP siempre lleva el prefijo de su servidor
// (sqlcl-…, mcp_sqlcl_…), así que no puede llamarse solo "sql". Se confirma con HU_KIT_DEBUG=1.
const HERRAMIENTA_SESION = /^sql$/i;
// Claves que traen el SQL (en minúsculas).
const CLAVES_SQL = new Set(['sql', 'query', 'statement', 'statements', 'command', 'commands', 'cmd', 'script', 'sqlcl',
  'sql_query', 'sqlquery', 'sql_text', 'sqltext', 'query_text', 'querytext', 'input', 'code', 'text']);
// Datos de la llamada que nunca son SQL.
const CLAVES_META = new Set(['model', 'mcp_client', 'mcpclient', 'connection_name', 'connectionname', 'connection',
  'explanation', 'description', 'title']);

// ───────────────────────────── palabras de SQL ─────────────────────────────

// Bordes de palabra de Oracle: $ y # también son parte de un identificador (V$LOCK no es LOCK).
const palabra = (lista, banderas = 'i') => new RegExp(`(?<![\\w$#])(?:${lista.join('|')})(?![\\w$#])`, banderas);

// Por qué se niega una sentencia, según su primera palabra.
const MOTIVO_INICIO = new Map([
  ...['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'UPSERT', 'REPLACE'].map((p) => [p, 'modifica datos']),
  ...['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'COMMENT', 'FLASHBACK', 'PURGE', 'ANALYZE', 'AUDIT', 'NOAUDIT',
    'ASSOCIATE', 'DISASSOCIATE'].map((p) => [p, 'cambia el esquema o el diccionario de la BD']),
  ...['GRANT', 'REVOKE'].map((p) => [p, 'cambia permisos']),
  ...['BEGIN', 'DECLARE'].map((p) => [p, 'abre un bloque PL/SQL, que puede escribir']),
  ...['CALL', 'EXEC', 'EXECUTE'].map((p) => [p, 'ejecuta un procedimiento, que puede escribir']),
  ...['COMMIT', 'ROLLBACK', 'SAVEPOINT'].map((p) => [p, 'controla transacciones']),
  ['LOCK', 'bloquea tablas'],
  ...['@', '@@', 'START', 'STA'].map((p) => [p, 'ejecuta un script de contenido desconocido']),
  ...['HOST', 'HO', '!', '$'].map((p) => [p, 'ejecuta comandos del sistema']),
  ...['LIQUIBASE', 'LB'].map((p) => [p, 'aplica cambios en la BD con Liquibase']),
  ['LOAD', 'carga datos en una tabla'],
  ...['DATAPUMP', 'DP'].map((p) => [p, 'importa o exporta datos con Data Pump']),
]);

// Comandos de SQL*Plus y SQLcl: ocupan una sola línea (no esperan ;). Sirve para separar las sentencias.
const COMANDOS_LINEA = new Set([
  'DESC', 'DESCRIBE', 'SET', 'SHOW', 'SHO', 'INFO', 'INFO+', 'HOST', 'HO', 'START', 'STA', 'LIQUIBASE', 'LB', 'LOAD',
  'DATAPUMP', 'DP', 'CONNECT', 'CONN', 'DISCONNECT', 'DISC', 'EXIT', 'QUIT', 'COLUMN', 'COL', 'PROMPT', 'PRO', 'REM',
  'REMARK', 'CLEAR', 'CL', 'DEFINE', 'DEF', 'UNDEFINE', 'VARIABLE', 'VAR', 'PRINT', 'EXEC', 'EXECUTE', 'SPOOL', 'SPO',
  'SAVE', 'GET', 'EDIT', 'ED', 'RUN', 'R', 'ALIAS', 'CD', 'SCRIPT', 'SODA', 'CTAS', 'DDL', 'APEX', 'OCI', 'BREAK',
  'BTITLE', 'TTITLE', 'COMPUTE', 'ACCEPT', 'PAUSE', 'PASSWORD', 'RECOVER', 'STARTUP', 'SHUTDOWN', 'ARCHIVE',
  'ATTRIBUTE', 'COPY', 'WHENEVER', 'HISTORY', 'REPEAT', 'SSHTUNNEL', 'TOSUB', 'FORMAT', 'NET', 'OERR', 'REST',
]);

// SET permitidos: solo opciones de formato de la salida.
const SET_FORMATO = new Set([
  'SQLFORMAT', 'PAGESIZE', 'PAGES', 'LINESIZE', 'LINES', 'FEEDBACK', 'FEED', 'HEADING', 'HEA', 'ECHO', 'TIMING', 'TIMI',
  'LONG', 'LONGCHUNKSIZE', 'NUMWIDTH', 'NUM', 'NUMFORMAT', 'NUMF', 'NULL', 'COLSEP', 'TRIMSPOOL', 'TRIMS', 'TRIMOUT',
  'TRIM', 'VERIFY', 'VER', 'TERMOUT', 'TERM', 'WRAP', 'UNDERLINE', 'TAB', 'SERVEROUTPUT', 'SERVEROUT', 'HEADSEP',
  'NEWPAGE', 'EMBEDDED', 'DEFINE', 'SQLBLANKLINES', 'ENCODING',
]);
const SET_SESION = new Set(['TRANSACTION', 'ROLE', 'CONSTRAINT', 'CONSTRAINTS']);

// Dentro de un SELECT o un WITH: palabras que solo aparecen si la sentencia escribe.
const ESCRITURA_CUERPO = palabra(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME',
  'GRANT', 'REVOKE', 'COMMIT', 'LOCK', 'INTO', 'FLASHBACK', 'PURGE']);
// Al principio de una línea dentro de un SELECT: otra sentencia o un comando de SQLcl que se coló sin ;.
const LINEA_PELIGROSA = /^(?:(?:BEGIN|DECLARE|CALL|EXEC|EXECUTE|COMMENT|ANALYZE|AUDIT|NOAUDIT|UPSERT|HOST|HO|LIQUIBASE|LB|LOAD|DATAPUMP|DP|SCRIPT|STA)(?![\w$#])|START(?![\w$#])(?!\s+WITH(?![\w$#]))|@|!(?!=)|\$)/i;
// Escritura suelta en un texto que no se pudo leer como SQL (valores sin clave conocida).
export const ESCRITURA_SQL = palabra(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'UPSERT', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE',
  'RENAME', 'GRANT', 'REVOKE', 'COMMENT', 'BEGIN', 'DECLARE', 'CALL', 'EXEC', 'EXECUTE', 'COMMIT', 'FLASHBACK', 'PURGE',
  'LOCK', 'ANALYZE', 'AUDIT', 'LIQUIBASE', 'DATAPUMP', 'HOST']);

// ───────────────────────────── lectura del SQL ─────────────────────────────

// Quita los comentarios y reemplaza los literales de texto por '' y los identificadores entre comillas
// dobles por "x", conservando los saltos de línea. Devuelve null si algo quedó sin cerrar.
export function limpiarSql(texto) {
  const s = String(texto);
  let out = '';
  let i = 0;
  const cierreQ = { '[': ']', '(': ')', '{': '}', '<': '>' };
  while (i < s.length) {
    const c = s[i];
    if (c === '-' && s[i + 1] === '-') {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && s[i + 1] === '*') {
      const fin = s.indexOf('*/', i + 2);
      if (fin < 0) return null;
      out += ' ';
      i = fin + 2;
      continue;
    }
    // Literal alternativo de Oracle: q'[...]', Q'{...}', nq'<...>'.
    const previoLibre = i === 0 || !/[\w$#]/.test(s[i - 1]) || (/[nN]/.test(s[i - 1]) && (i === 1 || !/[\w$#]/.test(s[i - 2])));
    if (/[qQ]/.test(c) && s[i + 1] === "'" && previoLibre && i + 2 < s.length) {
      const abre = s[i + 2];
      const cierra = `${cierreQ[abre] ?? abre}'`;
      const fin = s.indexOf(cierra, i + 3);
      if (fin < 0) return null;
      out += "''";
      i = fin + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      for (;;) {
        if (j >= s.length) return null;
        if (s[j] === c) {
          if (s[j + 1] === c) { j += 2; continue; }
          break;
        }
        j++;
      }
      out += c === "'" ? "''" : '"x"';
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const primeraPalabra = (t) => (t.match(/^(?:@@?|!|\$|[A-Za-z_][\w$#]*\+?)/)?.[0] ?? '').toUpperCase();

function esComandoLinea(t) {
  const p = primeraPalabra(t);
  return p === '@' || p === '@@' || p === '!' || p === '$' || COMANDOS_LINEA.has(p);
}

// Sentencias de un SQL ya limpio: [{ texto, tipo: 'sql' | 'linea' }]. Un comando de SQLcl ocupa su línea;
// una sentencia SQL sigue hasta ; o una línea con solo /. Una línea en blanco cierra la sentencia si la
// línea siguiente es un comando de SQLcl (como hace SQL*Plus); si no, se toma como parte de la sentencia,
// para revisarla entera.
export function sentenciasSql(limpio) {
  const lineas = limpio.split(/\r?\n/);
  const sentencias = [];
  let buffer = null;
  const cerrar = () => {
    const t = buffer?.join('\n').trim();
    if (t) sentencias.push({ texto: t, tipo: 'sql' });
    buffer = null;
  };
  for (let n = 0; n < lineas.length; n++) {
    let linea = lineas[n];
    for (;;) {
      const t = linea.trim();
      if (buffer === null) {
        if (!t || t === '/') break;
        if (esComandoLinea(t)) {
          const pc = t.indexOf(';');
          sentencias.push({ texto: (pc >= 0 ? t.slice(0, pc) : t).trim(), tipo: 'linea' });
          if (pc < 0) break;
          linea = t.slice(pc + 1);
          continue;
        }
        buffer = [];
      }
      if (t === '/') { cerrar(); break; }
      if (!t) {
        const siguiente = lineas.slice(n + 1).find((l) => l.trim());
        if (siguiente !== undefined && esComandoLinea(siguiente.trim())) cerrar();
        else buffer.push('');
        break;
      }
      const pc = linea.indexOf(';');
      if (pc >= 0) {
        buffer.push(linea.slice(0, pc));
        cerrar();
        linea = linea.slice(pc + 1);
        continue;
      }
      buffer.push(linea);
      break;
    }
  }
  cerrar();
  return sentencias;
}

function revisarSet(texto) {
  const opcion = (texto.split(/\s+/)[1] ?? '').toUpperCase();
  if (!opcion) return '`SET` sin opción no es una opción de formato';
  if (SET_SESION.has(opcion)) return `\`SET ${opcion}\` cambia la transacción o la sesión`;
  if (!SET_FORMATO.has(opcion)) return `\`SET ${opcion}\` no es una opción de formato de SQLcl`;
  const m = texto.match(ESCRITURA_CUERPO);
  if (m) return `el \`SET ${opcion}\` trae \`${m[0].toUpperCase()}\``;
  return null;
}

function revisarConsulta(texto, inicio) {
  if (inicio === 'WITH') {
    if (/^WITH\s+(?:FUNCTION|PROCEDURE)(?![\w$#])/i.test(texto)) return '`WITH FUNCTION` define PL/SQL dentro de la consulta';
    if (!palabra(['SELECT']).test(texto)) return '`WITH` sin `SELECT` no es una consulta';
  }
  if (/(?<![\w$#])FOR\s+UPDATE(?![\w$#])/i.test(texto)) return '`SELECT … FOR UPDATE` bloquea filas';
  const m = texto.match(ESCRITURA_CUERPO);
  if (m?.[0].toUpperCase() === 'INTO') return '`SELECT … INTO` guarda el resultado (PL/SQL o una tabla nueva)';
  if (m) return `la consulta trae \`${m[0].toUpperCase()}\`, que escribe`;
  for (const l of texto.split('\n').slice(1)) {
    const lm = l.trim().match(LINEA_PELIGROSA);
    if (lm) return `la consulta trae una línea que empieza con \`${lm[0].toUpperCase()}\``;
  }
  return null;
}

// Motivo por el que se niega una sentencia, o null si es de solo lectura.
export function revisarSentencia({ texto, tipo }) {
  const t = texto.replace(/^[\s(]+/, '');
  const inicio = primeraPalabra(t);
  if (!inicio) return 'hay una sentencia que no se reconoce como consulta';
  if (tipo === 'linea') {
    if (['DESC', 'DESCRIBE', 'SHOW', 'SHO', 'INFO', 'INFO+'].includes(inicio)) return null;
    if (inicio === 'SET') return revisarSet(t);
    if (inicio === 'EXIT' || inicio === 'QUIT') return palabra(['COMMIT']).test(t) ? `\`${inicio} COMMIT\` confirma una transacción` : null;
  }
  if (MOTIVO_INICIO.has(inicio)) return `\`${inicio.startsWith('@') ? t.split(/\s+/)[0] : inicio}\` ${MOTIVO_INICIO.get(inicio)}`;
  if (tipo === 'sql' && (inicio === 'SELECT' || inicio === 'WITH')) return revisarConsulta(t, inicio);
  return `\`${inicio}\` no es una consulta reconocida`;
}

// Motivo por el que se niega un texto SQL (una o varias sentencias), o null si es de solo lectura.
export function revisarSql(texto) {
  const limpio = limpiarSql(texto);
  if (limpio === null) return 'el SQL tiene un comentario, un literal o un nombre entre comillas sin cerrar';
  for (const s of sentenciasSql(limpio)) {
    const m = revisarSentencia(s);
    if (m) return m;
  }
  return null;
}

// ───────────────────────────── argumentos de la llamada ─────────────────────────────

function parsear(args) {
  if (typeof args !== 'string') return args;
  try { return JSON.parse(args); } catch { return args; }
}

function cadenas(v, salida = []) {
  if (typeof v === 'string') salida.push(v);
  else if (Array.isArray(v)) for (const x of v) cadenas(x, salida);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) cadenas(x, salida);
  return salida;
}

// Textos SQL de una herramienta SQL: los de las claves conocidas ({ sql: true }) o, si no hay ninguna,
// todos los demás valores salvo los metadatos ({ sql: false }), que solo se revisan por palabras.
export function textosSql(args) {
  const a = parsear(args);
  if (typeof a === 'string') return { textos: [a], sql: true };
  if (!a || typeof a !== 'object') return { textos: [], sql: true };
  const conClave = [];
  const otros = [];
  const visitar = (v, clave) => {
    if (Array.isArray(v)) { for (const x of v) visitar(x, clave); return; }
    if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) visitar(x, k); return; }
    if (typeof v !== 'string') return;
    const k = clave?.toLowerCase();
    if (k && CLAVES_SQL.has(k)) conClave.push(v);
    else if (!k || !CLAVES_META.has(k)) otros.push(v);
  };
  visitar(a, null);
  return conClave.length ? { textos: conClave, sql: true } : { textos: otros, sql: false };
}

// ───────────────────────────── terminal ─────────────────────────────

const CLAVES_COMANDO = ['command', 'cmd', 'commandLine', 'script'];
const SHELL_HERRAMIENTA = /terminal|shell|bash|powershell|pwsh|cmd|exec|run/i;
const MENCIONA_CLIENTE = /(?<![\w.-])(?:sql|sqlplus|sqlcl)(?:\.(?:exe|bat|cmd))?(?![\w-])/i;
const CLIENTES = new Set(['sql', 'sqlplus', 'sqlcl']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'pwsh', 'powershell', 'cmd', 'iex', 'invoke-expression']);
const ENVOLTORIOS = new Set(['env', 'sudo', 'command', 'nohup', 'time', 'exec', 'noglob', 'call', 'start', 'start-process', 'saps', '.']);
const AYUDA = /^(?:-v|-version|--version|-h|-help|--help|-\?|\/\?)$/i;
const HEREDOC = /<<-?\s*['"]?[A-Za-z_]|<<<|@["']\s*\r?\n/;
const PRODUCTORES = new Set(['echo', 'write-output', 'write', 'printf', 'write-host']);

// Comandos de terminal de la llamada (como la guardia de push): el campo command o parecido; en las
// herramientas de terminal, también input (escribir en una sesión abierta) y un toolArgs en texto.
export function comandosTerminal(payload) {
  const nombre = String(payload?.toolName ?? payload?.tool_name ?? '');
  const args = parsear(payload?.toolArgs ?? payload?.tool_input);
  const esShell = SHELL_HERRAMIENTA.test(nombre);
  if (typeof args === 'string') return esShell ? [args] : [];
  if (!args || typeof args !== 'object') return [];
  const claves = esShell ? [...CLAVES_COMANDO, 'input'] : CLAVES_COMANDO;
  return claves.map((k) => args[k]).filter((v) => typeof v === 'string' && v.trim());
}

// Segmentos de un comando de bash o PowerShell, con sus palabras y si reciben por una tubería (|) la salida
// del segmento anterior. Es una aproximación, como la de la guardia de push (cada regla es autónoma, para que
// un fallo de carga no arrastre a las demás). Cada palabra dice si tuvo comillas y cuáles (" o ').
export function segmentosTerminal(comando) {
  const segs = [];
  let palabras = [];
  let actual = '';
  let hay = false;
  let citada = null;
  let comilla = null;
  let tuberia = false;
  const cerrarPalabra = () => {
    if (hay) palabras.push({ texto: actual, citada: Boolean(citada), comillas: citada });
    actual = ''; hay = false; citada = null;
  };
  const cerrarSegmento = (sigueTuberia) => {
    cerrarPalabra();
    if (palabras.length) { segs.push({ palabras, tuberia }); tuberia = sigueTuberia; } else tuberia ||= sigueTuberia;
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
    if (c === '"' || c === "'") { comilla = c; hay = true; citada ??= c; continue; }
    if (c === '|') {
      if (comando[i + 1] === '|') { i++; cerrarSegmento(false); } else cerrarSegmento(true);
      continue;
    }
    if (';&\n\r(){}'.includes(c)) { cerrarSegmento(false); continue; }
    if (/\s/.test(c)) { cerrarPalabra(); continue; }
    actual += c;
    hay = true;
  }
  cerrarSegmento(false);
  return segs;
}

const base = (t) => t.split(/[\\/]/).pop().toLowerCase().replace(/\.(?:exe|bat|cmd|ps1)$/, '');

// Índice de la palabra que es el comando del segmento, saltando envoltorios (env, sudo, Start-Process…),
// asignaciones (X=1, $r = …) y las opciones de los envoltorios.
function indiceComando(palabras) {
  let k = 0;
  while (k < palabras.length) {
    const t = palabras[k].texto;
    if (!palabras[k].citada && /^[A-Za-z_]\w*=/.test(t)) { k++; continue; }
    if (/^\$[\w:]+$/.test(t) && palabras[k + 1]?.texto === '=') { k += 2; continue; }
    if (!palabras[k].citada && ENVOLTORIOS.has(t.toLowerCase())) {
      k++;
      while (k < palabras.length && !palabras[k].citada && /^[-/]/.test(palabras[k].texto)) k++;
      continue;
    }
    return k;
  }
  return -1;
}

// SQL que un segmento le pasa por la tubería al cliente: echo, printf, Write-Output o un texto entre
// comillas (PowerShell). null si no se puede saber (un archivo, una variable, otro programa).
function textoProductor(seg) {
  const ws = seg.palabras;
  const desescapar = (t) => t.replace(/\\n|`n/g, '\n');
  // Una variable sin comillas o dentro de comillas dobles se expande: su contenido no se ve.
  const variable = (w) => (w.citada ? w.comillas === '"' && /\$[\w{(]/.test(w.texto) : /\$[\w{(]/.test(w.texto));
  if (ws[0].citada) {
    if (ws.some(variable)) return null;
    return desescapar(ws.map((w) => w.texto.replace(/,$/, '')).join('\n'));
  }
  if (!PRODUCTORES.has(base(ws[0].texto))) return null;
  const resto = ws.slice(1).filter((w) => w.citada || !/^-[A-Za-z]+$/.test(w.texto));
  if (resto.some(variable)) return null;
  return desescapar(resto.map((w) => w.texto.replace(/,$/, '')).join(' '));
}

function revisarInvocacion(cliente, args, seg, previo, comando) {
  if (args.length && args.every((a) => AYUDA.test(a))) return null;
  const script = args.find((a) => a.startsWith('@'));
  if (script) return `\`${cliente} ${script}\` ejecuta un script de contenido desconocido (@)`;
  if (HEREDOC.test(comando)) return `\`${cliente}\` recibe el SQL por un heredoc`;
  if (args.some((a) => /^\d*<(?!<)/.test(a))) return `\`${cliente}\` lee el SQL de un archivo (<)`;
  if (seg.tuberia) {
    const texto = previo ? textoProductor(previo) : null;
    if (texto === null) return `no se puede determinar el SQL que recibe \`${cliente}\` por la tubería`;
    const m = revisarSql(texto);
    return m ? `${m} (en el SQL que recibe \`${cliente}\` por la tubería)` : null;
  }
  return `no se puede determinar el SQL que ejecutaría \`${cliente}\` (sesión interactiva o script)`;
}

// Motivo por el que se niega un comando de terminal que invoca sql, sqlplus o sqlcl, o null.
export function revisarTerminal(comando, profundidad = 0) {
  if (!MENCIONA_CLIENTE.test(comando) || profundidad > 3) return null;
  // Continuaciones de línea de bash (\) y de PowerShell (`).
  const normal = comando.replace(/[\\`]\r?\n/g, ' ');
  const segs = segmentosTerminal(normal);
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const k = indiceComando(seg.palabras);
    if (k < 0) continue;
    const nombre = base(seg.palabras[k].texto);
    if (SHELLS.has(nombre)) {
      // bash -c "sqlplus …", pwsh -Command "…", cmd /c sql …: se revisa lo que ejecuta el shell.
      const resto = seg.palabras.slice(k + 1);
      for (const w of resto) {
        if (w.citada && MENCIONA_CLIENTE.test(w.texto)) {
          const m = revisarTerminal(w.texto, profundidad + 1);
          if (m) return m;
        }
      }
      const ic = resto.findIndex((w) => !w.citada && /^[-/](?:c|k|command)$/i.test(w.texto));
      const sueltas = (ic >= 0 ? resto.slice(ic + 1) : resto).filter((w) => !w.citada).map((w) => w.texto).join(' ');
      if (MENCIONA_CLIENTE.test(sueltas)) {
        const m = revisarTerminal(sueltas, profundidad + 1);
        if (m) return m;
      }
      continue;
    }
    if (!CLIENTES.has(nombre)) continue;
    const args = seg.palabras.slice(k + 1).map((w) => w.texto);
    const m = revisarInvocacion(nombre, args, seg, segs[i - 1], normal);
    if (m) return m;
  }
  return null;
}

// ───────────────────────────── decisión ─────────────────────────────

// Devuelve la denegación, o null si la llamada no escribe en la BD (o no es SQL).
export function decidirSql(payload) {
  const herramienta = String(payload?.toolName ?? payload?.tool_name ?? '');
  const args = payload?.toolArgs ?? payload?.tool_input;
  if (HERRAMIENTA_SQL.test(herramienta)) {
    if (HERRAMIENTA_SIN_SQL.test(herramienta) || HERRAMIENTA_SESION.test(herramienta)) return null;
    const { textos, sql } = textosSql(args);
    for (const t of textos) {
      if (!sql) {
        const m = t.match(ESCRITURA_SQL);
        if (m) return denegarSql(`\`${herramienta}\` recibe \`${m[0].toUpperCase()}\``);
        continue;
      }
      const m = revisarSql(t);
      if (m) return denegarSql(m);
    }
    return null;
  }
  for (const comando of comandosTerminal(payload)) {
    const m = revisarTerminal(comando);
    if (m) return denegarSql(m);
  }
  return null;
}
