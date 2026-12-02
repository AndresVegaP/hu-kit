#!/usr/bin/env node
// Azure DevOps para el kit HU por REST: lee la HU y escribe tasks, estados, story points, comentarios y test
// cases. Sin LLM y sin dependencias (Node >= 26, fetch). Vive en el plugin `hu` (<plugin>/scripts/ado.mjs).
//
// Lectura:
//   node <plugin>/scripts/ado.mjs check
//        → organización, proyecto, usuario (nombre visible), método de autenticación (pat o az), campos, tipos
//          de HU, estados del ciclo del equipo (ado.estados) verificados en cada tipo, actividades y test plan
//          (si ado.testPlan tiene plan y suite, verifica que la suite exista). Nunca el token.
//   node <plugin>/scripts/ado.mjs hu <id> [--salida <archivo.json>]
//        → la HU: tipo, título, estado, story points, iteración, área, asignado, tags, descripción y
//          criterios de aceptación en texto, hijos [{id, tipo, titulo, estado, actividad}], padre,
//          relaciones (Tested By, Related...), enlaces de git (ramas, PR y commits) y la url web. La actividad
//          de cada hijo sale de ado.fields.activity (Microsoft.VSTS.Common.Activity por defecto; null si no
//          tiene). Si ese campo no existe en el proyecto, los hijos van con actividad null y un aviso.
//   node <plugin>/scripts/ado.mjs comentarios <id> [--top 50] [--salida <archivo.json>]
//        → {id, total, comentarios: [{id, autor, fecha, texto}]}: los comentarios del work item, del más nuevo
//          al más viejo, hasta --top (50 por defecto, máximo 1000; pide las páginas que hagan falta con
//          continuationToken). autor es el nombre visible; texto, el HTML del comentario en texto; total, los
//          comentarios que tiene el work item (puede ser mayor que los devueltos: sube --top).
//   node <plugin>/scripts/ado.mjs backlog [--iteration "Proyecto\Sprint 26.4.3"] [--mine] [--top 200]
//        → las HU (tipos de ado.huTypes) de la iteración, en el orden del backlog. Sin --iteration, la
//          iteración actual del equipo (@CurrentIteration, con ado.team o el equipo por defecto).
//   --salida (hu y comentarios) escribe el JSON en ese archivo (.json, UTF-8 sin BOM, también desde la
//   PowerShell 5.1; crea la carpeta si falta) y por stdout responde {ok, salida, id} (y el aviso de hu, si
//   hay), con salida = la ruta absoluta. Si el comando falla, el error sale por stdout y el archivo no se toca.
//
// Escritura (todas validan el texto con lib/publicable.mjs antes de salir a la red y aceptan --dry-run). Los
// comentarios <!-- ... --> del markdown de --archivo se quitan antes de validarlo, igual que antes de
// convertirlo a HTML: una nota de plantilla olvidada no rechaza el texto y tampoco se publica.
//   node <plugin>/scripts/ado.mjs task-crear <huId> --tipo analisis|desarrollo|documentacion|certificacion
//        --titulo "<t>" --archivo <md> [--asignar-a-mi] [--activar]
//        → {id, url, titulo, estado}. Task hija de la HU, con su área y su iteración, la actividad de
//          ado.actividades y la descripción del markdown convertida a HTML. --activar la crea en
//          ado.estados.task.activa.
//   node <plugin>/scripts/ado.mjs actualizar <id> [--estado <lógico>] [--sp <n>] [--asignar-a-mi]
//        → {id, estado, sp, asignado}. El estado lógico se traduce con ado.estados según el tipo: una HU
//          (ado.huTypes) acepta activa|cerrada; una Task, porHacer|activa|cerrada. --sp solo en una HU. Si
//          no hay nada que cambiar, no escribe y agrega "sinCambios": true.
//   node <plugin>/scripts/ado.mjs comentar <id> --archivo <md>
//        → {id, comentarioId, url}. El comentario va en HTML; url es la página del work item.
//   node <plugin>/scripts/ado.mjs testcase-crear <huId> --titulo "<t>" --pasos <archivo.json> [--plan <id>]
//        [--suite <id>]
//        → {id, url, enSuite}. Test Case con los pasos ([{accion, esperado}], texto plano: se respetan los
//          saltos de línea y la sangría) en Microsoft.VSTS.TCM.Steps, vinculado a la HU como Tested By. Con
//          plan y suite (argumentos o ado.testPlan) lo agrega a la suite.
//   --dry-run imprime {dryRun: true, ..., peticiones: [{metodo, url, contentType, cuerpo}]} con lo que
//   mandaría, sin escribir (sí lee: la HU, el work item o tu usuario). Ahí tu usuario se muestra con su
//   nombre visible.
//   Si la conexión se corta después de enviar una escritura (timeout de 30 s, corte o reinicio), ADO pudo
//   haberla aplicado: sale con causa "incierto" (exit 2) y "verificar", el comando de lectura que lo
//   comprueba (hu <huId> para task-crear y testcase-crear, comentarios <id> --top 5 para comentar). No se
//   repite a ciegas: task-crear, testcase-crear y comentar no son idempotentes. Si no hubo conexión, es "red".
//   En todos: [--config <archivo>] (por defecto <plugin>/config/equipo.json, o la variable HU_EQUIPO_CONFIG).
//
// Opciones: --clave valor o --clave=valor; las banderas (--dry-run, --activar, --asignar-a-mi, --mine) van
// solas. Una opción desconocida o de otro comando (--dryrun), una bandera con valor (--dry-run=true), una
// opción sin valor o repetida y un argumento suelto de más dan exit 1 (uso) antes de salir a la red.
//
// Rutas permitidas: GET (todas las lecturas, incluida GET workItems/<id>/comments de `comentarios`); POST a
// wiql y workitemsbatch (consultas); y, solo en los comandos de escritura, POST workitems/$<tipo>, PATCH
// workitems/<id>, POST workItems/<id>/comments y POST testplan/Plans/<plan>/Suites/<suite>/TestCase. Cualquier
// otro método o ruta se rechaza antes de salir a la red.
//
// Configuración: config/equipo.json (ado.organization, project, team, apiVersion, fields, huTypes, estados,
// actividades, testPlan y publicacion.frasesProhibidas; una clave ausente toma su valor por defecto). Mandan
// sobre el archivo HU_ADO_ORG, HU_ADO_PROJECT y HU_ADO_BASE_URL (por defecto https://dev.azure.com/<org>;
// http solo hacia localhost, para los tests).
//
// Autenticación, en este orden: un PAT en HU_ADO_PAT o AZURE_DEVOPS_EXT_PAT (Basic) o el Azure CLI
// (az account get-access-token, Bearer). El token nunca se imprime, ni en los errores: se redacta.
//
// Salida: JSON compacto en stdout. Exit 0 ok · 1 error de uso o el work item no existe · 2 configuración,
// autenticación, permisos, red, escritura incierta o error del servicio (lo resuelve un humano) · 3 texto no
// publicable (nada se envió). Los errores son {"error": "...", "causa": "uso|no-existe|configuracion|
// autenticacion|permiso|red|incierto|servicio|interno|publicable"}; el de publicable (texto no publicable)
// trae "problemas": [{campo, regla, fragmento, linea}] y el de incierto, "verificar".

import { readFileSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { revisarPublicable, describirProblemas, quitarComentariosHtml, FRASES_POR_DEFECTO } from './lib/publicable.mjs';

// quitarComentariosHtml vive en lib/publicable.mjs (la usa también pr.mjs); se reexporta por compatibilidad.
export { quitarComentariosHtml };

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const CONFIG_POR_DEFECTO = resolve(SCRIPT_DIR, '../config/equipo.json');
const WIN = process.platform === 'win32';

// Recurso de Azure DevOps en Entra ID: el token de az se pide para este recurso y no para otro.
const RECURSO_ADO = '499b84ac-1321-427f-aa17-267ca6975798';
const VARIABLES_PAT = ['HU_ADO_PAT', 'AZURE_DEVOPS_EXT_PAT'];
const TIMEOUT_MS = 30_000;
const TIMEOUT_AZ_MS = 60_000;
const LOTE = 200; // máximo de ids por llamada a workitemsbatch
const TOP_POR_DEFECTO = 200;
const TOP_COMENTARIOS = 50;
const PAGINA_COMENTARIOS = 200; // máximo de $top por página en el API de comentarios
const MAX_TOP = 1000;
const MAX_DETALLE = 300;
const MAX_TITULO = 255; // límite de System.Title en ADO
const MAX_ARCHIVO = 512 * 1024;
const MAX_PASOS = 100;
const MAX_SP = 1000;
const JSON_PATCH = 'application/json-patch+json';

const POR_DEFECTO = {
  apiVersion: '7.1',
  campos: {
    storyPoints: 'Microsoft.VSTS.Scheduling.StoryPoints',
    acceptanceCriteria: 'Microsoft.VSTS.Common.AcceptanceCriteria',
    backlogPriority: 'Microsoft.VSTS.Common.BacklogPriority',
    activity: 'Microsoft.VSTS.Common.Activity',
  },
  huTypes: ['User Story', 'Product Backlog Item', 'Bug'],
  estados: {
    hu: { activa: 'Active', cerrada: 'Accepted' },
    task: { porHacer: 'To Do', activa: 'Active', cerrada: 'Accepted' },
  },
  actividades: { analisis: 'Requirements', desarrollo: 'Development', documentacion: 'Documentation', certificacion: 'Testing' },
};

const TIPOS_TASK = Object.keys(POR_DEFECTO.actividades);

// Lo único que se envía con POST sin ser una escritura: consultas de lectura.
const POST_DE_LECTURA = /\/_apis\/wit\/(?:wiql|workitemsbatch)$/i;

// Las únicas escrituras: crear y actualizar work items, comentar y agregar un test case a una suite.
const ESCRITURAS = [
  { metodo: 'POST', ruta: /\/_apis\/wit\/workitems\/\$[^/]+$/i },
  { metodo: 'PATCH', ruta: /\/_apis\/wit\/workitems\/\d+$/i },
  { metodo: 'POST', ruta: /\/_apis\/wit\/workitems\/\d+\/comments$/i },
  { metodo: 'POST', ruta: /\/_apis\/testplan\/plans\/\d+\/suites\/\d+\/testcase$/i },
];

const CAMPOS_RESUMEN = ['System.Id', 'System.WorkItemType', 'System.Title', 'System.State'];

// Relaciones entre work items que se informan (el padre y los hijos van aparte).
const RELACIONES = {
  'System.LinkTypes.Hierarchy-Forward': 'Child',
  'System.LinkTypes.Hierarchy-Reverse': 'Parent',
  'Microsoft.VSTS.Common.TestedBy-Forward': 'Tested By',
  'Microsoft.VSTS.Common.TestedBy-Reverse': 'Tests',
  'System.LinkTypes.Related': 'Related',
  'System.LinkTypes.Dependency-Forward': 'Successor',
  'System.LinkTypes.Dependency-Reverse': 'Predecessor',
  'System.LinkTypes.Duplicate-Forward': 'Duplicate',
  'System.LinkTypes.Duplicate-Reverse': 'Duplicate Of',
};

const SALIDA_POR_CAUSA = {
  uso: 1, 'no-existe': 1, configuracion: 2, autenticacion: 2, permiso: 2, red: 2, incierto: 2, servicio: 2, interno: 2, publicable: 3,
};

// Error con causa: decide el código de salida y lo que la skill le explica al dev.
class ErrorAdo extends Error {
  constructor(causa, mensaje, extra = {}) {
    super(mensaje);
    this.causa = causa;
    this.extra = extra;
  }
}

// ───────────────────────────── secretos y datos privados ─────────────────────────────

const secretos = new Set();
const privados = new Map(); // valor → reemplazo (la cuenta del dev se muestra con su nombre visible)

// Registra un token y sus formas habituales (base64 de la cabecera Basic, url, JSON) para redactarlas.
function registrarSecreto(valor) {
  if (typeof valor !== 'string' || valor.length < 4) return;
  for (const v of [valor, Buffer.from(`:${valor}`).toString('base64'), Buffer.from(valor).toString('base64'),
    encodeURIComponent(valor), JSON.stringify(valor).slice(1, -1)]) secretos.add(v);
}

function registrarPrivado(valor, reemplazo) {
  if (typeof valor !== 'string' || valor.length < 3 || !reemplazo) return;
  privados.set(JSON.stringify(valor).slice(1, -1), JSON.stringify(reemplazo).slice(1, -1));
}

export function redactar(texto) {
  let t = String(texto);
  for (const s of [...secretos].sort((a, b) => b.length - a.length)) t = t.split(s).join('[REDACTADO]');
  for (const [valor, reemplazo] of privados) t = t.split(valor).join(reemplazo);
  return t.replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._~-]{20,}/gi, '$1 [REDACTADO]');
}

// Toda salida pasa por aquí: JSON compacto y redactado.
function emitir(obj, codigo = 0) {
  process.stdout.write(`${redactar(JSON.stringify(obj))}\n`);
  process.exitCode = codigo;
  return obj;
}

// --salida de hu y comentarios: la ruta absoluta del archivo .json, o null sin --salida. Se valida antes de
// salir a la red.
function rutaSalida(flags, uso) {
  if (flags.salida === undefined) return null;
  const valor = typeof flags.salida === 'string' ? flags.salida.trim() : '';
  if (!valor) throw new ErrorAdo('uso', `Falta el archivo de --salida. ${uso}`);
  if (!/\.json$/i.test(valor)) throw new ErrorAdo('uso', `--salida debe ser un archivo .json (${valor}). ${uso}`);
  return resolve(valor);
}

// Sin --salida, el JSON va a stdout. Con --salida, va al archivo, redactado igual que stdout y en UTF-8 sin
// BOM (lo lee contexto.mjs, también si el agente corre en la PowerShell 5.1, donde ">" escribe UTF-16), y
// stdout solo dice dónde quedó: {ok, salida, id} y el aviso, si hay.
function emitirOGuardar(obj, ruta) {
  if (!ruta) return emitir(obj);
  try {
    mkdirSync(dirname(ruta), { recursive: true });
    writeFileSync(ruta, `${redactar(JSON.stringify(obj))}\n`, 'utf8');
  } catch (e) {
    const causa = ['ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'EINVAL'].includes(e?.code) ? 'uso' : 'interno';
    throw new ErrorAdo(causa, `No se pudo escribir el archivo de --salida (${ruta}): ${e?.code ?? e?.message}.`);
  }
  return emitir({ ok: true, salida: ruta, id: obj.id, ...(obj.aviso ? { aviso: obj.aviso } : {}) });
}

const recortar = (s, n = MAX_DETALLE) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

// ───────────────────────────── HTML → texto ─────────────────────────────

const ENTIDADES = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', uuml: 'ü', ntilde: 'ñ',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Uuml: 'Ü', Ntilde: 'Ñ',
  agrave: 'à', egrave: 'è', ograve: 'ò', ccedil: 'ç', Ccedil: 'Ç', ordm: 'º', ordf: 'ª',
  iquest: '¿', iexcl: '¡', laquo: '«', raquo: '»', ndash: '–', mdash: '—', hellip: '…', bull: '•',
  middot: '·', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™',
  deg: '°', euro: '€', times: '×', rarr: '→', larr: '←', check: '✓', zwj: '', zwnj: '', shy: '',
};

export function decodificarEntidades(texto) {
  return String(texto).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (cp === 160) return ' ';
      try { return String.fromCodePoint(cp); } catch { return m; }
    }
    return ENTIDADES[e] ?? ENTIDADES[e.toLowerCase()] ?? m;
  });
}

function atributo(attrs, nombre) {
  const m = attrs.match(new RegExp(`(?:^|\\s)${nombre}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? decodificarEntidades(m[1] ?? m[2] ?? m[3] ?? '') : null;
}

const BLOQUES = new Set(['div', 'section', 'article', 'header', 'footer', 'main', 'nav', 'aside', 'figure', 'figcaption', 'dl', 'dt', 'dd', 'address']);

// Convierte el HTML de ADO (descripción, criterios) en texto con markdown simple: párrafos, saltos,
// títulos, listas (anidadas, numeradas o no), tablas con "|", enlaces "texto (url)" e imágenes como
// [imagen]. Decodifica las entidades. No interpreta estilos.
export function htmlATexto(html) {
  if (html == null) return null;
  const fuente = String(html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, '');
  let out = '';
  const listas = [];
  let pre = 0;
  let enlace = null;

  const finDeLinea = () => out === '' || /\n[ \t]*$/.test(out);
  const asegurar = (n) => {
    out = out.replace(/[ \t]+$/, '');
    if (!out) return;
    const actuales = out.match(/\n*$/)[0].length;
    if (actuales < n) out += '\n'.repeat(n - actuales);
  };
  const texto = (t) => {
    if (!t) return;
    let v = decodificarEntidades(t);
    if (!pre) {
      v = v.replace(/\s+/g, ' ');
      if (finDeLinea() || out.endsWith(' ')) v = v.replace(/^ +/, '');
    }
    out += v;
  };

  const ETIQUETA = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let ultimo = 0;
  for (const m of fuente.matchAll(ETIQUETA)) {
    texto(fuente.slice(ultimo, m.index));
    ultimo = m.index + m[0].length;
    const cierre = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrs = m[3] ?? '';
    if (/^h[1-6]$/.test(tag)) {
      asegurar(2);
      if (!cierre) out += `${'#'.repeat(Number(tag[1]))} `;
      continue;
    }
    switch (tag) {
      case 'br':
        out = `${out.replace(/[ \t]+$/, '')}\n`;
        break;
      case 'p': case 'blockquote': case 'table':
        asegurar(2);
        break;
      case 'ul': case 'ol':
        if (cierre) { listas.pop(); asegurar(listas.length ? 1 : 2); } else { asegurar(listas.length ? 1 : 2); listas.push({ tipo: tag, n: 0 }); }
        break;
      case 'li':
        asegurar(1);
        if (!cierre) {
          const lista = listas[listas.length - 1];
          out += `${'  '.repeat(Math.max(0, listas.length - 1))}${lista?.tipo === 'ol' ? `${++lista.n}.` : '-'} `;
        }
        break;
      case 'tr':
        asegurar(1);
        break;
      case 'td': case 'th':
        if (!cierre && !finDeLinea()) out = `${out.replace(/[ \t]+$/, '')} | `;
        break;
      case 'pre':
        asegurar(2);
        pre = cierre ? Math.max(0, pre - 1) : pre + 1;
        break;
      case 'hr':
        asegurar(2);
        out += '---';
        asegurar(2);
        break;
      case 'img': {
        const alt = atributo(attrs, 'alt');
        out += alt ? `[imagen: ${alt}]` : '[imagen]';
        break;
      }
      case 'a':
        if (!cierre) enlace = { href: atributo(attrs, 'href'), inicio: out.length };
        else if (enlace) {
          const visible = out.slice(enlace.inicio).trim();
          if (enlace.href && /^https?:\/\//i.test(enlace.href) && enlace.href !== visible) out += ` (${enlace.href})`;
          enlace = null;
        }
        break;
      default:
        if (BLOQUES.has(tag)) asegurar(1);
    }
  }
  texto(fuente.slice(ultimo));
  return out
    .split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '');
}

// ───────────────────────────── markdown → HTML ─────────────────────────────

const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const URL_SEGURA = /^(?:https?:\/\/|mailto:)/i;

function enfasis(s) {
  return s
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>')
    .replace(/(?<![\p{L}\p{N}_])__(?=\S)([\s\S]*?\S)__(?![\p{L}\p{N}_])/gu, '<strong>$1</strong>')
    .replace(/(?<![*\p{L}\p{N}])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?![*\p{L}\p{N}])/gu, '<em>$1</em>')
    .replace(/(?<![\p{L}\p{N}_])_([^\s_](?:[^_\n]*?[^\s_])?)_(?![\p{L}\p{N}_])/gu, '<em>$1</em>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
}

// Formato en línea: código, escapes con \, enlaces (solo http, https y mailto), URL sueltas, negrita,
// cursiva y tachado. Todo el texto se escapa: el HTML que trae el markdown se muestra, no se interpreta.
function enLinea(texto) {
  const guardados = [];
  const guardar = (html) => `\u0000${guardados.push(html) - 1}\u0000`;
  let t = String(texto).replace(/\u0000/g, '');
  t = t.replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (_m, _c, codigo) => guardar(`<code>${escHtml(codigo.replace(/^ ([\s\S]*) $/, '$1'))}</code>`));
  t = t.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, (_m, c) => guardar(escHtml(c)));
  t = escHtml(t);
  // La URL admite un nivel de paréntesis balanceados (https://es.wikipedia.org/wiki/Pago_(finanzas)).
  t = t.replace(/(!?)\[([^\]\n]+)\]\(\s*((?:[^()\s]|\([^()\s]*\))+)(?:\s+&quot;[^\n]*?&quot;)?\s*\)/g, (_m, imagen, txt, url) => {
    const visible = enfasis(imagen ? `imagen: ${txt}` : txt);
    return URL_SEGURA.test(url) ? guardar(`<a href="${url}">${visible}</a>`) : `${visible} (${url})`;
  });
  t = t.replace(/&lt;((?:https?:\/\/|mailto:)[^\s]*?)&gt;/gi, (_m, url) => guardar(`<a href="${url}">${url}</a>`));
  t = t.replace(/(^|[\s(])(https?:\/\/[^\s<\u0000]*[^\s<\u0000.,;:!?)'"*_])/g, (_m, antes, url) => `${antes}${guardar(`<a href="${url}">${url}</a>`)}`);
  t = enfasis(t);
  while (/\u0000\d+\u0000/.test(t)) t = t.replace(/\u0000(\d+)\u0000/g, (_m, n) => guardados[Number(n)]);
  return t;
}

const RE_CERCA = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const RE_TITULO = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RE_HR = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const RE_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const RE_CITA = /^ {0,3}>[ \t]?(.*)$/;
const RE_SEPARADOR = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

const ancho = (espacios) => [...espacios].reduce((n, c) => n + (c === '\t' ? 4 : 1), 0);
const sangriaDe = (l) => ancho(l.match(/^[ \t]*/)[0]);
const esItem = (l) => !RE_HR.test(l) && RE_ITEM.test(l);
const esTabla = (lineas, i) => lineas[i].includes('|') && i + 1 < lineas.length && lineas[i + 1].includes('|') && RE_SEPARADOR.test(lineas[i + 1]);

function inicioDeBloque(lineas, i) {
  const l = lineas[i];
  return RE_CERCA.test(l) || RE_TITULO.test(l) || RE_HR.test(l) || RE_CITA.test(l) || RE_ITEM.test(l) || esTabla(lineas, i);
}

function quitarSangria(l, n) {
  const expandida = l.replace(/^[ \t]+/, (s) => ' '.repeat(ancho(s)));
  return expandida.slice(Math.min(n, sangriaDe(expandida)));
}

function celdas(l) {
  let s = l.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim());
}

function arbol(items) {
  const raiz = { indent: -1, hijos: [] };
  const pila = [raiz];
  for (const it of items) {
    while (pila.length > 1 && pila[pila.length - 1].indent >= it.indent) pila.pop();
    pila[pila.length - 1].hijos.push(it);
    pila.push(it);
  }
  return raiz.hijos;
}

function renderItems(items) {
  const grupos = [];
  for (const it of items) {
    const g = grupos[grupos.length - 1];
    if (g && g.ordenado === it.ordenado) g.items.push(it); else grupos.push({ ordenado: it.ordenado, inicio: it.inicio, items: [it] });
  }
  return grupos.map((g) => {
    const tag = g.ordenado ? 'ol' : 'ul';
    const inicio = g.ordenado && g.inicio !== 1 ? ` start="${g.inicio}"` : '';
    return `<${tag}${inicio}>${g.items.map(renderItem).join('')}</${tag}>`;
  }).join('');
}

function renderItem(it) {
  let lineas = it.lineas;
  let marca = '';
  const casilla = lineas[0].match(/^\[([ xX])\][ \t]+(.*)$/);
  if (casilla) {
    marca = casilla[1] === ' ' ? '☐ ' : '☑ ';
    lineas = [casilla[2], ...lineas.slice(1)];
  }
  const partes = bloques(lineas);
  let html = partes.join('');
  if (partes.length === 1 && /^<p>[\s\S]*<\/p>$/.test(partes[0])) html = partes[0].slice(3, -4);
  return `<li>${marca}${html}${renderItems(it.hijos)}</li>`;
}

function lista(lineas, inicio) {
  const items = [];
  let i = inicio;
  while (i < lineas.length) {
    const l = lineas[i];
    const m = esItem(l) ? l.match(RE_ITEM) : null;
    if (m) {
      const indent = ancho(m[1]);
      items.push({ indent, contenido: indent + m[2].length + 1, ordenado: /\d/.test(m[2]), inicio: Number.parseInt(m[2], 10), lineas: [m[3]], hijos: [] });
      i++;
      continue;
    }
    const ultimo = items[items.length - 1];
    if (!l.trim()) {
      let j = i + 1;
      while (j < lineas.length && !lineas[j].trim()) j++;
      const sigue = j < lineas.length && (esItem(lineas[j]) || sangriaDe(lineas[j]) >= 2);
      if (!sigue) break;
      if (!esItem(lineas[j])) ultimo.lineas.push('');
      i = j;
      continue;
    }
    if (sangriaDe(l) >= 2 || !inicioDeBloque(lineas, i)) {
      ultimo.lineas.push(quitarSangria(l, ultimo.contenido));
      i++;
      continue;
    }
    break;
  }
  return { html: renderItems(arbol(items)), siguiente: i };
}

function bloques(lineas) {
  const out = [];
  let i = 0;
  while (i < lineas.length) {
    const l = lineas[i];
    if (!l.trim()) { i++; continue; }
    let m = l.match(RE_CERCA);
    if (m) {
      const cerca = m[1];
      const codigo = [];
      i++;
      const cierre = new RegExp(`^ {0,3}${cerca[0]}{${cerca.length},}[ \\t]*$`); // ` y ~ no son especiales en una regex
      while (i < lineas.length && !cierre.test(lineas[i])) codigo.push(lineas[i++]);
      i++;
      out.push(`<pre><code>${escHtml(codigo.join('\n'))}</code></pre>`);
      continue;
    }
    m = l.match(RE_TITULO);
    if (m) {
      const n = m[1].length;
      out.push(`<h${n}>${enLinea(m[2] ?? '')}</h${n}>`);
      i++;
      continue;
    }
    if (RE_HR.test(l)) { out.push('<hr>'); i++; continue; }
    if (esTabla(lineas, i)) {
      const cabecera = celdas(l);
      const filas = [];
      i += 2;
      while (i < lineas.length && lineas[i].trim() && lineas[i].includes('|')) filas.push(celdas(lineas[i++]));
      const fila = (cs, tag) => `<tr>${cabecera.map((_c, k) => `<${tag}>${enLinea(cs[k] ?? '')}</${tag}>`).join('')}</tr>`;
      out.push(`<table><thead>${fila(cabecera, 'th')}</thead><tbody>${filas.map((f) => fila(f, 'td')).join('')}</tbody></table>`);
      continue;
    }
    if (RE_CITA.test(l)) {
      const citadas = [];
      while (i < lineas.length && RE_CITA.test(lineas[i])) citadas.push(lineas[i++].match(RE_CITA)[1]);
      out.push(`<blockquote>${bloques(citadas).join('')}</blockquote>`);
      continue;
    }
    if (esItem(l)) {
      const r = lista(lineas, i);
      out.push(r.html);
      i = r.siguiente;
      continue;
    }
    const parrafo = [l.trim()];
    i++;
    while (i < lineas.length && lineas[i].trim() && !inicioDeBloque(lineas, i)) parrafo.push(lineas[i++].trim());
    out.push(`<p>${parrafo.map(enLinea).join('<br>')}</p>`);
  }
  return out;
}

// Los comentarios <!-- ... --> de un markdown (las notas de las plantillas) los quita quitarComentariosHtml
// (lib/publicable.mjs). Es lo mismo que se valida (exigirPublicable) y lo que se convierte a HTML
// (markdownAHtml): lo que se revisa es lo que se publica.

// Convierte el markdown de las plantillas (títulos, párrafos, listas anidadas y con casillas, tablas, citas,
// código, enlaces, negrita, cursiva) en el HTML que muestran las descripciones y los comentarios de ADO.
// Los saltos de línea dentro de un párrafo se respetan (<br>). El HTML crudo se escapa y los comentarios
// <!-- --> se quitan (quitarComentariosHtml).
export function markdownAHtml(md) {
  return bloques(quitarComentariosHtml(md).split('\n')).join('');
}

// ───────────────────────────── pasos de un test case ─────────────────────────────

const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Texto plano de un paso en el HTML de ADO: respeta saltos de línea y sangría (un JSON se ve tal cual).
function htmlDePaso(texto) {
  const t = String(texto ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ').replace(/\s+$/, '');
  if (!t.trim()) return '';
  const lineas = t.split('\n').map((l) => escHtml(l).replace(/^ +/, (s) => '&nbsp;'.repeat(s.length)));
  return `<DIV><P>${lineas.join('<BR/>')}</P></DIV>`;
}

// Valor de Microsoft.VSTS.TCM.Steps: XML con un <step> por paso; cada uno lleva la acción y el resultado
// esperado como HTML escapado. Un paso con resultado esperado es ValidateStep (como los guarda ADO); sin él,
// ActionStep. Los ids empiezan en 2, como en los test cases creados desde la web.
export function pasosXml(pasos) {
  const cuerpo = pasos.map((p, k) => {
    const tipo = String(p.esperado ?? '').trim() ? 'ValidateStep' : 'ActionStep';
    return `<step id="${k + 2}" type="${tipo}"><parameterizedString isformatted="true">${escXml(htmlDePaso(p.accion))}</parameterizedString>`
      + `<parameterizedString isformatted="true">${escXml(htmlDePaso(p.esperado))}</parameterizedString><description/></step>`;
  }).join('');
  return `<steps id="0" last="${pasos.length + 1}">${cuerpo}</steps>`;
}

// ───────────────────────────── argumentos y configuración ─────────────────────────────

const BOOLEAN_FLAGS = new Set(['mine', 'asignar-a-mi', 'activar', 'dry-run']);

// --clave valor, --clave=valor y las banderas sin valor (BOOLEAN_FLAGS). El resto, argumentos sueltos. No
// decide nada: validarArgs rechaza lo que el comando no conoce.
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  const conIgual = new Set(); // claves escritas como --clave=valor
  const repetidas = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const igual = a.indexOf('=');
      const key = igual > 0 ? a.slice(2, igual) : a.slice(2);
      if (Object.hasOwn(flags, key)) repetidas.add(key);
      if (igual > 0) { flags[key] = a.slice(igual + 1); conIgual.add(key); continue; }
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(key) || next === undefined || next.startsWith('--')) flags[key] = true;
      else { flags[key] = next; i++; }
    } else positional.push(a);
  }
  return { positional, flags, conIgual, repetidas };
}

const normalizarOpcion = (k) => k.toLowerCase().replace(/[-_\s]/g, '');

// Rechaza (uso, exit 1, antes de leer la configuración o salir a la red) lo que el comando no conoce: una
// opción desconocida o de otro comando (--dryrun, --dry_run), una bandera con valor (--dry-run=true), una
// opción sin valor o repetida y los argumentos sueltos de más. Así una errata nunca convierte una
// simulación en una escritura real.
function validarArgs(comando, { positional, flags, conIgual, repetidas }) {
  const def = OPCIONES_DE[comando];
  const conocidas = ['config', ...def.opciones];
  const uso = def.uso;
  for (const clave of Object.keys(flags)) {
    if (!conocidas.includes(clave)) {
      const parecida = clave && conocidas.find((c) => normalizarOpcion(c) === normalizarOpcion(clave));
      const sugerencia = parecida ? ` ¿Quisiste decir --${parecida}?` : '';
      throw new ErrorAdo('uso', `Opción desconocida para ${comando}: --${clave}.${sugerencia} No se envió nada. ${uso}`);
    }
    if (repetidas.has(clave)) throw new ErrorAdo('uso', `La opción --${clave} está repetida. ${uso}`);
    if (BOOLEAN_FLAGS.has(clave)) {
      if (conIgual.has(clave)) throw new ErrorAdo('uso', `--${clave} no lleva valor: escríbela sola (--${clave}). No se envió nada. ${uso}`);
    } else if (flags[clave] === true || flags[clave] === '') {
      throw new ErrorAdo('uso', `Falta el valor de --${clave}. ${uso}`);
    }
  }
  if (positional.length > def.posicionales) {
    const sobra = positional.slice(def.posicionales).join(' ');
    throw new ErrorAdo('uso', `Argumento de más: ${sobra}. Un texto con espacios va entre comillas. ${uso}`);
  }
}

const variable = (nombre) => (process.env[nombre] ?? '').trim() || null;
const textoONull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
// Id positivo (número o texto con dígitos); cualquier otra cosa (null, true, "abc", 0) es null.
const enteroONull = (v) => ((typeof v === 'number' && Number.isInteger(v) && v > 0) || (typeof v === 'string' && /^\s*[1-9]\d*\s*$/.test(v)) ? Number(v) : null);

// "https://dev.azure.com/miorg/" o "https://miorg.visualstudio.com" también valen como organización.
function normalizarOrganizacion(org) {
  if (!org) return null;
  const vs = org.match(/^https?:\/\/([^./]+)\.visualstudio\.com/i);
  if (vs) return vs[1];
  return org.replace(/^https?:\/\/dev\.azure\.com\//i, '').replace(/\/+$/, '') || null;
}

// Valores por defecto con los textos que trae el archivo encima (una clave ausente o vacía no pisa nada).
function mezclarTextos(defecto, valor) {
  const out = { ...defecto };
  if (valor && typeof valor === 'object' && !Array.isArray(valor)) {
    for (const [k, v] of Object.entries(valor)) if (!k.startsWith('$') && textoONull(v)) out[k] = v.trim();
  }
  return out;
}

const HOST_LOCAL = /^(?:localhost|127\.0\.0\.1|\[::1\])$/i;

export function leerConfig(flags = {}) {
  const ruta = typeof flags.config === 'string' ? resolve(flags.config)
    : variable('HU_EQUIPO_CONFIG') ? resolve(variable('HU_EQUIPO_CONFIG')) : CONFIG_POR_DEFECTO;
  let texto;
  try { texto = readFileSync(ruta, 'utf8'); } catch {
    throw new ErrorAdo('configuracion', `No existe la configuración del equipo (${ruta}): debe estar en config/equipo.json del plugin.`, { config: ruta });
  }
  if (texto.charCodeAt(0) === 0xfeff) texto = texto.slice(1); // BOM que agrega el Bloc de notas
  let json;
  try { json = JSON.parse(texto); } catch (e) {
    throw new ErrorAdo('configuracion', `config/equipo.json no es JSON válido: ${e.message}`, { config: ruta });
  }
  const ado = json?.ado ?? {};
  const organizacion = normalizarOrganizacion(variable('HU_ADO_ORG') ?? textoONull(ado.organization));
  if (!organizacion) throw new ErrorAdo('configuracion', 'falta ado.organization: complétalo en config/equipo.json o con HU_ADO_ORG', { config: ruta });
  const proyecto = variable('HU_ADO_PROJECT') ?? textoONull(ado.project);
  if (!proyecto) throw new ErrorAdo('configuracion', 'falta ado.project: complétalo en config/equipo.json o con HU_ADO_PROJECT', { config: ruta });

  const baseUrl = (variable('HU_ADO_BASE_URL') ?? `https://dev.azure.com/${encodeURIComponent(organizacion)}`).replace(/\/+$/, '');
  let url;
  try { url = new URL(baseUrl); } catch {
    throw new ErrorAdo('configuracion', `HU_ADO_BASE_URL no es una URL válida: ${baseUrl}`, { config: ruta });
  }
  // El token viaja en cada pedido: nunca en claro hacia otra máquina.
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && HOST_LOCAL.test(url.hostname)))) {
    throw new ErrorAdo('configuracion', `HU_ADO_BASE_URL debe usar https (http solo hacia localhost): ${url.origin}`, { config: ruta });
  }

  const campos = mezclarTextos(POR_DEFECTO.campos, ado.fields);
  const huTypes = Array.isArray(ado.huTypes) && ado.huTypes.some(textoONull) ? ado.huTypes.filter(textoONull).map((t) => t.trim()) : POR_DEFECTO.huTypes;
  const frases = json?.publicacion?.frasesProhibidas;
  return {
    ruta,
    organizacion,
    proyecto,
    equipo: textoONull(ado.team),
    baseUrl,
    apiVersion: textoONull(ado.apiVersion) ?? POR_DEFECTO.apiVersion,
    campos,
    huTypes,
    estados: {
      hu: mezclarTextos(POR_DEFECTO.estados.hu, ado.estados?.hu),
      task: mezclarTextos(POR_DEFECTO.estados.task, ado.estados?.task),
    },
    actividades: mezclarTextos(POR_DEFECTO.actividades, ado.actividades),
    testPlan: { planId: enteroONull(ado.testPlan?.planId), suiteId: enteroONull(ado.testPlan?.suiteId) },
    frasesProhibidas: Array.isArray(frases) ? frases.filter((f) => typeof f === 'string' && f.trim()) : [...FRASES_POR_DEFECTO],
  };
}

// ───────────────────────────── autenticación ─────────────────────────────

// Lo que imprimen cmd y sh cuando az no está instalado (Windows en español o inglés, sh y bash).
const AZ_NO_ESTA = /no se reconoce como un comando|is not recognized as an internal|command not found|:\s*az:\s*not found/i;

export function obtenerCredencial() {
  for (const nombre of VARIABLES_PAT) {
    const pat = variable(nombre);
    if (pat) {
      registrarSecreto(pat);
      return { metodo: 'pat', variable: nombre, cabecera: `Basic ${Buffer.from(`:${pat}`).toString('base64')}` };
    }
  }
  const args = ['account', 'get-access-token', '--resource', RECURSO_ADO, '--query', 'accessToken', '-o', 'tsv'];
  const opciones = { encoding: 'utf8', timeout: TIMEOUT_AZ_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
  // En Windows az es un .cmd: necesita la shell. Va como una sola cadena fija (sin datos del usuario).
  const r = WIN ? spawnSync(`az ${args.join(' ')}`, { ...opciones, shell: true }) : spawnSync('az', args, opciones);
  const token = String(r.stdout ?? '').trim();
  if (r.status === 0) registrarSecreto(token);
  if (r.status === 0 && token && !/\s/.test(token)) return { metodo: 'az', variable: null, cabecera: `Bearer ${token}` };
  const stderr = String(r.stderr ?? '');
  const detalle = r.error?.code === 'ENOENT' || [127, 9009].includes(r.status) || AZ_NO_ESTA.test(stderr)
    ? 'no hay PAT y el Azure CLI (az) no está instalado o no está en el PATH'
    : r.error?.code === 'ETIMEDOUT' ? 'no hay PAT y az no respondió a tiempo'
      : `no hay PAT y az no entregó un token: ${recortar(redactar(stderr.split(/\r?\n/).find((l) => l.trim()) ?? `código ${r.status}`), 200)}`;
  throw new ErrorAdo('autenticacion', `Sin credenciales para Azure DevOps (${detalle}). El dev inicia sesión con "az login" o define HU_ADO_PAT en su terminal con un PAT de Work Items (Read & write; Test Management Read & write para los test cases). El agente nunca pide ni muestra el token.`);
}

// ───────────────────────────── HTTP ─────────────────────────────

// ¿Se puede mandar este método a esta ruta? Las lecturas son GET y pasan siempre, también desde un comando de
// lectura (hu, backlog, check, comentarios: GET workItems/<id>/comments). Las escrituras, solo a sus rutas y
// desde un comando de escritura: comentarios lee, pero no puede mandar el POST que comenta.
export function metodoPermitido(metodo, ruta, escritura = true) {
  if (metodo === 'GET') return true;
  if (metodo === 'POST' && POST_DE_LECTURA.test(ruta)) return true;
  return Boolean(escritura) && ESCRITURAS.some((e) => e.metodo === metodo && e.ruta.test(ruta));
}

// Fallas de red en las que el pedido no llegó a ADO: no hubo conexión (DNS, rechazo, sin ruta, certificado)
// o se agotó el tiempo de conexión. Con cualquier otra (el timeout de 30 s, un corte o un reinicio de la
// conexión), una escritura ya pudo haberse enviado y aplicado.
const SIN_ENVIAR = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT',
]);

/**
 * El error de una petición que no obtuvo respuesta. En una lectura (GET, wiql, workitemsbatch) o si no hubo
 * conexión, es "red": no se aplicó nada y se puede repetir. En una escritura que pudo haber llegado (timeout,
 * corte), es "incierto": ADO pudo haberla aplicado, y task-crear, testcase-crear y comentar no son
 * idempotentes. El mensaje dice cómo verificarlo (verificar: {comando, que}) y extra.verificar lleva el comando.
 */
export function errorDeConexion(metodo, ruta, host, e, verificar = null) {
  const codigo = e?.cause?.code ?? (e?.name === 'TimeoutError' ? 'timeout' : e?.message);
  const escribe = metodo !== 'GET' && !(metodo === 'POST' && POST_DE_LECTURA.test(ruta));
  if (escribe && !SIN_ENVIAR.has(codigo)) {
    const como = verificar?.comando ? `corre "${verificar.comando}" y ${verificar.que}` : verificar?.que ?? 'revisa en Azure DevOps si el cambio ya está';
    return new ErrorAdo('incierto', `Se perdió la conexión con ${host} (${codigo}) después de enviar la escritura: Azure DevOps pudo haberla aplicado. No la repitas a ciegas: ${como}.`,
      verificar?.comando ? { verificar: verificar.comando } : {});
  }
  return new ErrorAdo('red', `No se pudo conectar con ${host} (${codigo}). Revisa la red, la VPN o HU_ADO_BASE_URL.`);
}

async function pedir(ctx, metodo, url, cuerpo, tipo = 'application/json', verificar = null) {
  const u = new URL(url);
  if (!metodoPermitido(metodo, u.pathname, ctx.escritura)) {
    throw new ErrorAdo('interno', `ado.mjs no permite ${metodo} ${u.pathname}${ctx.escritura ? '' : ' en un comando de lectura'}.`);
  }
  let res;
  try {
    res = await fetch(u, {
      method: metodo,
      headers: {
        Authorization: ctx.credencial.cabecera,
        Accept: 'application/json',
        'X-TFS-FedAuthRedirect': 'Suppress', // 401 en vez de redirigir a la página de inicio de sesión
        'User-Agent': 'hu-kit-ado',
        ...(cuerpo !== undefined ? { 'Content-Type': tipo } : {}),
      },
      body: cuerpo !== undefined ? JSON.stringify(cuerpo) : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // El cuerpo se lee dentro del mismo try: un corte a mitad de la respuesta también deja la escritura incierta.
    const texto = await res.text();
    let json = null;
    if (/json/i.test(res.headers.get('content-type') ?? '')) { try { json = JSON.parse(texto); } catch { /* sin JSON */ } }
    return { status: res.status, json, texto };
  } catch (e) {
    throw errorDeConexion(metodo, u.pathname, u.host, e, verificar);
  }
}

// Una escritura lleva en `verificar` ({comando, que}) cómo comprobar si se aplicó cuando la conexión se corta.
const enviar = (ctx, p) => pedir(ctx, p.metodo, p.url, p.cuerpo, p.tipo, p.verificar);
const mostrar = (p) => ({ metodo: p.metodo, url: p.url, contentType: p.tipo, cuerpo: p.cuerpo });

const mensajeServidor = (r) => recortar(r.json?.message ?? r.texto.replace(/<[^>]*>/g, ' '));

function ayudaAutenticacion(ctx, escritura = false) {
  const alcance = escritura ? 'Work Items (Read & write)' : 'Work Items (Read)';
  return ctx.credencial.metodo === 'pat'
    ? `Revisa el PAT de ${ctx.credencial.variable}: puede estar vencido o revocado, ser de otra organización o no tener el alcance ${alcance}.`
    : 'Revisa "az login": la cuenta debe tener acceso a la organización de ADO.';
}

// Devuelve el JSON de una respuesta correcta; null en 404; si no, lanza el error con su causa.
function exigirJson(ctx, r, que, { causa400 = 'servicio', escritura = false, alcance = 'Work Items' } = {}) {
  if (r.status === 404) return null;
  const verbo = escritura ? 'escribir' : 'leer';
  const redireccion = r.status === 0 || (r.status >= 300 && r.status < 400);
  if (r.status === 401 || r.status === 203 || redireccion || (r.status < 300 && !r.json)) {
    throw new ErrorAdo('autenticacion', `Azure DevOps rechazó la autenticación al ${verbo} ${que} (HTTP ${r.status}). ${ayudaAutenticacion(ctx, escritura)}`, { detalle: mensajeServidor(r) });
  }
  if (r.status === 403) {
    throw new ErrorAdo('permiso', `Sin permiso para ${verbo} ${que} (HTTP 403): la cuenta necesita acceso al proyecto ${ctx.proyecto} y el alcance ${alcance} (${escritura ? 'Read & write' : 'Read'}).`, { detalle: mensajeServidor(r) });
  }
  if (r.status === 400) throw new ErrorAdo(causa400, `Azure DevOps no aceptó ${escritura ? 'la escritura de' : 'la consulta de'} ${que} (HTTP 400): ${mensajeServidor(r)}`);
  if (r.status >= 400) throw new ErrorAdo('servicio', `Azure DevOps respondió HTTP ${r.status} al ${verbo} ${que}: ${mensajeServidor(r)}`);
  return r.json;
}

const api = (ctx, extra = '') => `api-version=${encodeURIComponent(ctx.apiVersion)}${extra}`;
// El API de comentarios sigue en preview: 7.1-preview.4 (6.0 y 7.0 usan preview.3).
const versionComentarios = (ctx) => (ctx.apiVersion === '7.1' ? '7.1-preview.4' : `${ctx.apiVersion}-preview.3`);
const urlProyecto = (ctx, ruta) => `${ctx.baseUrl}/${encodeURIComponent(ctx.proyecto)}/${ruta}`;
const urlWeb = (ctx, id) => urlProyecto(ctx, `_workitems/edit/${id}`);
const urlApiWorkItem = (ctx, id) => `${ctx.baseUrl}/_apis/wit/workItems/${id}`;

function contexto(flags, config = leerConfig(flags), escritura = false) {
  return { ...config, credencial: obtenerCredencial(), escritura };
}

// Trae varios work items por id, en lotes; devuelve un Map id → work item (los que no se pueden leer faltan).
async function traerLote(ctx, ids, campos) {
  const mapa = new Map();
  const unicos = [...new Set(ids)];
  for (let i = 0; i < unicos.length; i += LOTE) {
    const r = await pedir(ctx, 'POST', urlProyecto(ctx, `_apis/wit/workitemsbatch?${api(ctx)}`), {
      ids: unicos.slice(i, i + LOTE), fields: [...new Set(campos)], errorPolicy: 'omit',
    });
    // Un 400 aquí suele ser un campo de ado.fields que no existe en el proyecto.
    const json = exigirJson(ctx, r, 'los work items (revisa ado.fields en config/equipo.json)', { causa400: 'configuracion' });
    for (const wi of json?.value ?? []) if (wi?.id != null) mapa.set(Number(wi.id), wi);
  }
  return mapa;
}

// Un work item con los campos pedidos; si no existe, error no-existe (exit 1).
async function leerWorkItem(ctx, id, campos) {
  const r = await pedir(ctx, 'GET', urlProyecto(ctx, `_apis/wit/workitems/${id}?fields=${campos.map(encodeURIComponent).join(',')}&${api(ctx)}`));
  const wi = exigirJson(ctx, r, `el work item ${id} (revisa ado.fields en config/equipo.json)`, { causa400: 'configuracion' });
  if (!wi) throw new ErrorAdo('no-existe', `El work item ${id} no existe en el proyecto ${ctx.proyecto} o no tienes permiso para verlo.`, { id });
  return wi;
}

// La HU de la que cuelgan tasks y test cases: tiene que ser de un tipo de ado.huTypes.
async function leerHu(ctx, id) {
  const wi = await leerWorkItem(ctx, id, ['System.WorkItemType', 'System.Title', 'System.AreaPath', 'System.IterationPath']);
  const f = wi.fields ?? {};
  const tipo = f['System.WorkItemType'] ?? null;
  if (!ctx.huTypes.includes(tipo)) {
    throw new ErrorAdo('uso', `El work item ${id} es de tipo ${tipo ?? 'desconocido'}, no una HU (ado.huTypes: ${ctx.huTypes.join(', ')}): las tasks y los test cases se crean bajo la HU.`, { id });
  }
  return { id, tipo, titulo: f['System.Title'] ?? null, area: f['System.AreaPath'] ?? null, iteracion: f['System.IterationPath'] ?? null };
}

const esAnonimo = (u) => !u || /PublicAccess|Anonymous/i.test(`${u.descriptor ?? ''} ${u.providerDisplayName ?? ''}`);

// El usuario autenticado, para System.AssignedTo: su cuenta (UPN) si ADO la da; si no, su nombre visible.
// La cuenta nunca se imprime: la salida la reemplaza por el nombre visible.
async function miIdentidad(ctx) {
  const datos = exigirJson(ctx, await pedir(ctx, 'GET', `${ctx.baseUrl}/_apis/connectionData`), 'tu usuario (connectionData)');
  const u = datos?.authenticatedUser;
  if (esAnonimo(u)) throw new ErrorAdo('autenticacion', `Azure DevOps respondió como usuario anónimo. ${ayudaAutenticacion(ctx)}`);
  const nombre = u.customDisplayName || u.providerDisplayName || null;
  const cuenta = textoONull(u.properties?.Account?.$value);
  const valor = cuenta ?? nombre;
  if (!valor) throw new ErrorAdo('servicio', 'Azure DevOps no devolvió tu usuario: no se puede asignar el work item.');
  if (cuenta && nombre) registrarPrivado(cuenta, nombre);
  return { valor, nombre: nombre ?? cuenta, cuenta };
}

// ───────────────────────────── formas de salida ─────────────────────────────

const numero = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

function nombreVisible(identidad) {
  if (!identidad) return null;
  if (typeof identidad === 'string') return identidad.replace(/\s*<[^>]*>\s*$/, '').trim() || null;
  return identidad.displayName ?? null;
}

const etiquetas = (tags) => String(tags ?? '').split(';').map((t) => t.trim()).filter(Boolean);

function resumen(id, wi) {
  const f = wi?.fields ?? {};
  return { id, tipo: f['System.WorkItemType'] ?? null, titulo: f['System.Title'] ?? null, estado: f['System.State'] ?? null };
}

const idDeUrl = (url) => numero(String(url ?? '').match(/\/workitems\/(\d+)$/i)?.[1]);

// vstfs:///Git/Ref/<proyecto>%2F<repo>%2FGB<rama>, .../PullRequestId/..., .../Commit/...
export function enlaceGit(url) {
  const m = String(url ?? '').match(/^vstfs:\/\/\/Git\/(Ref|PullRequestId|Commit)\/(.+)$/i);
  if (!m) return null;
  let partes;
  try { partes = decodeURIComponent(m[2]).split('/'); } catch { return null; }
  const resto = partes.slice(2).join('/');
  const tipo = m[1].toLowerCase();
  if (tipo === 'ref') {
    if (resto.startsWith('GB')) return { tipo: 'rama', nombre: resto.slice(2) };
    if (resto.startsWith('GT')) return { tipo: 'tag', nombre: resto.slice(2) };
    return { tipo: 'ref', nombre: resto };
  }
  if (tipo === 'pullrequestid') return { tipo: 'pr', id: numero(resto) };
  return { tipo: 'commit', sha: resto };
}

// ───────────────────────────── comandos de lectura ─────────────────────────────

async function cmdCheck(flags) {
  const ctx = contexto(flags);
  const datos = exigirJson(ctx, await pedir(ctx, 'GET', `${ctx.baseUrl}/_apis/connectionData`), 'la conexión (connectionData)');
  const usuario = datos?.authenticatedUser;
  if (esAnonimo(usuario)) {
    throw new ErrorAdo('autenticacion', `Azure DevOps respondió como usuario anónimo. ${ayudaAutenticacion(ctx)}`);
  }
  const rProyecto = await pedir(ctx, 'GET', `${ctx.baseUrl}/_apis/projects/${encodeURIComponent(ctx.proyecto)}?${api(ctx)}`);
  const proyecto = exigirJson(ctx, rProyecto, `el proyecto ${ctx.proyecto}`, { causa400: 'configuracion' });
  if (!proyecto) {
    throw new ErrorAdo('configuracion', `El proyecto "${ctx.proyecto}" no existe en la organización ${ctx.organizacion} o no tienes acceso: revisa ado.project en config/equipo.json o HU_ADO_PROJECT.`, { config: ctx.ruta });
  }
  const avisos = [];
  const campos = {};
  for (const [clave, referencia] of Object.entries(ctx.campos)) {
    const r = await pedir(ctx, 'GET', urlProyecto(ctx, `_apis/wit/fields/${encodeURIComponent(referencia)}?${api(ctx)}`));
    // Un campo que no existe responde 404 (o 400 con TF51535, según la versión del servicio).
    const campo = r.status === 400 ? null : exigirJson(ctx, r, `el campo ${referencia}`);
    campos[clave] = { referencia, existe: Boolean(campo), nombre: campo?.name ?? null };
    if (!campo) avisos.push(`El campo ${referencia} (ado.fields.${clave}) no existe en el proyecto: corrígelo en config/equipo.json.`);
  }
  const tipos = exigirJson(ctx, await pedir(ctx, 'GET', urlProyecto(ctx, `_apis/wit/workitemtypes?${api(ctx)}`)), 'los tipos de work item');
  const nombres = new Set((tipos?.value ?? []).map((t) => t?.name).filter(Boolean));
  const tiposHu = { encontrados: ctx.huTypes.filter((t) => nombres.has(t)), ausentes: ctx.huTypes.filter((t) => !nombres.has(t)) };
  if (!tiposHu.encontrados.length) avisos.push(`Ningún tipo de ado.huTypes (${ctx.huTypes.join(', ')}) existe en el proyecto: corrígelo en config/equipo.json.`);
  if (!nombres.has('Task')) avisos.push('El tipo Task no existe en el proyecto: el kit no puede crear las tasks de análisis, desarrollo, documentación y certificación.');
  if (!nombres.has('Test Case')) avisos.push('El tipo Test Case no existe en el proyecto: /hu:qa no puede crear test cases.');

  // Estados del ciclo del equipo: cada estado de ado.estados tiene que existir en su tipo de work item.
  const faltan = [];
  const aVerificar = [...tiposHu.encontrados.map((t) => [t, 'hu']), ...(nombres.has('Task') ? [['Task', 'task']] : [])];
  for (const [tipo, clase] of aVerificar) {
    const r = await pedir(ctx, 'GET', urlProyecto(ctx, `_apis/wit/workitemtypes/${encodeURIComponent(tipo)}/states?${api(ctx)}`));
    const json = exigirJson(ctx, r, `los estados de ${tipo}`);
    const existentes = new Set((json?.value ?? []).map((s) => s?.name).filter(Boolean));
    for (const [logico, estado] of Object.entries(ctx.estados[clase])) {
      if (!existentes.has(estado)) faltan.push({ tipo, clave: `${clase}.${logico}`, estado });
    }
  }
  for (const f of faltan) avisos.push(`El estado "${f.estado}" (ado.estados.${f.clave}) no existe en el tipo ${f.tipo}: corrígelo en config/equipo.json.`);

  // Test plan y suite: si están configurados, se comprueba que la suite exista dentro del plan.
  const testPlan = { ...ctx.testPlan };
  if (!ctx.testPlan.planId || !ctx.testPlan.suiteId) {
    avisos.push('ado.testPlan no tiene planId y suiteId: los test cases se crean y se vinculan a la HU, pero no se agregan a una suite.');
  } else {
    const { planId, suiteId } = ctx.testPlan;
    try {
      const r = await pedir(ctx, 'GET', urlProyecto(ctx, `_apis/testplan/Plans/${planId}/suites/${suiteId}?${api(ctx)}`));
      const suite = exigirJson(ctx, r, `la suite ${suiteId} del test plan ${planId}`, { alcance: 'Test Management' });
      testPlan.existe = Boolean(suite);
      testPlan.suite = suite?.name ?? null;
      if (!suite) avisos.push(`El test plan ${planId} o la suite ${suiteId} (ado.testPlan) no existe: corrígelo en config/equipo.json.`);
    } catch (e) {
      if (!(e instanceof ErrorAdo) || !['autenticacion', 'permiso', 'servicio'].includes(e.causa)) throw e;
      testPlan.existe = null;
      avisos.push(`No se pudo verificar ado.testPlan (plan ${planId}, suite ${suiteId}): ${e.message} Para los test cases, el PAT necesita además Test Management (Read & write).`);
    }
  }

  return emitir({
    ok: true,
    organizacion: ctx.organizacion,
    proyecto: proyecto.name ?? ctx.proyecto,
    equipo: ctx.equipo,
    usuario: usuario.customDisplayName || usuario.providerDisplayName || null,
    autenticacion: ctx.credencial.metodo,
    ...(ctx.credencial.variable ? { variable: ctx.credencial.variable } : {}),
    baseUrl: ctx.baseUrl,
    apiVersion: ctx.apiVersion,
    config: ctx.ruta,
    campos,
    tiposHu,
    estados: { hu: ctx.estados.hu, task: ctx.estados.task, faltan },
    actividades: ctx.actividades,
    testPlan,
    avisos,
  });
}

const USO_HU = 'Uso: ado.mjs hu <id-numérico> [--salida <archivo.json>]';
const USO_COMENTARIOS = 'Uso: ado.mjs comentarios <id-numérico> [--top N] [--salida <archivo.json>]';
const USO_BACKLOG = 'Uso: ado.mjs backlog [--iteration "Proyecto\\Sprint 26.4.3"] [--mine] [--top N]';

function leerTop(flags, porDefecto) {
  const top = flags.top === undefined ? porDefecto : flags.top === true ? Number.NaN : Number(flags.top);
  if (!Number.isInteger(top) || top < 1 || top > MAX_TOP) throw new ErrorAdo('uso', `--top debe ser un entero entre 1 y ${MAX_TOP}.`);
  return top;
}

async function cmdHu(positional, flags) {
  const id = positional[0];
  if (!/^\d+$/.test(id ?? '')) throw new ErrorAdo('uso', USO_HU);
  const archivoSalida = rutaSalida(flags, USO_HU);
  const ctx = contexto(flags);
  const r = await pedir(ctx, 'GET', urlProyecto(ctx, `_apis/wit/workitems/${id}?$expand=relations&${api(ctx)}`));
  const wi = exigirJson(ctx, r, `la HU ${id}`);
  if (!wi) throw new ErrorAdo('no-existe', `La HU ${id} no existe en el proyecto ${ctx.proyecto} o no tienes permiso para verla.`, { id: Number(id) });
  const f = wi.fields ?? {};

  const hijos = [];
  let padre = null;
  const relaciones = [];
  const enlacesGit = [];
  for (const rel of wi.relations ?? []) {
    if (rel?.rel === 'ArtifactLink') {
      const g = enlaceGit(rel.url);
      if (g) enlacesGit.push(g);
      continue;
    }
    const tipo = RELACIONES[rel?.rel];
    const otro = idDeUrl(rel?.url);
    if (!tipo || !otro) continue;
    if (tipo === 'Child') hijos.push(otro);
    else if (tipo === 'Parent') padre ??= otro;
    else relaciones.push({ relacion: rel.attributes?.name ?? tipo, id: otro });
  }
  const ids = [...hijos, ...(padre ? [padre] : []), ...relaciones.map((x) => x.id)];
  // Los hijos llevan su actividad (ado.fields.activity): así se reconoce una task por lo que es, no solo por
  // su título. Si el campo no existe en el proyecto (ADO responde 400), los hijos van sin actividad y con un
  // aviso: un campo mal configurado no deja al flujo sin la HU.
  const campoActividad = ctx.campos.activity;
  const avisos = [];
  let items = new Map();
  if (ids.length) {
    try {
      items = await traerLote(ctx, ids, hijos.length ? [...CAMPOS_RESUMEN, campoActividad] : CAMPOS_RESUMEN);
    } catch (e) {
      if (!(e instanceof ErrorAdo) || e.causa !== 'configuracion' || !hijos.length) throw e;
      items = await traerLote(ctx, ids, CAMPOS_RESUMEN);
      avisos.push(`No se pudo leer la actividad de los hijos con el campo ${campoActividad} (ado.fields.activity): revísalo con "ado.mjs check" y corrígelo en config/equipo.json.`);
    }
  }

  const tipo = f['System.WorkItemType'] ?? null;
  const salida = {
    id: Number(wi.id ?? id),
    tipo,
    titulo: f['System.Title'] ?? null,
    estado: f['System.State'] ?? null,
    storyPoints: numero(f[ctx.campos.storyPoints]),
    prioridad: numero(f['Microsoft.VSTS.Common.Priority']),
    iterationPath: f['System.IterationPath'] ?? null,
    areaPath: f['System.AreaPath'] ?? null,
    asignado: nombreVisible(f['System.AssignedTo']),
    tags: etiquetas(f['System.Tags']),
    descripcion: htmlATexto(f['System.Description']) ?? '',
    criteriosAceptacion: htmlATexto(f[ctx.campos.acceptanceCriteria]) ?? '',
    ...(f['Microsoft.VSTS.TCM.ReproSteps'] ? { pasosReproduccion: htmlATexto(f['Microsoft.VSTS.TCM.ReproSteps']) } : {}),
    hijos: [...new Set(hijos)].sort((a, b) => a - b)
      .map((h) => ({ ...resumen(h, items.get(h)), actividad: textoONull(items.get(h)?.fields?.[campoActividad]) })),
    padre: padre ? resumen(padre, items.get(padre)) : null,
    // relacion: el tipo de enlace (Tested By, Related...); tipo: el tipo de work item, como en hijos y padre.
    relaciones: relaciones
      .map((x) => ({ relacion: x.relacion, ...resumen(x.id, items.get(x.id)) }))
      .sort((a, b) => a.relacion.localeCompare(b.relacion) || a.id - b.id),
    enlacesGit,
    url: wi._links?.html?.href ?? urlWeb(ctx, id),
  };
  if (tipo && !ctx.huTypes.includes(tipo)) {
    avisos.unshift(`El work item ${id} es de tipo ${tipo}, que no está en ado.huTypes (${ctx.huTypes.join(', ')}): confirma con el dev que es la HU correcta.`);
  }
  if (avisos.length) salida.aviso = avisos.join(' ');
  return emitirOGuardar(salida, archivoSalida);
}

const fechaMs = (s) => {
  const ms = Date.parse(s ?? '');
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
};

// Los comentarios del work item, del más nuevo al más viejo (order=desc), página por página con el
// continuationToken hasta juntar --top. Los borrados no se cuentan.
async function cmdComentarios(positional, flags) {
  const id = idDe(positional[0], USO_COMENTARIOS);
  const top = leerTop(flags, TOP_COMENTARIOS);
  const archivoSalida = rutaSalida(flags, USO_COMENTARIOS);
  const ctx = contexto(flags);
  const version = encodeURIComponent(versionComentarios(ctx));
  const crudos = [];
  const tokens = new Set();
  let total = null;
  let token = null;
  while (crudos.length < top) {
    const pagina = Math.min(PAGINA_COMENTARIOS, top - crudos.length);
    const continuar = token ? `&continuationToken=${encodeURIComponent(token)}` : '';
    const r = await pedir(ctx, 'GET', urlProyecto(ctx, `_apis/wit/workItems/${id}/comments?$top=${pagina}&order=desc${continuar}&api-version=${version}`));
    const json = exigirJson(ctx, r, `los comentarios del work item ${id}`);
    if (!json) throw new ErrorAdo('no-existe', `El work item ${id} no existe en el proyecto ${ctx.proyecto} o no tienes permiso para verlo.`, { id });
    total ??= numero(json.totalCount);
    const lista = Array.isArray(json.comments) ? json.comments : [];
    for (const c of lista) if (c && !c.isDeleted && crudos.length < top) crudos.push(c);
    token = textoONull(json.continuationToken);
    // Sin más páginas, una página vacía o un token repetido: no hay nada más que pedir.
    if (!token || !lista.length || tokens.has(token)) break;
    tokens.add(token);
  }
  const comentarios = crudos
    .map((c) => ({ id: numero(c.id ?? c.commentId), autor: nombreVisible(c.createdBy), fecha: c.createdDate ?? null, texto: htmlATexto(c.text) ?? '' }))
    .sort((a, b) => fechaMs(b.fecha) - fechaMs(a.fecha) || (b.id ?? 0) - (a.id ?? 0));
  return emitirOGuardar({ id, total: total ?? comentarios.length, comentarios }, archivoSalida);
}

const literalWiql = (s) => `'${String(s).replace(/'/g, "''")}'`;

export function consultaBacklog({ huTypes, campoOrden, iteracion = null, soloMias = false }) {
  const condiciones = [
    '[System.TeamProject] = @project',
    `[System.WorkItemType] IN (${huTypes.map(literalWiql).join(', ')})`,
    "[System.State] <> 'Removed'",
    iteracion ? `[System.IterationPath] UNDER ${literalWiql(iteracion)}` : '[System.IterationPath] = @CurrentIteration',
    ...(soloMias ? ['[System.AssignedTo] = @Me'] : []),
  ];
  return `SELECT [System.Id] FROM WorkItems WHERE ${condiciones.join(' AND ')} ORDER BY [${campoOrden}] ASC, [System.Id] ASC`;
}

async function cmdBacklog(flags) {
  if (flags.iteration === true) throw new ErrorAdo('uso', USO_BACKLOG);
  const top = leerTop(flags, TOP_POR_DEFECTO);
  const ctx = contexto(flags);
  const iteracion = typeof flags.iteration === 'string' ? flags.iteration : null;
  const query = consultaBacklog({ huTypes: ctx.huTypes, campoOrden: ctx.campos.backlogPriority, iteracion, soloMias: Boolean(flags.mine) });
  const ruta = ctx.equipo ? `${encodeURIComponent(ctx.proyecto)}/${encodeURIComponent(ctx.equipo)}` : encodeURIComponent(ctx.proyecto);
  const r = await pedir(ctx, 'POST', `${ctx.baseUrl}/${ruta}/_apis/wit/wiql?${api(ctx, `&$top=${top}`)}`, { query });
  if (r.status === 400) {
    const pista = iteracion ? 'revisa la ruta de --iteration (debe ser el System.IterationPath completo).'
      : 'no se pudo resolver la iteración actual: pasa --iteration "<ruta>" o define ado.team en config/equipo.json.';
    throw new ErrorAdo(iteracion ? 'uso' : 'configuracion', `La consulta del backlog falló (HTTP 400): ${mensajeServidor(r)}. Pista: ${pista}`);
  }
  const json = exigirJson(ctx, r, 'el backlog');
  if (!json) throw new ErrorAdo('configuracion', `No se encontró el proyecto o el equipo (${ctx.equipo ?? 'por defecto'}) para consultar el backlog.`, { config: ctx.ruta });
  const ids = (json.workItems ?? []).map((w) => Number(w.id)).filter(Boolean).slice(0, top);
  const items = ids.length
    ? await traerLote(ctx, ids, [...CAMPOS_RESUMEN, ctx.campos.storyPoints, 'System.AssignedTo'])
    : new Map();
  const hus = ids.filter((i) => items.has(i)).map((i) => {
    const f = items.get(i).fields ?? {};
    return { ...resumen(i, items.get(i)), storyPoints: numero(f[ctx.campos.storyPoints]), asignado: nombreVisible(f['System.AssignedTo']) };
  });
  return emitir({ iteracion: iteracion ?? '@CurrentIteration', equipo: ctx.equipo, soloMias: Boolean(flags.mine), total: hus.length, hus });
}

// ───────────────────────────── comandos de escritura ─────────────────────────────

const USO_TASK = 'Uso: ado.mjs task-crear <huId> --tipo analisis|desarrollo|documentacion|certificacion --titulo "<t>" --archivo <md> [--asignar-a-mi] [--activar] [--dry-run]';
const USO_ACTUALIZAR = 'Uso: ado.mjs actualizar <id> [--estado porHacer|activa|cerrada] [--sp <n>] [--asignar-a-mi] [--dry-run]';
const USO_COMENTAR = 'Uso: ado.mjs comentar <id> --archivo <md> [--dry-run]';
const USO_TESTCASE = 'Uso: ado.mjs testcase-crear <huId> --titulo "<t>" --pasos <archivo.json> [--plan <id>] [--suite <id>] [--dry-run]';

function idDe(valor, uso) {
  if (!/^\d+$/.test(valor ?? '') || Number(valor) < 1) throw new ErrorAdo('uso', uso);
  return Number(valor);
}

function textoDe(flags, nombre, uso) {
  const v = flags[nombre];
  if (typeof v !== 'string' || !v.trim()) throw new ErrorAdo('uso', `Falta --${nombre}. ${uso}`);
  return v.trim();
}

function tituloDe(flags, uso) {
  const titulo = textoDe(flags, 'titulo', uso).replace(/\s+/g, ' ');
  if (titulo.length > MAX_TITULO) throw new ErrorAdo('uso', `El título tiene ${titulo.length} caracteres: ADO acepta hasta ${MAX_TITULO}.`);
  return titulo;
}

function leerArchivo(ruta, opcion) {
  let texto;
  try { texto = readFileSync(resolve(ruta), 'utf8'); } catch (e) {
    throw new ErrorAdo('uso', `No se pudo leer el archivo de --${opcion} (${ruta}): ${e?.code === 'ENOENT' ? 'no existe' : e?.code ?? e?.message}.`);
  }
  if (texto.length > MAX_ARCHIVO) throw new ErrorAdo('uso', `El archivo de --${opcion} pasa de ${MAX_ARCHIVO / 1024} KB.`);
  texto = texto.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (!texto.trim()) throw new ErrorAdo('uso', `El archivo de --${opcion} está vacío.`);
  return texto;
}

// El markdown de --archivo: además de no estar vacío, le tiene que quedar texto sin los comentarios <!-- -->.
function leerMarkdown(ruta) {
  const md = leerArchivo(ruta, 'archivo');
  if (!quitarComentariosHtml(md).trim()) throw new ErrorAdo('uso', 'El archivo de --archivo solo tiene comentarios <!-- -->: no queda nada que publicar.');
  return md;
}

function leerPasos(ruta) {
  const texto = leerArchivo(ruta, 'pasos');
  let pasos;
  try { pasos = JSON.parse(texto); } catch (e) {
    throw new ErrorAdo('uso', `El archivo de --pasos no es JSON válido: ${e.message}`);
  }
  if (!Array.isArray(pasos) || !pasos.length) throw new ErrorAdo('uso', 'El archivo de --pasos debe ser una lista no vacía de {accion, esperado}.');
  if (pasos.length > MAX_PASOS) throw new ErrorAdo('uso', `El test case tiene ${pasos.length} pasos: el máximo es ${MAX_PASOS}.`);
  return pasos.map((p, k) => {
    if (!p || typeof p !== 'object' || typeof p.accion !== 'string' || !p.accion.trim()) {
      throw new ErrorAdo('uso', `El paso ${k + 1} de --pasos no tiene "accion" (texto no vacío).`);
    }
    if (p.esperado != null && typeof p.esperado !== 'string') throw new ErrorAdo('uso', `El paso ${k + 1} de --pasos tiene un "esperado" que no es texto.`);
    return { accion: p.accion, esperado: p.esperado ?? '' };
  });
}

// Corta antes de cualquier pedido si algún texto no se puede publicar (exit 3, nada sale a la red). En las
// partes en markdown (markdown: true) se revisa el texto sin los comentarios <!-- -->, que markdownAHtml
// tampoco publica; el resto (títulos, pasos de un test case) sale tal cual y se revisa tal cual.
function exigirPublicable(config, partes) {
  const problemas = [];
  for (const { campo, texto, markdown = false } of partes) {
    const fuente = markdown ? quitarComentariosHtml(texto) : texto;
    for (const p of revisarPublicable(fuente, { frasesProhibidas: config.frasesProhibidas }).problemas) problemas.push({ campo, ...p });
  }
  if (problemas.length) {
    throw new ErrorAdo('publicable', `El texto no se puede publicar en Azure DevOps: ${describirProblemas(problemas)}. Corrígelo y vuelve a intentar; no se envió nada.`, { problemas });
  }
}

const campoPatch = (ref, valor) => ({ op: 'add', path: `/fields/${ref}`, value: valor });
const enlacePatch = (rel, url) => ({ op: 'add', path: '/relations/-', value: { rel, url } });

async function cmdTaskCrear(positional, flags) {
  const huId = idDe(positional[0], USO_TASK);
  const tipo = flags.tipo;
  if (!TIPOS_TASK.includes(tipo)) throw new ErrorAdo('uso', `--tipo debe ser ${TIPOS_TASK.join(', ')}. ${USO_TASK}`);
  const titulo = tituloDe(flags, USO_TASK);
  const md = leerMarkdown(textoDe(flags, 'archivo', USO_TASK));
  const config = leerConfig(flags);
  exigirPublicable(config, [{ campo: 'titulo', texto: titulo }, { campo: 'descripcion', texto: md, markdown: true }]);
  const ctx = contexto(flags, config, true);

  const hu = await leerHu(ctx, huId);
  const yo = flags['asignar-a-mi'] ? await miIdentidad(ctx) : null;
  const estado = flags.activar ? ctx.estados.task.activa : null;
  const cuerpo = [
    campoPatch('System.Title', titulo),
    campoPatch('System.Description', markdownAHtml(md)),
    ...(hu.area ? [campoPatch('System.AreaPath', hu.area)] : []),
    ...(hu.iteracion ? [campoPatch('System.IterationPath', hu.iteracion)] : []),
    campoPatch(ctx.campos.activity, ctx.actividades[tipo]),
    ...(estado ? [campoPatch('System.State', estado)] : []),
    ...(yo ? [campoPatch('System.AssignedTo', yo.valor)] : []),
    enlacePatch('System.LinkTypes.Hierarchy-Reverse', urlApiWorkItem(ctx, huId)),
  ];
  const peticion = {
    metodo: 'POST', url: urlProyecto(ctx, `_apis/wit/workitems/$Task?${api(ctx)}`), tipo: JSON_PATCH, cuerpo,
    verificar: { comando: `ado.mjs hu ${huId}`, que: `mira sus hijos: si ya está la task "${titulo}", no la crees de nuevo` },
  };
  if (flags['dry-run']) {
    return emitir({ dryRun: true, id: null, url: null, titulo, estado: estado ?? ctx.estados.task.porHacer, peticiones: [mostrar(peticion)] });
  }
  const wi = exigirJson(ctx, await enviar(ctx, peticion), `la task de la HU ${huId} (revisa ado.estados, ado.actividades y ado.fields)`, { escritura: true, causa400: 'configuracion' });
  if (!wi?.id) throw new ErrorAdo('servicio', `Azure DevOps no devolvió la task creada para la HU ${huId}.`);
  const f = wi.fields ?? {};
  return emitir({ id: Number(wi.id), url: wi._links?.html?.href ?? urlWeb(ctx, wi.id), titulo: f['System.Title'] ?? titulo, estado: f['System.State'] ?? null });
}

async function cmdActualizar(positional, flags) {
  const id = idDe(positional[0], USO_ACTUALIZAR);
  if (flags.estado === true || flags.sp === true) throw new ErrorAdo('uso', USO_ACTUALIZAR);
  const logico = typeof flags.estado === 'string' ? flags.estado.trim() : null;
  let sp = null;
  if (typeof flags.sp === 'string') {
    if (!/^\d+(?:[.,]\d+)?$/.test(flags.sp.trim())) throw new ErrorAdo('uso', `--sp debe ser un número mayor o igual que 0. ${USO_ACTUALIZAR}`);
    sp = Number(flags.sp.trim().replace(',', '.'));
    if (sp > MAX_SP) throw new ErrorAdo('uso', `--sp debe ser como máximo ${MAX_SP}.`);
  }
  const asignar = Boolean(flags['asignar-a-mi']);
  if (logico == null && sp == null && !asignar) throw new ErrorAdo('uso', `Nada que actualizar: pasa --estado, --sp o --asignar-a-mi. ${USO_ACTUALIZAR}`);
  const config = leerConfig(flags);
  const logicos = new Set([...Object.keys(config.estados.hu), ...Object.keys(config.estados.task)]);
  if (logico != null && !logicos.has(logico)) throw new ErrorAdo('uso', `--estado debe ser un estado lógico del kit (${[...logicos].join(', ')}), no un estado de ADO.`);
  const ctx = contexto(flags, config, true);

  const wi = await leerWorkItem(ctx, id, ['System.WorkItemType', 'System.Title', 'System.State', 'System.AssignedTo', ctx.campos.storyPoints]);
  const f = wi.fields ?? {};
  const tipo = f['System.WorkItemType'] ?? null;
  const clase = ctx.huTypes.includes(tipo) ? 'hu' : tipo === 'Task' ? 'task' : null;
  let destino = null;
  if (logico != null) {
    if (!clase) throw new ErrorAdo('uso', `El work item ${id} es de tipo ${tipo}: el kit solo traduce estados de una HU (${ctx.huTypes.join(', ')}) o de una Task.`, { id });
    destino = ctx.estados[clase][logico];
    if (!destino) throw new ErrorAdo('uso', `El estado lógico "${logico}" no aplica a ${clase === 'hu' ? 'una HU' : 'una Task'}: usa ${Object.keys(ctx.estados[clase]).join(' o ')}.`, { id });
  }
  if (sp != null && clase !== 'hu') throw new ErrorAdo('uso', `Los story points van en la HU; el work item ${id} es de tipo ${tipo}.`, { id });
  const yo = asignar ? await miIdentidad(ctx) : null;

  const actualAsignado = f['System.AssignedTo'];
  const cuentaActual = typeof actualAsignado === 'string' ? actualAsignado.match(/<([^>]+)>\s*$/)?.[1] ?? actualAsignado : actualAsignado?.uniqueName;
  const yaAsignado = Boolean(yo && actualAsignado) && (yo.cuenta
    ? String(cuentaActual ?? '').toLowerCase() === yo.cuenta.toLowerCase()
    : nombreVisible(actualAsignado) === yo.nombre);
  const cuerpo = [
    ...(destino && destino !== f['System.State'] ? [campoPatch('System.State', destino)] : []),
    ...(sp != null && numero(f[ctx.campos.storyPoints]) !== sp ? [campoPatch(ctx.campos.storyPoints, sp)] : []),
    ...(yo && !yaAsignado ? [campoPatch('System.AssignedTo', yo.valor)] : []),
  ];
  const actual = { id, estado: f['System.State'] ?? null, sp: numero(f[ctx.campos.storyPoints]), asignado: nombreVisible(actualAsignado) };
  if (!cuerpo.length) return emitir({ ...actual, sinCambios: true, ...(flags['dry-run'] ? { dryRun: true, peticiones: [] } : {}) });

  const peticion = {
    metodo: 'PATCH', url: urlProyecto(ctx, `_apis/wit/workitems/${id}?${api(ctx)}`), tipo: JSON_PATCH, cuerpo,
    verificar: { comando: `ado.mjs hu ${id}`, que: 'mira si el estado, los story points o el asignado ya cambiaron (repetir actualizar no duplica nada)' },
  };
  if (flags['dry-run']) {
    return emitir({
      dryRun: true, id, estado: destino ?? actual.estado, sp: sp ?? actual.sp, asignado: yo ? yo.nombre : actual.asignado, peticiones: [mostrar(peticion)],
    });
  }
  const r = exigirJson(ctx, await enviar(ctx, peticion), `el work item ${id} (revisa ado.estados en config/equipo.json)`, { escritura: true, causa400: 'configuracion' });
  if (!r) throw new ErrorAdo('no-existe', `El work item ${id} no existe en el proyecto ${ctx.proyecto} o no tienes permiso para verlo.`, { id });
  const g = r.fields ?? {};
  return emitir({ id, estado: g['System.State'] ?? null, sp: numero(g[ctx.campos.storyPoints]), asignado: nombreVisible(g['System.AssignedTo']) });
}

async function cmdComentar(positional, flags) {
  const id = idDe(positional[0], USO_COMENTAR);
  const md = leerMarkdown(textoDe(flags, 'archivo', USO_COMENTAR));
  const config = leerConfig(flags);
  exigirPublicable(config, [{ campo: 'comentario', texto: md, markdown: true }]);
  const ctx = contexto(flags, config, true);
  const peticion = {
    metodo: 'POST',
    url: urlProyecto(ctx, `_apis/wit/workItems/${id}/comments?api-version=${encodeURIComponent(versionComentarios(ctx))}`),
    tipo: 'application/json',
    cuerpo: { text: markdownAHtml(md) },
    verificar: { comando: `ado.mjs comentarios ${id} --top 5`, que: 'mira si el comentario ya está publicado antes de volver a comentar' },
  };
  if (flags['dry-run']) return emitir({ dryRun: true, id, comentarioId: null, url: urlWeb(ctx, id), peticiones: [mostrar(peticion)] });
  const r = exigirJson(ctx, await enviar(ctx, peticion), `un comentario en el work item ${id}`, { escritura: true });
  if (!r) throw new ErrorAdo('no-existe', `El work item ${id} no existe en el proyecto ${ctx.proyecto} o no tienes permiso para verlo.`, { id });
  return emitir({ id, comentarioId: numero(r.id ?? r.commentId), url: urlWeb(ctx, id) });
}

async function cmdTestcaseCrear(positional, flags) {
  const huId = idDe(positional[0], USO_TESTCASE);
  const titulo = tituloDe(flags, USO_TESTCASE);
  const pasos = leerPasos(textoDe(flags, 'pasos', USO_TESTCASE));
  for (const k of ['plan', 'suite']) {
    if (flags[k] !== undefined && enteroONull(flags[k]) == null) throw new ErrorAdo('uso', `--${k} debe ser un id numérico. ${USO_TESTCASE}`);
  }
  const config = leerConfig(flags);
  const plan = enteroONull(flags.plan) ?? config.testPlan.planId;
  const suite = enteroONull(flags.suite) ?? config.testPlan.suiteId;
  if ((plan == null) !== (suite == null)) {
    throw new ErrorAdo('uso', `Para agregar el test case a una suite hacen falta el plan y la suite (--plan y --suite, o ado.testPlan.planId y suiteId); solo está ${plan != null ? `el plan ${plan}` : `la suite ${suite}`}.`);
  }
  exigirPublicable(config, [
    { campo: 'titulo', texto: titulo },
    ...pasos.flatMap((p, k) => [{ campo: `pasos[${k}].accion`, texto: p.accion }, { campo: `pasos[${k}].esperado`, texto: p.esperado }]),
  ]);
  const ctx = contexto(flags, config, true);

  const hu = await leerHu(ctx, huId);
  const crear = {
    metodo: 'POST',
    url: urlProyecto(ctx, `_apis/wit/workitems/$${encodeURIComponent('Test Case')}?${api(ctx)}`),
    tipo: JSON_PATCH,
    cuerpo: [
      campoPatch('System.Title', titulo),
      campoPatch('Microsoft.VSTS.TCM.Steps', pasosXml(pasos)),
      ...(hu.area ? [campoPatch('System.AreaPath', hu.area)] : []),
      ...(hu.iteracion ? [campoPatch('System.IterationPath', hu.iteracion)] : []),
      enlacePatch('Microsoft.VSTS.Common.TestedBy-Reverse', urlApiWorkItem(ctx, huId)),
    ],
    verificar: { comando: `ado.mjs hu ${huId}`, que: `mira sus relaciones Tested By: si ya está el test case "${titulo}", no lo crees de nuevo` },
  };
  const aSuite = (id) => ({
    metodo: 'POST',
    url: urlProyecto(ctx, `_apis/testplan/Plans/${plan}/Suites/${suite}/TestCase?${api(ctx)}`),
    tipo: 'application/json',
    cuerpo: [{ workItem: { id } }],
    verificar: { comando: null, que: `revisa en el test plan ${plan} si el test case ${id} ya está en la suite ${suite}` },
  });
  const enSuite = plan != null && suite != null;
  if (flags['dry-run']) {
    return emitir({ dryRun: true, id: null, url: null, enSuite, peticiones: [mostrar(crear), ...(enSuite ? [mostrar(aSuite(null))] : [])] });
  }
  const wi = exigirJson(ctx, await enviar(ctx, crear), `el test case de la HU ${huId}`, { escritura: true, causa400: 'configuracion' });
  if (!wi?.id) throw new ErrorAdo('servicio', `Azure DevOps no devolvió el test case creado para la HU ${huId}.`);
  const id = Number(wi.id);
  const url = wi._links?.html?.href ?? urlWeb(ctx, id);
  if (!enSuite) return emitir({ id, url, enSuite: false });

  const yaCreado = ` El test case ${id} ya se creó y quedó vinculado a la HU ${huId} (no lo crees de nuevo)`;
  try {
    const r = exigirJson(ctx, await enviar(ctx, aSuite(id)), `la suite ${suite} del test plan ${plan}`, { escritura: true, alcance: 'Test Management' });
    if (!r) throw new ErrorAdo('configuracion', `El test plan ${plan} o la suite ${suite} no existe: revisa --plan y --suite o ado.testPlan en config/equipo.json.`);
  } catch (e) {
    if (e instanceof ErrorAdo) {
      // Con la conexión cortada no se sabe si quedó en la suite: enSuite es null.
      const incierto = e.causa === 'incierto';
      e.message += incierto ? `${yaCreado}.` : `${yaCreado}; falta agregarlo a la suite.`;
      Object.assign(e.extra, { id, url, enSuite: incierto ? null : false });
    }
    throw e;
  }
  return emitir({ id, url, enSuite: true });
}

// ───────────────────────────── main ─────────────────────────────

const COMANDOS = 'Comandos: check | hu <id> [--salida <archivo.json>] | comentarios <id> [--top N] [--salida <archivo.json>] | backlog [--iteration <ruta>] [--mine] [--top N] | task-crear <huId> … | actualizar <id> … | comentar <id> … | testcase-crear <huId> … (todos con --config <archivo>; las escrituras con --dry-run)';

// Lo que acepta cada comando, además de --config: cuántos argumentos sueltos (el id) y qué opciones.
const OPCIONES_DE = {
  check: { posicionales: 0, opciones: [], uso: 'Uso: ado.mjs check [--config <archivo>]' },
  hu: { posicionales: 1, opciones: ['salida'], uso: USO_HU },
  comentarios: { posicionales: 1, opciones: ['top', 'salida'], uso: USO_COMENTARIOS },
  backlog: { posicionales: 0, opciones: ['iteration', 'mine', 'top'], uso: USO_BACKLOG },
  'task-crear': { posicionales: 1, opciones: ['tipo', 'titulo', 'archivo', 'asignar-a-mi', 'activar', 'dry-run'], uso: USO_TASK },
  actualizar: { posicionales: 1, opciones: ['estado', 'sp', 'asignar-a-mi', 'dry-run'], uso: USO_ACTUALIZAR },
  comentar: { posicionales: 1, opciones: ['archivo', 'dry-run'], uso: USO_COMENTAR },
  'testcase-crear': { posicionales: 1, opciones: ['titulo', 'pasos', 'plan', 'suite', 'dry-run'], uso: USO_TESTCASE },
};

export async function main(argv) {
  const [comando, ...resto] = argv;
  try {
    if (!Object.hasOwn(OPCIONES_DE, comando ?? '')) throw new ErrorAdo('uso', COMANDOS);
    const args = parseArgs(resto);
    validarArgs(comando, args);
    const { positional, flags } = args;
    switch (comando) {
      case 'check': return await cmdCheck(flags);
      case 'hu': return await cmdHu(positional, flags);
      case 'comentarios': return await cmdComentarios(positional, flags);
      case 'backlog': return await cmdBacklog(flags);
      case 'task-crear': return await cmdTaskCrear(positional, flags);
      case 'actualizar': return await cmdActualizar(positional, flags);
      case 'comentar': return await cmdComentar(positional, flags);
      case 'testcase-crear': return await cmdTestcaseCrear(positional, flags);
      default: throw new ErrorAdo('uso', COMANDOS);
    }
  } catch (e) {
    if (e instanceof ErrorAdo) return emitir({ error: e.message, causa: e.causa, ...e.extra }, SALIDA_POR_CAUSA[e.causa] ?? 2);
    return emitir({ error: `Error inesperado: ${e?.message ?? e}`, causa: 'interno' }, 2);
  }
}

function esPrincipal() {
  try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (esPrincipal()) await main(process.argv.slice(2));
