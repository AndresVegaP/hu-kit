#!/usr/bin/env node
// Bruno para el kit HU (/hu:dev y /hu:qa): corre colecciones .bru con el CLI bru y arma los pasos del test case
// de ADO a partir de un .bru. Sin dependencias: el formato .bru se lee aquí.
//
//   node <plugin>/scripts/bruno.mjs correr --env <nombre> [--coleccion <dir>] [--ruta <archivo o carpeta>] [--dry-run]
//        → {ok, coleccion, env, total, pasaron, fallaron, resultados [{archivo, nombre, metodo, url, estadoHttp,
//          tiempoMs, ok, aserciones, tests, error}]}. Corre `bru run -r --env <nombre> --reporter-json <tmp>`
//          en la raíz de la colección (la carpeta con bruno.json) y resume el reporte. --ruta corre solo ese
//          .bru o esa carpeta, que tiene que estar dentro de la colección. Se niega con un entorno de
//          producción. --dry-run lista las peticiones y el comando, sin correr nada. Con peticiones en rojo sale
//          con 0 y ok: false: el reporte es el resultado.
//   node <plugin>/scripts/bruno.mjs testcase <archivo.bru> [<archivo.bru>...] [--url-base <url>] [--env <nombre>]
//        [--coleccion <dir>] [--salida <archivo.json>]
//        → [{accion, esperado}], listo para `ado.mjs testcase-crear --pasos`. Un paso por archivo: método y URL
//          de QA, encabezados (Authorization con un token de prueba, x-transaction-id con un uuid falso), el
//          JSON de entrada y lo esperado (código HTTP, las aserciones del bloque assert y la respuesta JSON que
//          documenta el bloque docs). La URL base sale de --url-base, de la variable en environments/<env>.bru
//          (qa por defecto) o de calidad.qaUrlBase de equipo.json; si no hay, o es localhost, se niega. Las
//          variables secretas o con nombre de secreto nunca se copian: quedan como <nombre>. Cada .bru hereda
//          collection.bru, folder.bru y el environment de la colección en la que está. El texto pasa por
//          lib/publicable.mjs (exit 3 si no se puede publicar). Con --salida, los pasos se escriben en ese
//          archivo (JSON en UTF-8 sin BOM, relativo a la carpeta actual, como --pasos de ado.mjs) y la salida es
//          {ok, salida, pasos: <n>}. Si hay un error, no se escribe nada.
//   En todos: [--root <dir>] (por defecto la carpeta actual) y [--config <archivo>].
//
// La colección es la de --coleccion (relativa a --root) o, sin ella, la única carpeta con bruno.json bajo
// --root. Las rutas relativas (--ruta de correr y los .bru de testcase) se buscan primero en la colección, si
// existe, y después en --root: sirven "Clientes/Crear cliente.bru" y también la ruta desde la raíz del repo
// que da git ("bruno/api-clientes/Clientes/Crear cliente.bru"). correr exige una colección (sin --coleccion,
// con varias bajo --root es un error de uso); testcase funciona también sin colección o con varias.
//
// Salida: JSON en stdout. Exit 0 ok · 1 uso, o la colección o el .bru no existe · 2 bru sin instalar, reporte
// ilegible o configuración · 3 texto no publicable.

import { readFileSync, readdirSync, statSync, mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  ErrorKit, emitir, emitirError, parseArgs, esPrincipal, leerEquipo, dato, ejecutar, primeraLinea, recortar, redactar,
} from './entorno.mjs';
import { validarPublicable } from './pr.mjs';

const TIMEOUT_BRU_MS = 15 * 60_000;
const MAX_PROFUNDIDAD = 4;
const UUID_FALSO = '00000000-0000-4000-8000-000000000000';
const TOKEN_PRUEBA = '<token de prueba>';
const ENTORNO_POR_DEFECTO = 'qa';

const METODOS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'connect', 'trace']);
const BLOQUES_TEXTO = new Set(['body:json', 'body:text', 'body:xml', 'body:sparql', 'body:graphql', 'body:graphql:vars',
  'script:pre-request', 'script:post-response', 'tests', 'docs']);
const OPERADORES = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'notIn', 'contains', 'notContains', 'length',
  'matches', 'notMatches', 'startsWith', 'endsWith', 'between', 'isEmpty', 'isNotEmpty', 'isNull', 'isUndefined',
  'isDefined', 'isTruthy', 'isFalsy', 'isJson', 'isNumber', 'isString', 'isBoolean', 'isArray']);
const CARPETAS_IGNORADAS = new Set(['node_modules', 'bin', 'obj', 'dist', 'build', 'coverage', 'testresults', '_ai']);

// Nombres de variables o encabezados que pueden traer un secreto: nunca se copia su valor.
const SENSIBLE = /token|secret|secreto|password|passwd|pwd|clave|api[-_]?key|subscription[-_]?key|jwt|bearer|credential|credencial|cookie|session|sesion|auth/i;
const ENTORNO_PRODUCCION = /(?:^|[-_.\s])(?:prod|production|produccion|producción|prd|live)(?:$|[-_.\s])/i;
const HOST_LOCAL = /^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\]|.+\.localhost)$/i;

const aPosix = (p) => String(p).split(sep).join('/');

// ───────────────────────────── formato .bru ─────────────────────────────

function desindentar(lineas, n = 2) {
  const salida = lineas.map((l) => (l.startsWith(' '.repeat(n)) ? l.slice(n) : l.replace(/^\s+/, '')));
  while (salida.length && !salida[salida.length - 1].trim()) salida.pop();
  while (salida.length && !salida[0].trim()) salida.shift();
  return salida.join('\n');
}

function pares(lineas) {
  const lista = [];
  for (let i = 0; i < lineas.length; i++) {
    let l = lineas[i].trim();
    if (!l) continue;
    const activo = !l.startsWith('~');
    if (!activo) l = l.slice(1).trim();
    const k = l.indexOf(':');
    const clave = (k < 0 ? l : l.slice(0, k)).trim();
    let valor = k < 0 ? '' : l.slice(k + 1).trim();
    if (valor === "'''") {
      // Valor de varias líneas: hasta la línea que solo tiene ''' (las líneas van con 4 espacios).
      const bloque = [];
      while (i + 1 < lineas.length && lineas[i + 1].trim() !== "'''") bloque.push(lineas[++i]);
      i++;
      const sangria = Math.min(...bloque.filter((x) => x.trim()).map((x) => x.match(/^ */)[0].length), 99);
      valor = bloque.map((x) => x.slice(Math.min(sangria, x.match(/^ */)[0].length))).join('\n').trim();
    }
    lista.push({ clave, valor, activo });
  }
  return lista;
}

function items(lineas) {
  return lineas.map((l) => l.trim().replace(/,$/, '').trim()).filter(Boolean)
    .map((l) => ({ valor: l.replace(/^~/, '').trim(), activo: !l.startsWith('~') }));
}

// Lee un .bru: bloques `nombre { … }` (texto o pares clave: valor, con ~ para los desactivados) y
// `nombre [ … ]` (listas, como vars:secret). Las líneas fuera de un bloque se ignoran.
export function parsearBru(texto) {
  const lineas = String(texto ?? '').replace(/^﻿/, '').split(/\r?\n/);
  const bloques = [];
  for (let i = 0; i < lineas.length; i++) {
    const m = lineas[i].match(/^([A-Za-z][\w:.-]*)\s*([{[])\s*$/);
    if (!m) continue;
    const cierre = m[2] === '{' ? '}' : ']';
    const contenido = [];
    let j = i + 1;
    while (j < lineas.length && lineas[j].trimEnd() !== cierre) contenido.push(lineas[j++]);
    i = j;
    const nombre = m[1];
    if (m[2] === '[') bloques.push({ nombre, tipo: 'lista', items: items(contenido) });
    else if (BLOQUES_TEXTO.has(nombre)) bloques.push({ nombre, tipo: 'texto', texto: desindentar(contenido) });
    else bloques.push({ nombre, tipo: 'dict', pares: pares(contenido) });
  }
  return bloques;
}

const bloque = (bloques, nombre) => bloques.find((b) => b.nombre === nombre) ?? null;
const activos = (bloques, nombre) => (bloque(bloques, nombre)?.pares ?? []).filter((p) => p.activo);
const dict = (bloques, nombre) => Object.fromEntries(activos(bloques, nombre).map((p) => [p.clave, p.valor]));

function asercion(expr, valor) {
  const m = String(valor).match(/^(\w+)(?:\s+([\s\S]*))?$/);
  if (m && OPERADORES.has(m[1])) return { expr, operador: m[1], valor: (m[2] ?? '').trim() };
  return { expr, operador: 'eq', valor: String(valor).trim() };
}

// La petición HTTP de un .bru, o null si el archivo no tiene un bloque get, post, put, patch, delete…
export function leerPeticion(texto) {
  const bloques = parsearBru(texto);
  const http = bloques.find((b) => b.tipo === 'dict' && METODOS.has(b.nombre));
  if (!http) return null;
  const h = Object.fromEntries(http.pares.filter((p) => p.activo).map((p) => [p.clave, p.valor]));
  const meta = dict(bloques, 'meta');
  const modo = String(h.body ?? 'none').toLowerCase();
  let cuerpo = null;
  if (['json', 'text', 'xml', 'sparql', 'graphql'].includes(modo)) cuerpo = { tipo: modo, texto: bloque(bloques, `body:${modo}`)?.texto ?? '' };
  else if (['form-urlencoded', 'multipart-form'].includes(modo)) cuerpo = { tipo: modo, campos: activos(bloques, `body:${modo}`) };
  return {
    nombre: meta.name ?? null,
    seq: meta.seq !== undefined && /^\d+$/.test(meta.seq) ? Number(meta.seq) : null,
    metodo: http.nombre.toUpperCase(),
    url: h.url ?? '',
    auth: String(h.auth ?? 'none').toLowerCase(),
    encabezados: activos(bloques, 'headers').map((p) => ({ nombre: p.clave, valor: p.valor })),
    paramsRuta: dict(bloques, 'params:path'),
    cuerpo,
    aserciones: activos(bloques, 'assert').map((p) => asercion(p.clave, p.valor)),
    vars: dict(bloques, 'vars:pre-request'),
    docs: bloque(bloques, 'docs')?.texto ?? '',
  };
}

// Un environment de Bruno: vars { … } y los nombres de vars:secret [ … ] (sus valores no están en el archivo).
export function leerEntorno(texto) {
  const bloques = parsearBru(texto);
  return { vars: dict(bloques, 'vars'), secretas: (bloque(bloques, 'vars:secret')?.items ?? []).map((i) => i.valor) };
}

// collection.bru o folder.bru: variables, encabezados y modo de autenticación que heredan las peticiones.
function leerNivel(abs) {
  if (!existsSync(abs)) return null;
  const bloques = parsearBru(readFileSync(abs, 'utf8'));
  return {
    vars: dict(bloques, 'vars:pre-request'),
    encabezados: activos(bloques, 'headers').map((p) => ({ nombre: p.clave, valor: p.valor })),
    auth: String(dict(bloques, 'auth').mode ?? '').toLowerCase() || null,
  };
}

// ───────────────────────────── test case ─────────────────────────────

function sustituir(texto, vars, secretas, profundidad = 0) {
  return String(texto ?? '').replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, nombre) => {
    if (/^\$(?:guid|randomUUID|uuid)$/i.test(nombre)) return UUID_FALSO;
    if (nombre.startsWith('$')) return `<${nombre.slice(1)}>`;
    if (secretas.has(nombre) || SENSIBLE.test(nombre)) return `<${nombre}>`;
    const v = vars[nombre];
    if (v === undefined || v === null || String(v).trim() === '' || profundidad >= 5) return `<${nombre}>`;
    return sustituir(v, vars, secretas, profundidad + 1);
  });
}

function unir(base, resto) {
  if (!resto) return base;
  if (/^[?#]/.test(resto)) return `${base.replace(/\/+$/, '')}${resto}`;
  return `${base.replace(/\/+$/, '')}/${resto.replace(/^\/+/, '')}`;
}

function validarUrlBase(v, origen) {
  let u;
  try { u = new URL(v); } catch { throw new ErrorKit('uso', `${origen} no es una URL válida: ${v}`); }
  if (!/^https?:$/.test(u.protocol)) throw new ErrorKit('uso', `${origen} debe ser http o https: ${v}`);
  return v;
}

export function resolverUrl(url, { urlBase = null, qaUrlBase = null, vars = {}, secretas = new Set(), paramsRuta = {} } = {}) {
  let u = String(url ?? '').trim();
  const m = u.match(/^\{\{\s*([^{}]+?)\s*\}\}/);
  if (m) {
    const nombre = m[1];
    let base = urlBase;
    if (!base && !secretas.has(nombre) && vars[nombre]) base = sustituir(vars[nombre], vars, secretas);
    if (!base && qaUrlBase) base = qaUrlBase;
    if (!base || /<[^<>]+>|\{\{/.test(base)) {
      throw new ErrorKit('uso', `No sé la URL de QA de {{${nombre}}}: pásala con --url-base, defínela en environments/<env>.bru o en calidad.qaUrlBase de equipo.json.`);
    }
    u = unir(base, u.slice(m[0].length));
  } else if (urlBase && /^https?:\/\/[^/?#]+/i.test(u)) {
    u = unir(urlBase, u.replace(/^https?:\/\/[^/?#]+/i, ''));
  }
  u = sustituir(u, vars, secretas);
  u = u.replace(/\/:([A-Za-z_]\w*)(?=[/?#]|$)/g, (_, p) => {
    const v = paramsRuta[p];
    return `/${v === undefined || v === '' ? `<${p}>` : sustituir(v, vars, secretas)}`;
  });
  let host;
  try { host = new URL(u).hostname; } catch {
    throw new ErrorKit('uso', `La URL del test case no es absoluta (${u}): pasa --url-base con la URL de QA.`);
  }
  if (HOST_LOCAL.test(host)) {
    throw new ErrorKit('uso', `La URL del test case apunta a ${host}: el test case va con la URL de QA. Pasa --url-base o define la variable en environments/qa.bru.`);
  }
  return u;
}

function encabezadosDe(peticion, heredados, auth, { vars, secretas, conJson }) {
  const mapa = new Map();
  for (const h of [...heredados, ...peticion.encabezados]) mapa.set(h.nombre.toLowerCase(), { nombre: h.nombre, valor: h.valor });
  if (auth === 'bearer' || auth === 'oauth2') mapa.set('authorization', { nombre: 'Authorization', valor: `Bearer ${TOKEN_PRUEBA}` });
  else if (auth === 'basic' || auth === 'digest') mapa.set('authorization', { nombre: 'Authorization', valor: 'Basic <credenciales de prueba>' });
  const lista = [];
  for (const [clave, h] of mapa) {
    let valor;
    if (clave === 'authorization') valor = /^\s*basic\b/i.test(h.valor) ? 'Basic <credenciales de prueba>' : `Bearer ${TOKEN_PRUEBA}`;
    else if (clave === 'x-transaction-id') valor = UUID_FALSO;
    else if (SENSIBLE.test(clave)) valor = '<valor de prueba>';
    else valor = sustituir(h.valor, vars, secretas);
    lista.push({ nombre: h.nombre, valor });
  }
  if (!mapa.has('x-transaction-id')) lista.push({ nombre: 'x-transaction-id', valor: UUID_FALSO });
  if (conJson && !mapa.has('content-type')) lista.push({ nombre: 'Content-Type', valor: 'application/json' });
  return lista;
}

function jsonBonito(texto) {
  try { return JSON.stringify(JSON.parse(texto), null, 2); } catch { return texto; }
}

function cuerpoDe(peticion, vars, secretas) {
  const c = peticion.cuerpo;
  if (!c) return null;
  if (c.campos) {
    const texto = c.campos.map((p) => `${p.clave}=${SENSIBLE.test(p.clave) ? `<${p.clave}>` : sustituir(p.valor, vars, secretas)}`).join('\n');
    return texto ? { tipo: c.tipo, texto } : null;
  }
  const texto = sustituir(c.texto, vars, secretas).trim();
  if (!texto) return null;
  return { tipo: c.tipo, texto: c.tipo === 'json' ? jsonBonito(texto) : texto };
}

// La respuesta JSON que documenta el bloque docs: el bloque ```json precedido por una línea que habla de la
// respuesta o, si hay uno solo y no es la entrada, ese.
export function respuestaEsperada(docs) {
  const texto = String(docs ?? '');
  const bloques = [...texto.matchAll(/```json[^\n]*\n([\s\S]*?)```/gi)];
  const anterior = (b) => texto.slice(0, b.index).split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
  const elegido = bloques.find((b) => /respuesta|response|salida|esperad/i.test(anterior(b)))
    ?? (bloques.length === 1 && !/entrada|request|petici[oó]n|cuerpo de env/i.test(anterior(bloques[0])) ? bloques[0] : null);
  return elegido ? jsonBonito(elegido[1].trim()) : null;
}

function sujetoDe(expr) {
  if (expr === 'res.status') return 'El código HTTP';
  if (expr === 'res.responseTime') return 'El tiempo de respuesta (ms)';
  if (expr === 'res.body') return 'El cuerpo de la respuesta';
  let m = expr.match(/^res\.body\.(.+)$/) ?? expr.match(/^res\.body(\[.+\])$/) ?? expr.match(/^res\(['"](.+)['"]\)$/);
  if (m) return `El campo ${m[1]} de la respuesta`;
  m = expr.match(/^res\.headers?\.(.+)$/) ?? expr.match(/^res\.headers?\[['"]?([^'"\]]+)['"]?\]$/) ?? expr.match(/^res\.getHeader\(['"](.+)['"]\)$/);
  if (m) return `El encabezado ${m[1]}`;
  return expr;
}

const FRASES = {
  eq: (v) => `es igual a ${v}`, neq: (v) => `es distinto de ${v}`, gt: (v) => `es mayor que ${v}`,
  gte: (v) => `es mayor o igual que ${v}`, lt: (v) => `es menor que ${v}`, lte: (v) => `es menor o igual que ${v}`,
  in: (v) => `es uno de ${v}`, notIn: (v) => `no es ninguno de ${v}`, contains: (v) => `contiene ${v}`,
  notContains: (v) => `no contiene ${v}`, length: (v) => `tiene largo ${v}`, matches: (v) => `cumple el patrón ${v}`,
  notMatches: (v) => `no cumple el patrón ${v}`, startsWith: (v) => `empieza con ${v}`, endsWith: (v) => `termina con ${v}`,
  between: (v) => `está entre ${v}`, isEmpty: () => 'está vacío', isNotEmpty: () => 'no está vacío', isNull: () => 'es nulo',
  isUndefined: () => 'no está presente', isDefined: () => 'está presente', isTruthy: () => 'es verdadero',
  isFalsy: () => 'es falso', isJson: () => 'es un JSON', isNumber: () => 'es un número', isString: () => 'es un texto',
  isBoolean: () => 'es un booleano', isArray: () => 'es una lista',
};

export function describirAsercion(a, vars = {}, secretas = new Set()) {
  const valor = sustituir(a.valor, vars, secretas);
  return `${sujetoDe(a.expr)} ${(FRASES[a.operador] ?? ((v) => `${a.operador} ${v}`))(valor).trim()}.`;
}

// Un paso del test case (acción y resultado esperado) a partir de una petición ya leída.
export function pasoDeTestCase(peticion, { urlBase = null, qaUrlBase = null, vars = {}, secretas = [], heredados = [], auth = null, conNombre = false } = {}) {
  const secretasSet = new Set(secretas);
  const modoAuth = peticion.auth === 'inherit' ? (auth ?? 'none') : peticion.auth;
  const url = resolverUrl(peticion.url, { urlBase, qaUrlBase, vars, secretas: secretasSet, paramsRuta: peticion.paramsRuta });
  const cuerpo = cuerpoDe(peticion, vars, secretasSet);
  const encabezados = encabezadosDe(peticion, heredados, modoAuth, { vars, secretas: secretasSet, conJson: cuerpo?.tipo === 'json' });

  const accion = [`${conNombre && peticion.nombre ? `${peticion.nombre}: enviar` : 'Enviar'} ${peticion.metodo} ${url}`, 'Encabezados:',
    ...encabezados.map((h) => `- ${h.nombre}: ${h.valor}`)];
  if (cuerpo) accion.push(`Cuerpo (${cuerpo.tipo === 'json' ? 'JSON' : cuerpo.tipo}):`, cuerpo.texto);

  const estado = peticion.aserciones.find((a) => a.expr === 'res.status' && a.operador === 'eq')?.valor;
  const esperado = [estado ? `Responde HTTP ${sustituir(estado, vars, secretasSet)}.` : 'Responde sin error.'];
  const validaciones = peticion.aserciones.filter((a) => !(a.expr === 'res.status' && a.operador === 'eq'));
  if (validaciones.length) esperado.push('Validaciones:', ...validaciones.map((a) => `- ${describirAsercion(a, vars, secretasSet)}`));
  const respuesta = respuestaEsperada(sustituir(peticion.docs, vars, secretasSet));
  if (respuesta) esperado.push('Respuesta esperada (JSON):', respuesta);
  return { accion: accion.join('\n'), esperado: esperado.join('\n') };
}

// ───────────────────────────── colecciones ─────────────────────────────

const esDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const esArchivo = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

// ¿`p` es `dir` o está dentro de él?
function dentroDe(dir, p) {
  const rel = relative(dir, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

// Una ruta relativa se busca primero en la colección (si hay) y después en --root. Devuelve, en ese orden y
// sin repetir, los candidatos que cumplen `existe`. Una ruta absoluta es su único candidato.
export function candidatosDeRuta(ruta, { coleccion = null, root, existe = existsSync } = {}) {
  const lista = isAbsolute(ruta) ? [resolve(ruta)] : [coleccion ? resolve(coleccion, ruta) : null, resolve(root, ruta)];
  const vistos = new Set();
  return lista.filter((p) => {
    if (!p) return false;
    const clave = process.platform === 'win32' ? p.toLowerCase() : p;
    if (vistos.has(clave)) return false;
    vistos.add(clave);
    return existe(p);
  });
}

export function raizColeccion(desde) {
  let dir = resolve(desde);
  for (let i = 0; i < 30; i++) {
    if (existsSync(join(dir, 'bruno.json'))) return dir;
    const arriba = dirname(dir);
    if (arriba === dir) return null;
    dir = arriba;
  }
  return null;
}

function buscarColecciones(dir, profundidad = 0, hallados = []) {
  if (profundidad > MAX_PROFUNDIDAD || hallados.length > 20) return hallados;
  if (existsSync(join(dir, 'bruno.json'))) { hallados.push(dir); return hallados; }
  let entradas = [];
  try { entradas = readdirSync(dir, { withFileTypes: true }); } catch { return hallados; }
  for (const e of entradas) {
    if (!e.isDirectory() || e.name.startsWith('.') || CARPETAS_IGNORADAS.has(e.name.toLowerCase())) continue;
    buscarColecciones(join(dir, e.name), profundidad + 1, hallados);
  }
  return hallados;
}

// Los .bru de peticiones bajo `dir` (sin environments/, collection.bru ni folder.bru), relativos a la colección.
function listarPeticiones(dir, coleccion) {
  if (!esDir(dir)) return [aPosix(relative(coleccion, dir))];
  const salida = [];
  const recorrer = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const abs = join(d, e.name);
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || e.name === 'node_modules' || (d === coleccion && e.name === 'environments')) continue;
        recorrer(abs);
      } else if (e.name.endsWith('.bru') && !['collection.bru', 'folder.bru'].includes(e.name)) {
        salida.push(aPosix(relative(coleccion, abs)));
      }
    }
  };
  recorrer(dir);
  return salida.sort();
}

function entornosDe(coleccion) {
  try {
    return readdirSync(join(coleccion, 'environments')).filter((n) => n.endsWith('.bru')).map((n) => n.slice(0, -4)).sort();
  } catch {
    return [];
  }
}

function exigirEntorno(v, opcional = false) {
  if (v === undefined && opcional) return ENTORNO_POR_DEFECTO;
  if (typeof v !== 'string' || !/^[\w.-]{1,80}$/.test(v)) throw new ErrorKit('uso', '--env debe ser el nombre de un environment de la colección (por ejemplo local o qa).');
  if (ENTORNO_PRODUCCION.test(v)) throw new ErrorKit('uso', `El kit no usa Bruno contra producción (--env ${v}): solo local y QA.`);
  return v;
}

function coleccionDe(flags, root) {
  if (typeof flags.coleccion === 'string') {
    const abs = resolve(root, flags.coleccion);
    if (!existsSync(join(abs, 'bruno.json'))) throw new ErrorKit('no-existe', `${flags.coleccion} no es una colección de Bruno (no tiene bruno.json).`);
    return abs;
  }
  if (flags.coleccion === true) throw new ErrorKit('uso', 'Falta la carpeta en --coleccion <dir>.');
  const halladas = buscarColecciones(root);
  if (!halladas.length) throw new ErrorKit('no-existe', `No encontré ninguna colección de Bruno (carpeta con bruno.json) bajo ${aPosix(root)}: pásala con --coleccion <dir>.`);
  if (halladas.length > 1) {
    throw new ErrorKit('uso', `Hay ${halladas.length} colecciones de Bruno: elige una con --coleccion.`, { colecciones: halladas.map((d) => aPosix(relative(root, d)) || '.') });
  }
  return halladas[0];
}

// Para testcase la colección es opcional: la de --coleccion, la única bajo --root o ninguna (sin colección o
// con varias, las rutas se buscan solo en --root).
function coleccionOpcional(flags, root) {
  if (flags.coleccion !== undefined) return { dir: coleccionDe(flags, root), halladas: [] };
  const halladas = buscarColecciones(root);
  return { dir: halladas.length === 1 ? halladas[0] : null, halladas };
}

// "No existe <ruta> <dónde>": dónde se buscó una ruta relativa.
const dondeBusque = (coleccion, root) => (coleccion
  ? `ni en la colección (${aPosix(relative(root, coleccion)) || '.'}) ni bajo --root (${aPosix(root)})`
  : `bajo --root (${aPosix(root)})`);

// ───────────────────────────── reporte de bru ─────────────────────────────

const estadoDe = (s) => (s === 'pass' ? 'pasa' : 'falla');

function resultadoDe(r) {
  const aserciones = (r?.assertionResults ?? []).map((a) => ({
    expr: a?.lhsExpr ?? null, condicion: a?.rhsExpr ?? null, estado: estadoDe(a?.status), ...(a?.error ? { error: recortar(a.error) } : {}),
  }));
  const tests = [...(r?.preRequestTestResults ?? []), ...(r?.testResults ?? []), ...(r?.postResponseTestResults ?? [])].map((t) => ({
    nombre: t?.description ?? null, estado: estadoDe(t?.status), ...(t?.error ? { error: recortar(t.error) } : {}),
  }));
  const error = r?.error ? recortar(typeof r.error === 'string' ? r.error : (r.error.message ?? JSON.stringify(r.error))) : null;
  const omitido = r?.skipped === true || r?.status === 'skipped';
  const status = r?.response?.status;
  return {
    archivo: r?.test?.filename ? aPosix(r.test.filename) : null,
    nombre: r?.name ?? r?.suitename ?? null,
    metodo: r?.request?.method ?? null,
    url: r?.request?.url ? redactar(r.request.url) : null,
    estadoHttp: typeof status === 'number' ? status : null,
    tiempoMs: typeof r?.response?.responseTime === 'number' ? r.response.responseTime : null,
    ok: !omitido && !error && aserciones.every((a) => a.estado === 'pasa') && tests.every((t) => t.estado === 'pasa'),
    ...(omitido ? { omitido: true } : {}),
    aserciones,
    tests,
    error,
  };
}

// Resume el reporte de `bru run --reporter-json`: una lista de iteraciones con results (bru 1.x/2.x) o un
// objeto {summary, results} (las versiones con --output).
export function resumirReporte(json) {
  const iteraciones = Array.isArray(json) ? json : json && typeof json === 'object' ? [json] : [];
  const resultados = iteraciones.flatMap((it) => (Array.isArray(it?.results) ? it.results : [])).map(resultadoDe);
  const omitidos = resultados.filter((r) => r.omitido).length;
  return {
    total: resultados.length,
    pasaron: resultados.filter((r) => r.ok).length,
    fallaron: resultados.filter((r) => !r.ok && !r.omitido).length,
    ...(omitidos ? { omitidos } : {}),
    resultados,
  };
}

// ───────────────────────────── comandos ─────────────────────────────

const AYUDA_BRU = 'No encuentro el CLI de Bruno (bru) en el PATH. Instálalo con: npm install -g @usebruno/cli (si la política lo exige, pídelo a TI) y repite. /hu:entorno revisa todo lo que hace falta.';

function correrBru(coleccion, args, reporte) {
  const r = ejecutar('bru', [...args, '--reporter-json', reporte], { cwd: coleccion, timeoutMs: TIMEOUT_BRU_MS });
  if (!r.encontrado) throw new ErrorKit('entorno', AYUDA_BRU);
  if (!existsSync(reporte) && /reporter-json/i.test(`${r.stderr}\n${r.stdout}`) && /unknown|not allowed|desconocid|invalid/i.test(`${r.stderr}\n${r.stdout}`)) {
    // Un bru anterior a --reporter-json: rechaza la opción antes de correr nada; se repite con --output.
    return ejecutar('bru', [...args, '--output', reporte, '--format', 'json'], { cwd: coleccion, timeoutMs: TIMEOUT_BRU_MS });
  }
  return r;
}

async function cmdCorrer(flags) {
  const env = exigirEntorno(flags.env);
  const root = typeof flags.root === 'string' ? resolve(flags.root) : process.cwd();
  const coleccion = coleccionDe(flags, root);
  const entornos = entornosDe(coleccion);
  if (!entornos.includes(env)) {
    throw new ErrorKit('uso', `La colección no tiene el environment "${env}" (environments/${env}.bru).`, { entornos });
  }
  let objetivo = coleccion;
  if (flags.ruta === true || (typeof flags.ruta === 'string' && !flags.ruta.trim())) throw new ErrorKit('uso', 'Falta el archivo o la carpeta en --ruta.');
  if (typeof flags.ruta === 'string') {
    // Relativa a la colección o a --root, en ese orden; vale el primer candidato que esté dentro de la colección.
    const hallados = candidatosDeRuta(flags.ruta, { coleccion, root });
    if (!hallados.length) throw new ErrorKit('no-existe', `No existe ${flags.ruta} ${dondeBusque(coleccion, root)}.`);
    objetivo = hallados.find((p) => dentroDe(coleccion, p));
    if (!objetivo) throw new ErrorKit('uso', `--ruta debe estar dentro de la colección (${aPosix(relative(root, coleccion)) || '.'}): ${flags.ruta}`);
  }
  const rutaRel = objetivo === coleccion ? null : aPosix(relative(coleccion, objetivo));
  const args = ['run', ...(rutaRel ? [rutaRel] : []), ...(esDir(objetivo) ? ['-r'] : []), '--env', env];
  const base = { coleccion: aPosix(relative(root, coleccion)) || '.', env, ...(rutaRel ? { ruta: rutaRel } : {}) };
  if (flags['dry-run']) {
    return emitir({ dryRun: true, ...base, comando: ['bru', ...args, '--reporter-json', '<archivo temporal>'], peticiones: listarPeticiones(objetivo, coleccion) });
  }

  const dir = mkdtempSync(join(tmpdir(), 'hu-bruno-'));
  try {
    const reporte = join(dir, 'reporte.json');
    const r = correrBru(coleccion, args, reporte);
    if (r.timeout) throw new ErrorKit('entorno', `bru run no terminó en ${TIMEOUT_BRU_MS / 60_000} minutos.`);
    if (r.error) throw new ErrorKit('entorno', `No se pudo ejecutar bru (${r.ruta}): ${r.error}.`);
    let json;
    try { json = JSON.parse(readFileSync(reporte, 'utf8')); } catch {
      throw new ErrorKit('entorno', `bru no dejó un reporte legible (salió con código ${r.codigo}): ${primeraLinea(r.stderr, r.stdout) || 'sin salida'}`);
    }
    const resumen = resumirReporte(json);
    return emitir({ ok: resumen.total > 0 && resumen.fallaron === 0, ...base, ...resumen });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --salida <archivo.json>: dónde escribir los pasos (relativo a la carpeta actual), o null si van por stdout.
function destinoSalida(flags) {
  if (flags.salida === undefined) return null;
  if (flags.salida === true || (typeof flags.salida === 'string' && !flags.salida.trim())) throw new ErrorKit('uso', 'Falta el archivo en --salida <archivo.json>.');
  const destino = resolve(flags.salida);
  if (esDir(destino)) throw new ErrorKit('uso', `--salida es una carpeta: pasa la ruta de un archivo .json (${flags.salida}).`);
  return destino;
}

// JSON en UTF-8 sin BOM (writeFileSync no agrega BOM), legible y con salto de línea final.
function escribirPasos(destino, pasos) {
  try {
    mkdirSync(dirname(destino), { recursive: true });
    writeFileSync(destino, `${JSON.stringify(pasos, null, 2)}\n`, 'utf8');
  } catch (e) {
    throw new ErrorKit('entorno', `No pude escribir los pasos en ${aPosix(destino)}: ${e?.code ?? e?.message ?? e}.`);
  }
}

const USO_TESTCASE = 'Uso: bruno.mjs testcase <archivo.bru> [<archivo.bru>...] [--url-base <url>] [--env <nombre>] [--coleccion <dir>] [--salida <archivo.json>]';

async function cmdTestcase(posicionales, flags) {
  if (!posicionales.length) throw new ErrorKit('uso', USO_TESTCASE);
  const root = typeof flags.root === 'string' ? resolve(flags.root) : process.cwd();
  const destino = destinoSalida(flags);
  const { datos } = leerEquipo(flags);
  if (flags['url-base'] === true) throw new ErrorKit('uso', 'Falta la URL en --url-base <url>.');
  const urlBase = typeof flags['url-base'] === 'string' ? validarUrlBase(flags['url-base'].trim(), '--url-base') : null;
  const qa = dato(datos, 'calidad.qaUrlBase', '');
  const qaUrlBase = qa ? validarUrlBase(qa, 'calidad.qaUrlBase de equipo.json') : null;
  const env = exigirEntorno(flags.env, true);
  const { dir: coleccionBase, halladas } = coleccionOpcional(flags, root);

  const pasos = [];
  for (const archivo of posicionales) {
    // Relativo a la colección o a --root, en ese orden (el primero que sea un archivo).
    const [abs] = candidatosDeRuta(archivo, { coleccion: coleccionBase, root, existe: esArchivo });
    if (!abs) {
      const pista = halladas.length > 1 ? ` Hay ${halladas.length} colecciones bajo --root: si la ruta es relativa a una de ellas, pásala con --coleccion.` : '';
      throw new ErrorKit('no-existe', `No existe el archivo ${archivo} ${dondeBusque(coleccionBase, root)}.${pista}`,
        halladas.length > 1 ? { colecciones: halladas.map((d) => aPosix(relative(root, d)) || '.') } : {});
    }
    let texto;
    try { texto = readFileSync(abs, 'utf8'); } catch { throw new ErrorKit('no-existe', `No pude leer el archivo ${archivo}.`); }
    const peticion = leerPeticion(texto);
    if (!peticion) throw new ErrorKit('uso', `${basename(archivo)} no es una petición HTTP de Bruno (falta el bloque get, post, put, patch o delete).`);

    const coleccion = raizColeccion(dirname(abs));
    const niveles = [];
    if (coleccion) {
      niveles.push(leerNivel(join(coleccion, 'collection.bru')));
      const rel = relative(coleccion, dirname(abs));
      let d = coleccion;
      for (const parte of rel ? rel.split(sep) : []) { d = join(d, parte); niveles.push(leerNivel(join(d, 'folder.bru'))); }
    }
    const presentes = niveles.filter(Boolean);
    const entorno = coleccion && existsSync(join(coleccion, 'environments', `${env}.bru`))
      ? leerEntorno(readFileSync(join(coleccion, 'environments', `${env}.bru`), 'utf8')) : { vars: {}, secretas: [] };
    // Precedencia de Bruno: la petición, las carpetas, el environment y la colección (de mayor a menor).
    const vars = { ...(presentes[0]?.vars ?? {}), ...entorno.vars, ...Object.assign({}, ...presentes.slice(1).map((n) => n.vars)), ...peticion.vars };
    const auth = [...presentes].reverse().map((n) => n.auth).find((a) => a && a !== 'inherit') ?? null;
    pasos.push(pasoDeTestCase(peticion, {
      urlBase, qaUrlBase, vars, secretas: entorno.secretas, heredados: presentes.flatMap((n) => n.encabezados), auth, conNombre: posicionales.length > 1,
    }));
  }
  await validarPublicable(datos, pasos.flatMap((p, i) => [{ campo: `pasos[${i}].accion`, texto: p.accion }, { campo: `pasos[${i}].esperado`, texto: p.esperado }]));
  if (!destino) return emitir(pasos);
  escribirPasos(destino, pasos);
  return emitir({ ok: true, salida: aPosix(destino), pasos: pasos.length });
}

// ───────────────────────────── main ─────────────────────────────

const USO = 'Comandos: correr --env <nombre> [--coleccion <dir>] [--ruta <archivo o carpeta>] [--dry-run] | testcase <archivo.bru> [<archivo.bru>...] [--url-base <url>] [--env <nombre>] [--coleccion <dir>] [--salida <archivo.json>]. En todos: [--root <dir>] [--config <archivo>].';

export async function main(argv) {
  const [comando, ...resto] = argv;
  const { posicionales, flags } = parseArgs(resto, new Set(['dry-run']));
  try {
    switch (comando) {
      case 'correr': return await cmdCorrer(flags);
      case 'testcase': return await cmdTestcase(posicionales, flags);
      default: throw new ErrorKit('uso', USO);
    }
  } catch (e) {
    return emitirError(e);
  }
}

if (esPrincipal(import.meta.url)) await main(process.argv.slice(2));
