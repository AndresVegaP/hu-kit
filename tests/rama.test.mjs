import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nombreRama, palabrasDe, huDeRama, leerConfigEquipo, EQUIPO_POR_DEFECTO, ErrorFlujo } from '../plugins/hu/scripts/rama.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RAMA = resolve(HERE, '../plugins/hu/scripts/rama.mjs');
const HAS_GIT = spawnSync('git', ['--version']).status === 0;
const noGit = !HAS_GIT && 'sin git';

// Config del equipo de prueba con los valores acordados: no depende del equipo.json del plugin.
const CONFIG_DIR = mkdtempSync(join(tmpdir(), 'rama-config-'));
const CONFIG = join(CONFIG_DIR, 'equipo.json');
writeFileSync(CONFIG, JSON.stringify({
  ramas: { feature: { prefijo: 'feature/', base: 'develop' }, dummy: { prefijo: 'dummy/', base: 'main' }, largoMaximo: 60 },
  pr: { base: 'develop' },
}));
const ENV = { ...process.env, HU_EQUIPO_CONFIG: CONFIG };

function rama(cwd, ...args) {
  const r = spawnSync(process.execPath, [RAMA, ...args], { cwd, encoding: 'utf8', env: ENV });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* sin JSON */ }
  assert.ok(json, `rama.mjs no devolvió JSON: ${r.stdout} ${r.stderr}`);
  return { status: r.status, json };
}

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=rama', '-c', 'user.email=rama@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

const commit = (cwd, archivo, texto, msg) => {
  mkdirSync(dirname(join(cwd, archivo)), { recursive: true });
  writeFileSync(join(cwd, archivo), texto);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', msg);
  return git(cwd, 'rev-parse', 'HEAD');
};

const configTemporal = (contenido) => {
  const abs = join(mkdtempSync(join(tmpdir(), 'rama-cfg-')), 'equipo.json');
  writeFileSync(abs, typeof contenido === 'string' ? contenido : JSON.stringify(contenido));
  return abs;
};

// Repo de trabajo con main y develop empujados a un remoto bare. Devuelve también un segundo clon para
// avanzar el remoto sin que el repo de trabajo se entere (su origin/develop queda viejo).
function conRemoto() {
  const base = mkdtempSync(join(tmpdir(), 'rama-'));
  const remoto = join(base, 'remoto.git');
  const ws = join(base, 'ws');
  mkdirSync(ws);
  git(base, 'init', '-q', '--bare', '-b', 'main', remoto);
  git(ws, 'init', '-q', '-b', 'main');
  commit(ws, 'README.md', '# app\n', 'base');
  git(ws, 'branch', 'develop');
  git(ws, 'remote', 'add', 'origin', remoto);
  git(ws, 'push', '-q', 'origin', 'main', 'develop');
  git(ws, 'fetch', '-q', 'origin');
  const otro = join(base, 'otro');
  git(base, 'clone', '-q', remoto, otro);
  return { base, remoto, ws, otro };
}

const actual = (ws) => git(ws, 'symbolic-ref', '--short', 'HEAD');

test('nombre: sin tildes ni símbolos, palabras Capitalizadas unidas por "_" y la base según el tipo', () => {
  assert.deepEqual(nombreRama('1234', 'Consultar pagos pendientes (módulo cobranza)'), {
    rama: 'feature/1234_Consultar_Pagos_Pendientes_Modulo_Cobranza', base: 'develop', tipo: 'feature', recortada: false,
  });
  // Solo la primera letra va en mayúscula: las siglas quedan como están. La ñ y la ß también se limpian.
  assert.equal(nombreRama('9', 'API de pagos SQL').rama, 'feature/9_API_De_Pagos_SQL');
  assert.equal(nombreRama('9', 'Año de diseño — Straße / v2.0!').rama, 'feature/9_Ano_De_Diseno_Strasse_V2_0');
  assert.deepEqual(palabrasDe('  ¿Qué   tal?  '), ['Que', 'Tal']);
  assert.deepEqual(nombreRama('7', 'Ajuste de café', { tipo: 'dummy' }), { rama: 'dummy/7_Ajuste_De_Cafe', base: 'main', tipo: 'dummy', recortada: false });
});

test('nombre: corta a ramas.largoMaximo en una palabra entera', () => {
  const r = nombreRama('1234', 'Consultar pagos pendientes del módulo de cobranza para clientes corporativos');
  assert.ok(r.rama.length <= 60, r.rama);
  assert.equal(r.rama, 'feature/1234_Consultar_Pagos_Pendientes_Del_Modulo_De');
  assert.equal(r.recortada, true);
  // Una sola palabra más larga que el espacio se corta en seco.
  const largo = nombreRama('5', 'x'.repeat(100), { config: { ramas: { largoMaximo: 20 } } });
  assert.equal(largo.rama, `feature/5_${'X'}${'x'.repeat(9)}`);
  assert.equal(largo.rama.length, 20);
});

test('nombre por CLI: JSON, exit 0, y los errores de uso con exit 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rama-cli-'));
  let r = rama(dir, 'nombre', '12', '--titulo', 'Prueba de rama');
  assert.equal(r.status, 0);
  assert.deepEqual(r.json, { rama: 'feature/12_Prueba_De_Rama', base: 'develop', tipo: 'feature', recortada: false });
  r = rama(dir, 'nombre', '12', '--titulo', 'Prueba', '--tipo', 'dummy');
  assert.deepEqual([r.status, r.json.rama, r.json.base], [0, 'dummy/12_Prueba', 'main']);

  for (const [args, patron] of [
    [['nombre', 'abc', '--titulo', 'x'], /id de la HU debe ser un número/],
    [['nombre', '0', '--titulo', 'x'], /id de la HU debe ser un número/],
    [['nombre', '12'], /Falta --titulo/],
    [['nombre', '12', '--titulo', '¿¡!?'], /no tiene letras ni números/],
    [['nombre', '12', '--titulo', 'x', '--tipo', 'hotfix'], /--tipo debe ser feature o dummy/],
    [['nombre', '12', '--titulo', 'x', '--otra', 'y'], /Argumento desconocido: --otra/],
    [['nombre', '12', '--titulo', 'x', '--sin-fetch'], /son de "crear"/],
    [['borrar', '12', '--titulo', 'x'], /Uso: rama\.mjs/],
  ]) {
    r = rama(dir, ...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.equal(r.json.causa, 'uso');
    assert.match(r.json.error, patron);
  }
});

test('configuración: valores por defecto, claves parciales, --config y errores con exit 2', () => {
  const parcial = configTemporal({ ado: { organization: 'org' }, ramas: { feature: { prefijo: 'feat/' }, largoMaximo: 30 } });
  const c = leerConfigEquipo({ config: parcial });
  assert.equal(c.origen, 'archivo');
  assert.deepEqual(c.ramas, { feature: { prefijo: 'feat/', base: 'develop' }, dummy: { prefijo: 'dummy/', base: 'main' }, largoMaximo: 30 });
  assert.deepEqual(c.pr, EQUIPO_POR_DEFECTO.pr);
  assert.deepEqual(c.horario, EQUIPO_POR_DEFECTO.horario);

  const dir = mkdtempSync(join(tmpdir(), 'rama-cli-'));
  let r = rama(dir, 'nombre', '12', '--titulo', 'Una prueba bastante larga del nombre', '--config', parcial);
  assert.equal(r.status, 0);
  assert.equal(r.json.rama, 'feat/12_Una_Prueba_Bastante');

  r = rama(dir, 'nombre', '12', '--titulo', 'x', '--config', join(dir, 'no-existe.json'));
  assert.deepEqual([r.status, r.json.causa], [2, 'configuracion']);
  assert.match(r.json.error, /No existe la configuración del equipo/);
  r = rama(dir, 'nombre', '12', '--titulo', 'x', '--config', configTemporal('{ roto'));
  assert.deepEqual([r.status, r.json.causa], [2, 'configuracion']);
  assert.match(r.json.error, /no es JSON válido/);
  r = rama(dir, 'nombre', '12', '--titulo', 'x', '--config', configTemporal({ ramas: { feature: { prefijo: 'feature' } } }));
  assert.deepEqual([r.status, r.json.causa], [2, 'configuracion']);
  assert.match(r.json.error, /ramas\.feature\.prefijo no es válido/);
  r = rama(dir, 'nombre', '12', '--titulo', 'x', '--config', configTemporal({ ramas: { largoMaximo: 5 } }));
  assert.equal(r.status, 2);
  assert.match(r.json.error, /largoMaximo debe ser un entero/);

  assert.throws(() => nombreRama('12', 'x', { config: { ramas: { largoMaximo: 20, feature: { prefijo: 'una/carpeta/muy/larga/' } } } }), (e) => e instanceof ErrorFlujo && /no alcanza/.test(e.message));
});

test('huDeRama: id y tipo de las ramas de la convención, también con el prefijo de la configuración', () => {
  assert.deepEqual(huDeRama('feature/12_Prueba'), { id: '12', tipo: 'feature' });
  assert.deepEqual(huDeRama('dummy/7_Ajuste'), { id: '7', tipo: 'dummy' });
  assert.deepEqual(huDeRama('Feature/12_X'), { id: '12', tipo: 'feature' });
  assert.equal(huDeRama('feature/12'), null);
  assert.equal(huDeRama('main'), null);
  assert.equal(huDeRama(null), null);
  assert.equal(huDeRama('feat/9_Z'), null);
  assert.deepEqual(huDeRama('feat/9_Z', { ramas: { feature: { prefijo: 'feat/' } } }), { id: '9', tipo: 'feature' });
});

test('crear: trae la base con fetch y crea la rama desde origin/develop, sin upstream', { skip: noGit }, () => {
  const { ws, otro } = conRemoto();
  const viejo = git(ws, 'rev-parse', 'origin/develop');
  // El remoto avanza develop desde otro clon: el origin/develop del repo de trabajo queda viejo.
  git(otro, 'switch', '-q', 'develop');
  const nuevo = commit(otro, 'src/a.txt', 'a\n', 'feat: [1] - a');
  git(otro, 'push', '-q', 'origin', 'develop');
  assert.notEqual(nuevo, viejo);

  const r = rama(ws, 'crear', '12', '--titulo', 'Consultar pagos');
  assert.equal(r.status, 0, JSON.stringify(r.json));
  assert.deepEqual(r.json, { rama: 'feature/12_Consultar_Pagos', base: 'develop', creada: true, desde: 'origin/develop', commit: nuevo, fetch: 'ok', avisos: [] });
  assert.equal(actual(ws), 'feature/12_Consultar_Pagos');
  assert.equal(git(ws, 'rev-parse', 'HEAD'), nuevo);
  const upstream = spawnSync('git', ['rev-parse', '--abbrev-ref', '@{upstream}'], { cwd: ws, encoding: 'utf8' });
  assert.notEqual(upstream.status, 0, 'la rama nueva no sigue a origin/develop');

  // Otra vez: la rama ya existe.
  const otra = rama(ws, 'crear', '12', '--titulo', 'Consultar pagos');
  assert.deepEqual([otra.status, otra.json.causa], [2, 'rama-existe']);
  assert.match(otra.json.error, /git switch feature\/12_Consultar_Pagos/);
});

test('crear: se niega con el árbol sucio; los archivos del kit no cuentan', { skip: noGit }, () => {
  const { ws } = conRemoto();
  writeFileSync(join(ws, 'nuevo.txt'), 'x\n');
  writeFileSync(join(ws, 'README.md'), '# cambiado\n');
  let r = rama(ws, 'crear', '13', '--titulo', 'Sucio');
  assert.deepEqual([r.status, r.json.causa], [2, 'arbol-sucio']);
  assert.deepEqual(r.json.archivos.sort(), ['?? nuevo.txt', 'M README.md'].sort());
  assert.equal(actual(ws), 'main', 'no cambió de rama');

  git(ws, 'checkout', '-q', '--', 'README.md');
  git(ws, 'clean', '-q', '-f');
  // El perfil del kit sin versionar y la carpeta _ai de una HU no ensucian el árbol.
  mkdirSync(join(ws, '.ai'), { recursive: true });
  writeFileSync(join(ws, '.ai', 'repo-profile.json'), '{}');
  mkdirSync(join(ws, 'docs', 'local', 'sprint-1_1_1', 'HU-13', '_ai'), { recursive: true });
  writeFileSync(join(ws, 'docs', 'local', 'sprint-1_1_1', 'HU-13', '_ai', 'estado.json'), '{}');
  r = rama(ws, 'crear', '13', '--titulo', 'Sucio', '--sin-fetch');
  assert.equal(r.status, 0, JSON.stringify(r.json));
  assert.equal(r.json.rama, 'feature/13_Sucio');
  assert.equal(r.json.fetch, 'omitido');
});

test('crear: se niega si la rama ya existe en origin', { skip: noGit }, () => {
  const { ws, otro } = conRemoto();
  git(otro, 'switch', '-q', '-c', 'feature/77_Remota');
  git(otro, 'push', '-q', 'origin', 'feature/77_Remota');
  const r = rama(ws, 'crear', '77', '--titulo', 'Remota');
  assert.deepEqual([r.status, r.json.causa], [2, 'rama-existe']);
  assert.match(r.json.error, /ya existe en origin/);
  assert.equal(actual(ws), 'main');
});

test('crear: --sin-fetch usa las referencias locales; dummy sale de main; --base cambia la base', { skip: noGit }, () => {
  const { ws, otro } = conRemoto();
  const viejo = git(ws, 'rev-parse', 'origin/develop');
  git(otro, 'switch', '-q', 'develop');
  commit(otro, 'src/a.txt', 'a\n', 'feat: [1] - a');
  git(otro, 'push', '-q', 'origin', 'develop');
  git(otro, 'switch', '-q', '-c', 'release/1.0', 'main');
  const release = commit(otro, 'src/r.txt', 'r\n', 'chore: release');
  git(otro, 'push', '-q', 'origin', 'release/1.0');

  let r = rama(ws, 'crear', '20', '--titulo', 'Sin red', '--sin-fetch');
  assert.equal(r.status, 0, JSON.stringify(r.json));
  assert.deepEqual([r.json.desde, r.json.commit, r.json.fetch], ['origin/develop', viejo, 'omitido']);

  git(ws, 'switch', '-q', 'main');
  r = rama(ws, 'crear', '21', '--titulo', 'Ajuste', '--tipo', 'dummy');
  assert.equal(r.status, 0, JSON.stringify(r.json));
  assert.deepEqual([r.json.rama, r.json.base, r.json.desde], ['dummy/21_Ajuste', 'main', 'origin/main']);

  git(ws, 'switch', '-q', 'main');
  r = rama(ws, 'crear', '22', '--titulo', 'Regularizar', '--tipo', 'dummy', '--base', 'release/1.0');
  assert.equal(r.status, 0, JSON.stringify(r.json));
  assert.deepEqual([r.json.base, r.json.desde, r.json.commit, r.json.fetch], ['release/1.0', 'origin/release/1.0', release, 'ok']);
});

test('crear: sin remoto sale de la base local; sin base, exit 1; fuera de git o sin red, exit 2', { skip: noGit }, () => {
  const ws = mkdtempSync(join(tmpdir(), 'rama-local-'));
  git(ws, 'init', '-q', '-b', 'main');
  const base = commit(ws, 'a.txt', 'a\n', 'base');
  let r = rama(ws, 'crear', '30', '--titulo', 'Sin develop');
  assert.deepEqual([r.status, r.json.causa], [1, 'no-existe']);
  assert.match(r.json.error, /No existe la base develop/);

  git(ws, 'branch', 'develop');
  r = rama(ws, 'crear', '30', '--titulo', 'Local');
  assert.equal(r.status, 0, JSON.stringify(r.json));
  assert.deepEqual([r.json.desde, r.json.commit, r.json.fetch], ['develop', base, 'sin-remoto']);

  // Un origin que no responde: sin red no se crea la rama, salvo con --sin-fetch.
  git(ws, 'switch', '-q', 'main');
  git(ws, 'remote', 'add', 'origin', join(ws, 'no-existe.git'));
  r = rama(ws, 'crear', '31', '--titulo', 'Sin red');
  assert.deepEqual([r.status, r.json.causa], [2, 'red']);
  assert.match(r.json.error, /--sin-fetch/);
  r = rama(ws, 'crear', '31', '--titulo', 'Sin red', '--sin-fetch');
  assert.equal(r.status, 0, JSON.stringify(r.json));
  assert.equal(r.json.desde, 'develop');
  assert.match(r.json.avisos.join(' '), /origin\/develop no existe/);

  const fuera = mkdtempSync(join(tmpdir(), 'rama-sin-git-'));
  r = rama(fuera, 'crear', '32', '--titulo', 'Fuera');
  assert.deepEqual([r.status, r.json.causa], [2, 'entorno']);
  assert.match(r.json.error, /no está en un repositorio git/);
  r = rama(fuera, 'crear', '32', '--titulo', 'Fuera', '--base', '-x');
  assert.deepEqual([r.status, r.json.causa], [1, 'uso']);
});
