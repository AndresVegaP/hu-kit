import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  htmlATexto, decodificarEntidades, enlaceGit, consultaBacklog, redactar, markdownAHtml, quitarComentariosHtml, pasosXml, metodoPermitido, leerConfig, errorDeConexion,
} from '../plugins/hu/scripts/ado.mjs';
import { FRASES_POR_DEFECTO } from '../plugins/hu/scripts/lib/publicable.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ADO = resolve(HERE, '../plugins/hu/scripts/ado.mjs');
const FIX = resolve(HERE, 'fixtures/ado');
const CONFIG_PLUGIN = resolve(HERE, '../plugins/hu/config/equipo.json');
const CONFIG_PRUEBA = join(FIX, 'equipo.json');
const fixture = (nombre) => JSON.parse(readFileSync(join(FIX, nombre), 'utf8'));

const ORG = 'miorg';
const PROYECTO = 'Proyecto HU';
const PAT = 'patDePrueba0123456789abcdefghijklmnopqrstuvwxyzABCD';
const OTRO_PAT = 'patDeOtraVariable9876543210zyxwvutsrqponmlkjihgfedc';
const TOKEN_AZ = 'eyJhbGciOiJSUzI1NiJ9.tokenDeAzDePrueba0123456789.firmaDePrueba0123';
// Se arma en tiempo de ejecución: ningún archivo del repo trae algo con forma de token de GitHub.
const TOKEN_GH = ['gh', 'p_', 'Ab3dEf6hIj'.repeat(4)].join('');
const CUENTA = 'ana.perez@ejemplo.com';
const basic = (pat) => `Basic ${Buffer.from(`:${pat}`).toString('base64')}`;

const temporales = [];
const carpeta = (prefijo) => {
  const dir = mkdtempSync(join(tmpdir(), prefijo));
  temporales.push(dir);
  return dir;
};
// PATH vacío por defecto: ningún test llega al Azure CLI real de la máquina.
const SIN_PATH = carpeta('ado-sin-path-');

function archivo(nombre, contenido) {
  const ruta = join(carpeta('ado-archivo-'), nombre);
  writeFileSync(ruta, contenido);
  return ruta;
}

function configCon(ado = {}, resto = {}) {
  const base = fixture('equipo.json');
  return archivo('equipo.json', JSON.stringify({ ...base, ...resto, ado: { ...base.ado, ...ado } }));
}

// ───────────────────────────── servidor que imita ADO ─────────────────────────────

const servidor = {
  peticiones: [], violaciones: [], autorizacion: basic(PAT), eco: false, url: null, http: null,
  creados: new Map(), siguienteId: 5000, comentarios: 0, fallar: {}, paginaComentarios: 200,
};

const IDENTIDADES = { [CUENTA]: { displayName: 'Ana Pérez', uniqueName: CUENTA, id: '6b2f9d3e-0000-4000-8000-000000000001' } };
const POST_LECTURA = /\/_apis\/wit\/(?:wiql|workitemsbatch)$/;
const escrituras = () => servidor.peticiones.filter((p) => p.metodo !== 'GET' && !(p.metodo === 'POST' && POST_LECTURA.test(p.ruta)));

function responder(res, codigo, cuerpo, tipo = 'application/json; charset=utf-8') {
  res.writeHead(codigo, { 'content-type': tipo });
  res.end(typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo));
}

function leerItem(id) {
  if (servidor.creados.has(id)) return servidor.creados.get(id);
  try { return fixture(`workitem-${id}.json`); } catch { return null; }
}

// Aplica un JSON Patch como ADO: add o replace sobre /fields/<campo> y add sobre /relations/-. Valida el
// estado contra los del tipo. Devuelve un mensaje de error o null.
function aplicar(wi, ops) {
  if (!Array.isArray(ops)) return 'El cuerpo debe ser un JSON Patch (una lista de operaciones).';
  const estados = fixture('estados.json');
  for (const op of ops) {
    if (!['add', 'replace'].includes(op.op)) return `Operación no simulada: ${op.op}`;
    if (op.path === '/relations/-') {
      if (!op.value?.rel || !op.value?.url) return 'Relación sin rel o url.';
      (wi.relations ??= []).push(op.value);
      continue;
    }
    const campo = op.path.match(/^\/fields\/(.+)$/)?.[1];
    if (!campo) return `Ruta no simulada: ${op.path}`;
    let valor = op.value;
    if (campo === 'System.AssignedTo' && typeof valor === 'string') valor = IDENTIDADES[valor] ?? { displayName: valor };
    if (campo === 'System.State') {
      const validos = (estados[wi.fields['System.WorkItemType']] ?? []).map((s) => s.name);
      if (!validos.includes(valor)) return `TF401320: Rule Error for field State. Error code: Required, HasValues, LimitedToValues. Valor: ${valor}`;
    }
    wi.fields[campo] = valor;
  }
  return null;
}

async function atender(req, res) {
  let cuerpo = '';
  for await (const parte of req) cuerpo += parte;
  const url = new URL(req.url, 'http://local');
  const ruta = decodeURIComponent(url.pathname);
  const tipo = req.headers['content-type'] ?? null;
  servidor.peticiones.push({ metodo: req.method, ruta, query: url.searchParams, auth: req.headers.authorization, tipo, cuerpo });

  if (!['GET', 'POST', 'PATCH'].includes(req.method)) {
    servidor.violaciones.push(`${req.method} ${ruta}`);
    return responder(res, 405, { message: 'Método no simulado.' });
  }
  if (req.headers.authorization !== servidor.autorizacion) {
    // Con `eco`, el error repite la cabecera recibida: ado.mjs tiene que redactarla.
    const eco = servidor.eco ? ` Cabecera recibida: ${req.headers.authorization}` : '';
    return responder(res, 401, { message: `TF400813: el usuario no está autorizado.${eco}` });
  }
  const org = `/${ORG}`;
  const proyecto = `${org}/${PROYECTO}`;
  if (ruta === `${org}/_apis/connectionData`) return responder(res, 200, fixture('connectionData.json'));

  // Comentarios: el único API en preview.
  const comentario = ruta.match(/^\/miorg\/Proyecto HU\/_apis\/wit\/workItems\/(\d+)\/comments$/);
  if (comentario && req.method === 'GET') {
    if (url.searchParams.get('api-version') !== '7.1-preview.4') return responder(res, 400, { message: 'Falta api-version=7.1-preview.4' });
    if (servidor.fallar.comentarios) return responder(res, servidor.fallar.comentarios, { message: 'Fallo simulado al leer los comentarios.' });
    const id = Number(comentario[1]);
    if (!leerItem(id)) return responder(res, 404, fixture('no-existe.json'));
    // Como ADO: order=asc|desc por fecha de creación, $top por página (como mucho paginaComentarios) y un
    // continuationToken opaco mientras queden. Los borrados se devuelven y no cuentan en totalCount.
    const todos = [...(fixture('comentarios.json')[id] ?? [])];
    todos.sort((a, b) => Date.parse(a.createdDate) - Date.parse(b.createdDate));
    if (url.searchParams.get('order') === 'desc') todos.reverse();
    const top = Math.min(Number(url.searchParams.get('$top') ?? 200), servidor.paginaComentarios);
    const token = url.searchParams.get('continuationToken');
    const desde = token ? Number(Buffer.from(token, 'base64').toString('utf8').replace(/^desde-/, '')) : 0;
    if (!Number.isInteger(desde) || desde < 0) return responder(res, 400, { message: 'continuationToken inválido' });
    const comments = todos.slice(desde, desde + top);
    const siguiente = desde + comments.length < todos.length ? Buffer.from(`desde-${desde + comments.length}`).toString('base64') : undefined;
    return responder(res, 200, {
      totalCount: todos.filter((c) => !c.isDeleted).length, count: comments.length, comments,
      ...(siguiente ? { continuationToken: siguiente } : {}), url: `https://dev.azure.com/miorg/p/_apis/wit/workItems/${id}/comments`,
    });
  }
  if (comentario && req.method === 'POST') {
    if (url.searchParams.get('api-version') !== '7.1-preview.4') return responder(res, 400, { message: 'Falta api-version=7.1-preview.4' });
    if (!/^application\/json/.test(tipo ?? '')) return responder(res, 415, { message: 'Se esperaba application/json' });
    if (servidor.fallar.comentar) return responder(res, servidor.fallar.comentar, { message: 'Fallo simulado al comentar.' });
    const id = Number(comentario[1]);
    if (!leerItem(id)) return responder(res, 404, fixture('no-existe.json'));
    const { text } = JSON.parse(cuerpo);
    if (!text) return responder(res, 400, { message: 'text es obligatorio' });
    const comentarioId = 9100 + (++servidor.comentarios);
    // Con `cortar`, el comentario queda publicado pero la conexión se corta antes de responder.
    if (servidor.fallar.cortar) return res.socket.destroy();
    return responder(res, 200, { workItemId: id, id: comentarioId, version: 1, text, url: `https://dev.azure.com/miorg/p/_apis/wit/workItems/${id}/comments/${comentarioId}` });
  }
  if (url.searchParams.get('api-version') !== '7.1') return responder(res, 400, { message: 'Falta api-version=7.1' });

  if (ruta.startsWith(`${org}/_apis/projects/`)) {
    return ruta.slice(`${org}/_apis/projects/`.length) === PROYECTO
      ? responder(res, 200, fixture('proyecto.json'))
      : responder(res, 404, { message: 'TF200016: The following project does not exist.' });
  }
  if (ruta.startsWith(`${proyecto}/_apis/wit/fields/`)) {
    const campo = fixture('campos.json')[ruta.slice(`${proyecto}/_apis/wit/fields/`.length)];
    return campo ? responder(res, 200, campo) : responder(res, 404, { message: 'TF51535: Cannot find field.' });
  }
  if (ruta === `${proyecto}/_apis/wit/workitemtypes`) return responder(res, 200, fixture('workitemtypes.json'));
  const estados = ruta.match(/^\/miorg\/Proyecto HU\/_apis\/wit\/workitemtypes\/([^/]+)\/states$/);
  if (estados) {
    const lista = fixture('estados.json')[estados[1]];
    return lista ? responder(res, 200, { count: lista.length, value: lista }) : responder(res, 404, { message: 'TF51535: tipo inexistente.' });
  }

  // Crear un work item: JSON Patch a workitems/$<tipo>.
  const crear = ruta.match(/^\/miorg\/Proyecto HU\/_apis\/wit\/workitems\/\$(Task|Test Case)$/);
  if (crear && req.method === 'POST') {
    if (tipo !== 'application/json-patch+json') return responder(res, 415, { message: 'Se esperaba application/json-patch+json' });
    if (servidor.fallar.crear) return responder(res, servidor.fallar.crear, { message: 'TF237111: fallo simulado al crear.' });
    const id = ++servidor.siguienteId;
    const wi = { id, rev: 1, fields: { 'System.Id': id, 'System.WorkItemType': crear[1], 'System.State': crear[1] === 'Task' ? 'To Do' : 'Design', 'System.TeamProject': PROYECTO }, relations: [] };
    const error = aplicar(wi, JSON.parse(cuerpo));
    if (error) return responder(res, 400, { message: error });
    wi._links = { html: { href: `https://dev.azure.com/miorg/Proyecto%20HU/_workitems/edit/${id}` } };
    servidor.creados.set(id, wi);
    if (servidor.fallar.cortar) return res.socket.destroy();
    return responder(res, 200, wi);
  }

  const wi = ruta.match(/^\/miorg\/Proyecto HU\/_apis\/wit\/workitems\/(\d+)$/);
  if (wi && req.method === 'PATCH') {
    if (tipo !== 'application/json-patch+json') return responder(res, 415, { message: 'Se esperaba application/json-patch+json' });
    const item = leerItem(Number(wi[1]));
    if (!item) return responder(res, 404, fixture('no-existe.json'));
    const copia = structuredClone(item);
    const error = aplicar(copia, JSON.parse(cuerpo));
    if (error) return responder(res, 400, { message: error });
    copia.rev = (copia.rev ?? 1) + 1;
    servidor.creados.set(copia.id, copia);
    if (servidor.fallar.cortar) return res.socket.destroy();
    return responder(res, 200, copia);
  }
  if (wi && req.method === 'GET') {
    const item = leerItem(Number(wi[1]));
    if (!item) return responder(res, 404, fixture('no-existe.json'));
    const campos = url.searchParams.get('fields');
    if (campos) {
      const fields = Object.fromEntries(campos.split(',').filter((c) => c in item.fields).map((c) => [c, item.fields[c]]));
      return responder(res, 200, { id: item.id, rev: item.rev, fields, url: item.url });
    }
    if (url.searchParams.get('$expand') !== 'relations') return responder(res, 400, { message: 'Se esperaba $expand=relations o fields' });
    return responder(res, 200, item);
  }

  const leerSuite = ruta.match(/^\/miorg\/Proyecto HU\/_apis\/testplan\/Plans\/(\d+)\/suites\/(\d+)$/i);
  if (leerSuite && req.method === 'GET') {
    if (servidor.fallar.leerSuite) return responder(res, servidor.fallar.leerSuite, { message: 'Fallo simulado al leer la suite.' });
    if (leerSuite[1] !== '50' || leerSuite[2] !== '51') return responder(res, 404, { message: 'El test plan o la suite no existe.' });
    return responder(res, 200, { id: 51, name: 'Sprint 26.4.3 - Pagos', plan: { id: 50, name: 'Plan Pagos' }, suiteType: 'staticTestSuite' });
  }

  const suite = ruta.match(/^\/miorg\/Proyecto HU\/_apis\/testplan\/Plans\/(\d+)\/Suites\/(\d+)\/TestCase$/);
  if (suite && req.method === 'POST') {
    if (servidor.fallar.suite) return responder(res, servidor.fallar.suite, { message: 'Fallo simulado en la suite.' });
    if (suite[1] !== '50' || suite[2] !== '51') return responder(res, 404, { message: 'El test plan o la suite no existe.' });
    const lista = JSON.parse(cuerpo);
    if (!Array.isArray(lista) || !lista.every((x) => Number.isInteger(x?.workItem?.id))) return responder(res, 400, { message: 'Se esperaba [{workItem: {id}}]' });
    if (servidor.fallar.cortarSuite) return res.socket.destroy();
    return responder(res, 200, lista.map((x) => ({ workItem: { id: x.workItem.id, name: leerItem(x.workItem.id)?.fields?.['System.Title'] }, testPlan: { id: 50 }, testSuite: { id: 51 }, pointAssignments: [] })));
  }

  if (ruta === `${proyecto}/_apis/wit/workitemsbatch` && req.method === 'POST') {
    const { ids, fields } = JSON.parse(cuerpo);
    if (!Array.isArray(ids) || !Array.isArray(fields)) return responder(res, 400, { message: 'ids y fields son obligatorios' });
    // Como ADO: un campo que no existe en el proyecto es un 400, y solo vuelven los campos pedidos.
    const conocidos = fixture('campos.json');
    const inexistente = fields.find((c) => !c.startsWith('System.') && !(c in conocidos));
    if (inexistente) return responder(res, 400, { message: `TF51535: Cannot find field ${inexistente}.` });
    const todos = fixture('workitems.json');
    // Al revés a propósito: ado.mjs no debe depender del orden en que responde el servicio.
    const value = ids.map((i) => todos[i]).filter(Boolean).reverse()
      .map((wi) => ({ ...wi, fields: Object.fromEntries(fields.filter((c) => c in wi.fields).map((c) => [c, wi.fields[c]])) }));
    return responder(res, 200, { count: value.length, value });
  }
  if ((ruta === `${proyecto}/_apis/wit/wiql` || ruta === `${proyecto}/Equipo HU/_apis/wit/wiql`) && req.method === 'POST') {
    const { query } = JSON.parse(cuerpo);
    if (!/^SELECT /.test(query ?? '')) return responder(res, 400, { message: 'WIQL inválido' });
    return responder(res, 200, fixture('wiql.json'));
  }
  if (req.method !== 'GET') servidor.violaciones.push(`${req.method} ${ruta}`);
  return responder(res, 404, { message: `Ruta no simulada: ${req.method} ${ruta}` });
}

before(async () => {
  servidor.http = createServer((req, res) => {
    atender(req, res).catch((e) => responder(res, 500, { message: String(e) }));
  });
  await new Promise((ok) => servidor.http.listen(0, '127.0.0.1', ok));
  servidor.url = `http://127.0.0.1:${servidor.http.address().port}/${ORG}`;
});

after(async () => {
  await new Promise((ok) => servidor.http.close(ok));
  for (const dir of temporales) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  servidor.peticiones = [];
  servidor.autorizacion = basic(PAT);
  servidor.eco = false;
  servidor.creados = new Map();
  servidor.siguienteId = 5000;
  servidor.comentarios = 0;
  servidor.fallar = {};
  servidor.paginaComentarios = 200;
});

// ───────────────────────────── utilidades ─────────────────────────────

// Entorno mínimo y explícito: no hereda tokens ni configuración de la máquina del dev.
function entorno(extra = {}) {
  const env = { PATH: SIN_PATH, HU_EQUIPO_CONFIG: CONFIG_PRUEBA };
  for (const k of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) if (process.env[k]) env[k] = process.env[k];
  for (const [k, v] of Object.entries(extra)) { if (v === undefined) delete env[k]; else env[k] = v; }
  return env;
}

const conAdo = (extra = {}) => entorno({ HU_ADO_ORG: ORG, HU_ADO_PROJECT: PROYECTO, HU_ADO_BASE_URL: servidor.url, HU_ADO_PAT: PAT, ...extra });

// El servidor vive en este proceso: el script se corre en paralelo (spawn), nunca con spawnSync.
function correr(args, env, cwd = undefined) {
  return new Promise((ok, mal) => {
    const hijo = spawn(process.execPath, [ADO, ...args], { env, cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    hijo.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    hijo.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    hijo.on('error', mal);
    hijo.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* sin JSON */ }
      ok({ code, stdout, stderr, json });
    });
  });
}

function sinSecretos(r, ...tokens) {
  for (const t of tokens) {
    for (const forma of [t, Buffer.from(`:${t}`).toString('base64'), Buffer.from(t).toString('base64')]) {
      assert.ok(!r.stdout.includes(forma), `el token aparece en stdout: ${r.stdout}`);
      assert.ok(!r.stderr.includes(forma), `el token aparece en stderr: ${r.stderr}`);
    }
  }
}

function azFalso(salida, codigo = 0) {
  const dir = carpeta('ado-az-');
  if (process.platform === 'win32') {
    writeFileSync(join(dir, 'az.cmd'), `@echo off\r\necho %*> "%~dp0args.txt"\r\necho ${salida}\r\nexit /b ${codigo}\r\n`);
  } else {
    writeFileSync(join(dir, 'az'), `#!/bin/sh\necho "$@" > "\${0%/*}/args.txt"\necho '${salida}'\nexit ${codigo}\n`);
    chmodSync(join(dir, 'az'), 0o755);
  }
  return dir;
}

// Valor de un campo en un JSON Patch.
const campoDe = (ops, ref) => ops.find((o) => o.path === `/fields/${ref}`)?.value;
const relacionesDe = (ops) => ops.filter((o) => o.path === '/relations/-').map((o) => o.value);

// ───────────────────────────── HTML → texto ─────────────────────────────

test('htmlATexto: párrafos, saltos, listas anidadas, enlaces, imágenes y sin scripts ni comentarios', () => {
  const { fields } = fixture('workitem-1234.json');
  assert.equal(htmlATexto(fields['System.Description']), [
    'Como cliente quiero consultar mis pagos pendientes para saber cuánto debo.',
    '',
    'Endpoint nuevo: GET /api/v2/pagos/pendientes',
    '',
    '- Filtrar por fecha',
    '- Paginar',
    '  - máximo 50 por página',
    '',
    'Ver la wiki de pagos (https://wiki.ejemplo.com/pagos) y @Ana Pérez.',
    '',
    '[imagen: diagrama]',
  ].join('\n'));
});

test('htmlATexto: listas numeradas, tablas y entidades con nombre, decimales y hexadecimales', () => {
  const { fields } = fixture('workitem-1234.json');
  assert.equal(htmlATexto(fields['Microsoft.VSTS.Common.AcceptanceCriteria']), [
    '1. Dado que el cliente tiene pagos pendientes, cuando consulta, entonces ve la lista ordenada por fecha.',
    '2. Si no tiene pagos, recibe 200 con una lista vacía & un mensaje.',
    '3. La tabla TB_PAGOS solo se lee (sin cambios de esquema).',
    '',
    'Campo | Tipo',
    'monto | number',
    '',
    'Comparar <fecha> con “hoy” ✓',
  ].join('\n'));
});

test('htmlATexto: casos borde', () => {
  assert.equal(htmlATexto(null), null);
  assert.equal(htmlATexto(undefined), null);
  assert.equal(htmlATexto(''), '');
  assert.equal(htmlATexto('<div>&nbsp;</div><div><br></div>'), '');
  assert.equal(htmlATexto('Texto plano sin etiquetas'), 'Texto plano sin etiquetas');
  assert.equal(htmlATexto('<h2>Alcance</h2><p>Uno</p><p>Dos</p>'), '## Alcance\n\nUno\n\nDos');
  assert.equal(htmlATexto('línea 1<br/>línea 2<br>  línea 3'), 'línea 1\nlínea 2\nlínea 3');
  assert.equal(htmlATexto('<p>si a &lt; b y b &gt; c</p>'), 'si a < b y b > c');
  assert.equal(htmlATexto('<pre>  var x = 1;\n  var y = 2;</pre>'), '  var x = 1;\n  var y = 2;');
  assert.equal(htmlATexto('<a href="https://x.test/a">https://x.test/a</a>'), 'https://x.test/a');
  assert.equal(htmlATexto('<img src="x.png">'), '[imagen]');
  assert.equal(htmlATexto('<p>a</p>\n\n\n<p>b</p>'), 'a\n\nb');
});

test('decodificarEntidades: con nombre, numéricas y desconocidas', () => {
  assert.equal(decodificarEntidades('&Aacute;rea &ntilde;and&uacute; &iquest;s&iacute;? &euro;5'), 'Área ñandú ¿sí? €5');
  assert.equal(decodificarEntidades('&#233;&#xE9;&#XE9;&#160;'), 'ééé ');
  assert.equal(decodificarEntidades('&noexiste; &amp;amp;'), '&noexiste; &amp;');
});

test('enlaceGit: ramas, PR y commits de ADO', () => {
  assert.deepEqual(enlaceGit('vstfs:///Git/Ref/p%2Fr%2FGBfeature%2F1234_ConsultarPagos'), { tipo: 'rama', nombre: 'feature/1234_ConsultarPagos' });
  assert.deepEqual(enlaceGit('vstfs:///Git/Ref/p%2Fr%2FGTv1.2.0'), { tipo: 'tag', nombre: 'v1.2.0' });
  assert.deepEqual(enlaceGit('vstfs:///Git/PullRequestId/p%2Fr%2F77'), { tipo: 'pr', id: 77 });
  assert.deepEqual(enlaceGit('vstfs:///Git/Commit/p%2Fr%2Fabc123'), { tipo: 'commit', sha: 'abc123' });
  assert.equal(enlaceGit('vstfs:///Build/Build/12'), null);
  assert.equal(enlaceGit('https://ejemplo.com'), null);
});

test('consultaBacklog: WIQL con tipos, iteración escapada, @Me y orden del backlog', () => {
  const q = consultaBacklog({ huTypes: ['User Story', "Bug's"], campoOrden: 'Microsoft.VSTS.Common.BacklogPriority', iteracion: "Proyecto HU\\Sprint 'A'", soloMias: true });
  assert.match(q, /^SELECT \[System\.Id\] FROM WorkItems WHERE /);
  assert.match(q, /\[System\.WorkItemType\] IN \('User Story', 'Bug''s'\)/);
  assert.match(q, /\[System\.IterationPath\] UNDER 'Proyecto HU\\Sprint ''A'''/);
  assert.match(q, /\[System\.AssignedTo\] = @Me/);
  assert.match(q, /\[System\.State\] <> 'Removed'/);
  assert.match(q, /ORDER BY \[Microsoft\.VSTS\.Common\.BacklogPriority\] ASC, \[System\.Id\] ASC$/);
  const actual = consultaBacklog({ huTypes: ['Bug'], campoOrden: 'Microsoft.VSTS.Common.StackRank' });
  assert.match(actual, /\[System\.IterationPath\] = @CurrentIteration/);
  assert.doesNotMatch(actual, /@Me/);
});

test('redactar: cabeceras Basic y Bearer aunque el token no esté registrado', () => {
  assert.equal(redactar('Authorization: Basic OnBhdERlUHJ1ZWJhMDEyMzQ1Njc4OWFiYw=='), 'Authorization: Basic [REDACTADO]');
  assert.equal(redactar('Bearer eyJhbGciOiJSUzI1NiJ9.abcdefghijklmnop.qrstuv'), 'Bearer [REDACTADO]');
  assert.equal(redactar('Basic authentication'), 'Basic authentication');
});

// ───────────────────────────── markdown → HTML y pasos ─────────────────────────────

test('markdownAHtml: títulos, párrafos con saltos, listas anidadas con casillas, tablas, citas, código y enlaces', () => {
  assert.equal(markdownAHtml(readFileSync(join(FIX, 'task.md'), 'utf8')), [
    '<h1>Análisis de la HU 1234</h1>',
    '<p>Revisar los <strong>criterios de aceptación</strong> con el PO y el impacto en <code>pagos-api</code>.</p>',
    '<h2>Alcance</h2>',
    '<ul><li>☐ Endpoint nuevo <code>GET /api/v2/pagos/pendientes</code></li><li>☑ La tabla TB_PAGOS solo se lee<ul><li>sin cambios de esquema</li></ul></li></ul>',
    '<table><thead><tr><th>Repo</th><th>Zona</th></tr></thead><tbody><tr><td>pagos-api</td><td>clean</td></tr></tbody></table>',
  ].join(''));
  assert.equal(markdownAHtml('línea 1\nlínea 2'), '<p>línea 1<br>línea 2</p>');
  assert.equal(markdownAHtml('1. uno\n2. dos\n\n3. tres'), '<ol><li>uno</li><li>dos</li><li>tres</li></ol>');
  assert.equal(markdownAHtml('> cita *importante*'), '<blockquote><p>cita <em>importante</em></p></blockquote>');
  assert.equal(markdownAHtml('```json\n{\n  "a": "<b>"\n}\n```'), '<pre><code>{\n  &quot;a&quot;: &quot;&lt;b&gt;&quot;\n}</code></pre>');
  assert.equal(markdownAHtml('[wiki](https://wiki.ejemplo.com/a?b=1&c=2) y https://dev.azure.com/org.'),
    '<p><a href="https://wiki.ejemplo.com/a?b=1&amp;c=2">wiki</a> y <a href="https://dev.azure.com/org">https://dev.azure.com/org</a>.</p>');
  assert.equal(markdownAHtml('---'), '<hr>');
  assert.equal(markdownAHtml('~~viejo~~ y __nuevo__'), '<p><del>viejo</del> y <strong>nuevo</strong></p>');
});

test('quitarComentariosHtml: quita las notas <!-- --> y deja sus saltos de línea, para que las líneas no se corran', () => {
  assert.equal(quitarComentariosHtml('a<!-- oculto -->b'), 'ab');
  assert.equal(quitarComentariosHtml('uno\n<!-- nota\nde dos líneas -->\ndos'), 'uno\n\n\ndos');
  assert.equal(quitarComentariosHtml('﻿a\r\n<!-- x -->\r\nb'), 'a\n\nb');
  assert.equal(quitarComentariosHtml('<!-- sin cerrar'), '<!-- sin cerrar');
  assert.equal(quitarComentariosHtml('a <!-- 1 --> b <!-- 2 --> c'), 'a  b  c');
  assert.equal(quitarComentariosHtml(null), '');
});

test('markdownAHtml: escapa el HTML crudo, quita comentarios y no convierte enlaces peligrosos', () => {
  assert.equal(markdownAHtml('<script>alert(1)</script> & <b>x</b>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &lt;b&gt;x&lt;/b&gt;</p>');
  assert.equal(markdownAHtml('a<!-- oculto -->b'), '<p>ab</p>');
  assert.equal(markdownAHtml('uno\n<!-- nota\nde plantilla -->\ndos'), '<p>uno</p><p>dos</p>');
  assert.equal(markdownAHtml('<!-- sin cerrar'), '<p>&lt;!-- sin cerrar</p>');
  assert.equal(markdownAHtml('[clic](javascript:alert(1))'), '<p>clic (javascript:alert(1))</p>');
  assert.equal(markdownAHtml('[pago](https://es.wikipedia.org/wiki/Pago_(finanzas))'), '<p><a href="https://es.wikipedia.org/wiki/Pago_(finanzas)">pago</a></p>');
  assert.equal(markdownAHtml('![diagrama](https://ejemplo.com/d.png)'), '<p><a href="https://ejemplo.com/d.png">imagen: diagrama</a></p>');
  assert.equal(markdownAHtml('snake_case_name y 2*3*4 y \\*literal\\*'), '<p>snake_case_name y 2*3*4 y *literal*</p>');
  assert.equal(markdownAHtml(''), '');
  assert.equal(markdownAHtml('\r\n\r\n  texto  \r\n'), '<p>texto</p>');
});

test('pasosXml: un step por paso, HTML escapado dos veces, saltos de línea y sangría respetados', () => {
  const xml = pasosXml(fixture('pasos.json'));
  assert.match(xml, /^<steps id="0" last="3">/);
  assert.match(xml, /<\/steps>$/);
  assert.equal((xml.match(/<step /g) ?? []).length, 2);
  assert.match(xml, /<step id="2" type="ValidateStep"><parameterizedString isformatted="true">&lt;DIV&gt;&lt;P&gt;POST https:\/\/qa\.ejemplo\.com\/api\/v2\/pagos\/pendientes&lt;BR\/&gt;/);
  assert.match(xml, /&lt;BR\/&gt;&amp;nbsp;&amp;nbsp;&amp;quot;clienteId&amp;quot;: 42&lt;BR\/&gt;\}/);
  assert.match(xml, /Sin pagos &amp;lt;pendientes&amp;gt;/);
  assert.match(xml, /<step id="3" type="ActionStep"><parameterizedString isformatted="true">&lt;DIV&gt;&lt;P&gt;Revisar que la respuesta no cambie el contrato existente&lt;\/P&gt;&lt;\/DIV&gt;<\/parameterizedString><parameterizedString isformatted="true"><\/parameterizedString><description\/><\/step>/);
  assert.doesNotMatch(xml, /<pendientes>|<b>/);
});

// ───────────────────────────── configuración ─────────────────────────────

test('config/equipo.json del plugin: forma acordada y sin tokens', () => {
  const texto = readFileSync(CONFIG_PLUGIN, 'utf8');
  const config = JSON.parse(texto);
  for (const k of ['organization', 'project', 'team', 'apiVersion', 'fields', 'huTypes', 'estados', 'actividades', 'testPlan']) assert.ok(k in config.ado, `falta ado.${k}`);
  assert.equal(config.ado.apiVersion, '7.1');
  assert.deepEqual(config.ado.fields, {
    storyPoints: 'Microsoft.VSTS.Scheduling.StoryPoints',
    acceptanceCriteria: 'Microsoft.VSTS.Common.AcceptanceCriteria',
    backlogPriority: 'Microsoft.VSTS.Common.BacklogPriority',
    activity: 'Microsoft.VSTS.Common.Activity',
  });
  assert.deepEqual(config.ado.huTypes, ['User Story', 'Product Backlog Item', 'Bug']);
  assert.deepEqual(config.ado.estados, { hu: { activa: 'Active', cerrada: 'Accepted' }, task: { porHacer: 'To Do', activa: 'Active', cerrada: 'Accepted' } });
  assert.deepEqual(config.ado.actividades, { analisis: 'Requirements', desarrollo: 'Development', documentacion: 'Documentation', certificacion: 'Testing' });
  assert.deepEqual(config.ado.testPlan, { planId: null, suiteId: null });
  assert.deepEqual(config.ramas.feature, { prefijo: 'feature/', base: 'develop' });
  assert.deepEqual(config.ramas.dummy, { prefijo: 'dummy/', base: 'main' });
  assert.equal(config.ramas.largoMaximo, 60);
  assert.equal(config.pr.base, 'develop');
  assert.equal(config.gate.coberturaMinima, 90);
  assert.deepEqual(config.publicacion.frasesProhibidas, [...FRASES_POR_DEFECTO]);
  assert.deepEqual(config.calidad, { sonarUrl: null, veracodeUrl: null, qaUrlBase: null, $comentario: config.calidad.$comentario });
  assert.equal(config.estimacion.diasPorStoryPoint, 1);
  for (const dia of ['lunes', 'martes', 'miercoles', 'jueves']) assert.deepEqual(config.horario.dias[dia], { inicio: '09:00', fin: '18:30' });
  assert.deepEqual(config.horario.dias.viernes, { inicio: '09:00', fin: '14:00' });
  assert.ok('almuerzo' in config.horario);
  assert.doesNotMatch(texto, /"(?:pat|token|password)"\s*:/i);
});

test('leerConfig: las claves ausentes toman los valores por defecto y las presentes los pisan', () => {
  const previas = { org: process.env.HU_ADO_ORG, proyecto: process.env.HU_ADO_PROJECT, base: process.env.HU_ADO_BASE_URL };
  try {
    delete process.env.HU_ADO_ORG; delete process.env.HU_ADO_PROJECT; delete process.env.HU_ADO_BASE_URL;
    const minima = archivo('minima.json', JSON.stringify({ ado: { organization: 'miorg', project: PROYECTO } }));
    const c = leerConfig({ config: minima });
    assert.equal(c.apiVersion, '7.1');
    assert.equal(c.campos.activity, 'Microsoft.VSTS.Common.Activity');
    assert.deepEqual(c.estados, { hu: { activa: 'Active', cerrada: 'Accepted' }, task: { porHacer: 'To Do', activa: 'Active', cerrada: 'Accepted' } });
    assert.deepEqual(c.actividades, { analisis: 'Requirements', desarrollo: 'Development', documentacion: 'Documentation', certificacion: 'Testing' });
    assert.deepEqual(c.testPlan, { planId: null, suiteId: null });
    assert.deepEqual(c.frasesProhibidas, [...FRASES_POR_DEFECTO]);

    const propia = archivo('propia.json', JSON.stringify({
      ado: { organization: 'miorg', project: PROYECTO, estados: { task: { activa: 'In Progress' } }, actividades: { analisis: 'Design' }, testPlan: { planId: 50, suiteId: '51' }, fields: { activity: 'Custom.Actividad' } },
      publicacion: { frasesProhibidas: ['frase propia'] },
    }));
    const p = leerConfig({ config: propia });
    assert.deepEqual(p.estados.task, { porHacer: 'To Do', activa: 'In Progress', cerrada: 'Accepted' });
    assert.deepEqual(p.estados.hu, { activa: 'Active', cerrada: 'Accepted' });
    assert.equal(p.actividades.analisis, 'Design');
    assert.equal(p.actividades.desarrollo, 'Development');
    assert.deepEqual(p.testPlan, { planId: 50, suiteId: 51 });
    assert.equal(p.campos.activity, 'Custom.Actividad');
    assert.deepEqual(p.frasesProhibidas, ['frase propia']);
  } finally {
    for (const [k, v] of [['HU_ADO_ORG', previas.org], ['HU_ADO_PROJECT', previas.proyecto], ['HU_ADO_BASE_URL', previas.base]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test('falta la organización: exit 2 con el mensaje de configuración y sin salir a la red', async () => {
  const r = await correr(['hu', '1234'], entorno({ HU_ADO_PROJECT: PROYECTO, HU_ADO_BASE_URL: servidor.url, HU_ADO_PAT: PAT }));
  assert.equal(r.code, 2, r.stdout);
  assert.equal(r.json.causa, 'configuracion');
  assert.equal(r.json.error, 'falta ado.organization: complétalo en config/equipo.json o con HU_ADO_ORG');
  assert.equal(servidor.peticiones.length, 0);
  sinSecretos(r, PAT);
});

test('falta el proyecto: exit 2', async () => {
  for (const comando of [['check'], ['backlog'], ['comentar', '1234', '--archivo', join(FIX, 'comentario.md')]]) {
    const r = await correr(comando, entorno({ HU_ADO_ORG: ORG, HU_ADO_BASE_URL: servidor.url, HU_ADO_PAT: PAT }));
    assert.equal(r.code, 2, r.stdout);
    assert.equal(r.json.error, 'falta ado.project: complétalo en config/equipo.json o con HU_ADO_PROJECT');
  }
  assert.equal(servidor.peticiones.length, 0);
});

test('la configuración del archivo vale cuando no hay variables', async () => {
  const dir = carpeta('ado-config-');
  const config = { ado: { ...fixture('equipo.json').ado, organization: 'https://dev.azure.com/miorg/', project: PROYECTO } };
  writeFileSync(join(dir, 'equipo.json'), JSON.stringify(config));
  const r = await correr(['check', '--config', join(dir, 'equipo.json')], entorno({ HU_ADO_BASE_URL: servidor.url, HU_ADO_PAT: PAT }));
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.organizacion, 'miorg');
  assert.equal(r.json.proyecto, PROYECTO);
});

test('config inexistente o inválida: exit 2', async () => {
  const dir = carpeta('ado-config-');
  writeFileSync(join(dir, 'roto.json'), '{ esto no es JSON');
  for (const ruta of [join(dir, 'no-existe.json'), join(dir, 'roto.json')]) {
    const r = await correr(['check'], conAdo({ HU_EQUIPO_CONFIG: ruta }));
    assert.equal(r.code, 2, r.stdout);
    assert.equal(r.json.causa, 'configuracion');
  }
});

test('HU_ADO_BASE_URL en http hacia otra máquina: exit 2 y el token no sale', async () => {
  const r = await correr(['check'], conAdo({ HU_ADO_BASE_URL: 'http://ejemplo.test/miorg' }));
  assert.equal(r.code, 2, r.stdout);
  assert.equal(r.json.causa, 'configuracion');
  assert.match(r.json.error, /https/);
  assert.equal(servidor.peticiones.length, 0);
});

// ───────────────────────────── autenticación ─────────────────────────────

test('check con PAT: Basic con el PAT, usuario visible, estados verificados y el token nunca en la salida', async () => {
  const r = await correr(['check'], conAdo());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.organizacion, ORG);
  assert.equal(r.json.proyecto, PROYECTO);
  assert.equal(r.json.usuario, 'Ana Pérez');
  assert.equal(r.json.autenticacion, 'pat');
  assert.equal(r.json.variable, 'HU_ADO_PAT');
  assert.deepEqual(r.json.tiposHu, { encontrados: ['User Story', 'Bug'], ausentes: ['Product Backlog Item'] });
  assert.equal(r.json.campos.storyPoints.existe, true);
  assert.equal(r.json.campos.activity.existe, true);
  assert.equal(r.json.campos.backlogPriority.existe, false);
  assert.ok(r.json.avisos.some((a) => a.includes('Microsoft.VSTS.Common.BacklogPriority')));
  // El Bug del proyecto de prueba no tiene el estado Accepted.
  assert.deepEqual(r.json.estados.faltan, [{ tipo: 'Bug', clave: 'hu.cerrada', estado: 'Accepted' }]);
  assert.ok(r.json.avisos.some((a) => a.includes('ado.estados.hu.cerrada') && a.includes('Bug')));
  assert.deepEqual(r.json.estados.task, { porHacer: 'To Do', activa: 'Active', cerrada: 'Accepted' });
  assert.equal(r.json.actividades.certificacion, 'Testing');
  assert.deepEqual(r.json.testPlan, { planId: null, suiteId: null });
  assert.ok(r.json.avisos.some((a) => a.includes('ado.testPlan')));
  const estados = servidor.peticiones.filter((p) => p.ruta.endsWith('/states')).map((p) => p.ruta.split('/').at(-2));
  assert.deepEqual(estados, ['User Story', 'Bug', 'Task']);
  assert.ok(servidor.peticiones.length > 0);
  for (const p of servidor.peticiones) assert.equal(p.auth, basic(PAT));
  assert.ok(!r.stdout.includes(CUENTA));
  assert.deepEqual(escrituras(), []);
  sinSecretos(r, PAT);
});

test('check con ado.testPlan: verifica que la suite exista y, sin permiso, solo avisa', async () => {
  const bien = await correr(['check'], conAdo({ HU_EQUIPO_CONFIG: configCon({ testPlan: { planId: 50, suiteId: 51 } }) }));
  assert.equal(bien.code, 0, bien.stdout + bien.stderr);
  assert.deepEqual(bien.json.testPlan, { planId: 50, suiteId: 51, existe: true, suite: 'Sprint 26.4.3 - Pagos' });
  assert.ok(!bien.json.avisos.some((a) => a.includes('ado.testPlan')), bien.stdout);
  const get = servidor.peticiones.find((p) => /\/testplan\//i.test(p.ruta));
  assert.equal(get.metodo, 'GET');
  assert.equal(get.ruta, `/${ORG}/${PROYECTO}/_apis/testplan/Plans/50/suites/51`);

  const mal = await correr(['check'], conAdo({ HU_EQUIPO_CONFIG: configCon({ testPlan: { planId: 60, suiteId: 61 } }) }));
  assert.equal(mal.code, 0, mal.stdout);
  assert.equal(mal.json.testPlan.existe, false);
  assert.ok(mal.json.avisos.some((a) => a.includes('ado.testPlan') && a.includes('61')), mal.stdout);

  servidor.fallar.leerSuite = 403;
  const sinPermiso = await correr(['check'], conAdo({ HU_EQUIPO_CONFIG: configCon({ testPlan: { planId: 50, suiteId: 51 } }) }));
  assert.equal(sinPermiso.code, 0, sinPermiso.stdout);
  assert.equal(sinPermiso.json.testPlan.existe, null);
  assert.ok(sinPermiso.json.avisos.some((a) => a.includes('Test Management')), sinPermiso.stdout);
  assert.deepEqual(escrituras(), []);
  sinSecretos(sinPermiso, PAT);
});

test('PAT: HU_ADO_PAT manda; si falta, se usa AZURE_DEVOPS_EXT_PAT', async () => {
  servidor.autorizacion = basic(OTRO_PAT);
  const r = await correr(['check'], conAdo({ HU_ADO_PAT: undefined, AZURE_DEVOPS_EXT_PAT: OTRO_PAT }));
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.variable, 'AZURE_DEVOPS_EXT_PAT');
  sinSecretos(r, OTRO_PAT);

  servidor.autorizacion = basic(PAT);
  const ambos = await correr(['check'], conAdo({ AZURE_DEVOPS_EXT_PAT: OTRO_PAT }));
  assert.equal(ambos.code, 0, ambos.stdout);
  assert.equal(ambos.json.variable, 'HU_ADO_PAT');
});

test('PAT rechazado: exit 2 de autenticación y el token redactado aunque el servidor lo repita', async () => {
  servidor.eco = true;
  servidor.autorizacion = 'Basic otra-cosa';
  const comandos = [
    ['check'], ['hu', '1234'], ['comentarios', '1234'], ['backlog', '--iteration', 'Proyecto HU\\Sprint 26.4.3'],
    ['task-crear', '1234', '--tipo', 'analisis', '--titulo', 'Análisis de la HU 1234', '--archivo', join(FIX, 'task.md')],
    ['actualizar', '1234', '--estado', 'activa'],
    ['comentar', '1234', '--archivo', join(FIX, 'comentario.md')],
    ['testcase-crear', '1234', '--titulo', 'Consulta de pagos', '--pasos', join(FIX, 'pasos.json')],
  ];
  for (const comando of comandos) {
    const r = await correr(comando, conAdo());
    assert.equal(r.code, 2, `${comando[0]}: ${r.stdout}`);
    assert.equal(r.json.causa, 'autenticacion');
    assert.match(r.json.error, /HTTP 401/);
    assert.match(r.json.detalle, /REDACTADO/);
    sinSecretos(r, PAT);
  }
});

test('sin PAT y sin Azure CLI: exit 2 de autenticación, sin salir a la red', async () => {
  const r = await correr(['hu', '1234'], conAdo({ HU_ADO_PAT: undefined }));
  assert.equal(r.code, 2, r.stdout);
  assert.equal(r.json.causa, 'autenticacion');
  assert.match(r.json.error, /HU_ADO_PAT/);
  assert.match(r.json.error, /az login/);
  assert.match(r.json.error, /no está instalado/);
  assert.equal(servidor.peticiones.length, 0);
});

test('sin PAT, con Azure CLI: Bearer con el token de az, que nunca se imprime', async () => {
  const dir = azFalso(TOKEN_AZ);
  servidor.autorizacion = `Bearer ${TOKEN_AZ}`;
  const r = await correr(['check'], conAdo({ HU_ADO_PAT: undefined, PATH: dir }));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.autenticacion, 'az');
  assert.equal(r.json.variable, undefined);
  for (const p of servidor.peticiones) assert.equal(p.auth, `Bearer ${TOKEN_AZ}`);
  const args = readFileSync(join(dir, 'args.txt'), 'utf8');
  assert.match(args, /account get-access-token --resource 499b84ac-1321-427f-aa17-267ca6975798 --query accessToken -o tsv/);
  sinSecretos(r, TOKEN_AZ);

  // Una escritura con el token de az tampoco lo muestra.
  const comentario = await correr(['comentar', '1234', '--archivo', join(FIX, 'comentario.md')], conAdo({ HU_ADO_PAT: undefined, PATH: dir }));
  assert.equal(comentario.code, 0, comentario.stdout);
  sinSecretos(comentario, TOKEN_AZ);

  // Con el token rechazado, el error tampoco lo muestra.
  servidor.eco = true;
  servidor.autorizacion = 'Bearer otro';
  const rechazado = await correr(['hu', '1234'], conAdo({ HU_ADO_PAT: undefined, PATH: dir }));
  assert.equal(rechazado.code, 2, rechazado.stdout);
  assert.equal(rechazado.json.causa, 'autenticacion');
  sinSecretos(rechazado, TOKEN_AZ);
});

test('Azure CLI sin sesión: exit 2 de autenticación', async () => {
  const dir = azFalso('ERROR: Please run az login to setup account.', 1);
  const r = await correr(['check'], conAdo({ HU_ADO_PAT: undefined, PATH: dir }));
  assert.equal(r.code, 2, r.stdout);
  assert.equal(r.json.causa, 'autenticacion');
  assert.match(r.json.error, /az no entregó un token/);
  assert.equal(servidor.peticiones.length, 0);
});

// ───────────────────────────── hu ─────────────────────────────

test('hu <id>: campos, HTML convertido, hijos, padre, relaciones, enlaces de git y url', async () => {
  const r = await correr(['hu', '1234'], conAdo());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const hu = r.json;
  assert.equal(hu.id, 1234);
  assert.equal(hu.tipo, 'User Story');
  assert.equal(hu.titulo, 'Consultar pagos pendientes');
  assert.equal(hu.estado, 'New');
  assert.equal(hu.storyPoints, 3);
  assert.equal(hu.prioridad, 2);
  assert.equal(hu.iterationPath, 'Proyecto HU\\Sprint 26.4.3');
  assert.equal(hu.areaPath, 'Proyecto HU\\Pagos');
  assert.equal(hu.asignado, 'Ana Pérez');
  assert.deepEqual(hu.tags, ['api', 'pagos']);
  assert.match(hu.descripcion, /^Como cliente quiero consultar mis pagos pendientes para saber cuánto debo\.\n\n/);
  assert.match(hu.descripcion, /\n {2}- máximo 50 por página\n/);
  assert.doesNotMatch(hu.descripcion, /<|&nbsp;|alert|comentario oculto/);
  assert.match(hu.criteriosAceptacion, /^1\. Dado que el cliente/);
  assert.match(hu.criteriosAceptacion, /\n2\. Si no tiene pagos, recibe 200 con una lista vacía & un mensaje\.\n/);
  assert.deepEqual(hu.hijos, [
    { id: 1235, tipo: 'Task', titulo: 'Análisis de la HU 1234', estado: 'To Do', actividad: 'Requirements' },
    { id: 1236, tipo: 'Task', titulo: 'Desarrollo de la HU 1234', estado: 'To Do', actividad: 'Development' },
  ]);
  assert.deepEqual(hu.padre, { id: 1200, tipo: 'Feature', titulo: 'Pagos en línea', estado: 'Active' });
  assert.deepEqual(hu.relaciones, [
    { relacion: 'Related', id: 1250, tipo: 'User Story', titulo: 'Pagar en cuotas', estado: 'Active' },
    { relacion: 'Tested By', id: 1300, tipo: 'Test Case', titulo: 'Consulta con pagos pendientes', estado: 'Design' },
  ]);
  assert.deepEqual(hu.enlacesGit, [{ tipo: 'rama', nombre: 'feature/1234_ConsultarPagos' }, { tipo: 'pr', id: 77 }]);
  assert.equal(hu.url, `${servidor.url}/Proyecto%20HU/_workitems/edit/1234`);
  assert.equal(hu.aviso, undefined);
  assert.ok(!r.stdout.includes(CUENTA), 'solo el nombre visible del asignado');

  const get = servidor.peticiones.find((p) => p.metodo === 'GET');
  assert.equal(get.ruta, `/${ORG}/${PROYECTO}/_apis/wit/workitems/1234`);
  assert.equal(get.query.get('$expand'), 'relations');
  const lote = servidor.peticiones.find((p) => p.metodo === 'POST');
  assert.equal(lote.ruta, `/${ORG}/${PROYECTO}/_apis/wit/workitemsbatch`);
  assert.deepEqual(JSON.parse(lote.cuerpo).ids.sort(), [1200, 1235, 1236, 1250, 1300]);
  assert.ok(JSON.parse(lote.cuerpo).fields.includes('Microsoft.VSTS.Common.Activity'), 'pide la actividad de los hijos');
  for (const p of servidor.peticiones) assert.equal(p.auth, basic(PAT));
  assert.deepEqual(escrituras(), []);
  sinSecretos(r, PAT);
});

test('hu <id>: la actividad de los hijos sale de ado.fields.activity; si el campo no existe, actividad null y un aviso', async () => {
  const propia = configCon({ fields: { ...fixture('equipo.json').ado.fields, activity: 'Custom.Actividad' } });
  const r = await correr(['hu', '1234'], conAdo({ HU_EQUIPO_CONFIG: propia }));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.hijos.map((h) => [h.id, h.actividad]), [[1235, 'Análisis'], [1236, null]]);
  assert.equal(r.json.aviso, undefined);
  // El padre y las relaciones no llevan actividad.
  assert.equal('actividad' in r.json.padre, false);
  assert.ok(r.json.relaciones.every((x) => !('actividad' in x)));

  servidor.peticiones = [];
  const inexistente = configCon({ fields: { ...fixture('equipo.json').ado.fields, activity: 'Custom.NoExiste' } });
  const sin = await correr(['hu', '1234'], conAdo({ HU_EQUIPO_CONFIG: inexistente }));
  assert.equal(sin.code, 0, sin.stdout + sin.stderr);
  assert.deepEqual(sin.json.hijos, [
    { id: 1235, tipo: 'Task', titulo: 'Análisis de la HU 1234', estado: 'To Do', actividad: null },
    { id: 1236, tipo: 'Task', titulo: 'Desarrollo de la HU 1234', estado: 'To Do', actividad: null },
  ]);
  assert.deepEqual(sin.json.padre, { id: 1200, tipo: 'Feature', titulo: 'Pagos en línea', estado: 'Active' });
  assert.match(sin.json.aviso, /Custom\.NoExiste/);
  assert.match(sin.json.aviso, /ado\.fields\.activity/);
  const lotes = servidor.peticiones.filter((p) => p.ruta.endsWith('/workitemsbatch'));
  assert.equal(lotes.length, 2, 'reintenta sin el campo de actividad');
  assert.ok(!JSON.parse(lotes[1].cuerpo).fields.includes('Custom.NoExiste'));
  assert.deepEqual(escrituras(), []);
});

test('hu <id> --salida: escribe el JSON en UTF-8 sin BOM y responde {ok, salida, id} sin el token', async () => {
  const directo = await correr(['hu', '1234'], conAdo());
  assert.equal(directo.code, 0, directo.stdout);

  const dir = carpeta('ado-salida-');
  const destino = join(dir, '_ai', 'hu.json'); // la carpeta _ai todavía no existe: se crea
  const r = await correr(['hu', '1234', '--salida', destino], conAdo());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, { ok: true, salida: resolve(destino), id: 1234 });
  const bytes = readFileSync(destino);
  assert.notEqual(bytes[0], 0xef, 'sin BOM');
  assert.ok(bytes.includes(Buffer.from('cuánto', 'utf8')), 'en UTF-8');
  assert.deepEqual(JSON.parse(bytes.toString('utf8')), directo.json, 'el archivo trae lo mismo que stdout');
  assert.ok(!bytes.toString('utf8').includes(CUENTA), 'solo el nombre visible del asignado');
  for (const forma of [PAT, Buffer.from(`:${PAT}`).toString('base64')]) assert.ok(!bytes.toString('utf8').includes(forma));
  sinSecretos(r, PAT);

  // Relativa: se resuelve contra la carpeta desde la que se corre. Un work item que no es HU trae su aviso.
  const tarea = await correr(['hu', '1235', '--salida', 'tarea.json'], conAdo(), dir);
  assert.equal(tarea.code, 0, tarea.stdout + tarea.stderr);
  assert.equal(realpathSync(tarea.json.salida), realpathSync(join(dir, 'tarea.json')));
  assert.equal(tarea.json.id, 1235);
  assert.match(tarea.json.aviso, /Task/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'tarea.json'), 'utf8')).tipo, 'Task');

  // Si falla, el error sale por stdout y el archivo no se escribe.
  const nada = join(dir, 'no-existe.json');
  const fallo = await correr(['hu', '9999', '--salida', nada], conAdo());
  assert.equal(fallo.code, 1, fallo.stdout);
  assert.equal(fallo.json.causa, 'no-existe');
  assert.throws(() => readFileSync(nada), /ENOENT/);
  servidor.autorizacion = 'Basic otra-cosa';
  servidor.eco = true;
  const rechazado = await correr(['hu', '1234', '--salida', nada], conAdo());
  assert.equal(rechazado.code, 2, rechazado.stdout);
  assert.throws(() => readFileSync(nada), /ENOENT/);
  sinSecretos(rechazado, PAT);
});

// ───────────────────────────── comentarios ─────────────────────────────

test('comentarios <id>: GET con 7.1-preview.4, del más nuevo al más viejo, autor visible, texto sin HTML y sin los borrados', async () => {
  const r = await correr(['comentarios', '1234'], conAdo());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, {
    id: 1234,
    total: 4,
    comentarios: [
      { id: 5, autor: 'Luis Gómez', fecha: '2026-11-25T08:00:00.000Z', texto: 'Visto.' },
      { id: 4, autor: 'Pablo Ruiz', fecha: '2026-11-24T16:30:00.000Z', texto: '@Ana Pérez confirmado: no se toca el endpoint existente.' },
      { id: 2, autor: 'Pablo Ruiz', fecha: '2026-11-23T09:15:00.000Z', texto: 'P1: se ordena por fecha de vencimiento.\n\nP2: si el cliente no existe, 404.' },
      { id: 1, autor: 'Ana Pérez', fecha: '2026-11-22T10:00:00.000Z', texto: 'Preguntas para el PO:\n\n1. ¿La lista se ordena por fecha de vencimiento o de emisión?\n2. ¿Qué responde el endpoint si el cliente no existe?' },
    ],
  });
  assert.equal(servidor.peticiones.length, 1);
  const [get] = servidor.peticiones;
  assert.equal(get.metodo, 'GET');
  assert.equal(get.ruta, `/${ORG}/${PROYECTO}/_apis/wit/workItems/1234/comments`);
  assert.equal(get.query.get('api-version'), '7.1-preview.4');
  assert.equal(get.query.get('$top'), '50');
  assert.equal(get.query.get('order'), 'desc');
  assert.equal(get.query.get('continuationToken'), null);
  assert.equal(get.auth, basic(PAT));
  for (const correo of [CUENTA, 'pablo.ruiz@ejemplo.com', 'luis.gomez@ejemplo.com']) assert.ok(!r.stdout.includes(correo), `no imprime ${correo}`);
  assert.deepEqual(escrituras(), []);
  sinSecretos(r, PAT);
});

test('comentarios --top: pide las páginas que hagan falta con continuationToken y corta en N', async () => {
  servidor.paginaComentarios = 2;
  const r = await correr(['comentarios', '1234', '--top', '3'], conAdo());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.total, 4);
  assert.deepEqual(r.json.comentarios.map((c) => c.id), [5, 4, 2], 'el borrado no cuenta para --top');
  const gets = servidor.peticiones.filter((p) => p.ruta.endsWith('/comments'));
  assert.equal(gets.length, 3);
  assert.deepEqual(gets.map((p) => p.query.get('$top')), ['3', '1', '1']);
  assert.equal(gets[0].query.get('continuationToken'), null);
  assert.ok(gets[1].query.get('continuationToken'));
  assert.notEqual(gets[2].query.get('continuationToken'), gets[1].query.get('continuationToken'));
  assert.ok(gets.every((p) => p.query.get('order') === 'desc' && p.query.get('api-version') === '7.1-preview.4'));

  servidor.peticiones = [];
  const todos = await correr(['comentarios', '1234', '--top', '1000'], conAdo());
  assert.equal(todos.code, 0, todos.stdout);
  assert.deepEqual(todos.json.comentarios.map((c) => c.id), [5, 4, 2, 1]);
  assert.equal(servidor.peticiones.length, 3, 'para cuando no hay más token');
  assert.equal(servidor.peticiones[0].query.get('$top'), '200', 'como mucho 200 por página');
});

test('comentarios: sin comentarios, work item inexistente, sin permiso y --salida', async () => {
  const vacio = await correr(['comentarios', '1235'], conAdo());
  assert.equal(vacio.code, 0, vacio.stdout);
  assert.deepEqual(vacio.json, { id: 1235, total: 0, comentarios: [] });

  const nada = await correr(['comentarios', '9999'], conAdo());
  assert.equal(nada.code, 1, nada.stdout);
  assert.equal(nada.json.causa, 'no-existe');
  assert.equal(nada.json.id, 9999);

  servidor.fallar.comentarios = 403;
  const sinPermiso = await correr(['comentarios', '1234'], conAdo());
  assert.equal(sinPermiso.code, 2, sinPermiso.stdout);
  assert.equal(sinPermiso.json.causa, 'permiso');
  servidor.fallar = {};

  const destino = join(carpeta('ado-comentarios-'), 'comentarios.json');
  const r = await correr(['comentarios', '1234', '--top', '2', '--salida', destino], conAdo());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, { ok: true, salida: resolve(destino), id: 1234 });
  const bytes = readFileSync(destino);
  assert.notEqual(bytes[0], 0xef, 'sin BOM');
  const guardado = JSON.parse(bytes.toString('utf8'));
  assert.equal(guardado.total, 4);
  assert.deepEqual(guardado.comentarios.map((c) => [c.id, c.autor]), [[5, 'Luis Gómez'], [4, 'Pablo Ruiz']]);
  assert.deepEqual(escrituras(), []);
  sinSecretos(r, PAT);
});

test('hu <id> de un tipo que no es HU: lo devuelve con un aviso', async () => {
  const r = await correr(['hu', '1235'], conAdo());
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.tipo, 'Task');
  assert.match(r.json.aviso, /Task/);
  assert.deepEqual(r.json.padre, { id: 1234, tipo: 'User Story', titulo: 'Consultar pagos pendientes', estado: 'New' });
  assert.deepEqual(r.json.hijos, []);
  assert.equal(r.json.descripcion, '');
  assert.equal(r.json.url, 'https://dev.azure.com/miorg/11111111-aaaa-4aaa-8aaa-111111111111/_workitems/edit/1235');
});

test('hu <id> que no existe: exit 1', async () => {
  const r = await correr(['hu', '9999'], conAdo());
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.causa, 'no-existe');
  assert.equal(r.json.id, 9999);
  assert.match(r.json.error, /9999/);
  sinSecretos(r, PAT);
});

test('uso incorrecto: exit 1 sin salir a la red', async () => {
  const md = join(FIX, 'task.md');
  const largo = 'x'.repeat(256);
  const vacio = archivo('vacio.md', '  \n\n');
  const casos = [
    ['hu'], ['hu', 'abc'], ['otro'], [], ['backlog', '--top', '0'], ['backlog', '--iteration'],
    ['hu', '1234', '--salida'], ['hu', '1234', '--salida', 'hu.txt'], ['hu', '1234', '--salida', '   '],
    ['comentarios'], ['comentarios', 'abc'], ['comentarios', '0'], ['comentarios', '1234', '--top', '0'],
    ['comentarios', '1234', '--top', '1001'], ['comentarios', '1234', '--top', 'diez'], ['comentarios', '1234', '--top'],
    ['comentarios', '1234', '--salida'], ['comentarios', '1234', '--salida', 'comentarios.md'],
    ['comentar', '1234', '--archivo', archivo('solo-comentario.md', '<!-- Plantilla: {{respuestas}} -->\n\n')],
    ['task-crear', '1234', '--titulo', 't', '--archivo', md],
    ['task-crear', '1234', '--tipo', 'otro', '--titulo', 't', '--archivo', md],
    ['task-crear', 'abc', '--tipo', 'analisis', '--titulo', 't', '--archivo', md],
    ['task-crear', '1234', '--tipo', 'analisis', '--archivo', md],
    ['task-crear', '1234', '--tipo', 'analisis', '--titulo', largo, '--archivo', md],
    ['task-crear', '1234', '--tipo', 'analisis', '--titulo', 't'],
    ['task-crear', '1234', '--tipo', 'analisis', '--titulo', 't', '--archivo', join(FIX, 'no-existe.md')],
    ['task-crear', '1234', '--tipo', 'analisis', '--titulo', 't', '--archivo', vacio],
    ['actualizar', '1234'], ['actualizar', '1234', '--estado'], ['actualizar', '1234', '--sp', 'tres'],
    ['actualizar', '1234', '--estado', 'Active'], ['actualizar', 'x', '--estado', 'activa'],
    ['comentar', '1234'], ['comentar', '--archivo', md],
    ['testcase-crear', '1234', '--titulo', 't'],
    ['testcase-crear', '1234', '--pasos', join(FIX, 'pasos.json')],
    ['testcase-crear', '1234', '--titulo', 't', '--pasos', join(FIX, 'pasos.json'), '--plan', '50'],
    ['testcase-crear', '1234', '--titulo', 't', '--pasos', join(FIX, 'pasos.json'), '--plan', 'x', '--suite', '51'],
    ['testcase-crear', '1234', '--titulo', 't', '--pasos', archivo('roto.json', '{ no')],
    ['testcase-crear', '1234', '--titulo', 't', '--pasos', archivo('vacia.json', '[]')],
    ['testcase-crear', '1234', '--titulo', 't', '--pasos', archivo('sin-accion.json', '[{"esperado": "200"}]')],
  ];
  for (const args of casos) {
    const r = await correr(args, conAdo());
    assert.equal(r.code, 1, `${args.join(' ')}: ${r.stdout}`);
    assert.equal(r.json.causa, 'uso', `${args.join(' ')}: ${r.stdout}`);
  }
  assert.equal(servidor.peticiones.length, 0);
});

test('opciones: --dry-run=<algo>, una errata, una opción de otro comando o un argumento de más dan exit 1 sin salir a la red', async () => {
  const md = join(FIX, 'comentario.md');
  const task = ['task-crear', '1234', '--tipo', 'analisis', '--titulo', 'Análisis', '--archivo', join(FIX, 'task.md')];
  const casos = [
    // Antes, todas estas escribían: la opción mal escrita se ignoraba y --dry-run quedaba sin definir.
    ['comentar', '1234', '--archivo', md, '--dry-run=true'],
    ['comentar', '1234', '--archivo', md, '--dry-run=false'],
    ['comentar', '1234', '--archivo', md, '--dry-run='],
    ['comentar', '1234', '--archivo', md, '--dryrun'],
    ['comentar', '1234', '--archivo', md, '--dry_run'],
    ['comentar', '1234', '--archivo', md, '--Dry-Run'],
    ['comentar', '1234', '--archivo', md, '-n'],
    ['comentar', '1234', '--archivo', md, 'dry-run'],
    ['comentar', '1234', '--archivo', md, '--archivo', md],
    ['comentar', '1234', '--archivo='],
    ['comentar', '1234', '--archivo', md, '--config'],
    ['comentar', '1234', '--archivo', md, '--'],
    [...task, '--activar=si'],
    [...task, '--asignar-a-mi=false'],
    ['actualizar', '1234', '--estado', 'activa', '--asignar'],
    ['actualizar', '1234', '--estado', 'activa', '--tipo', 'analisis'],
    ['testcase-crear', '1234', '--titulo', 'Consulta', '--pasos', join(FIX, 'pasos.json'), '--plan', '50', '--suite', '51', '--simular'],
    // Los argumentos sueltos de más tampoco se ignoran: un título sin comillas se cortaba en la primera palabra.
    ['task-crear', '1234', '--tipo', 'analisis', '--titulo', 'Análisis', 'de', 'la', 'HU', '--archivo', join(FIX, 'task.md')],
    ['hu', '1234', '5678'], ['check', 'extra'], ['backlog', '--iteracion', 'x'], ['hu', '1234', '--dry-run'],
    ['comentarios', '1234', '--top=0'],
  ];
  for (const args of casos) {
    const r = await correr(args, conAdo());
    assert.equal(r.code, 1, `${args.join(' ')}: ${r.stdout}`);
    assert.equal(r.json.causa, 'uso', `${args.join(' ')}: ${r.stdout}`);
  }
  assert.equal(servidor.peticiones.length, 0, 'ninguna llegó a la red');

  const errata = await correr(['comentar', '1234', '--archivo', md, '--dryrun'], conAdo());
  assert.match(errata.json.error, /Opción desconocida para comentar: --dryrun/);
  assert.match(errata.json.error, /¿Quisiste decir --dry-run\?/);
  const conValor = await correr(['comentar', '1234', '--archivo', md, '--dry-run=true'], conAdo());
  assert.match(conValor.json.error, /--dry-run no lleva valor/);
  const deMas = await correr(['hu', '1234', '5678'], conAdo());
  assert.match(deMas.json.error, /Argumento de más: 5678/);
});

test('opciones: --clave=valor vale igual que --clave valor', async () => {
  const md = join(FIX, 'comentario.md');
  const seco = await correr(['comentar', '1234', `--archivo=${md}`, '--dry-run'], conAdo());
  assert.equal(seco.code, 0, seco.stdout);
  assert.equal(seco.json.dryRun, true);
  assert.deepEqual(escrituras(), []);

  const comentarios = await correr(['comentarios', '1234', '--top=1'], conAdo());
  assert.equal(comentarios.code, 0, comentarios.stdout);
  assert.equal(comentarios.json.comentarios.length, 1);

  const backlog = await correr(['backlog', '--iteration=Proyecto HU\\Sprint 26.4.3', '--top=2'], conAdo());
  assert.equal(backlog.code, 0, backlog.stdout);
  assert.equal(backlog.json.iteracion, 'Proyecto HU\\Sprint 26.4.3');
  assert.equal(backlog.json.hus.length, 2);

  const config = configCon({ team: 'Equipo HU' });
  const conConfig = await correr(['backlog', `--config=${config}`, '--mine'], conAdo({ HU_EQUIPO_CONFIG: undefined }));
  assert.equal(conConfig.code, 0, conConfig.stdout);
  assert.equal(conConfig.json.equipo, 'Equipo HU');
});

// ───────────────────────────── backlog ─────────────────────────────

test('backlog --iteration: WIQL con los tipos de HU y la iteración, en el orden del backlog', async () => {
  const r = await correr(['backlog', '--iteration', 'Proyecto HU\\Sprint 26.4.3'], conAdo());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.iteracion, 'Proyecto HU\\Sprint 26.4.3');
  assert.equal(r.json.soloMias, false);
  assert.equal(r.json.total, 3);
  assert.deepEqual(r.json.hus, [
    { id: 1240, tipo: 'User Story', titulo: 'Listar medios de pago', estado: 'Active', storyPoints: 2, asignado: 'Luis Gómez' },
    { id: 1234, tipo: 'User Story', titulo: 'Consultar pagos pendientes', estado: 'New', storyPoints: 3, asignado: 'Ana Pérez' },
    { id: 1260, tipo: 'Bug', titulo: 'Error al paginar pagos', estado: 'New', storyPoints: null, asignado: null },
  ]);
  const wiql = servidor.peticiones.find((p) => p.ruta.endsWith('/_apis/wit/wiql'));
  assert.equal(wiql.metodo, 'POST');
  assert.equal(wiql.ruta, `/${ORG}/${PROYECTO}/_apis/wit/wiql`);
  assert.equal(wiql.query.get('$top'), '200');
  const { query } = JSON.parse(wiql.cuerpo);
  assert.match(query, /\[System\.WorkItemType\] IN \('User Story', 'Product Backlog Item', 'Bug'\)/);
  assert.match(query, /\[System\.IterationPath\] UNDER 'Proyecto HU\\Sprint 26\.4\.3'/);
  assert.doesNotMatch(query, /@Me/);
  const lote = servidor.peticiones.find((p) => p.ruta.endsWith('/workitemsbatch'));
  assert.ok(JSON.parse(lote.cuerpo).fields.includes('Microsoft.VSTS.Scheduling.StoryPoints'));
  assert.deepEqual(escrituras(), []);
  sinSecretos(r, PAT);
});

test('backlog --mine sin --iteration: @CurrentIteration del equipo configurado y @Me', async () => {
  const config = configCon({ team: 'Equipo HU' });
  const r = await correr(['backlog', '--mine', '--top', '2'], conAdo({ HU_EQUIPO_CONFIG: config }));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.iteracion, '@CurrentIteration');
  assert.equal(r.json.equipo, 'Equipo HU');
  assert.equal(r.json.soloMias, true);
  assert.deepEqual(r.json.hus.map((h) => h.id), [1240, 1234]);
  const wiql = servidor.peticiones.find((p) => p.ruta.endsWith('/_apis/wit/wiql'));
  assert.equal(wiql.ruta, `/${ORG}/${PROYECTO}/Equipo HU/_apis/wit/wiql`);
  const { query } = JSON.parse(wiql.cuerpo);
  assert.match(query, /\[System\.IterationPath\] = @CurrentIteration/);
  assert.match(query, /\[System\.AssignedTo\] = @Me/);
});

// ───────────────────────────── task-crear ─────────────────────────────

test('task-crear: JSON Patch con título, descripción en HTML, área, iteración, actividad, estado, asignado y la HU como padre', async () => {
  const r = await correr(['task-crear', '1234', '--tipo', 'analisis', '--titulo', 'Análisis de la HU 1234 - pagos-api', '--archivo', join(FIX, 'task.md'), '--asignar-a-mi', '--activar'], conAdo());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, { id: 5001, url: 'https://dev.azure.com/miorg/Proyecto%20HU/_workitems/edit/5001', titulo: 'Análisis de la HU 1234 - pagos-api', estado: 'Active' });

  const [crear, ...otras] = escrituras();
  assert.deepEqual(otras, []);
  assert.equal(crear.metodo, 'POST');
  assert.equal(crear.ruta, `/${ORG}/${PROYECTO}/_apis/wit/workitems/$Task`);
  assert.equal(crear.query.get('api-version'), '7.1');
  assert.equal(crear.tipo, 'application/json-patch+json');
  const ops = JSON.parse(crear.cuerpo);
  assert.ok(ops.every((o) => o.op === 'add'));
  assert.equal(campoDe(ops, 'System.Title'), 'Análisis de la HU 1234 - pagos-api');
  assert.equal(campoDe(ops, 'System.Description'), markdownAHtml(readFileSync(join(FIX, 'task.md'), 'utf8')));
  assert.match(campoDe(ops, 'System.Description'), /^<h1>Análisis de la HU 1234<\/h1>/);
  assert.doesNotMatch(campoDe(ops, 'System.Description'), /Plantilla/);
  assert.equal(campoDe(ops, 'System.AreaPath'), 'Proyecto HU\\Pagos');
  assert.equal(campoDe(ops, 'System.IterationPath'), 'Proyecto HU\\Sprint 26.4.3');
  assert.equal(campoDe(ops, 'Microsoft.VSTS.Common.Activity'), 'Requirements');
  assert.equal(campoDe(ops, 'System.State'), 'Active');
  assert.equal(campoDe(ops, 'System.AssignedTo'), CUENTA);
  assert.deepEqual(relacionesDe(ops), [{ rel: 'System.LinkTypes.Hierarchy-Reverse', url: `${servidor.url}/_apis/wit/workItems/1234` }]);

  const lectura = servidor.peticiones.find((p) => p.ruta.endsWith('/workitems/1234'));
  assert.equal(lectura.metodo, 'GET');
  assert.match(lectura.query.get('fields'), /System\.AreaPath/);
  for (const p of servidor.peticiones) assert.equal(p.auth, basic(PAT));
  assert.ok(!r.stdout.includes(CUENTA), 'la cuenta del dev no se imprime');
  sinSecretos(r, PAT);
});

test('task-crear: la actividad sale del tipo y, sin --activar ni --asignar-a-mi, no fija estado ni asignado', async () => {
  const esperadas = { analisis: 'Requirements', desarrollo: 'Development', documentacion: 'Documentation', certificacion: 'Testing' };
  for (const [tipo, actividad] of Object.entries(esperadas)) {
    servidor.peticiones = [];
    const r = await correr(['task-crear', '1234', '--tipo', tipo, '--titulo', `Task de ${tipo}`, '--archivo', join(FIX, 'task.md')], conAdo());
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.estado, 'To Do');
    const ops = JSON.parse(escrituras()[0].cuerpo);
    assert.equal(campoDe(ops, 'Microsoft.VSTS.Common.Activity'), actividad);
    assert.equal(campoDe(ops, 'System.State'), undefined);
    assert.equal(campoDe(ops, 'System.AssignedTo'), undefined);
    assert.ok(!servidor.peticiones.some((p) => p.ruta.endsWith('/connectionData')), 'sin --asignar-a-mi no lee el usuario');
  }
});

test('task-crear: las actividades, los estados y el campo de actividad salen de la configuración', async () => {
  const config = configCon({ actividades: { analisis: 'Design' }, fields: { ...fixture('equipo.json').ado.fields, activity: 'Custom.Actividad' } });
  const r = await correr(['task-crear', '1234', '--tipo', 'analisis', '--titulo', 'Análisis', '--archivo', join(FIX, 'task.md')], conAdo({ HU_EQUIPO_CONFIG: config }));
  assert.equal(r.code, 0, r.stdout);
  const ops = JSON.parse(escrituras()[0].cuerpo);
  assert.equal(campoDe(ops, 'Custom.Actividad'), 'Design');
  assert.equal(campoDe(ops, 'Microsoft.VSTS.Common.Activity'), undefined);

  // Un estado que el proceso no tiene: ADO responde 400 y el kit lo explica como configuración.
  const mal = configCon({ estados: { task: { activa: 'In Progress' } } });
  const r2 = await correr(['task-crear', '1234', '--tipo', 'analisis', '--titulo', 'Análisis', '--archivo', join(FIX, 'task.md'), '--activar'], conAdo({ HU_EQUIPO_CONFIG: mal }));
  assert.equal(r2.code, 2, r2.stdout);
  assert.equal(r2.json.causa, 'configuracion');
  assert.match(r2.json.error, /HTTP 400/);
  assert.match(r2.json.error, /ado\.estados/);
});

test('task-crear --dry-run: imprime la petición, lee la HU y no escribe', async () => {
  const r = await correr(['task-crear', '1234', '--tipo', 'desarrollo', '--titulo', 'Desarrollo de la HU 1234', '--archivo', join(FIX, 'task.md'), '--asignar-a-mi', '--activar', '--dry-run'], conAdo());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.dryRun, true);
  assert.equal(r.json.id, null);
  assert.equal(r.json.titulo, 'Desarrollo de la HU 1234');
  assert.equal(r.json.estado, 'Active');
  assert.equal(r.json.peticiones.length, 1);
  const [p] = r.json.peticiones;
  assert.equal(p.metodo, 'POST');
  assert.equal(p.url, `${servidor.url}/Proyecto%20HU/_apis/wit/workitems/$Task?api-version=7.1`);
  assert.equal(p.contentType, 'application/json-patch+json');
  assert.equal(campoDe(p.cuerpo, 'Microsoft.VSTS.Common.Activity'), 'Development');
  assert.equal(campoDe(p.cuerpo, 'System.AssignedTo'), 'Ana Pérez', 'en el dry-run la cuenta se muestra con el nombre visible');
  assert.deepEqual(escrituras(), []);
  assert.ok(servidor.peticiones.some((p2) => p2.metodo === 'GET' && p2.ruta.endsWith('/workitems/1234')));
  assert.ok(!r.stdout.includes(CUENTA));
  sinSecretos(r, PAT);
});

test('task-crear: el texto no publicable no llega al servidor (exit 3 y cero peticiones)', async () => {
  const r = await correr(['task-crear', '1234', '--tipo', 'analisis', '--titulo', 'Análisis según 02-todo.md', '--archivo', join(FIX, 'no-publicable.md')], conAdo());
  assert.equal(r.code, 3, r.stdout);
  assert.equal(r.json.causa, 'publicable');
  assert.match(r.json.error, /no se envió nada/);
  const reglas = new Set(r.json.problemas.map((p) => `${p.campo}:${p.regla}`));
  for (const esperada of ['titulo:documento-de-trabajo', 'descripcion:ruta-local', 'descripcion:documento-de-trabajo', 'descripcion:carpeta-de-trabajo', 'descripcion:marcador-sin-llenar', 'descripcion:contexto-ia']) {
    assert.ok(reglas.has(esperada), `falta ${esperada}: ${r.stdout}`);
  }
  assert.ok(r.json.problemas.every((p) => Number.isInteger(p.linea) && p.fragmento));
  assert.equal(servidor.peticiones.length, 0);
  sinSecretos(r, PAT);

  // Un token en la descripción: exit 3 y el token tampoco sale por stdout.
  const conToken = archivo('token.md', `Usa el token ${TOKEN_GH} para probar.`);
  const r2 = await correr(['task-crear', '1234', '--tipo', 'analisis', '--titulo', 'Análisis', '--archivo', conToken], conAdo());
  assert.equal(r2.code, 3, r2.stdout);
  assert.deepEqual(r2.json.problemas.map((p) => p.regla), ['secreto']);
  assert.ok(!r2.stdout.includes(TOKEN_GH));
  assert.equal(servidor.peticiones.length, 0);
});

test('task-crear: un comentario <!-- --> de plantilla olvidado no rechaza el texto y tampoco se publica', async () => {
  const nota = [
    '<!--',
    'Plantilla: reemplaza {{responsable}} y no cites 02-todo.md, la carpeta .ai ni C:\\Users\\dev\\notas.txt.',
    'Como modelo de lenguaje, esto lo redacta el agente.',
    '-->',
  ].join('\n');
  const limpio = archivo('con-nota.md', `# Análisis de la HU 1234\n${nota}\nTexto para el equipo.\n`);
  const r = await correr(['task-crear', '1234', '--tipo', 'analisis', '--titulo', 'Análisis', '--archivo', limpio, '--dry-run'], conAdo());
  assert.equal(r.code, 0, r.stdout);
  const descripcion = campoDe(r.json.peticiones[0].cuerpo, 'System.Description');
  assert.equal(descripcion, '<h1>Análisis de la HU 1234</h1><p>Texto para el equipo.</p>');
  assert.doesNotMatch(descripcion, /Plantilla|responsable|modelo de lenguaje|<!--|&lt;!--/);

  // Lo que está fuera del comentario se revisa igual, con su número de línea real.
  const malo = archivo('con-nota-y-error.md', `# Análisis de la HU 1234\n${nota}\nTexto para el equipo.\nDetalle en 01-analisis.md.\n`);
  const r2 = await correr(['task-crear', '1234', '--tipo', 'analisis', '--titulo', 'Análisis', '--archivo', malo, '--dry-run'], conAdo());
  assert.equal(r2.code, 3, r2.stdout);
  assert.deepEqual(r2.json.problemas, [{ campo: 'descripcion', regla: 'documento-de-trabajo', fragmento: '01-analisis.md', linea: 7 }]);

  // El título no es markdown: sale tal cual, así que un comentario en el título se revisa (y se rechaza).
  const titulo = await correr(['task-crear', '1234', '--tipo', 'analisis', '--titulo', 'Análisis <!-- según 02-todo.md -->', '--archivo', limpio, '--dry-run'], conAdo());
  assert.equal(titulo.code, 3, titulo.stdout);
  assert.deepEqual(titulo.json.problemas.map((p) => `${p.campo}:${p.regla}`), ['titulo:documento-de-trabajo']);
  assert.equal(servidor.peticiones.filter((p) => p.metodo !== 'GET').length, 0);
  assert.deepEqual(escrituras(), []);
});

test('task-crear: las frases prohibidas salen de publicacion.frasesProhibidas', async () => {
  const config = configCon({}, { publicacion: { frasesProhibidas: ['frase vetada'] } });
  const md = archivo('frase.md', 'Esta es una Frase Vetada del equipo y menciona Copilot.');
  const r = await correr(['task-crear', '1234', '--tipo', 'analisis', '--titulo', 'Análisis', '--archivo', md, '--dry-run'], conAdo({ HU_EQUIPO_CONFIG: config }));
  assert.equal(r.code, 3, r.stdout);
  assert.deepEqual(r.json.problemas, [{ campo: 'descripcion', regla: 'contexto-ia', fragmento: 'Frase Vetada', linea: 1 }]);
  assert.equal(servidor.peticiones.length, 0);
});

test('task-crear bajo algo que no es una HU o que no existe: exit 1 sin escribir', async () => {
  const task = await correr(['task-crear', '1235', '--tipo', 'analisis', '--titulo', 'Análisis', '--archivo', join(FIX, 'task.md')], conAdo());
  assert.equal(task.code, 1, task.stdout);
  assert.equal(task.json.causa, 'uso');
  assert.match(task.json.error, /Task/);
  const nada = await correr(['task-crear', '9999', '--tipo', 'analisis', '--titulo', 'Análisis', '--archivo', join(FIX, 'task.md')], conAdo());
  assert.equal(nada.code, 1, nada.stdout);
  assert.equal(nada.json.causa, 'no-existe');
  assert.deepEqual(escrituras(), []);
});

test('task-crear sin permiso de escritura: exit 2 de permiso que pide Read & write', async () => {
  servidor.fallar.crear = 403;
  const r = await correr(['task-crear', '1234', '--tipo', 'analisis', '--titulo', 'Análisis', '--archivo', join(FIX, 'task.md')], conAdo());
  assert.equal(r.code, 2, r.stdout);
  assert.equal(r.json.causa, 'permiso');
  assert.match(r.json.error, /Read & write/);
  sinSecretos(r, PAT);
});

// ───────────────────────────── actualizar ─────────────────────────────

test('actualizar una HU: estado lógico traducido, story points y sin reasignar si ya es del dev', async () => {
  const r = await correr(['actualizar', '1234', '--estado', 'activa', '--sp', '5', '--asignar-a-mi'], conAdo());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, { id: 1234, estado: 'Active', sp: 5, asignado: 'Ana Pérez' });
  const [patch, ...otras] = escrituras();
  assert.deepEqual(otras, []);
  assert.equal(patch.metodo, 'PATCH');
  assert.equal(patch.ruta, `/${ORG}/${PROYECTO}/_apis/wit/workitems/1234`);
  assert.equal(patch.query.get('api-version'), '7.1');
  assert.equal(patch.tipo, 'application/json-patch+json');
  assert.deepEqual(JSON.parse(patch.cuerpo), [
    { op: 'add', path: '/fields/System.State', value: 'Active' },
    { op: 'add', path: '/fields/Microsoft.VSTS.Scheduling.StoryPoints', value: 5 },
  ]);
  sinSecretos(r, PAT);

  servidor.peticiones = [];
  const cerrada = await correr(['actualizar', '1234', '--estado', 'cerrada'], conAdo());
  assert.equal(cerrada.code, 0, cerrada.stdout);
  assert.equal(cerrada.json.estado, 'Accepted');
});

test('actualizar una Task: porHacer, activa y cerrada; --asignar-a-mi la asigna', async () => {
  const r = await correr(['actualizar', '1235', '--estado', 'cerrada', '--asignar-a-mi'], conAdo());
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json, { id: 1235, estado: 'Accepted', sp: null, asignado: 'Ana Pérez' });
  assert.deepEqual(JSON.parse(escrituras()[0].cuerpo), [
    { op: 'add', path: '/fields/System.State', value: 'Accepted' },
    { op: 'add', path: '/fields/System.AssignedTo', value: CUENTA },
  ]);
  assert.ok(!r.stdout.includes(CUENTA));

  servidor.peticiones = [];
  const activa = await correr(['actualizar', '1235', '--estado', 'activa'], conAdo());
  assert.equal(activa.json.estado, 'Active');
});

test('actualizar: un estado lógico que no aplica al tipo o --sp en una Task dan exit 1 sin escribir', async () => {
  for (const args of [['actualizar', '1234', '--estado', 'porHacer'], ['actualizar', '1235', '--sp', '3'], ['actualizar', '1200', '--estado', 'activa']]) {
    const r = await correr(args, conAdo());
    assert.equal(r.code, 1, `${args.join(' ')}: ${r.stdout}`);
    assert.equal(r.json.causa, 'uso');
  }
  const hu = await correr(['actualizar', '1234', '--estado', 'porHacer'], conAdo());
  assert.match(hu.json.error, /activa o cerrada/);
  const nada = await correr(['actualizar', '9999', '--estado', 'activa'], conAdo());
  assert.equal(nada.code, 1);
  assert.equal(nada.json.causa, 'no-existe');
  assert.deepEqual(escrituras(), []);
});

test('actualizar sin cambios: no escribe y lo dice', async () => {
  const r = await correr(['actualizar', '1234', '--sp', '3', '--asignar-a-mi'], conAdo());
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json, { id: 1234, estado: 'New', sp: 3, asignado: 'Ana Pérez', sinCambios: true });
  assert.deepEqual(escrituras(), []);
});

test('actualizar --dry-run: muestra el PATCH y no escribe', async () => {
  const r = await correr(['actualizar', '1234', '--estado', 'activa', '--sp', '8', '--dry-run'], conAdo());
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.dryRun, true);
  assert.equal(r.json.estado, 'Active');
  assert.equal(r.json.sp, 8);
  assert.equal(r.json.peticiones[0].metodo, 'PATCH');
  assert.equal(r.json.peticiones[0].url, `${servidor.url}/Proyecto%20HU/_apis/wit/workitems/1234?api-version=7.1`);
  assert.deepEqual(escrituras(), []);
});

// ───────────────────────────── comentar ─────────────────────────────

test('comentar: POST a comments con 7.1-preview.4 y el markdown en HTML', async () => {
  const r = await correr(['comentar', '1234', '--archivo', join(FIX, 'comentario.md')], conAdo());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, { id: 1234, comentarioId: 9101, url: `${servidor.url}/Proyecto%20HU/_workitems/edit/1234` });
  const [post, ...otras] = escrituras();
  assert.deepEqual(otras, []);
  assert.equal(post.metodo, 'POST');
  assert.equal(post.ruta, `/${ORG}/${PROYECTO}/_apis/wit/workItems/1234/comments`);
  assert.equal(post.query.get('api-version'), '7.1-preview.4');
  assert.match(post.tipo, /^application\/json/);
  const { text } = JSON.parse(post.cuerpo);
  assert.equal(text, markdownAHtml(readFileSync(join(FIX, 'comentario.md'), 'utf8')));
  assert.match(text, /^<h2>Preguntas para el PO<\/h2><ol><li>¿La lista se ordena/);
  assert.match(text, /<code>src\/Pagos\/PagosController\.cs<\/code>/);
  assert.equal(servidor.peticiones.length, 1, 'comentar no necesita leer antes');
  sinSecretos(r, PAT);
});

test('comentar: work item inexistente exit 1; --dry-run y texto no publicable no salen a la red', async () => {
  const nada = await correr(['comentar', '9999', '--archivo', join(FIX, 'comentario.md')], conAdo());
  assert.equal(nada.code, 1, nada.stdout);
  assert.equal(nada.json.causa, 'no-existe');

  servidor.peticiones = [];
  const seco = await correr(['comentar', '1234', '--archivo', join(FIX, 'comentario.md'), '--dry-run'], conAdo());
  assert.equal(seco.code, 0, seco.stdout);
  assert.equal(seco.json.dryRun, true);
  assert.equal(seco.json.comentarioId, null);
  assert.equal(seco.json.peticiones[0].url, `${servidor.url}/Proyecto%20HU/_apis/wit/workItems/1234/comments?api-version=7.1-preview.4`);
  assert.match(seco.json.peticiones[0].cuerpo.text, /^<h2>/);
  assert.equal(servidor.peticiones.length, 0);

  const malo = await correr(['comentar', '1234', '--archivo', join(FIX, 'no-publicable.md')], conAdo());
  assert.equal(malo.code, 3, malo.stdout);
  assert.equal(malo.json.causa, 'publicable');
  assert.ok(malo.json.problemas.every((p) => p.campo === 'comentario'));
  assert.equal(servidor.peticiones.length, 0);
});

test('comentar: la nota <!-- --> de la plantilla no rechaza el comentario y no llega a ADO', async () => {
  const md = archivo('respuestas.md', '## Alcance acordado\n\n<!-- Nota: no publicar {{x}} ni la carpeta .ai ni 02-todo.md -->\nSe agrega un endpoint nuevo; el existente no cambia.\n');
  const r = await correr(['comentar', '1234', '--archivo', md], conAdo());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const [post] = escrituras();
  const { text } = JSON.parse(post.cuerpo);
  assert.equal(text, '<h2>Alcance acordado</h2><p>Se agrega un endpoint nuevo; el existente no cambia.</p>');
  assert.doesNotMatch(text, /Nota|\{\{|\.ai|02-todo/);
});

// ───────────────────────────── testcase-crear ─────────────────────────────

test('testcase-crear con plan y suite: Test Case con los pasos, Tested By hacia la HU y agregado a la suite', async () => {
  const r = await correr(['testcase-crear', '1234', '--titulo', 'Consulta de pagos sin pendientes', '--pasos', join(FIX, 'pasos.json'), '--plan', '50', '--suite', '51'], conAdo());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, { id: 5001, url: 'https://dev.azure.com/miorg/Proyecto%20HU/_workitems/edit/5001', enSuite: true });
  const [crear, suite, ...otras] = escrituras();
  assert.deepEqual(otras, []);
  assert.equal(crear.metodo, 'POST');
  assert.equal(crear.ruta, `/${ORG}/${PROYECTO}/_apis/wit/workitems/$Test Case`);
  assert.equal(crear.tipo, 'application/json-patch+json');
  const ops = JSON.parse(crear.cuerpo);
  assert.equal(campoDe(ops, 'System.Title'), 'Consulta de pagos sin pendientes');
  assert.equal(campoDe(ops, 'Microsoft.VSTS.TCM.Steps'), pasosXml(fixture('pasos.json')));
  assert.equal(campoDe(ops, 'System.AreaPath'), 'Proyecto HU\\Pagos');
  assert.equal(campoDe(ops, 'System.IterationPath'), 'Proyecto HU\\Sprint 26.4.3');
  assert.deepEqual(relacionesDe(ops), [{ rel: 'Microsoft.VSTS.Common.TestedBy-Reverse', url: `${servidor.url}/_apis/wit/workItems/1234` }]);

  assert.equal(suite.metodo, 'POST');
  assert.equal(suite.ruta, `/${ORG}/${PROYECTO}/_apis/testplan/Plans/50/Suites/51/TestCase`);
  assert.equal(suite.query.get('api-version'), '7.1');
  assert.deepEqual(JSON.parse(suite.cuerpo), [{ workItem: { id: 5001 } }]);
  sinSecretos(r, PAT);
});

test('testcase-crear: sin plan ni suite no toca la suite; el plan y la suite de la configuración valen', async () => {
  const sin = await correr(['testcase-crear', '1234', '--titulo', 'Consulta', '--pasos', join(FIX, 'pasos.json')], conAdo());
  assert.equal(sin.code, 0, sin.stdout);
  assert.equal(sin.json.enSuite, false);
  assert.equal(escrituras().length, 1);

  servidor.peticiones = [];
  const config = configCon({ testPlan: { planId: 50, suiteId: 51 } });
  const con = await correr(['testcase-crear', '1234', '--titulo', 'Consulta', '--pasos', join(FIX, 'pasos.json')], conAdo({ HU_EQUIPO_CONFIG: config }));
  assert.equal(con.code, 0, con.stdout);
  assert.equal(con.json.enSuite, true);
  assert.equal(escrituras()[1].ruta, `/${ORG}/${PROYECTO}/_apis/testplan/Plans/50/Suites/51/TestCase`);
});

test('testcase-crear: si la suite falla, exit 2 con el id del test case ya creado', async () => {
  const r = await correr(['testcase-crear', '1234', '--titulo', 'Consulta', '--pasos', join(FIX, 'pasos.json'), '--plan', '60', '--suite', '61'], conAdo());
  assert.equal(r.code, 2, r.stdout);
  assert.equal(r.json.causa, 'configuracion');
  assert.equal(r.json.id, 5001);
  assert.equal(r.json.enSuite, false);
  assert.match(r.json.error, /ya se creó/);

  servidor.peticiones = [];
  servidor.fallar.suite = 403;
  const sinPermiso = await correr(['testcase-crear', '1234', '--titulo', 'Consulta', '--pasos', join(FIX, 'pasos.json'), '--plan', '50', '--suite', '51'], conAdo());
  assert.equal(sinPermiso.code, 2, sinPermiso.stdout);
  assert.equal(sinPermiso.json.causa, 'permiso');
  assert.match(sinPermiso.json.error, /Test Management/);
  assert.equal(sinPermiso.json.enSuite, false);
  sinSecretos(sinPermiso, PAT);
});

test('testcase-crear --dry-run y pasos no publicables: no escriben', async () => {
  const seco = await correr(['testcase-crear', '1234', '--titulo', 'Consulta', '--pasos', join(FIX, 'pasos.json'), '--plan', '50', '--suite', '51', '--dry-run'], conAdo());
  assert.equal(seco.code, 0, seco.stdout);
  assert.equal(seco.json.dryRun, true);
  assert.equal(seco.json.enSuite, true);
  assert.deepEqual(seco.json.peticiones.map((p) => p.url), [
    `${servidor.url}/Proyecto%20HU/_apis/wit/workitems/$Test%20Case?api-version=7.1`,
    `${servidor.url}/Proyecto%20HU/_apis/testplan/Plans/50/Suites/51/TestCase?api-version=7.1`,
  ]);
  assert.deepEqual(escrituras(), []);

  servidor.peticiones = [];
  const pasos = archivo('pasos-malos.json', JSON.stringify([{ accion: 'Abrir la colección en .ai/bruno', esperado: 'Igual que en 03-cierre.md' }]));
  const malo = await correr(['testcase-crear', '1234', '--titulo', 'Consulta', '--pasos', pasos], conAdo());
  assert.equal(malo.code, 3, malo.stdout);
  assert.equal(malo.json.causa, 'publicable');
  assert.match(malo.json.error, /de pasos\[0\]\.accion/);
  assert.deepEqual(malo.json.problemas.map((p) => `${p.campo}:${p.regla}`), ['pasos[0].accion:carpeta-de-trabajo', 'pasos[0].esperado:documento-de-trabajo']);
  assert.equal(servidor.peticiones.length, 0);
});

// ───────────────────────────── escrituras con resultado incierto ─────────────────────────────

test('una escritura que pierde la conexión después de enviarse: exit 2 con causa incierto y cómo verificarla', async () => {
  servidor.fallar.cortar = true;
  const casos = [
    [['task-crear', '1234', '--tipo', 'desarrollo', '--titulo', 'Desarrollo', '--archivo', join(FIX, 'task.md')], 'ado.mjs hu 1234', /task "Desarrollo"/],
    [['comentar', '1234', '--archivo', join(FIX, 'comentario.md')], 'ado.mjs comentarios 1234 --top 5', /comentario ya está publicado/],
    [['testcase-crear', '1234', '--titulo', 'Consulta', '--pasos', join(FIX, 'pasos.json')], 'ado.mjs hu 1234', /Tested By/],
    [['actualizar', '1234', '--estado', 'activa'], 'ado.mjs hu 1234', /repetir actualizar no duplica nada/],
  ];
  for (const [args, verificar, detalle] of casos) {
    servidor.peticiones = [];
    servidor.creados = new Map();
    const r = await correr(args, conAdo());
    assert.equal(r.code, 2, `${args[0]}: ${r.stdout}`);
    assert.equal(r.json.causa, 'incierto', `${args[0]}: ${r.stdout}`);
    assert.match(r.json.error, /pudo haberla aplicado/);
    assert.match(r.json.error, /No la repitas a ciegas/);
    assert.match(r.json.error, detalle);
    assert.doesNotMatch(r.json.error, /No se pudo conectar/);
    assert.equal(r.json.verificar, verificar);
    assert.equal(escrituras().length, 1, `${args[0]}: la escritura llegó a ADO`);
    sinSecretos(r, PAT);
  }
  // La task del primer caso, el test case del tercero y el PATCH del cuarto quedaron aplicados del lado de ADO.
  assert.equal(servidor.creados.size, 1);
});

test('testcase-crear: si la conexión se corta al agregarlo a la suite, incierto con el id del test case y enSuite null', async () => {
  servidor.fallar.cortarSuite = true;
  const r = await correr(['testcase-crear', '1234', '--titulo', 'Consulta', '--pasos', join(FIX, 'pasos.json'), '--plan', '50', '--suite', '51'], conAdo());
  assert.equal(r.code, 2, r.stdout);
  assert.equal(r.json.causa, 'incierto');
  assert.equal(r.json.id, 5001);
  assert.equal(r.json.enSuite, null);
  assert.match(r.json.error, /revisa en el test plan 50 si el test case 5001 ya está en la suite 51/);
  assert.match(r.json.error, /El test case 5001 ya se creó y quedó vinculado a la HU 1234 \(no lo crees de nuevo\)\.$/);
  assert.doesNotMatch(r.json.error, /falta agregarlo/);
  assert.equal(escrituras().length, 2);
});

test('una escritura que no llega a conectarse es un error de red: ahí no hay nada aplicado', async () => {
  const cerrado = createServer();
  await new Promise((ok) => cerrado.listen(0, '127.0.0.1', ok));
  const puerto = cerrado.address().port;
  await new Promise((ok) => cerrado.close(ok));
  const r = await correr(['comentar', '1234', '--archivo', join(FIX, 'comentario.md')], conAdo({ HU_ADO_BASE_URL: `http://127.0.0.1:${puerto}/${ORG}` }));
  assert.equal(r.code, 2, r.stdout);
  assert.equal(r.json.causa, 'red');
  assert.match(r.json.error, /No se pudo conectar/);
  assert.equal(r.json.verificar, undefined);
});

test('errorDeConexion: timeout o corte en una escritura es incierto; sin conexión, o en una lectura, es red', () => {
  const p = '/miorg/Proyecto%20HU/_apis';
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const corte = Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } });
  const reinicio = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  const rechazo = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const sinDns = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  const sinConectar = Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
  const verificar = { comando: 'ado.mjs hu 1234', que: 'mira sus hijos' };
  for (const [metodo, ruta] of [['POST', `${p}/wit/workitems/$Task`], ['PATCH', `${p}/wit/workitems/12`], ['POST', `${p}/wit/workItems/12/comments`], ['POST', `${p}/testplan/Plans/1/Suites/2/TestCase`]]) {
    for (const e of [timeout, corte, reinicio]) {
      const error = errorDeConexion(metodo, ruta, '127.0.0.1:1', e, verificar);
      assert.equal(error.causa, 'incierto', `${metodo} ${ruta} ${e.name}`);
      assert.match(error.message, /corre "ado\.mjs hu 1234" y mira sus hijos/);
      assert.equal(error.extra.verificar, 'ado.mjs hu 1234');
    }
    for (const e of [rechazo, sinDns, sinConectar]) assert.equal(errorDeConexion(metodo, ruta, 'h', e).causa, 'red', `${metodo} ${ruta} ${e.cause.code}`);
  }
  // Las lecturas y las consultas (wiql, workitemsbatch) se pueden repetir: siempre es red.
  for (const [metodo, ruta] of [['GET', `${p}/wit/workitems/12`], ['POST', `${p}/wit/wiql`], ['POST', `${p}/wit/workitemsbatch`]]) {
    for (const e of [timeout, corte]) assert.equal(errorDeConexion(metodo, ruta, 'h', e).causa, 'red', `${metodo} ${ruta}`);
  }
  assert.match(errorDeConexion('GET', `${p}/wit/workitems/12`, 'dev.azure.com', timeout).message, /No se pudo conectar con dev\.azure\.com \(timeout\)/);
});

// ───────────────────────────── rutas permitidas ─────────────────────────────

test('metodoPermitido: GET y consultas siempre; las escrituras solo a sus rutas y desde un comando de escritura', () => {
  const p = '/miorg/Proyecto%20HU/_apis';
  assert.equal(metodoPermitido('GET', `${p}/wit/workitems/1`, false), true);
  assert.equal(metodoPermitido('GET', `${p}/wit/workItems/12/comments`, false), true, 'comentarios lee desde un comando de lectura');
  assert.equal(metodoPermitido('POST', `${p}/wit/workItems/12/comments`, false), false, 'pero no comenta');
  assert.equal(metodoPermitido('POST', `${p}/wit/wiql`, false), true);
  assert.equal(metodoPermitido('POST', `${p}/wit/workitemsbatch`, false), true);
  for (const [metodo, ruta] of [['POST', `${p}/wit/workitems/$Task`], ['POST', `${p}/wit/workitems/$Test%20Case`], ['PATCH', `${p}/wit/workitems/12`],
    ['POST', `${p}/wit/workItems/12/comments`], ['POST', `${p}/testplan/Plans/1/Suites/2/TestCase`]]) {
    assert.equal(metodoPermitido(metodo, ruta, true), true, `${metodo} ${ruta}`);
    assert.equal(metodoPermitido(metodo, ruta, false), false, `${metodo} ${ruta} en lectura`);
  }
  for (const [metodo, ruta] of [['DELETE', `${p}/wit/workitems/12`], ['PUT', `${p}/wit/workitems/12`], ['PATCH', `${p}/wit/workitems/$Task`],
    ['POST', `${p}/wit/workitems/12`], ['POST', `${p}/git/repositories/r/pullrequests`], ['POST', `${p}/wit/workitems/12/comments/3`],
    ['PATCH', `${p}/wit/workItems/12/comments/3`], ['POST', `${p}/wiki/wikis/w/pages`]]) {
    assert.equal(metodoPermitido(metodo, ruta, true), false, `${metodo} ${ruta}`);
  }
});

test('el servidor de prueba rechaza PUT, DELETE y escrituras a rutas que no simula', async () => {
  const previas = servidor.violaciones;
  servidor.violaciones = [];
  for (const metodo of ['PUT', 'DELETE']) {
    const res = await fetch(`${servidor.url}/${encodeURIComponent(PROYECTO)}/_apis/wit/workitems/1234?api-version=7.1`, { method: metodo, headers: { Authorization: basic(PAT) } });
    assert.equal(res.status, 405);
  }
  const post = await fetch(`${servidor.url}/${encodeURIComponent(PROYECTO)}/_apis/wit/workitems/$Epic?api-version=7.1`, { method: 'POST', headers: { Authorization: basic(PAT) } });
  assert.equal(post.status, 404);
  assert.equal(servidor.violaciones.length, 3);
  servidor.violaciones = previas;
});

test('ado.mjs nunca mandó una escritura fuera de las rutas permitidas ni tiene PUT o DELETE en su código', () => {
  assert.deepEqual(servidor.violaciones, []);
  const fuente = readFileSync(ADO, 'utf8');
  assert.doesNotMatch(fuente, /['"`](?:PUT|DELETE)['"`]/);
});
