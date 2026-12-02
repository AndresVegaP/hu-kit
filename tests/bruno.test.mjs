import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  parsearBru, leerPeticion, leerEntorno, resolverUrl, respuestaEsperada, describirAsercion, pasoDeTestCase,
  resumirReporte, raizColeccion,
} from '../plugins/hu/scripts/bruno.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRUNO = resolve(HERE, '../plugins/hu/scripts/bruno.mjs');
const FIX = resolve(HERE, 'fixtures/bruno');
const COLECCION = join(FIX, 'api-clientes');
const CONFIG = resolve(HERE, 'fixtures/pr/equipo.json');
const WIN = process.platform === 'win32';
const UUID_FALSO = '00000000-0000-4000-8000-000000000000';

const temporales = [];
const carpeta = (prefijo) => {
  const dir = mkdtempSync(join(tmpdir(), prefijo));
  temporales.push(dir);
  return dir;
};
after(() => { for (const d of temporales) rmSync(d, { recursive: true, force: true }); });

const leer = (rel) => readFileSync(join(COLECCION, rel), 'utf8');

// ───────────────────────────── bru falso ─────────────────────────────

// Carpeta con un bru que delega en fixtures/bruno/bru-falso.mjs y el registro de llamadas.
function bruFalso({ reporte = null, codigo = 0, modo = '' } = {}) {
  const dir = carpeta('bruno-bru-');
  const falso = join(FIX, 'bru-falso.mjs');
  if (WIN) {
    writeFileSync(join(dir, 'bru.cmd'), `@echo off\r\n"${process.execPath}" "${falso}" %*\r\nexit /b %ERRORLEVEL%\r\n`);
  } else {
    writeFileSync(join(dir, 'bru'), `#!/bin/sh\nexec "${process.execPath}" "${falso}" "$@"\n`);
    chmodSync(join(dir, 'bru'), 0o755);
  }
  const log = join(dir, 'llamadas.jsonl');
  return {
    dir,
    env: { BRU_FALSO_LOG: log, BRU_FALSO_CODIGO: String(codigo), BRU_FALSO_MODO: modo, ...(reporte ? { BRU_FALSO_REPORTE: reporte } : {}) },
    llamadas: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
  };
}

// Entorno mínimo: el bru falso (si hay) como único PATH. No hereda tokens ni variables de la máquina.
function entorno(bru, extra = {}) {
  const env = { PATH: bru?.dir ?? carpeta('bruno-vacio-'), HU_EQUIPO_CONFIG: CONFIG, ...(bru?.env ?? {}) };
  for (const k of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'SystemDrive', 'windir']) if (process.env[k]) env[k] = process.env[k];
  return { ...env, ...extra };
}

function correr(args, { cwd = COLECCION, env = entorno(null) } = {}) {
  const r = spawnSync(process.execPath, [BRUNO, ...args], { cwd, env, encoding: 'utf8', windowsHide: true });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* sin JSON */ }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

const mismaRuta = (a, b) => (WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
const posix = (p) => p.split('\\').join('/');

// Repo de prueba: <raiz>/api es una colección con environments/qa.bru y <raiz> tiene otros .bru fuera de ella.
// `archivos` es {ruta relativa a la raíz: contenido}.
function repoBruno(archivos = {}) {
  const raiz = carpeta('bruno-repo-');
  const base = {
    'api/bruno.json': '{"version":"1","name":"api","type":"collection"}',
    'api/environments/qa.bru': 'vars {\n  baseUrl: https://api.qa.example.com\n}\n',
  };
  for (const [rel, texto] of Object.entries({ ...base, ...archivos })) {
    mkdirSync(dirname(join(raiz, rel)), { recursive: true });
    writeFileSync(join(raiz, rel), texto);
  }
  return raiz;
}

const getBru = (nombre, url) => `meta {\n  name: ${nombre}\n  type: http\n  seq: 1\n}\n\nget {\n  url: ${url}\n  body: none\n  auth: none\n}\n`;

// ───────────────────────────── formato .bru ─────────────────────────────

test('importar bruno.mjs no ejecuta la CLI', () => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(BRUNO).href)}); console.log(typeof m.main);`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'function');
});

test('parsearBru lee bloques de pares, de texto y de lista, con ~ y valores de varias líneas', () => {
  const texto = [
    'meta {', '  name: Prueba', '  seq: 3', '}', '',
    'headers {', '  Accept: application/json', '  ~x-apagado: 1', '}', '',
    'vars:pre-request {', "  consulta: '''", '    select *', '      from clientes', "  '''", '  otra: 2', '}', '',
    'body:json {', '  {', '    "a": { "b": 1 }', '  }', '}', '',
    'vars:secret [', '  token,', '  ~viejo', ']', '',
    'linea suelta fuera de bloque',
  ].join('\r\n');
  const bloques = parsearBru(texto);
  assert.deepEqual(bloques.map((b) => [b.nombre, b.tipo]), [['meta', 'dict'], ['headers', 'dict'], ['vars:pre-request', 'dict'], ['body:json', 'texto'], ['vars:secret', 'lista']]);
  assert.deepEqual(bloques[1].pares, [{ clave: 'Accept', valor: 'application/json', activo: true }, { clave: 'x-apagado', valor: '1', activo: false }]);
  assert.deepEqual(bloques[2].pares, [{ clave: 'consulta', valor: 'select *\n  from clientes', activo: true }, { clave: 'otra', valor: '2', activo: true }]);
  assert.equal(bloques[3].texto, '{\n  "a": { "b": 1 }\n}');
  assert.deepEqual(bloques[4].items, [{ valor: 'token', activo: true }, { valor: 'viejo', activo: false }]);
});

test('leerPeticion arma la petición de un .bru real', () => {
  const p = leerPeticion(leer('Clientes/Crear cliente.bru'));
  assert.equal(p.nombre, 'Crear cliente');
  assert.equal(p.seq, 1);
  assert.equal(p.metodo, 'POST');
  assert.equal(p.url, '{{baseUrl}}/api/{{version}}/clientes');
  assert.equal(p.auth, 'inherit');
  // El encabezado con ~ está desactivado y no cuenta.
  assert.deepEqual(p.encabezados, [{ nombre: 'x-transaction-id', valor: '{{$guid}}' }, { nombre: 'Accept', valor: 'application/json' }]);
  assert.equal(p.cuerpo.tipo, 'json');
  assert.deepEqual(JSON.parse(p.cuerpo.texto), { documento: '{{documento}}', nombre: 'Ana Pérez', correo: 'ana.perez@example.com' });
  assert.deepEqual(p.aserciones, [
    { expr: 'res.status', operador: 'eq', valor: '201' },
    { expr: 'res.body.id', operador: 'isDefined', valor: '' },
    { expr: 'res.body.documento', operador: 'eq', valor: '{{documento}}' },
  ]);
  assert.match(p.docs, /Respuesta esperada:/);

  const g = leerPeticion(leer('Clientes/Obtener cliente.bru'));
  assert.equal(g.metodo, 'GET');
  assert.equal(g.auth, 'bearer');
  assert.equal(g.cuerpo, null);
  assert.deepEqual(g.paramsRuta, { id: 'c-001' });
  assert.equal(leerPeticion(leer('Clientes/Eliminar cliente.bru')).metodo, 'DELETE');
  assert.equal(leerPeticion(leer('Clientes/Actualizar correo.bru')).metodo, 'PUT');
  // collection.bru y folder.bru no son peticiones.
  assert.equal(leerPeticion(leer('collection.bru')), null);
  assert.equal(leerPeticion(leer('Clientes/folder.bru')), null);
});

test('leerEntorno separa las variables de las secretas', () => {
  const e = leerEntorno(leer('environments/qa.bru'));
  assert.deepEqual(e.vars, { baseUrl: 'https://api-clientes.qa.example.com', documento: '87654321', apiKey: 'qa-clave-123456789' });
  assert.deepEqual(e.secretas, ['token', 'clientSecret']);
});

test('raizColeccion sube hasta la carpeta con bruno.json', () => {
  assert.ok(mismaRuta(raizColeccion(join(COLECCION, 'Clientes')), COLECCION));
  assert.equal(raizColeccion(carpeta('bruno-sin-col-')), null);
});

// ───────────────────────────── piezas del test case ─────────────────────────────

test('resolverUrl usa la URL base de QA, los parámetros de ruta y se niega con localhost', () => {
  const vars = { baseUrl: 'https://api.qa.example.com', version: 'v1' };
  assert.equal(resolverUrl('{{baseUrl}}/api/{{version}}/clientes/:id?x=1', { vars, paramsRuta: { id: 'c-1' } }), 'https://api.qa.example.com/api/v1/clientes/c-1?x=1');
  // --url-base manda sobre el environment.
  assert.equal(resolverUrl('{{baseUrl}}/api', { urlBase: 'https://otra.qa.example.com/', vars }), 'https://otra.qa.example.com/api');
  // Una URL literal cambia de host con --url-base.
  assert.equal(resolverUrl('http://localhost:5080/health', { urlBase: 'https://api.qa.example.com' }), 'https://api.qa.example.com/health');
  // Sin valor para el parámetro de ruta queda el marcador <nombre>.
  assert.equal(resolverUrl('{{baseUrl}}/c/:id', { vars }), 'https://api.qa.example.com/c/<id>');
  // calidad.qaUrlBase cuando el environment no la trae.
  assert.equal(resolverUrl('{{host}}/x', { qaUrlBase: 'https://qa.example.com' }), 'https://qa.example.com/x');
  assert.throws(() => resolverUrl('http://localhost:5080/health'), (e) => e.causa === 'uso' && /localhost/.test(e.message));
  assert.throws(() => resolverUrl('{{baseUrl}}/x', { vars: { baseUrl: 'http://127.0.0.1:8080' } }), /127\.0\.0\.1/);
  assert.throws(() => resolverUrl('{{baseUrl}}/x'), /--url-base/);
  // Una variable secreta nunca sirve de URL base.
  assert.throws(() => resolverUrl('{{baseUrl}}/x', { vars, secretas: new Set(['baseUrl']) }), /--url-base/);
});

test('describirAsercion y respuestaEsperada redactan lo esperado', () => {
  assert.equal(describirAsercion({ expr: 'res.body.total', operador: 'gte', valor: '{{minimo}}' }, { minimo: '2' }), 'El campo total de la respuesta es mayor o igual que 2.');
  assert.equal(describirAsercion({ expr: 'res.headers.location', operador: 'isDefined', valor: '' }), 'El encabezado location está presente.');
  assert.equal(describirAsercion({ expr: 'res.responseTime', operador: 'lt', valor: '500' }), 'El tiempo de respuesta (ms) es menor que 500.');
  const docs = 'Entrada:\n\n```json\n{"a":1}\n```\n\nRespuesta esperada:\n\n```json\n{"id":"c-1"}\n```\n';
  assert.equal(respuestaEsperada(docs), '{\n  "id": "c-1"\n}');
  // Un solo bloque que es la entrada no se toma como respuesta.
  assert.equal(respuestaEsperada('Cuerpo de entrada:\n```json\n{"a":1}\n```'), null);
  assert.equal(respuestaEsperada('Sin ejemplos.'), null);
});

test('pasoDeTestCase no copia tokens ni secretos', () => {
  const peticion = leerPeticion(leer('Clientes/Actualizar correo.bru'));
  const paso = pasoDeTestCase(peticion, {
    vars: { baseUrl: 'https://api.qa.example.com', version: 'v1', apiKey: 'qa-clave-123456789' },
    secretas: ['token', 'clientSecret'],
  });
  assert.match(paso.accion, /^Enviar PUT https:\/\/api\.qa\.example\.com\/api\/v1\/clientes\/c-001\/correo\n/);
  assert.match(paso.accion, /- Authorization: Bearer <token de prueba>/);
  assert.match(paso.accion, new RegExp(`- x-transaction-id: ${UUID_FALSO}`));
  assert.match(paso.accion, /- x-api-key: <valor de prueba>/);
  assert.match(paso.accion, /"clave": "<clientSecret>"/);
  assert.doesNotMatch(paso.accion, /eyJ|qa-clave|11111111-2222/);
  assert.equal(paso.esperado, 'Responde HTTP 200.\nValidaciones:\n- El campo correo de la respuesta es igual a ana.nueva@example.com.');
});

// ───────────────────────────── reporte de bru ─────────────────────────────

test('resumirReporte entiende la lista de iteraciones y el objeto {summary, results}', () => {
  const r = resumirReporte(JSON.parse(readFileSync(join(FIX, 'reportes/reporte-iteraciones.json'), 'utf8')));
  assert.equal(r.total, 4);
  assert.equal(r.pasaron, 1);
  assert.equal(r.fallaron, 2);
  assert.equal(r.omitidos, 1);
  assert.deepEqual(r.resultados[0], {
    archivo: 'Clientes/Crear cliente.bru',
    nombre: 'Clientes/Crear cliente',
    metodo: 'POST',
    url: 'https://api-clientes.qa.example.com/api/v1/clientes',
    estadoHttp: 201,
    tiempoMs: 87,
    ok: true,
    aserciones: [
      { expr: 'res.status', condicion: 'eq 201', estado: 'pasa' },
      { expr: 'res.body.id', condicion: 'isDefined', estado: 'pasa' },
      { expr: 'res.body.documento', condicion: 'eq 87654321', estado: 'pasa' },
    ],
    tests: [{ nombre: 'devuelve el id del cliente', estado: 'pasa' }],
    error: null,
  });
  const [, rojo, caido, omitido] = r.resultados;
  assert.equal(rojo.ok, false);
  assert.equal(rojo.estadoHttp, 404);
  assert.deepEqual(rojo.aserciones[0], { expr: 'res.status', condicion: 'eq 200', estado: 'falla', error: 'expected 404 to equal 200' });
  // Las credenciales de una URL nunca salen.
  assert.equal(rojo.url, 'https://[REDACTADO]@api-clientes.qa.example.com/api/v1/clientes/c-999?incluir=contactos');
  assert.equal(caido.ok, false);
  assert.equal(caido.estadoHttp, null);
  assert.equal(caido.error, 'connect ECONNREFUSED 10.0.0.15:443');
  assert.equal(omitido.omitido, true);
  assert.equal(omitido.estadoHttp, null);

  const o = resumirReporte(JSON.parse(readFileSync(join(FIX, 'reportes/reporte-objeto.json'), 'utf8')));
  assert.deepEqual([o.total, o.pasaron, o.fallaron, o.omitidos], [1, 1, 0, undefined]);
  assert.deepEqual(resumirReporte(null), { total: 0, pasaron: 0, fallaron: 0, resultados: [] });
});

// ───────────────────────────── testcase (CLI) ─────────────────────────────

test('testcase arma el paso con la URL de QA, encabezados de prueba, JSON de entrada y respuesta esperada', () => {
  const r = correr(['testcase', 'Clientes/Crear cliente.bru']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.length, 1);
  const [paso] = r.json;
  assert.deepEqual(Object.keys(paso), ['accion', 'esperado']);
  assert.equal(paso.accion, [
    'Enviar POST https://api-clientes.qa.example.com/api/v1/clientes',
    'Encabezados:',
    '- x-application-id: api-clientes',
    '- x-canal: web',
    `- x-transaction-id: ${UUID_FALSO}`,
    '- Accept: application/json',
    '- Authorization: Bearer <token de prueba>',
    '- Content-Type: application/json',
    'Cuerpo (JSON):',
    '{\n  "documento": "87654321",\n  "nombre": "Ana Pérez",\n  "correo": "ana.perez@example.com"\n}',
  ].join('\n'));
  assert.equal(paso.esperado, [
    'Responde HTTP 201.',
    'Validaciones:',
    '- El campo id de la respuesta está presente.',
    '- El campo documento de la respuesta es igual a 87654321.',
    'Respuesta esperada (JSON):',
    '{\n  "id": "c-001",\n  "documento": "87654321",\n  "nombre": "Ana Pérez"\n}',
  ].join('\n'));
  // Lo desactivado con ~ no aparece.
  assert.doesNotMatch(paso.accion, /x-debug/);
  assert.doesNotMatch(paso.esperado, /Otra/);
});

test('testcase hereda el auth de la colección y nunca copia un token ni un secreto', () => {
  let r = correr(['testcase', 'Clientes/Obtener cliente.bru', 'Clientes/Actualizar correo.bru', 'Clientes/Eliminar cliente.bru']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.length, 3);
  // Con varios archivos, cada paso lleva el nombre de la petición.
  assert.match(r.json[0].accion, /^Obtener cliente: enviar GET https:\/\/api-clientes\.qa\.example\.com\/api\/v1\/clientes\/c-001\?incluir=contactos\n/);
  assert.match(r.json[0].esperado, /- El tiempo de respuesta \(ms\) es menor que 2000\./);
  assert.match(r.json[0].esperado, /- El encabezado content-type contiene application\/json\./);
  assert.match(r.json[2].accion, /\/clientes\/<clienteId>\n/);
  assert.match(r.json[2].accion, /- Authorization: Bearer <token de prueba>/);
  const todo = JSON.stringify(r.json);
  assert.doesNotMatch(todo, /eyJ|qa-clave-123456789|11111111-2222/);
  for (const p of r.json) assert.ok(p.accion.includes(`x-transaction-id: ${UUID_FALSO}`), p.accion);

  // Health local no tiene auth: no se inventa un Authorization.
  r = correr(['testcase', 'Salud/Health local.bru', '--url-base', 'https://api-clientes.qa.example.com']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.json[0].accion, /^Enviar GET https:\/\/api-clientes\.qa\.example\.com\/health\n/);
  assert.doesNotMatch(r.json[0].accion, /Authorization/);
});

test('testcase: --url-base manda y el environment se elige con --env', () => {
  let r = correr(['testcase', 'Clientes/Crear cliente.bru', '--url-base', 'https://otra.qa.example.com/clientes-api/']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.json[0].accion, /^Enviar POST https:\/\/otra\.qa\.example\.com\/clientes-api\/api\/v1\/clientes\n/);
  // Con --env local la URL es localhost: el test case no la acepta.
  r = correr(['testcase', 'Clientes/Crear cliente.bru', '--env', 'local']);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.causa, 'uso');
  assert.match(r.json.error, /localhost/);
  r = correr(['testcase', 'Clientes/Crear cliente.bru', '--env', 'produccion']);
  assert.equal(r.code, 1);
  assert.match(r.json.error, /producción/);
  r = correr(['testcase', 'Clientes/Crear cliente.bru', '--url-base', 'ftp://qa.example.com']);
  assert.equal(r.code, 1);
  assert.match(r.json.error, /http o https/);
});

test('testcase fuera de una colección usa calidad.qaUrlBase de equipo.json', () => {
  const dir = carpeta('bruno-suelto-');
  writeFileSync(join(dir, 'ping.bru'), 'meta {\n  name: Ping\n  type: http\n  seq: 1\n}\n\nget {\n  url: {{baseUrl}}/ping\n  body: none\n  auth: none\n}\n');
  let r = correr(['testcase', 'ping.bru'], { cwd: dir });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /--url-base/);
  const config = join(dir, 'equipo.json');
  writeFileSync(config, JSON.stringify({ calidad: { qaUrlBase: 'https://api.qa.example.com' } }));
  r = correr(['testcase', 'ping.bru', '--config', config], { cwd: dir });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.json[0].accion, /^Enviar GET https:\/\/api\.qa\.example\.com\/ping\n/);
  assert.equal(r.json[0].esperado, 'Responde sin error.');
});

test('testcase con texto no publicable da exit 3', () => {
  const dir = carpeta('bruno-nopub-');
  writeFileSync(join(dir, 'adjunto.bru'), [
    'meta {', '  name: Adjunto', '  type: http', '  seq: 1', '}', '',
    'post {', '  url: https://api.qa.example.com/adjuntos', '  body: json', '  auth: none', '}', '',
    'body:json {', '  {', '    "archivo": "C:\\\\Users\\\\dev\\\\cliente.pdf"', '  }', '}', '',
  ].join('\n'));
  const r = correr(['testcase', 'adjunto.bru'], { cwd: dir });
  assert.equal(r.code, 3, r.stdout + r.stderr);
  assert.equal(r.json.causa, 'publicable');
  assert.ok(r.json.problemas.some((p) => p.regla === 'ruta-local' && p.campo === 'pasos[0].accion'), JSON.stringify(r.json.problemas));
});

test('testcase acepta rutas relativas a la colección o a --root, en ese orden', () => {
  const fuera = carpeta('bruno-tc-cwd-');
  // Relativa a la colección, aunque la carpeta actual sea otra y --root sea la carpeta que la contiene.
  let r = correr(['testcase', 'Clientes/Crear cliente.bru', '--root', FIX], { cwd: fuera });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const desdeColeccion = r.json;
  assert.match(desdeColeccion[0].accion, /^Enviar POST https:\/\/api-clientes\.qa\.example\.com\/api\/v1\/clientes\n/);
  // Relativa a --root (como la da git desde la raíz del repo): el mismo paso, con lo que hereda de la colección.
  r = correr(['testcase', 'api-clientes/Clientes/Crear cliente.bru', '--root', FIX], { cwd: fuera });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, desdeColeccion);

  // Si la ruta existe en los dos lugares, manda la colección.
  const raiz = repoBruno({
    'api/ping.bru': getBru('Ping colección', '{{baseUrl}}/desde-coleccion'),
    'ping.bru': getBru('Ping raíz', 'https://otra.qa.example.com/desde-root'),
  });
  r = correr(['testcase', 'ping.bru'], { cwd: raiz });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.json[0].accion, /^Enviar GET https:\/\/api\.qa\.example\.com\/desde-coleccion\n/);
  // La ruta desde la raíz llega al mismo .bru y usa el environment de su colección.
  r = correr(['testcase', 'api/ping.bru'], { cwd: raiz });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.json[0].accion, /^Enviar GET https:\/\/api\.qa\.example\.com\/desde-coleccion\n/);
  // Con --coleccion explícita, igual.
  r = correr(['testcase', 'ping.bru', '--coleccion', 'api'], { cwd: raiz });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.json[0].accion, /desde-coleccion/);
  r = correr(['testcase', 'ping.bru', '--coleccion', '.'], { cwd: raiz });
  assert.equal(r.code, 1);
  assert.equal(r.json.causa, 'no-existe');
  assert.match(r.json.error, /bruno\.json/);

  // Lo que no existe en ninguno de los dos lugares dice dónde se buscó.
  r = correr(['testcase', 'nada.bru'], { cwd: raiz });
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.causa, 'no-existe');
  assert.match(r.json.error, /ni en la colección \(api\) ni bajo --root/);
});

test('testcase con varias colecciones busca bajo --root y sugiere --coleccion', () => {
  const raiz = repoBruno({
    'otra/bruno.json': '{"version":"1","name":"otra","type":"collection"}',
    'otra/ping.bru': getBru('Ping otra', 'https://otra.qa.example.com/ping'),
  });
  let r = correr(['testcase', 'otra/ping.bru'], { cwd: raiz });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.json[0].accion, /^Enviar GET https:\/\/otra\.qa\.example\.com\/ping\n/);
  r = correr(['testcase', 'ping.bru'], { cwd: raiz });
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.causa, 'no-existe');
  assert.match(r.json.error, /2 colecciones/);
  assert.match(r.json.error, /--coleccion/);
  assert.deepEqual([...r.json.colecciones].sort(), ['api', 'otra']);
  r = correr(['testcase', 'ping.bru', '--coleccion', 'otra'], { cwd: raiz });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.json[0].accion, /otra\.qa\.example\.com\/ping/);
});

test('testcase --salida escribe los pasos en JSON UTF-8 sin BOM, listos para ado.mjs testcase-crear --pasos', () => {
  const archivos = ['Clientes/Crear cliente.bru', 'Clientes/Obtener cliente.bru'];
  const sinSalida = correr(['testcase', ...archivos]);
  assert.equal(sinSalida.code, 0, sinSalida.stdout + sinSalida.stderr);

  const destino = join(carpeta('bruno-salida-'), 'hu-1234', 'testcase-clientes.json');
  const r = correr(['testcase', ...archivos, '--salida', destino]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(Object.keys(r.json), ['ok', 'salida', 'pasos']);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.pasos, 2);
  assert.ok(mismaRuta(r.json.salida, posix(destino)), r.json.salida);
  const bytes = readFileSync(destino);
  assert.notDeepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'el archivo no lleva BOM');
  const texto = bytes.toString('utf8');
  assert.ok(texto.includes('Ana Pérez'), 'las tildes quedan en UTF-8');
  const pasos = JSON.parse(texto);
  assert.deepEqual(pasos, sinSalida.json);
  // Lo que exige ado.mjs testcase-crear --pasos: una lista no vacía de {accion, esperado} con texto.
  assert.ok(Array.isArray(pasos) && pasos.length > 0);
  for (const p of pasos) {
    assert.deepEqual(Object.keys(p), ['accion', 'esperado']);
    assert.ok(typeof p.accion === 'string' && p.accion.trim() && typeof p.esperado === 'string');
  }
});

test('testcase --salida relativa va a la carpeta actual, no a --root', () => {
  const cwd = carpeta('bruno-salida-rel-');
  const r = correr(['testcase', 'api-clientes/Clientes/Crear cliente.bru', '--root', FIX, '--salida', 'hu/pasos.json'], { cwd });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(existsSync(join(cwd, 'hu', 'pasos.json')));
  assert.ok(!existsSync(join(FIX, 'hu')));
  assert.ok(posix(r.json.salida).toLowerCase().endsWith('/hu/pasos.json'), r.json.salida);
  assert.equal(JSON.parse(readFileSync(join(cwd, 'hu', 'pasos.json'), 'utf8')).length, 1);
});

test('testcase --salida: sin valor o una carpeta es un error de uso, y con un error no escribe nada', () => {
  const dir = carpeta('bruno-salida-err-');
  let r = correr(['testcase', 'Clientes/Crear cliente.bru', '--salida']);
  assert.equal(r.code, 1);
  assert.equal(r.json.causa, 'uso');
  assert.match(r.json.error, /--salida/);
  r = correr(['testcase', 'Clientes/Crear cliente.bru', '--salida', dir]);
  assert.equal(r.code, 1);
  assert.equal(r.json.causa, 'uso');
  assert.match(r.json.error, /carpeta/);

  const destino = join(dir, 'pasos.json');
  r = correr(['testcase', 'Clientes/No existe.bru', '--salida', destino]);
  assert.equal(r.code, 1);
  assert.equal(r.json.causa, 'no-existe');
  assert.ok(!existsSync(destino));
  r = correr(['testcase', 'Clientes/Crear cliente.bru', '--env', 'local', '--salida', destino]);
  assert.equal(r.code, 1);
  assert.ok(!existsSync(destino));
  // Texto no publicable: exit 3 y ningún archivo.
  writeFileSync(join(dir, 'adjunto.bru'), [
    'meta {', '  name: Adjunto', '  type: http', '  seq: 1', '}', '',
    'post {', '  url: https://api.qa.example.com/adjuntos', '  body: json', '  auth: none', '}', '',
    'body:json {', '  {', '    "archivo": "C:\\\\Users\\\\dev\\\\cliente.pdf"', '  }', '}', '',
  ].join('\n'));
  r = correr(['testcase', 'adjunto.bru', '--salida', destino], { cwd: dir });
  assert.equal(r.code, 3, r.stdout + r.stderr);
  assert.ok(!existsSync(destino));
});

test('testcase: archivo inexistente, sin petición o sin argumentos', () => {
  let r = correr(['testcase', 'Clientes/No existe.bru']);
  assert.equal(r.code, 1);
  assert.equal(r.json.causa, 'no-existe');
  r = correr(['testcase', 'collection.bru']);
  assert.equal(r.code, 1);
  assert.equal(r.json.causa, 'uso');
  assert.match(r.json.error, /no es una petición HTTP/);
  r = correr(['testcase']);
  assert.equal(r.code, 1);
  assert.equal(r.json.causa, 'uso');
});

// ───────────────────────────── correr (CLI) ─────────────────────────────

test('correr --dry-run lista las peticiones y el comando sin llamar a bru', () => {
  const bru = bruFalso();
  let r = correr(['correr', '--env', 'qa', '--dry-run'], { env: entorno(bru) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, {
    dryRun: true,
    coleccion: '.',
    env: 'qa',
    comando: ['bru', 'run', '-r', '--env', 'qa', '--reporter-json', '<archivo temporal>'],
    peticiones: ['Clientes/Actualizar correo.bru', 'Clientes/Crear cliente.bru', 'Clientes/Eliminar cliente.bru', 'Clientes/Obtener cliente.bru', 'Salud/Health local.bru'],
  });
  r = correr(['correr', '--env', 'local', '--ruta', 'Clientes/Crear cliente.bru', '--dry-run'], { env: entorno(bru) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.comando, ['bru', 'run', 'Clientes/Crear cliente.bru', '--env', 'local', '--reporter-json', '<archivo temporal>']);
  assert.deepEqual(r.json.peticiones, ['Clientes/Crear cliente.bru']);
  // Desde otra carpeta, la colección se busca bajo --root.
  r = correr(['correr', '--env', 'qa', '--root', FIX, '--ruta', 'Salud', '--dry-run'], { cwd: carpeta('bruno-otro-'), env: entorno(bru) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.coleccion, 'api-clientes');
  assert.deepEqual(r.json.comando.slice(0, 3), ['bru', 'run', 'Salud']);
  assert.deepEqual(r.json.peticiones, ['Salud/Health local.bru']);
  assert.deepEqual(bru.llamadas(), []);
});

test('correr ejecuta bru en la raíz de la colección y resume el reporte, aunque haya rojos', () => {
  const bru = bruFalso({ reporte: 'reportes/reporte-iteraciones.json', codigo: 1 });
  const r = correr(['correr', '--env', 'qa', '--coleccion', COLECCION], { cwd: carpeta('bruno-cwd-'), env: entorno(bru) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.env, 'qa');
  assert.deepEqual([r.json.total, r.json.pasaron, r.json.fallaron, r.json.omitidos], [4, 1, 2, 1]);
  assert.equal(r.json.resultados.length, 4);
  const [llamada] = bru.llamadas();
  assert.deepEqual(llamada.args.slice(0, 5), ['run', '-r', '--env', 'qa', '--reporter-json']);
  assert.ok(mismaRuta(llamada.cwd, COLECCION), llamada.cwd);
  // El reporte temporal se borra al terminar.
  assert.ok(!existsSync(llamada.args[5]));
});

test('correr --ruta pasa el .bru tal cual, con espacios, y todo en verde da ok', () => {
  const bru = bruFalso({ reporte: 'reportes/reporte-objeto.json' });
  const r = correr(['correr', '--env', 'qa', '--ruta', 'Clientes/Crear cliente.bru'], { env: entorno(bru) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.ruta, 'Clientes/Crear cliente.bru');
  assert.deepEqual([r.json.total, r.json.pasaron, r.json.fallaron], [1, 1, 0]);
  assert.deepEqual(bru.llamadas()[0].args.slice(0, 4), ['run', 'Clientes/Crear cliente.bru', '--env', 'qa']);
});

test('correr --ruta acepta rutas relativas a la colección o a --root, en ese orden', () => {
  const bru = bruFalso();
  const raiz = repoBruno({
    'api/Salud/ping.bru': getBru('Ping', '{{baseUrl}}/ping'),
    'api/Clientes/listar.bru': getBru('Listar', '{{baseUrl}}/clientes'),
    // Una carpeta Salud fuera de la colección: con la misma ruta relativa, manda la de la colección.
    'Salud/otro.bru': getBru('Otro', 'https://api.qa.example.com/otro'),
  });
  let r = correr(['correr', '--env', 'qa', '--ruta', 'Salud', '--dry-run'], { cwd: raiz, env: entorno(bru) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.coleccion, 'api');
  assert.equal(r.json.ruta, 'Salud');
  assert.deepEqual(r.json.peticiones, ['Salud/ping.bru']);
  // Relativa a --root, como la da git desde la raíz del repo: bru la recibe relativa a la colección.
  r = correr(['correr', '--env', 'qa', '--ruta', 'api/Clientes/listar.bru', '--dry-run'], { cwd: raiz, env: entorno(bru) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ruta, 'Clientes/listar.bru');
  assert.deepEqual(r.json.comando, ['bru', 'run', 'Clientes/listar.bru', '--env', 'qa', '--reporter-json', '<archivo temporal>']);
  // Lo mismo con --root desde otra carpeta y la colección por --coleccion.
  r = correr(['correr', '--env', 'qa', '--root', raiz, '--coleccion', 'api', '--ruta', 'api/Clientes', '--dry-run'], { cwd: carpeta('bruno-otro-'), env: entorno(bru) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.comando.slice(0, 4), ['bru', 'run', 'Clientes', '-r']);
  assert.deepEqual(r.json.peticiones, ['Clientes/listar.bru']);
  // Lo que solo existe bajo --root y fuera de la colección no se corre.
  r = correr(['correr', '--env', 'qa', '--ruta', 'Salud/otro.bru', '--dry-run'], { cwd: raiz, env: entorno(bru) });
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.causa, 'uso');
  assert.match(r.json.error, /dentro de la colección \(api\)/);
  r = correr(['correr', '--env', 'qa', '--ruta', 'Nada', '--dry-run'], { cwd: raiz, env: entorno(bru) });
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.causa, 'no-existe');
  assert.match(r.json.error, /ni en la colección \(api\) ni bajo --root/);
  r = correr(['correr', '--env', 'qa', '--ruta', '', '--dry-run'], { cwd: raiz, env: entorno(bru) });
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.causa, 'uso');
  assert.deepEqual(bru.llamadas(), []);
});

test('correr repite con --output si el bru no conoce --reporter-json', () => {
  const bru = bruFalso({ reporte: 'reportes/reporte-objeto.json', modo: 'viejo' });
  const r = correr(['correr', '--env', 'qa'], { env: entorno(bru) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, true);
  const llamadas = bru.llamadas();
  assert.equal(llamadas.length, 2);
  assert.ok(llamadas[0].args.includes('--reporter-json'));
  assert.deepEqual(llamadas[1].args.slice(-4, -3), ['--output']);
  assert.deepEqual(llamadas[1].args.slice(-2), ['--format', 'json']);
});

test('correr sin reporte legible da exit 2', () => {
  const bru = bruFalso({ modo: 'sin-reporte' });
  const r = correr(['correr', '--env', 'qa'], { env: entorno(bru) });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.equal(r.json.causa, 'entorno');
  assert.match(r.json.error, /reporte legible/);
  assert.match(r.json.error, /root of a collection/);
});

test('correr sin bru en el PATH da exit 2 y dice cómo instalarlo', () => {
  const r = correr(['correr', '--env', 'qa']);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.equal(r.json.causa, 'entorno');
  assert.match(r.json.error, /npm install -g @usebruno\/cli/);
});

test('correr se niega con producción, un environment que no existe o --ruta fuera de la colección', () => {
  const bru = bruFalso();
  for (const env of ['prod', 'produccion', 'qa-prd', 'Production']) {
    const r = correr(['correr', '--env', env], { env: entorno(bru) });
    assert.equal(r.code, 1, env);
    assert.match(r.json.error, /producción/, env);
  }
  let r = correr(['correr', '--env', 'staging'], { env: entorno(bru) });
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.entornos, ['local', 'qa']);
  r = correr(['correr', '--env', 'qa;rm'], { env: entorno(bru) });
  assert.equal(r.code, 1);
  assert.equal(r.json.causa, 'uso');
  r = correr(['correr'], { env: entorno(bru) });
  assert.equal(r.code, 1);
  r = correr(['correr', '--env', 'qa', '--ruta', '../reportes'], { env: entorno(bru) });
  assert.equal(r.code, 1);
  assert.match(r.json.error, /dentro de la colección/);
  r = correr(['correr', '--env', 'qa', '--ruta', 'Clientes/No existe.bru'], { env: entorno(bru) });
  assert.equal(r.code, 1);
  assert.equal(r.json.causa, 'no-existe');
  assert.deepEqual(bru.llamadas(), []);
});

test('correr busca la colección: ninguna, varias o una que no lo es', () => {
  const bru = bruFalso();
  let r = correr(['correr', '--env', 'qa'], { cwd: carpeta('bruno-sin-'), env: entorno(bru) });
  assert.equal(r.code, 1);
  assert.equal(r.json.causa, 'no-existe');
  const raiz = carpeta('bruno-varias-');
  for (const nombre of ['api-a', 'api-b']) {
    mkdirSync(join(raiz, 'bruno', nombre), { recursive: true });
    writeFileSync(join(raiz, 'bruno', nombre, 'bruno.json'), '{"version":"1","name":"x","type":"collection"}');
  }
  // Las carpetas ignoradas (node_modules, bin, obj…) no cuentan.
  mkdirSync(join(raiz, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(raiz, 'node_modules', 'pkg', 'bruno.json'), '{}');
  r = correr(['correr', '--env', 'qa'], { cwd: raiz, env: entorno(bru) });
  assert.equal(r.code, 1);
  assert.match(r.json.error, /2 colecciones/);
  assert.deepEqual([...r.json.colecciones].sort(), ['bruno/api-a', 'bruno/api-b']);
  r = correr(['correr', '--env', 'qa', '--coleccion', 'bruno'], { cwd: raiz, env: entorno(bru) });
  assert.equal(r.code, 1);
  assert.equal(r.json.causa, 'no-existe');
  assert.match(r.json.error, /bruno\.json/);
});

test('un comando desconocido es un error de uso', () => {
  for (const args of [[], ['ejecutar'], ['correr', '--env', 'qa', '--coleccion']]) {
    const r = correr(args, { env: entorno(bruFalso()) });
    assert.equal(r.code, 1, JSON.stringify(args));
    assert.equal(r.json.causa, 'uso');
  }
});
