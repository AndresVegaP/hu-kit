import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, delimiter } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  conAB, partesDeUrl, estadoDeCheck, resumirChecks, hiloDe, errorDeGh, baseSegunRama, esRamaProtegida, huDeRama,
} from '../plugins/hu/scripts/pr.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PR = resolve(HERE, '../plugins/hu/scripts/pr.mjs');
const FIX = resolve(HERE, 'fixtures/pr');
const CONFIG = join(FIX, 'equipo.json');
const WIN = process.platform === 'win32';

const temporales = [];
const carpeta = (prefijo) => {
  const dir = mkdtempSync(join(tmpdir(), prefijo));
  temporales.push(dir);
  return dir;
};
after(() => { for (const d of temporales) rmSync(d, { recursive: true, force: true }); });

// Carpeta del git real (para leer la rama del repo de prueba). Nunca se agrega la del gh real.
function dirDe(nombre) {
  const exts = WIN ? ['.exe', '.cmd'] : [''];
  for (const d of String(process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const e of exts) if (existsSync(join(d, nombre + e))) return d;
  }
  return null;
}
const DIR_GIT = dirDe('git');
const HOOKS_VACIOS = carpeta('pr-hooks-');

// ───────────────────────────── gh falso ─────────────────────────────

// Carpeta con un gh que delega en fixtures/pr/gh-falso.mjs, el escenario y el registro de llamadas.
function ghFalso(escenario) {
  const dir = carpeta('pr-gh-');
  const falso = join(FIX, 'gh-falso.mjs');
  if (WIN) {
    writeFileSync(join(dir, 'gh.cmd'), `@echo off\r\n"${process.execPath}" "${falso}" %*\r\nexit /b %ERRORLEVEL%\r\n`);
  } else {
    writeFileSync(join(dir, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${falso}" "$@"\n`);
    chmodSync(join(dir, 'gh'), 0o755);
  }
  const archivo = join(dir, 'escenario.json');
  writeFileSync(archivo, JSON.stringify(escenario));
  const log = join(dir, 'llamadas.jsonl');
  return {
    dir, archivo, log,
    llamadas: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
  };
}

// Entorno mínimo: el gh falso primero y, si hace falta, el git real. No hereda tokens de la máquina.
function entorno(gh, { conGit = true, extra = {} } = {}) {
  const env = {
    PATH: [gh?.dir, conGit ? DIR_GIT : null].filter(Boolean).join(delimiter),
    HU_EQUIPO_CONFIG: CONFIG,
    ...(gh ? { GH_FALSO_ESCENARIO: gh.archivo, GH_FALSO_LOG: gh.log } : {}),
  };
  for (const k of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'SystemDrive', 'windir']) if (process.env[k]) env[k] = process.env[k];
  return { ...env, ...extra };
}

function correr(args, { cwd, env }) {
  const r = spawnSync(process.execPath, [PR, ...args], { cwd, env, encoding: 'utf8', windowsHide: true });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* sin JSON */ }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

// ───────────────────────────── repo de prueba ─────────────────────────────

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=Dev Prueba', '-c', 'user.email=dev@example.com', '-c', 'commit.gpgsign=false',
    '-c', `core.hooksPath=${HOOKS_VACIOS}`, ...args], { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// Repo con la rama pedida y, si `empujada`, un upstream origin/<rama> (solo la referencia local: sin red).
function repo(rama, { empujada = true, commitsSinEmpujar = 0 } = {}) {
  const dir = carpeta('pr-repo-');
  git(dir, 'init', '-q');
  writeFileSync(join(dir, 'README.md'), '# api-clientes\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'inicio');
  git(dir, 'checkout', '-q', '-B', rama);
  git(dir, 'remote', 'add', 'origin', 'https://github.com/org-prueba/api-clientes.git');
  if (empujada) {
    git(dir, 'update-ref', `refs/remotes/origin/${rama}`, 'HEAD');
    git(dir, 'branch', `--set-upstream-to=origin/${rama}`);
  }
  for (let i = 0; i < commitsSinEmpujar; i++) {
    writeFileSync(join(dir, `cambio-${i}.txt`), `${i}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', `cambio ${i}`);
  }
  return dir;
}

function archivo(nombre, texto) {
  const p = join(carpeta('pr-md-'), nombre);
  writeFileSync(p, texto);
  return p;
}

const CUERPO = '## Resumen\n\nAgrega el alta de clientes con validación del documento.\n\n- [x] Criterio 1: el alta devuelve 201\n- [x] Criterio 2: el documento repetido devuelve 409\n\nArchivos: src/Clientes/Api/ClientesController.cs y tests/Clientes.Tests/AltaClienteTests.cs.\n';
const RAMA = 'feature/1234_Agregar_Alta_Clientes';
const ESCENARIO_PR = {
  'pr view': { archivo: 'pr-view.json' },
  'pr checks': { archivo: 'pr-checks.json', codigo: 1 },
  'graphql:hilos': { archivo: 'hilos-1.json' },
  'graphql:hilos:Y3Vyc29yOjI=': { archivo: 'hilos-2.json' },
};

// ───────────────────────────── funciones puras ─────────────────────────────

test('importar pr.mjs no ejecuta la CLI', () => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(PR).href)}); console.log(typeof m.main);`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'function');
});

test('conAB agrega AB#<id> una sola vez', () => {
  assert.equal(conAB('Resumen', '1234'), 'Resumen\n\nAB#1234\n');
  assert.equal(conAB('Resumen\n\nAB#1234\n\n', '1234'), 'Resumen\n\nAB#1234\n');
  assert.equal(conAB('Cierra ab#1234.', '1234'), 'Cierra ab#1234.\n');
  // AB#12345 no es AB#1234.
  assert.match(conAB('Ver AB#12345', '1234'), /AB#12345\n\nAB#1234\n$/);
  assert.equal(conAB('', '7'), 'AB#7\n');
});

test('partesDeUrl reconoce GitHub y GitHub Enterprise', () => {
  assert.deepEqual(partesDeUrl('https://github.com/org-prueba/api-clientes/pull/42'), { host: 'github.com', owner: 'org-prueba', repo: 'api-clientes', numero: 42 });
  assert.deepEqual(partesDeUrl('https://github.empresa.com/equipo/pagos/pull/7#discussion_r1'), { host: 'github.empresa.com', owner: 'equipo', repo: 'pagos', numero: 7 });
  assert.equal(partesDeUrl('https://github.com/org/repo/issues/3'), null);
});

test('estadoDeCheck usa el bucket y, sin él, el estado', () => {
  assert.equal(estadoDeCheck({ bucket: 'pass' }), 'pasa');
  assert.equal(estadoDeCheck({ bucket: 'fail', state: 'SUCCESS' }), 'falla');
  assert.equal(estadoDeCheck({ state: 'IN_PROGRESS' }), 'pendiente');
  assert.equal(estadoDeCheck({ state: 'CANCELLED' }), 'cancelado');
  assert.equal(estadoDeCheck({ state: 'SKIPPED' }), 'omitido');
  assert.deepEqual(resumirChecks([{ estado: 'pasa' }, { estado: 'falla' }, { estado: 'pendiente' }, { estado: 'pasa' }]),
    { total: 4, pasan: 2, fallan: 1, pendientes: 1, omitidos: 0, cancelados: 0 });
});

test('hiloDe usa originalLine si el hilo quedó desactualizado', () => {
  const h = hiloDe({ id: 'PRRT_1', isResolved: false, isOutdated: true, path: 'a.cs', line: null, originalLine: 9, comments: { nodes: [{ author: null, body: 'x' }] } });
  assert.deepEqual(h, { id: 'PRRT_1', archivo: 'a.cs', linea: 9, autor: null, comentarios: [{ autor: null, texto: 'x' }], resuelto: false, desactualizado: true });
});

test('errorDeGh clasifica las fallas de gh', () => {
  const e = (stderr, codigo = 1) => errorDeGh({ stderr, stdout: '', codigo }, 'probar');
  assert.equal(e('To get started with GitHub CLI, please run:  gh auth login', 4).causa, 'autenticacion');
  assert.equal(e('no pull requests found for branch "feature/1_X"').causa, 'no-existe');
  assert.equal(e('HTTP 403: Resource not accessible by integration').causa, 'permiso');
  assert.equal(e('unknown flag: --json').causa, 'entorno');
  assert.equal(e('none of the git remotes configured for this repository point to a known GitHub host').causa, 'configuracion');
  assert.equal(e('dial tcp: lookup api.github.com: no such host').causa, 'red');
  assert.equal(e('algo raro').causa, 'servicio');
  // Un token en la salida de gh nunca llega al mensaje.
  assert.doesNotMatch(e('falló con ' + ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_')).message, /ghp_abc/);
});

test('ramas: base según el tipo, protegidas e id de la HU', () => {
  const ctx = { prBase: 'develop', feature: { prefijo: 'feature/', base: 'develop' }, dummy: { prefijo: 'dummy/', base: 'main' } };
  assert.equal(baseSegunRama(ctx, 'feature/1_X'), 'develop');
  assert.equal(baseSegunRama(ctx, 'dummy/1_X'), 'main');
  for (const r of ['main', 'master', 'develop', 'release/1.2', 'Release']) assert.ok(esRamaProtegida(ctx, r), r);
  assert.ok(!esRamaProtegida(ctx, 'feature/1_X'));
  assert.equal(huDeRama(ctx, 'feature/1234_Algo'), '1234');
  assert.equal(huDeRama(ctx, 'dummy/77_Fix'), '77');
  assert.equal(huDeRama(ctx, 'mi-rama'), null);
});

// ───────────────────────────── crear ─────────────────────────────

test('crear --dry-run muestra el PR, agrega AB# y no llama a gh', () => {
  const gh = ghFalso({});
  const cwd = repo(RAMA);
  const r = correr(['crear', '--hu', '1234', '--titulo', 'feat(clientes): [1234] - Agregar el alta de clientes', '--archivo', archivo('pr.md', CUERPO), '--dry-run'], { cwd, env: entorno(gh) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.dryRun, true);
  assert.equal(r.json.rama, RAMA);
  assert.equal(r.json.base, 'develop');
  assert.match(r.json.cuerpo, /\n\nAB#1234\n$/);
  assert.equal(r.json.borrador, false);
  assert.deepEqual(r.json.avisos, []);
  assert.deepEqual(gh.llamadas(), []);
});

test('crear manda el título intacto aunque tenga metacaracteres de cmd y el cuerpo por archivo', () => {
  const titulo = 'feat(clientes): [1234] - Alta & "validación" 100% ^ok | <v2> !listo';
  const gh = ghFalso({ 'pr list': { stdout: '[]' }, 'pr create': { stdout: 'https://github.com/org-prueba/api-clientes/pull/43\n' } });
  const cwd = repo(RAMA);
  const r = correr(['crear', '--hu', '1234', '--titulo', titulo, '--archivo', archivo('pr.md', CUERPO), '--draft'], { cwd, env: entorno(gh) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, { numero: 43, url: 'https://github.com/org-prueba/api-clientes/pull/43', rama: RAMA, base: 'develop', borrador: true, creado: true });
  const [lista, crear] = gh.llamadas();
  assert.deepEqual(lista.args, ['pr', 'list', `--head=${RAMA}`, '--state=open', '--json=number,url,baseRefName,isDraft', '--limit=10']);
  assert.equal(crear.args[0], 'pr');
  assert.equal(crear.args[1], 'create');
  assert.ok(crear.args.includes(`--title=${titulo}`), JSON.stringify(crear.args));
  assert.ok(crear.args.includes('--base=develop'));
  assert.ok(crear.args.includes(`--head=${RAMA}`));
  assert.ok(crear.args.includes('--draft'));
  assert.equal(crear.cuerpo, `${CUERPO.trimEnd()}\n\nAB#1234\n`);
  assert.equal(crear.cwd.toLowerCase(), cwd.toLowerCase());
  // El archivo temporal del cuerpo se borra al terminar.
  const body = crear.args.find((a) => a.startsWith('--body-file=')).slice('--body-file='.length);
  assert.ok(!existsSync(body));
});

test('crear no repite AB# si el cuerpo ya lo trae', () => {
  const gh = ghFalso({ 'pr list': { stdout: '[]' }, 'pr create': { stdout: 'https://github.com/org-prueba/api-clientes/pull/44\n' } });
  const r = correr(['crear', '--hu', '1234', '--titulo', 'Alta de clientes', '--archivo', archivo('pr.md', `AB#1234\n\n${CUERPO}`)], { cwd: repo(RAMA), env: entorno(gh) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const crear = gh.llamadas().find((l) => l.args[1] === 'create');
  assert.equal(crear.cuerpo.match(/AB#1234/g).length, 1);
});

test('crear se niega con un texto no publicable (exit 3) y no llama a gh', () => {
  const gh = ghFalso({});
  const cuerpo = `${CUERPO}\nDetalle en C:\\Users\\dev\\repos\\api\\docs\\local\\sprint-26_4_3\\HU-1234\\01-analisis.md\nComo modelo de lenguaje, sugiero esto.\n`;
  const r = correr(['crear', '--hu', '1234', '--titulo', 'Alta de clientes', '--archivo', archivo('pr.md', cuerpo)], { cwd: repo(RAMA), env: entorno(gh) });
  assert.equal(r.code, 3, r.stdout + r.stderr);
  assert.equal(r.json.causa, 'publicable');
  const reglas = new Set(r.json.problemas.map((p) => p.regla));
  assert.ok(reglas.has('ruta-local'), JSON.stringify(r.json.problemas));
  assert.ok(reglas.has('contexto-ia'), JSON.stringify(r.json.problemas));
  assert.ok(r.json.problemas.every((p) => p.campo === 'cuerpo'));
  assert.deepEqual(gh.llamadas(), []);
});

test('crear valida también el título', () => {
  const gh = ghFalso({});
  const r = correr(['crear', '--hu', '1234', '--titulo', 'Alta según mi contexto', '--archivo', archivo('pr.md', CUERPO), '--dry-run'], { cwd: repo(RAMA), env: entorno(gh) });
  assert.equal(r.code, 3);
  assert.equal(r.json.problemas[0].campo, 'titulo');
});

test('crear se niega en una rama protegida o de otra HU', () => {
  const gh = ghFalso({});
  for (const rama of ['develop', 'main', 'release/26.4']) {
    const r = correr(['crear', '--hu', '1234', '--titulo', 'Alta', '--archivo', archivo('pr.md', CUERPO), '--dry-run'], { cwd: repo(rama), env: entorno(gh) });
    assert.equal(r.code, 1, `${rama}: ${r.stdout}`);
    assert.match(r.json.error, /rama protegida/);
  }
  const r = correr(['crear', '--hu', '1234', '--titulo', 'Alta', '--archivo', archivo('pr.md', CUERPO), '--dry-run'], { cwd: repo('feature/999_Otra_Hu'), env: entorno(gh) });
  assert.equal(r.code, 1);
  assert.match(r.json.error, /HU 999/);
  assert.deepEqual(gh.llamadas(), []);
});

test('crear usa main como base en una rama dummy y --base manda', () => {
  const gh = ghFalso({});
  const cwd = repo('dummy/1234_Regularizar_Clientes');
  let r = correr(['crear', '--hu', '1234', '--titulo', 'Regularizar', '--archivo', archivo('pr.md', CUERPO), '--dry-run'], { cwd, env: entorno(gh) });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.base, 'main');
  r = correr(['crear', '--hu', '1234', '--titulo', 'Regularizar', '--archivo', archivo('pr.md', CUERPO), '--base', 'release/26.4', '--dry-run'], { cwd, env: entorno(gh) });
  assert.equal(r.json.base, 'release/26.4');
  r = correr(['crear', '--hu', '1234', '--titulo', 'Regularizar', '--archivo', archivo('pr.md', CUERPO), '--base', '--rara', '--dry-run'], { cwd, env: entorno(gh) });
  assert.equal(r.code, 1);
});

test('crear exige la rama empujada y sin commits pendientes', () => {
  const gh = ghFalso({});
  let r = correr(['crear', '--hu', '1234', '--titulo', 'Alta', '--archivo', archivo('pr.md', CUERPO)], { cwd: repo(RAMA, { empujada: false }), env: entorno(gh) });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /git push -u origin feature\/1234_Agregar_Alta_Clientes/);
  r = correr(['crear', '--hu', '1234', '--titulo', 'Alta', '--archivo', archivo('pr.md', CUERPO)], { cwd: repo(RAMA, { commitsSinEmpujar: 2 }), env: entorno(gh) });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /2 commit\(s\) sin empujar/);
  // En --dry-run es solo un aviso.
  r = correr(['crear', '--hu', '1234', '--titulo', 'Alta', '--archivo', archivo('pr.md', CUERPO), '--dry-run'], { cwd: repo(RAMA, { empujada: false }), env: entorno(gh) });
  assert.equal(r.code, 0);
  assert.match(r.json.avisos.join(' '), /no está en el remoto/);
  assert.deepEqual(gh.llamadas(), []);
});

test('crear devuelve el PR abierto de la rama en vez de crear otro', () => {
  const gh = ghFalso({ 'pr list': { archivo: 'pr-list-existente.json' } });
  const r = correr(['crear', '--hu', '1234', '--titulo', 'Alta', '--archivo', archivo('pr.md', CUERPO)], { cwd: repo(RAMA), env: entorno(gh) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.numero, 41);
  assert.equal(r.json.creado, false);
  assert.match(r.json.aviso, /ya tiene el PR #41/);
  const llamadas = gh.llamadas();
  assert.deepEqual(llamadas.map((l) => l.args.slice(0, 2)), [['pr', 'list']]);
  // La consulta pide isDraft: el borrador sale del PR real.
  assert.ok(llamadas[0].args.includes('--json=number,url,baseRefName,isDraft'), JSON.stringify(llamadas[0].args));
});

test('crear con un PR abierto devuelve su borrador real, no el --draft pedido', () => {
  // El PR #41 es borrador aunque no se pidió --draft.
  let gh = ghFalso({ 'pr list': { archivo: 'pr-list-existente.json' } });
  let r = correr(['crear', '--hu', '1234', '--titulo', 'Alta', '--archivo', archivo('pr.md', CUERPO)], { cwd: repo(RAMA), env: entorno(gh) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const { aviso, ...resto } = r.json;
  assert.deepEqual(resto, { numero: 41, url: 'https://github.com/org-prueba/api-clientes/pull/41', rama: RAMA, base: 'develop', borrador: true, creado: false });
  assert.match(aviso, /Es un borrador/);

  // El PR #45 no es borrador aunque se pidió --draft; la base también es la del PR que existe.
  gh = ghFalso({ 'pr list': { archivo: 'pr-list-existente-listo.json' } });
  r = correr(['crear', '--hu', '1234', '--titulo', 'Alta', '--archivo', archivo('pr.md', CUERPO), '--draft'], { cwd: repo(RAMA), env: entorno(gh) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.numero, 45);
  assert.equal(r.json.creado, false);
  assert.equal(r.json.borrador, false);
  assert.equal(r.json.base, 'release/26.4');
  assert.match(r.json.aviso, /Su base es release\/26\.4, no develop/);
  assert.match(r.json.aviso, /Se pidió --draft, pero el PR no es borrador/);
  assert.ok(!gh.llamadas().some((l) => l.args[1] === 'create'));

  // Si coincide con lo pedido, el aviso no habla del borrador.
  gh = ghFalso({ 'pr list': { archivo: 'pr-list-existente.json' } });
  r = correr(['crear', '--hu', '1234', '--titulo', 'Alta', '--archivo', archivo('pr.md', CUERPO), '--draft'], { cwd: repo(RAMA), env: entorno(gh) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.borrador, true);
  assert.doesNotMatch(r.json.aviso, /borrador/);
});

test('gh sin sesión da exit 2 con causa autenticacion', () => {
  const gh = ghFalso({ 'pr list': { stderr: 'To get started with GitHub CLI, please run:  gh auth login\n', codigo: 4 } });
  const r = correr(['crear', '--hu', '1234', '--titulo', 'Alta', '--archivo', archivo('pr.md', CUERPO)], { cwd: repo(RAMA), env: entorno(gh) });
  assert.equal(r.code, 2);
  assert.equal(r.json.causa, 'autenticacion');
  assert.match(r.json.error, /gh auth login/);
});

test('sin gh en el PATH da exit 2 y dice cómo instalarlo', () => {
  const r = correr(['estado', '--pr', '42'], { cwd: carpeta('pr-sin-gh-'), env: entorno(null, { conGit: false }) });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.equal(r.json.causa, 'entorno');
  assert.match(r.json.error, /gh/);
  assert.match(r.json.error, /cli\.github\.com|winget/);
});

// ───────────────────────────── estado e hilos ─────────────────────────────

test('estado junta el PR, los checks y los hilos sin resolver', () => {
  const gh = ghFalso(ESCENARIO_PR);
  const r = correr(['estado', '--pr', '42'], { cwd: carpeta('pr-estado-'), env: entorno(gh, { conGit: false }) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, {
    numero: 42,
    url: 'https://github.com/org-prueba/api-clientes/pull/42',
    titulo: 'feat(clientes): [1234] - Agregar el alta de clientes',
    estado: 'abierto',
    borrador: false,
    rama: 'feature/1234_Agregar_Alta_Clientes',
    base: 'develop',
    revision: 'cambios-pedidos',
    checks: [
      { nombre: 'Build y tests', estado: 'pasa', url: 'https://dev.azure.com/org-prueba/Proyecto/_build/results?buildId=101' },
      { nombre: 'SonarQube Code Analysis', estado: 'falla', url: 'https://sonar.example.com/dashboard?id=api-clientes&pullRequest=42' },
      { nombre: 'Veracode', estado: 'pendiente', url: null },
      { nombre: 'lint', estado: 'omitido', url: 'https://github.com/org-prueba/api-clientes/actions/runs/7', flujo: 'CI' },
    ],
    resumenChecks: { total: 4, pasan: 1, fallan: 1, pendientes: 1, omitidos: 1, cancelados: 0 },
    hilosSinResolver: 2,
  });
  const llamadas = gh.llamadas();
  assert.deepEqual(llamadas[0].args, ['pr', 'view', '42', '--json=number,url,state,isDraft,title,headRefName,baseRefName,reviewDecision']);
  const hilos = llamadas.filter((l) => l.graphql);
  assert.equal(hilos.length, 2);
  assert.deepEqual(hilos[0].graphql.variables, { owner: 'org-prueba', repo: 'api-clientes', numero: 42, cursor: null });
  assert.equal(hilos[1].graphql.variables.cursor, 'Y3Vyc29yOjI=');
  assert.ok(hilos[0].args.includes('--hostname=github.com'));
});

test('estado sin checks reportados devuelve una lista vacía', () => {
  const gh = ghFalso({ ...ESCENARIO_PR, 'pr checks': { stderr: "no checks reported on the 'feature/1234_Agregar_Alta_Clientes' branch\n", codigo: 1 } });
  const r = correr(['estado'], { cwd: carpeta('pr-estado-'), env: entorno(gh, { conGit: false }) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.checks, []);
  assert.equal(gh.llamadas()[0].args.length, 3); // pr view --json=… (el PR de la rama actual)
});

test('estado de una rama sin PR da exit 1', () => {
  const gh = ghFalso({ 'pr view': { stderr: 'no pull requests found for branch "feature/1234_Agregar_Alta_Clientes"\n', codigo: 1 } });
  const r = correr(['estado'], { cwd: carpeta('pr-estado-'), env: entorno(gh, { conGit: false }) });
  assert.equal(r.code, 1);
  assert.equal(r.json.causa, 'no-existe');
});

test('hilos devuelve todas las páginas y --sin-resolver filtra', () => {
  const gh = ghFalso(ESCENARIO_PR);
  let r = correr(['hilos', '--pr', '42'], { cwd: carpeta('pr-hilos-'), env: entorno(gh, { conGit: false }) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(Array.isArray(r.json));
  assert.deepEqual(r.json.map((h) => [h.id, h.resuelto]), [['PRRT_kwDOAbc001', false], ['PRRT_kwDOAbc002', true], ['PRRT_kwDOAbc003', false]]);
  assert.deepEqual(r.json[0], {
    id: 'PRRT_kwDOAbc001',
    archivo: 'src/Clientes/Api/ClientesController.cs',
    linea: 27,
    autor: 'revisora',
    comentarios: [{ autor: 'revisora', texto: '¿Por qué no se valida el documento antes de guardar?' }, { autor: 'dev-prueba', texto: 'Lo agrego.' }],
    resuelto: false,
    desactualizado: false,
  });
  assert.equal(r.json[2].linea, 40);
  r = correr(['hilos', '--pr', '42', '--sin-resolver'], { cwd: carpeta('pr-hilos-'), env: entorno(gh, { conGit: false }) });
  assert.deepEqual(r.json.map((h) => h.id), ['PRRT_kwDOAbc001', 'PRRT_kwDOAbc003']);
});

test('--pr no numérico es un error de uso', () => {
  const r = correr(['hilos', '--pr', '42;rm'], { cwd: carpeta('pr-uso-'), env: entorno(ghFalso({}), { conGit: false }) });
  assert.equal(r.code, 1);
  assert.equal(r.json.causa, 'uso');
});

// ───────────────────────────── responder ─────────────────────────────

const RESPUESTA = 'Listo: ahora el documento se valida antes de guardar.\nAgregué el test "documento repetido" & el caso 100% vacío.';

test('responder --dry-run valida el texto y no llama a gh', () => {
  const gh = ghFalso({});
  const r = correr(['responder', '--hilo', 'PRRT_kwDOAbc001', '--archivo', archivo('r.md', RESPUESTA), '--resolver', '--dry-run'], { cwd: carpeta('pr-resp-'), env: entorno(gh, { conGit: false }) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, { dryRun: true, accion: 'responder hilo', hilo: 'PRRT_kwDOAbc001', respuesta: RESPUESTA, resolver: true, operaciones: ['addPullRequestReviewThreadReply', 'resolveReviewThread'] });
  assert.deepEqual(gh.llamadas(), []);
});

test('responder comprueba el hilo, responde por archivo y lo resuelve', () => {
  const gh = ghFalso({ 'pr view': { archivo: 'pr-view.json' }, 'graphql:hilo': { archivo: 'hilo-nodo.json' }, 'graphql:responder': { archivo: 'responder.json' }, 'graphql:resolver': { archivo: 'resolver.json' } });
  const r = correr(['responder', '--hilo', 'PRRT_kwDOAbc001', '--archivo', archivo('r.md', RESPUESTA), '--resolver', '--pr', '42'], { cwd: carpeta('pr-resp-'), env: entorno(gh, { conGit: false }) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, { hilo: 'PRRT_kwDOAbc001', pr: 42, comentarioId: 'PRRC_kwDOxyz789', url: 'https://github.com/org-prueba/api-clientes/pull/42#discussion_r1001', resuelto: true });
  const ops = gh.llamadas().filter((l) => l.graphql);
  assert.equal(ops.length, 3);
  assert.match(ops[1].graphql.query, /addPullRequestReviewThreadReply/);
  assert.deepEqual(ops[1].graphql.variables, { hilo: 'PRRT_kwDOAbc001', cuerpo: RESPUESTA });
  assert.match(ops[2].graphql.query, /resolveReviewThread/);
  // El texto nunca viaja como argumento.
  assert.ok(gh.llamadas().every((l) => !l.args.join(' ').includes('documento repetido')));
});

test('responder se niega si el hilo es de otro PR', () => {
  const gh = ghFalso({ 'pr view': { archivo: 'pr-view.json' }, 'graphql:hilo': { archivo: 'hilo-otro-pr.json' } });
  const r = correr(['responder', '--hilo', 'PRRT_kwDOAbc001', '--archivo', archivo('r.md', RESPUESTA)], { cwd: carpeta('pr-resp-'), env: entorno(gh, { conGit: false }) });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.json.error, /PR #7, no del #42/);
  assert.ok(!gh.llamadas().some((l) => /addPullRequestReviewThreadReply/.test(l.graphql?.query ?? '')));
});

test('responder con texto no publicable da exit 3', () => {
  const gh = ghFalso({});
  const r = correr(['responder', '--hilo', 'PRRT_kwDOAbc001', '--archivo', archivo('r.md', 'Ver el detalle en 02-todo.md y {{pendiente}}.')], { cwd: carpeta('pr-resp-'), env: entorno(gh, { conGit: false }) });
  assert.equal(r.code, 3);
  assert.deepEqual(new Set(r.json.problemas.map((p) => p.regla)), new Set(['documento-de-trabajo', 'marcador-sin-llenar']));
  assert.deepEqual(gh.llamadas(), []);
});

test('un comando desconocido o sin argumentos es un error de uso', () => {
  for (const args of [[], ['borrar'], ['crear', '--hu', 'abc', '--titulo', 'x', '--archivo', 'x.md'], ['responder', '--hilo', 'x y', '--archivo', 'x.md']]) {
    const r = correr(args, { cwd: carpeta('pr-uso-'), env: entorno(null, { conGit: false }) });
    assert.equal(r.code, 1, JSON.stringify(args));
    assert.equal(r.json.causa, 'uso');
  }
});

// ───────────────────────────── opciones ─────────────────────────────

test('opciones: --dry-run=<algo>, una errata, una opción de otro comando o un argumento suelto dan exit 1 y no llaman a gh', () => {
  const gh = ghFalso({ 'pr list': { stdout: '[]' }, 'pr create': { stdout: 'https://github.com/org-prueba/api-clientes/pull/43\n' } });
  const cwd = repo(RAMA);
  const crear = ['crear', '--hu', '1234', '--titulo', 'Alta', '--archivo', archivo('pr.md', CUERPO)];
  const responder = ['responder', '--hilo', 'PRRT_kwDOAbc001', '--archivo', archivo('r.md', RESPUESTA), '--pr', '42'];
  const casos = [
    // Antes, todas estas creaban el PR o publicaban la respuesta: la opción mal escrita se ignoraba.
    [...crear, '--dryrun'], [...crear, '--dry_run'], [...crear, '--dry-run=true'], [...crear, '--dry-run=false'], [...crear, '--draft=true'],
    [...crear, 'dry-run'], [...crear, '-n'], [...crear, '--'], [...crear, '--hilo', 'PRRT_x'], [...crear, '--root='], [...crear, '--config'],
    [...crear, '--hu', '1234'],
    [...responder, '--resolver=true'], [...responder, '--resolve'], [...responder, '--dryrun'],
    ['estado', '42'], ['hilos', '--pr', '42', '--sin_resolver'], ['hilos', '--draft'],
  ];
  for (const args of casos) {
    const r = correr(args, { cwd, env: entorno(gh) });
    assert.equal(r.code, 1, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.equal(r.json.causa, 'uso', `${args.join(' ')}: ${r.stdout}`);
  }
  assert.deepEqual(gh.llamadas(), [], 'ninguna llamó a gh');

  let r = correr([...crear, '--dryrun'], { cwd, env: entorno(gh) });
  assert.match(r.json.error, /Opción desconocida para crear: --dryrun\. ¿Quisiste decir --dry-run\?/);
  r = correr([...crear, '--dry-run=true'], { cwd, env: entorno(gh) });
  assert.match(r.json.error, /--dry-run no lleva valor/);
  r = correr(['estado', '42'], { cwd, env: entorno(gh) });
  assert.match(r.json.error, /Argumento de más: 42/);
});

test('opciones: --clave=valor vale igual que --clave valor', () => {
  const gh = ghFalso({});
  const r = correr(['crear', '--hu=1234', '--titulo=Alta de clientes', `--archivo=${archivo('pr.md', CUERPO)}`, '--base=release/26.4', '--dry-run'], { cwd: repo(RAMA), env: entorno(gh) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.dryRun, true);
  assert.equal(r.json.titulo, 'Alta de clientes');
  assert.equal(r.json.base, 'release/26.4');
  assert.deepEqual(gh.llamadas(), []);
});

// ───────────────────────────── responder --resolver que falla ─────────────────────────────

const HILO_CON_MI_RESPUESTA = {
  data: {
    node: {
      __typename: 'PullRequestReviewThread', id: 'PRRT_kwDOAbc001', isResolved: false, pullRequest: { number: 42 },
      comments: { nodes: [{ id: 'PRRC_kwDOxyz789', url: 'https://github.com/org-prueba/api-clientes/pull/42#discussion_r1001', body: `${RESPUESTA.replace(/\n/g, '\r\n')}\n`, viewerDidAuthor: true }] },
    },
  },
};
const RESOLVER_SIN_PERMISO = { stdout: JSON.stringify({ data: { resolveReviewThread: null }, errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] }) };

test('responder --resolver: si la resolución falla, dice que la respuesta ya se publicó, con su id y su url', () => {
  const gh = ghFalso({ 'pr view': { archivo: 'pr-view.json' }, 'graphql:hilo': { archivo: 'hilo-nodo.json' }, 'graphql:responder': { archivo: 'responder.json' }, 'graphql:resolver': RESOLVER_SIN_PERMISO });
  const r = correr(['responder', '--hilo', 'PRRT_kwDOAbc001', '--archivo', archivo('r.md', RESPUESTA), '--resolver', '--pr', '42'], { cwd: carpeta('pr-resp-'), env: entorno(gh, { conGit: false }) });
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.equal(r.json.causa, 'permiso');
  assert.match(r.json.error, /GitHub negó el permiso para resolver el hilo PRRT_kwDOAbc001/);
  assert.match(r.json.error, /la respuesta ya se publicó; no la repitas/);
  assert.equal(r.json.respondido, true);
  assert.equal(r.json.resuelto, false);
  assert.equal(r.json.comentarioId, 'PRRC_kwDOxyz789');
  assert.equal(r.json.url, 'https://github.com/org-prueba/api-clientes/pull/42#discussion_r1001');
  assert.equal(gh.llamadas().filter((l) => /addPullRequestReviewThreadReply/.test(l.graphql?.query ?? '')).length, 1);
});

test('responder: si la última respuesta del hilo ya es la tuya con el mismo texto, no publica otra (reintento)', () => {
  const gh = ghFalso({ 'pr view': { archivo: 'pr-view.json' }, 'graphql:hilo': { stdout: JSON.stringify(HILO_CON_MI_RESPUESTA) }, 'graphql:responder': { archivo: 'responder.json' }, 'graphql:resolver': { archivo: 'resolver.json' } });
  const r = correr(['responder', '--hilo', 'PRRT_kwDOAbc001', '--archivo', archivo('r.md', RESPUESTA), '--resolver', '--pr', '42'], { cwd: carpeta('pr-resp-'), env: entorno(gh, { conGit: false }) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, { hilo: 'PRRT_kwDOAbc001', pr: 42, comentarioId: 'PRRC_kwDOxyz789', url: 'https://github.com/org-prueba/api-clientes/pull/42#discussion_r1001', resuelto: true, yaRespondido: true });
  const ops = gh.llamadas().filter((l) => l.graphql).map((l) => l.graphql.query);
  assert.ok(!ops.some((q) => /addPullRequestReviewThreadReply/.test(q)), 'no publicó otra respuesta');
  assert.ok(ops.some((q) => /resolveReviewThread/.test(q)), 'sí resolvió el hilo');
  assert.match(ops.find((q) => /node\(id/.test(q)), /comments\(last: 1\)[\s\S]*viewerDidAuthor/);

  // Si la última es de otra persona (o el texto es otro), responde como siempre.
  const deOtro = structuredClone(HILO_CON_MI_RESPUESTA);
  deOtro.data.node.comments.nodes[0].viewerDidAuthor = false;
  const gh2 = ghFalso({ 'pr view': { archivo: 'pr-view.json' }, 'graphql:hilo': { stdout: JSON.stringify(deOtro) }, 'graphql:responder': { archivo: 'responder.json' } });
  const r2 = correr(['responder', '--hilo', 'PRRT_kwDOAbc001', '--archivo', archivo('r.md', RESPUESTA), '--pr', '42'], { cwd: carpeta('pr-resp-'), env: entorno(gh2, { conGit: false }) });
  assert.equal(r2.code, 0, r2.stdout + r2.stderr);
  assert.equal(r2.json.yaRespondido, undefined);
  assert.equal(gh2.llamadas().filter((l) => /addPullRequestReviewThreadReply/.test(l.graphql?.query ?? '')).length, 1);
});

// ───────────────────────────── comentarios <!-- --> ─────────────────────────────

test('crear quita los comentarios <!-- --> de la plantilla antes de validar y de publicar', () => {
  const nota = '<!-- Nota de la plantilla: no cites 02-todo.md ni menciones a la herramienta que lo redactó. -->';
  const md = `${nota}\n${CUERPO}\n<!--\nOtra nota\nde dos líneas\n-->\n`;
  const seco = correr(['crear', '--hu', '1234', '--titulo', 'Alta', '--archivo', archivo('pr.md', md), '--dry-run'], { cwd: repo(RAMA), env: entorno(ghFalso({})) });
  assert.equal(seco.code, 0, seco.stdout + seco.stderr);
  assert.doesNotMatch(seco.json.cuerpo, /<!--|-->|Nota de la plantilla|Otra nota/);

  const gh = ghFalso({ 'pr list': { stdout: '[]' }, 'pr create': { stdout: 'https://github.com/org-prueba/api-clientes/pull/43\n' } });
  const r = correr(['crear', '--hu', '1234', '--titulo', 'Alta', '--archivo', archivo('pr.md', md)], { cwd: repo(RAMA), env: entorno(gh) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const enviado = gh.llamadas().find((l) => l.args[1] === 'create').cuerpo;
  assert.doesNotMatch(enviado, /<!--|-->|Nota de la plantilla|02-todo|Otra nota/);
  assert.ok(enviado.includes(CUERPO.trim()), enviado);
  assert.match(enviado, /\n\nAB#1234\n$/);
});

test('responder quita los comentarios <!-- -->; si no queda texto, es un error de uso', () => {
  const gh = ghFalso({ 'pr view': { archivo: 'pr-view.json' }, 'graphql:hilo': { archivo: 'hilo-nodo.json' }, 'graphql:responder': { archivo: 'responder.json' } });
  const r = correr(['responder', '--hilo', 'PRRT_kwDOAbc001', '--archivo', archivo('r.md', `<!-- Nota: ver 02-todo.md -->\n${RESPUESTA}\n`), '--pr', '42'], { cwd: carpeta('pr-resp-'), env: entorno(gh, { conGit: false }) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const op = gh.llamadas().find((l) => /addPullRequestReviewThreadReply/.test(l.graphql?.query ?? ''));
  assert.equal(op.graphql.variables.cuerpo, RESPUESTA);

  const vacia = correr(['responder', '--hilo', 'PRRT_kwDOAbc001', '--archivo', archivo('r.md', '<!-- solo una nota -->\n\n'), '--dry-run'], { cwd: carpeta('pr-resp-'), env: entorno(ghFalso({}), { conGit: false }) });
  assert.equal(vacia.code, 1, vacia.stdout);
  assert.equal(vacia.json.causa, 'uso');
  assert.match(vacia.json.error, /comentarios <!-- -->/);
});
