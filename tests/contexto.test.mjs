import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mencionesDe, coincideRuta, decodificar, leerJson } from '../plugins/hu/scripts/contexto.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTEXTO = resolve(HERE, '../plugins/hu/scripts/contexto.mjs');
const HAS_GIT = spawnSync('git', ['--version']).status === 0;
const noGit = !HAS_GIT && 'sin git';
const OK = 'node -e "process.exit(0)"';

// Config del equipo de prueba con los valores acordados: no depende del equipo.json del plugin.
const CONFIG = join(mkdtempSync(join(tmpdir(), 'contexto-config-')), 'equipo.json');
writeFileSync(CONFIG, JSON.stringify({
  ramas: { feature: { prefijo: 'feature/', base: 'develop' }, dummy: { prefijo: 'dummy/', base: 'main' }, largoMaximo: 60 },
  pr: { base: 'develop' },
}));
const ENV = { ...process.env, HU_EQUIPO_CONFIG: CONFIG };

// Perfil confirmado: un proyecto Node con una zona v2 (clean) y la v1 (legacy) que se queda con el resto.
const PERFIL = {
  version: 1, confirmed: true, workspaceRoot: '.', gitRoot: null,
  docs: {
    root: 'docs/local',
    sprintDir: { template: 'sprint-{n1}_{n2}_{n3}', regex: '^sprint-(\\d+)_(\\d+)_(\\d+)$', examples: [] },
    huDir: { template: 'HU-{id}', regex: '^HU-(\\d+)(?:[-_ ].*)?$', examples: [] },
    aiSubdir: '_ai',
  },
  projects: [{
    name: 'api', root: 'api', kind: 'api', stack: 'node', entry: 'api/package.json',
    zones: [
      { id: 'v2', architecture: 'clean', paths: ['api/src/v2/**'], routePrefixes: ['/api/v2'] },
      { id: 'v1', architecture: 'legacy', paths: ['api/**'], routePrefixes: ['/api/v1'], catchAll: true },
    ],
    openapiSpecs: ['api/openapi.json', 'api/openapi-v2.json'],
    commands: { build: OK, test: OK, format: null, lint: null, e2e: null },
  }],
  notes: [],
};

function write(root, files) {
  for (const [ruta, contenido] of Object.entries(files)) {
    mkdirSync(dirname(join(root, ruta)), { recursive: true });
    writeFileSync(join(root, ruta), typeof contenido === 'string' ? contenido : JSON.stringify(contenido, null, 2));
  }
}

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=contexto', '-c', 'user.email=contexto@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(cwd, files, ...mensajes) {
  write(cwd, files);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', ...mensajes.flatMap((m) => ['-m', m]));
  return git(cwd, 'rev-parse', 'HEAD');
}

function contexto(cwd, ...args) {
  const r = spawnSync(process.execPath, [CONTEXTO, ...args], { cwd, encoding: 'utf8', env: ENV });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* sin JSON */ }
  assert.ok(json, `contexto.mjs no devolvió JSON: ${r.stdout} ${r.stderr}`);
  return { status: r.status, json };
}

function huJson(datos) {
  const abs = join(mkdtempSync(join(tmpdir(), 'contexto-hu-')), 'hu.json');
  writeFileSync(abs, typeof datos === 'string' ? datos : JSON.stringify(datos));
  return abs;
}

// Repo del kit con main y develop en un remoto bare. En develop ya está integrado un commit de la HU 1234;
// en su rama feature/1234_Pagos (empujada) hay otro, con AB#1234 en el cuerpo. También hay commits y ramas de
// la HU 12345, que no cuentan.
function escenario() {
  const base = mkdtempSync(join(tmpdir(), 'contexto-'));
  const remoto = join(base, 'remoto.git');
  const ws = join(base, 'ws');
  mkdirSync(ws);
  git(base, 'init', '-q', '--bare', '-b', 'main', remoto);
  git(ws, 'init', '-q', '-b', 'main');
  writeFileSync(join(ws, '.git', 'info', 'exclude'), 'docs/local/\n');
  commit(ws, {
    'README.md': '# api\n',
    '.ai/repo-profile.json': PERFIL,
    'api/package.json': '{}',
    'api/src/v1/pagos.js': "app.post('/api/v1/pagos', crear);\n",
    'api/openapi.json': '{"openapi": "3.0.3", "paths": {}}',
  }, 'base');
  git(ws, 'switch', '-q', '-c', 'develop');
  const integrado = commit(ws, { 'api/src/v1/pagos.js': "app.post('/api/v1/pagos', crear);\napp.get('/api/v1/pagos/:id', porId);\n" }, 'feat(api): [1234] - pagos por id');
  commit(ws, { 'api/src/v1/otros.js': "app.get('/api/v1/otros', otros);\n" }, 'feat(api): [12345] - otros', 'AB#12345');
  const develop = git(ws, 'rev-parse', 'HEAD');
  git(ws, 'remote', 'add', 'origin', remoto);
  git(ws, 'push', '-q', 'origin', 'main', 'develop');
  git(ws, 'switch', '-q', '-c', 'feature/1234_Pagos');
  const enRama = commit(ws, {
    'api/src/v2/cobros.js': "router.get('/api/v2/cobros', listar);\n",
    'api/openapi-v2.json': '{"openapi": "3.0.3", "paths": {}}',
  }, 'fix(api): cobros', 'AB#1234');
  git(ws, 'push', '-q', 'origin', 'feature/1234_Pagos');
  git(ws, 'branch', 'feature/1234_Otro_Intento');
  git(ws, 'branch', 'feature/12345_Otra');
  git(ws, 'fetch', '-q', 'origin');
  return { ws, remoto, develop, integrado, enRama };
}

const HU = {
  id: 1234,
  titulo: 'Consultar pagos por id',
  descripcion: 'El servicio GET /api/v1/pagos/{id} debe devolver el estado. Se agrega POST /api/v2/cobros/lote. Revisar pagos.js y api/src/v2/cobros.js; y/o la fecha 2026/11/30.',
  criteriosAceptacion: '- https://qa.example.test/api/v1/pagos/77 responde 200\n- No se toca Startup.cs',
  enlacesGit: [{ tipo: 'rama', nombre: 'feature/1234_Pagos' }, { tipo: 'rama', nombre: 'feature/1234_Vieja' }, { tipo: 'commit', sha: 'abc1234' }],
};

const foto = (ws) => ({
  status: git(ws, 'status', '--porcelain=v1', '--untracked-files=all', '--ignored'),
  refs: git(ws, 'for-each-ref', '--format=%(refname) %(objectname)'),
  head: git(ws, 'symbolic-ref', 'HEAD'),
  fetch: statSync(join(ws, '.git', 'FETCH_HEAD')).mtimeMs,
});

test('mencionesDe: endpoints con y sin método, URLs y archivos del texto de la HU', () => {
  const m = mencionesDe('GET https://api.example.test/api/v2/pagos?x=1 y PATCH /v1/clientes/{id}/, ver /api/salud. Fecha 30/11 y/o 2026. Archivos: src\\Api\\PagosController.cs, Startup.cs y appsettings.json.');
  assert.deepEqual(m.rutas, [
    { metodo: 'GET', ruta: '/api/v2/pagos', mencion: 'GET https://api.example.test/api/v2/pagos?x=1' },
    { metodo: 'PATCH', ruta: '/v1/clientes/{id}', mencion: 'PATCH /v1/clientes/{id}/' },
    { metodo: null, ruta: '/api/salud', mencion: '/api/salud' },
  ]);
  assert.deepEqual(m.archivos, ['src/Api/PagosController.cs', 'Startup.cs', 'appsettings.json']);
  // Sin método, una ruta que no parece de una API no cuenta; tampoco una URL que no es de la API.
  assert.deepEqual(mencionesDe('ver /docs/manual y https://wiki.example.test/paginas/1').rutas, []);
  // Un archivo al final de una oración cuenta; uno con otra extensión detrás, no.
  assert.deepEqual(mencionesDe('Ver Program.cs. Y no datos.json.bak ni a.jsx').archivos, ['Program.cs']);
  assert.deepEqual(mencionesDe(''), { rutas: [], archivos: [] });
  assert.deepEqual(mencionesDe(null), { rutas: [], archivos: [] });
});

test('coincideRuta: parámetros, comodín y largo', () => {
  assert.equal(coincideRuta('/api/orders/{id:guid}', '/api/orders/123'), true);
  assert.equal(coincideRuta('/api/orders/{id}', 'api/orders/{orderId}'), true);
  assert.equal(coincideRuta('/api/Orders/:id', '/api/orders/5?x=1'), true);
  assert.equal(coincideRuta('/files/{*resto}', '/files/a/b'), true);
  assert.equal(coincideRuta('/api/orders', '/api/orders/1'), false);
  assert.equal(coincideRuta('/api/orders/{id}', '/api/orders'), false);
  assert.equal(coincideRuta('/api/orders/{id}', '/api/clientes/5'), false);
});

test('contexto: base, commits y ramas de la HU, archivos tocados, rutas mencionadas con zona, contratos y endpoints existentes', { skip: noGit }, () => {
  const { ws, develop, integrado, enRama } = escenario();
  const antes = foto(ws);
  const r = contexto(ws, '1234', '--hu-json', huJson(HU));
  assert.equal(r.status, 0, JSON.stringify(r.json));
  const c = r.json;
  assert.deepEqual(Object.keys(c), ['hu', 'base', 'commitsHu', 'ramasHu', 'archivosTocados', 'rutasMencionadas', 'contratos', 'endpointsExistentes', 'avisos']);
  assert.equal(c.hu, 1234);

  // La base es origin/develop (las referencias locales: contexto.mjs no hace fetch).
  assert.deepEqual([c.base.ref, c.base.commit], ['origin/develop', develop]);
  assert.match(c.base.fecha, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(c.base.ultimoFetch, /^\d{4}-\d{2}-\d{2}T/);

  // [1234] en el asunto o AB#1234 en el cuerpo, en todas las ramas. [12345] y AB#12345 no cuentan.
  const commits = [...c.commitsHu].sort((a, b) => a.asunto.localeCompare(b.asunto));
  assert.deepEqual(commits.map((x) => [x.asunto, x.enBase, x.autor]), [
    ['feat(api): [1234] - pagos por id', true, 'contexto'],
    ['fix(api): cobros', false, 'contexto'],
  ]);
  assert.ok(integrado.startsWith(commits[0].sha) && enRama.startsWith(commits[1].sha), 'sha corto de cada commit');
  for (const x of commits) assert.match(x.fecha, /^\d{4}-\d{2}-\d{2}$/);

  assert.deepEqual(c.ramasHu, [
    { nombre: 'feature/1234_Otro_Intento', local: true, remotas: [], enAdo: false },
    { nombre: 'feature/1234_Pagos', local: true, remotas: ['origin'], enAdo: true },
    { nombre: 'feature/1234_Vieja', local: false, remotas: [], enAdo: true },
  ]);

  assert.deepEqual(c.archivosTocados, [
    { archivo: 'api/openapi-v2.json', proyecto: 'api', zona: 'v1', commits: 1 },
    { archivo: 'api/src/v1/pagos.js', proyecto: 'api', zona: 'v1', commits: 1 },
    { archivo: 'api/src/v2/cobros.js', proyecto: 'api', zona: 'v2', commits: 1 },
  ]);

  // Archivos que se encuentran en el repo (o no) y endpoints, cada uno con su zona (repo.mjs zone-of).
  assert.deepEqual(c.rutasMencionadas, [
    { ruta: 'api/src/v1/pagos.js', tipo: 'archivo', metodo: null, mencion: 'pagos.js', proyecto: 'api', zona: 'v1', existe: true },
    { ruta: 'api/src/v2/cobros.js', tipo: 'archivo', metodo: null, mencion: 'api/src/v2/cobros.js', proyecto: 'api', zona: 'v2', existe: true },
    { ruta: 'Startup.cs', tipo: 'archivo', metodo: null, mencion: 'Startup.cs', proyecto: null, zona: null, existe: false },
    { ruta: '/api/v1/pagos/{id}', tipo: 'endpoint', metodo: 'GET', mencion: 'GET /api/v1/pagos/{id}', proyecto: 'api', zona: 'v1', existe: true },
    { ruta: '/api/v2/cobros/lote', tipo: 'endpoint', metodo: 'POST', mencion: 'POST /api/v2/cobros/lote', proyecto: 'api', zona: 'v2', existe: false },
    { ruta: '/api/v1/pagos/77', tipo: 'endpoint', metodo: null, mencion: 'https://qa.example.test/api/v1/pagos/77', proyecto: 'api', zona: 'v1', existe: true },
  ]);

  // El endpoint existente (repo.mjs routes) sale una vez, aunque lo mencionen dos veces: su contrato no se toca.
  assert.deepEqual(c.endpointsExistentes, [
    { metodo: 'GET', ruta: '/api/v1/pagos/:id', archivo: 'api/src/v1/pagos.js', linea: 2, zona: 'v1', mencion: 'GET /api/v1/pagos/{id}' },
  ]);
  assert.deepEqual(c.contratos, [
    { proyecto: 'api', spec: 'api/openapi.json', existe: true, enBase: true },
    { proyecto: 'api', spec: 'api/openapi-v2.json', existe: true, enBase: false },
  ]);
  assert.deepEqual(c.avisos, ['La HU menciona un endpoint que ya existe: su contrato está congelado (solo se agregan endpoints nuevos).']);

  // Solo lectura: ni el árbol, ni las referencias, ni la rama, ni el fetch cambian.
  assert.deepEqual(foto(ws), antes);
});

test('contexto: avisa si el último fetch es viejo, y --base y --root mandan', { skip: noGit }, () => {
  const { ws } = escenario();
  const hace3 = Date.now() / 1000 - 3 * 24 * 60 * 60;
  utimesSync(join(ws, '.git', 'FETCH_HEAD'), hace3, hace3);
  const otra = mkdtempSync(join(tmpdir(), 'contexto-otra-'));
  let r = contexto(otra, '1234', '--root', join(ws, 'api'));
  assert.equal(r.status, 0, JSON.stringify(r.json));
  assert.equal(r.json.base.ref, 'origin/develop');
  assert.match(r.json.avisos.join(' '), /El último fetch fue hace 3 días: puede faltar trabajo reciente en origin\/develop/);
  assert.match(r.json.avisos.join(' '), /Sin --hu-json no hay texto de la HU/);
  assert.deepEqual(r.json.rutasMencionadas, []);
  assert.equal(r.json.archivosTocados.length, 3, 'las zonas salen igual, desde --root');

  r = contexto(ws, '1234', '--base', 'main');
  assert.equal(r.status, 0, JSON.stringify(r.json));
  assert.equal(r.json.base.ref, 'main');
  assert.deepEqual(r.json.commitsHu.map((x) => x.enBase), [false, false], 'ningún commit de la HU está en main');
  assert.deepEqual(r.json.contratos.map((x) => x.enBase), [true, false]);
  assert.doesNotMatch(r.json.avisos.join(' '), /fetch/, 'main es local: el fetch no importa');
});

test('contexto: sin --base, una HU activada compara contra la base de la que salió (dummy desde un release)', { skip: noGit }, () => {
  const { ws, develop } = escenario();
  git(ws, 'branch', 'release/1.2', 'main');
  git(ws, 'push', '-q', 'origin', 'release/1.2');
  git(ws, 'fetch', '-q', 'origin');
  const release = git(ws, 'rev-parse', 'origin/release/1.2');
  const estadoHu = 'docs/local/sprint-1_1_1/HU-1234/_ai/estado.json';
  const activada = (datos) => write(ws, { [estadoHu]: { hu: 1234, fases: { activada: { ts: '2026-11-26T12:00:00.000Z', rama: 'dummy/1234_Ajuste', ...datos } } } });

  activada({ base: 'release/1.2' });
  let r = contexto(ws, '1234');
  assert.equal(r.status, 0, JSON.stringify(r.json));
  assert.deepEqual([r.json.base.ref, r.json.base.commit], ['origin/release/1.2', release]);
  assert.match(r.json.avisos.join(' '), /Comparo contra origin\/release\/1\.2, la base de la HU \(fases\.activada\.base\)/);
  assert.deepEqual(r.json.commitsHu.map((x) => x.enBase), [false, false], 'el release no tiene commits de la HU');

  // Una dummy activada sin base registrada sale de ramas.dummy.base (main), no de develop.
  activada({});
  r = contexto(ws, '1234');
  assert.equal(r.json.base.ref, 'origin/main');
  assert.match(r.json.avisos.join(' '), /Comparo contra origin\/main, la base de la HU \(ramas\.dummy\.base\)/);

  // Una base que no existe en el clon: avisa y sigue con las de la configuración.
  activada({ base: 'release/9.9' });
  r = contexto(ws, '1234');
  assert.deepEqual([r.json.base.ref, r.json.base.commit], ['origin/develop', develop]);
  assert.match(r.json.avisos.join(' '), /No existe origin\/release\/9\.9 ni release\/9\.9 \(la base de la HU, fases\.activada\.base\): uso la de la configuración/);

  // --base manda, y una feature desde develop no agrega avisos.
  activada({ base: 'release/1.2' });
  assert.equal(contexto(ws, '1234', '--base', 'develop').json.base.ref, 'develop');
  write(ws, { [estadoHu]: { hu: 1234, fases: { activada: { ts: '2026-11-26T12:00:00.000Z', rama: 'feature/1234_Pagos', base: 'develop' } } } });
  r = contexto(ws, '1234');
  assert.equal(r.json.base.ref, 'origin/develop');
  assert.doesNotMatch(r.json.avisos.join(' '), /base de la HU/);
});

test('contexto: sin perfil, lo de git sale igual; sin develop usa origin/main; sin ninguna base, HEAD', { skip: noGit }, () => {
  const ws = mkdtempSync(join(tmpdir(), 'contexto-sin-perfil-'));
  const remoto = mkdtempSync(join(tmpdir(), 'contexto-remoto-'));
  git(remoto, 'init', '-q', '--bare', '-b', 'main');
  git(ws, 'init', '-q', '-b', 'main');
  commit(ws, { 'app.js': "app.get('/api/v1/x', x);\n" }, 'feat: [55] - x');
  git(ws, 'remote', 'add', 'origin', remoto);
  git(ws, 'push', '-q', 'origin', 'main');
  git(ws, 'fetch', '-q', 'origin');

  let r = contexto(ws, '55', '--hu-json', huJson({ id: 56, titulo: 'X', descripcion: 'Cambiar GET /api/v1/x en app.js', criteriosAceptacion: '' }));
  assert.equal(r.status, 0, JSON.stringify(r.json));
  const c = r.json;
  assert.equal(c.base.ref, 'origin/main');
  const avisos = c.avisos.join(' ');
  assert.match(avisos, /No existe origin\/develop ni develop: uso origin\/main como base/);
  assert.match(avisos, /Sin perfil confirmado/);
  assert.match(avisos, /--hu-json es de la HU 56, no de la 55/);
  assert.deepEqual(c.commitsHu.map((x) => [x.asunto, x.enBase]), [['feat: [55] - x', true]]);
  assert.deepEqual(c.archivosTocados, [{ archivo: 'app.js', proyecto: null, zona: null, commits: 1 }]);
  assert.deepEqual(c.rutasMencionadas, [
    { ruta: 'app.js', tipo: 'archivo', metodo: null, mencion: 'app.js', proyecto: null, zona: null, existe: true },
    { ruta: '/api/v1/x', tipo: 'endpoint', metodo: 'GET', mencion: 'GET /api/v1/x', proyecto: null, zona: null, existe: null },
  ]);
  assert.deepEqual([c.contratos, c.endpointsExistentes, c.ramasHu], [[], [], []]);

  // Sin remoto ni ramas base: HEAD.
  const solo = mkdtempSync(join(tmpdir(), 'contexto-solo-'));
  git(solo, 'init', '-q', '-b', 'trunk');
  const head = commit(solo, { 'a.txt': 'a\n' }, 'base');
  r = contexto(solo, '55');
  assert.equal(r.status, 0, JSON.stringify(r.json));
  assert.deepEqual([r.json.base.ref, r.json.base.commit, r.json.base.ultimoFetch], ['HEAD', head, null]);
  assert.match(r.json.avisos.join(' '), /No existe origin\/develop, develop, origin\/main, main: uso HEAD como base/);
  assert.deepEqual(r.json.commitsHu, []);
});

// Codificaciones de un hu.json: UTF-8 sin y con BOM, y UTF-16 LE y BE con BOM (la PowerShell 5.1 deja LE).
const BOM_UTF8 = Buffer.from([0xef, 0xbb, 0xbf]);
const utf16le = (texto) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(texto, 'utf16le')]);
const utf16be = (texto) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(texto, 'utf16le').swap16()]);
const CODIFICACIONES = {
  'UTF-8 sin BOM': (t) => Buffer.from(t, 'utf8'),
  'UTF-8 con BOM': (t) => Buffer.concat([BOM_UTF8, Buffer.from(t, 'utf8')]),
  'UTF-16 LE con BOM': utf16le,
  'UTF-16 BE con BOM': utf16be,
};

test('decodificar y leerJson: UTF-8 con o sin BOM y UTF-16 LE o BE con BOM', () => {
  const texto = '{"titulo": "Categorías del catálogo: año, niño y €"}\r\n';
  for (const [nombre, codificar] of Object.entries(CODIFICACIONES)) {
    assert.equal(decodificar(codificar(texto)), texto, nombre);
  }
  assert.equal(decodificar(Buffer.alloc(0)), '');
  assert.equal(decodificar(Buffer.from([0xff, 0xfe])), '');
  // Un UTF-16 BE con un byte suelto al final (archivo cortado) no revienta: el JSON queda incompleto.
  assert.equal(decodificar(Buffer.concat([utf16be('{}'), Buffer.from([0x00])])), '{}');

  const dir = mkdtempSync(join(tmpdir(), 'contexto-bom-'));
  for (const [i, [nombre, codificar]] of Object.entries(CODIFICACIONES).entries()) {
    const abs = join(dir, `hu-${i}.json`);
    writeFileSync(abs, codificar(texto));
    assert.deepEqual(leerJson(abs), { titulo: 'Categorías del catálogo: año, niño y €' }, nombre);
    writeFileSync(abs, codificar('{ roto'));
    assert.equal(leerJson(abs), null, `${nombre} roto`);
  }
  assert.equal(leerJson(join(dir, 'no-existe.json')), null);
});

test('contexto: --hu-json en UTF-8 con BOM o en UTF-16 con BOM (lo que deja > en la PowerShell 5.1) da el mismo contexto', { skip: noGit }, () => {
  const ws = mkdtempSync(join(tmpdir(), 'contexto-ps51-'));
  git(ws, 'init', '-q', '-b', 'main');
  commit(ws, { 'app.js': "app.get('/api/v1/categorías', listar);\n" }, 'feat: [55] - categorías');
  // Como la escribe ado.mjs hu (una línea con \n), con los saltos CRLF que agrega la PowerShell.
  const hu = { id: 55, titulo: 'Categorías', descripcion: 'Cambiar GET /api/v1/categorías en app.js', criteriosAceptacion: '' };
  const texto = `${JSON.stringify(hu)}\r\n`;
  const dir = mkdtempSync(join(tmpdir(), 'contexto-ps51-hu-'));

  let referencia = null;
  for (const [i, [nombre, codificar]] of Object.entries(CODIFICACIONES).entries()) {
    const abs = join(dir, `hu-${i}.json`);
    writeFileSync(abs, codificar(texto));
    const r = contexto(ws, '55', '--hu-json', abs);
    assert.equal(r.status, 0, `${nombre}: ${JSON.stringify(r.json)}`);
    assert.deepEqual(r.json.rutasMencionadas, [
      { ruta: 'app.js', tipo: 'archivo', metodo: null, mencion: 'app.js', proyecto: null, zona: null, existe: true },
      { ruta: '/api/v1/categorías', tipo: 'endpoint', metodo: 'GET', mencion: 'GET /api/v1/categorías', proyecto: null, zona: null, existe: null },
    ], nombre);
    assert.doesNotMatch(r.json.avisos.join(' '), /--hu-json es de la HU/, nombre);
    if (referencia) assert.deepEqual(r.json, referencia, `${nombre} da lo mismo que UTF-8 sin BOM`);
    else referencia = r.json;
  }

  // Un UTF-16 que no es JSON sigue siendo un error de uso.
  const roto = join(dir, 'roto.json');
  writeFileSync(roto, utf16le('{ roto'));
  const r = contexto(ws, '55', '--hu-json', roto);
  assert.deepEqual([r.status, r.json.causa], [1, 'uso']);
  assert.match(r.json.error, /no es un objeto JSON/);
});

test('contexto: errores de uso con exit 1 y de entorno con exit 2', { skip: noGit }, () => {
  const ws = mkdtempSync(join(tmpdir(), 'contexto-err-'));
  git(ws, 'init', '-q', '-b', 'main');
  const error = (cwd, status, causa, patron, ...args) => {
    const r = contexto(cwd, ...args);
    assert.deepEqual([r.status, r.json.causa], [status, causa], `${args.join(' ')}: ${JSON.stringify(r.json)}`);
    assert.match(r.json.error, patron);
  };
  error(ws, 2, 'entorno', /no tiene commits/, '12');
  commit(ws, { 'a.txt': 'a\n' }, 'base');
  error(ws, 1, 'uso', /Uso: contexto\.mjs/);
  error(ws, 1, 'uso', /id de la HU debe ser un número/, 'abc');
  error(ws, 1, 'uso', /Argumento desconocido o incompleto: --otra/, '12', '--otra', 'x');
  error(ws, 1, 'uso', /Argumento desconocido o incompleto: --hu-json/, '12', '--hu-json');
  error(ws, 1, 'uso', /No existe --hu-json/, '12', '--hu-json', join(ws, 'no-existe.json'));
  error(ws, 1, 'uso', /no es un objeto JSON/, '12', '--hu-json', huJson('[1, 2]'));
  error(ws, 1, 'uso', /no es un objeto JSON/, '12', '--hu-json', huJson('{ roto'));
  error(ws, 1, 'uso', /trae un error de ado\.mjs.*no existe la HU/, '12', '--hu-json', huJson({ error: 'no existe la HU 12', causa: 'no-existe' }));
  error(ws, 1, 'uso', /--base no es una referencia válida/, '12', '--base', '-x');
  error(ws, 2, 'entorno', /--base no-existe no existe/, '12', '--base', 'no-existe');
  const fuera = mkdtempSync(join(tmpdir(), 'contexto-sin-git-'));
  error(fuera, 2, 'entorno', /no está en un repositorio git/, '12');
});
