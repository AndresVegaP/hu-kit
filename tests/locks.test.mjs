import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { congelar, verificar, lineaLock, leerLock, coincide } from '../plugins/hu/scripts/locks.mjs';
import { decidirTestLock } from '../plugins/hu/scripts/hooks/tests-congelados.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const LOCKS = resolve(HERE, '../plugins/hu/scripts/locks.mjs');
const GATE = resolve(HERE, '../plugins/hu/scripts/gate.mjs');
const OK = 'node -e "process.exit(0)"';
const HAS_GIT = spawnSync('git', ['--version']).status === 0;
const sha = (s) => createHash('sha256').update(s).digest('hex');

function escribir(raiz, archivos) {
  for (const [ruta, contenido] of Object.entries(archivos)) {
    mkdirSync(dirname(join(raiz, ruta)), { recursive: true });
    writeFileSync(join(raiz, ruta), typeof contenido === 'string' ? contenido : JSON.stringify(contenido));
  }
}

const perfil = {
  version: 1, confirmed: true, workspaceRoot: '.', gitRoot: null,
  docs: { root: 'docs/local', sprintDir: { template: 'sprint-{n1}_{n2}_{n3}', regex: '^sprint-(\\d+)_(\\d+)_(\\d+)$', examples: [] }, huDir: { template: 'HU-{id}', regex: '^HU-(\\d+)(?:[-_ ].*)?$', examples: [] }, aiSubdir: '_ai' },
  projects: [{ name: 'app', root: 'app', kind: 'api', stack: 'node', entry: 'app/package.json', zones: [], openapiSpecs: [], commands: { build: OK, test: OK, format: null, lint: null, e2e: null } }],
  notes: [],
};

function workspace() {
  const ws = mkdtempSync(join(tmpdir(), 'locks-'));
  escribir(ws, {
    '.ai/repo-profile.json': perfil,
    'app/package.json': '{}',
    'app/tests/a.test.mjs': 'test a\n',
    'app/tests/b.test.mjs': 'test b\n',
    'app/tests/sub/c.test.mjs': 'test c\n',
    'app/tests/node_modules/dep/index.js': 'no se congela',
    'app/tests/bin/x.dll': 'no se congela',
    'app/src/app.mjs': 'app\n',
  });
  return ws;
}

function cli(cwd, ...args) {
  const r = spawnSync(process.execPath, [LOCKS, ...args], { cwd, encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* sin JSON */ }
  return { code: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

const lock = (ws, hu = 7) => readFileSync(join(ws, '.ai', 'locks', `hu-${hu}.sha256`), 'utf8');

test('locks: congelar escribe .ai/locks/hu-<id>.sha256 en formato de sha256sum, ordenado y relativo a la raíz', () => {
  const ws = workspace();
  const r = cli(join(ws, 'app'), 'congelar', 'tests/b.test.mjs', 'tests/a.test.mjs', '--hu', '7');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, {
    lock: '.ai/locks/hu-7.sha256', hu: '7', total: 2, escrito: true, sinCambios: [],
    agregados: [{ ruta: 'app/tests/b.test.mjs', sha256: sha('test b\n') }, { ruta: 'app/tests/a.test.mjs', sha256: sha('test a\n') }],
  });
  assert.equal(lock(ws), `${sha('test a\n')}  app/tests/a.test.mjs\n${sha('test b\n')}  app/tests/b.test.mjs\n`);
  assert.equal(r.stdout.trim().split('\n').length, 1, 'un único JSON');

  // Agrega a lo que ya tiene; lo que ya estaba igual no cambia.
  const r2 = cli(ws, 'congelar', 'app/tests/a.test.mjs', 'app/tests/sub', '--hu=7');
  assert.equal(r2.code, 0, r2.stdout);
  assert.deepEqual(r2.json.agregados, [{ ruta: 'app/tests/sub/c.test.mjs', sha256: sha('test c\n') }]);
  assert.deepEqual(r2.json.sinCambios, ['app/tests/a.test.mjs']);
  assert.equal(r2.json.total, 3);
  assert.equal(lock(ws).split('\n').filter(Boolean).length, 3);

  // Nada nuevo: no se reescribe.
  const r3 = cli(ws, 'congelar', 'app/tests/a.test.mjs', '--hu', '7');
  assert.equal(r3.code, 0);
  assert.equal(r3.json.escrito, false);
  assert.deepEqual(r3.json.agregados, []);
});

test('locks: una carpeta congela sus archivos, sin node_modules, bin ni obj', () => {
  const ws = workspace();
  const r = cli(ws, 'congelar', 'app/tests', '--hu', '8');
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json.agregados.map((a) => a.ruta).sort(), ['app/tests/a.test.mjs', 'app/tests/b.test.mjs', 'app/tests/sub/c.test.mjs']);
  assert.doesNotMatch(lock(ws, 8), /node_modules|bin\//);
});

test('locks: el lock que escribe congelar lo acepta el paso locks del gate', () => {
  const ws = workspace();
  assert.equal(cli(ws, 'congelar', 'app/tests', '--hu', '7').code, 0);
  const gate = () => JSON.parse(spawnSync(process.execPath, [GATE, '--mode', 'fast', '--only', 'locks', '--root', ws, '--out', join(ws, 'gate.json')], { cwd: ws, encoding: 'utf8' }).stdout);
  let reporte = gate();
  const paso = () => reporte.steps.find((s) => s.id === 'locks');
  assert.equal(paso().status, 'pass', JSON.stringify(reporte));
  writeFileSync(join(ws, 'app/tests/a.test.mjs'), 'test a cambiado\n');
  reporte = gate();
  assert.equal(paso().status, 'fail');
  assert.match(paso().tail.join('\n'), /app\/tests\/a\.test\.mjs: el hash no coincide \(bloqueado en hu-7\.sha256\)/);
});

test('locks: un archivo ya congelado con otro contenido no se recongela', () => {
  const ws = workspace();
  assert.equal(cli(ws, 'congelar', 'app/tests/a.test.mjs', '--hu', '7').code, 0);
  const antes = lock(ws);
  writeFileSync(join(ws, 'app/tests/a.test.mjs'), 'el agente cambió el test\n');
  for (const hu of ['7', '9']) {
    const r = cli(ws, 'congelar', 'app/tests/a.test.mjs', 'app/tests/b.test.mjs', '--hu', hu);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.json.error, /ya está congelado con otro contenido: el agente no los recongela/);
    assert.deepEqual(r.json.conflictos, [{ ruta: 'app/tests/a.test.mjs', lock: '.ai/locks/hu-7.sha256' }]);
  }
  assert.equal(lock(ws), antes, 'el lock no cambió');
  assert.ok(!existsSync(join(ws, '.ai/locks/hu-9.sha256')));
});

test('locks: --dry-run no escribe; los locks y el perfil no se congelan; rutas fuera o que no existen fallan', () => {
  const ws = workspace();
  const seco = cli(ws, 'congelar', 'app/tests/a.test.mjs', '--hu', '7', '--dry-run');
  assert.equal(seco.code, 0);
  assert.equal(seco.json.dryRun, true);
  assert.equal(seco.json.escrito, false);
  assert.equal(seco.json.agregados.length, 1);
  assert.ok(!existsSync(join(ws, '.ai', 'locks')));

  assert.equal(cli(ws, 'congelar', 'app/tests/a.test.mjs', '--hu', '7').code, 0);
  for (const ruta of ['.ai/locks/hu-7.sha256', '.ai/repo-profile.json', '.ai']) {
    const r = cli(ws, 'congelar', ruta, '--hu', '7');
    assert.equal(r.code, 1, ruta);
    assert.match(r.json.error, /los locks y el perfil del repo no son tests/, ruta);
  }
  const fuera = mkdtempSync(join(tmpdir(), 'locks-fuera-'));
  writeFileSync(join(fuera, 'x.test.mjs'), 'x');
  let r = cli(ws, 'congelar', join(fuera, 'x.test.mjs'), '--hu', '7');
  assert.equal(r.code, 1);
  assert.match(r.json.error, /está fuera del workspace del kit/);
  r = cli(ws, 'congelar', 'app/tests/no-existe.test.mjs', '--hu', '7');
  assert.equal(r.code, 1);
  assert.match(r.json.error, /^No existe app\/tests\/no-existe\.test\.mjs\./);
});

test('locks: errores de uso y de configuración', () => {
  const ws = workspace();
  const casos = [
    [[], 1, /^Uso: locks\.mjs congelar/],
    [['borrar', 'x'], 1, /^Uso:/],
    [['congelar', '--hu', '7'], 1, /Falta qué congelar/],
    [['congelar', 'app/tests/a.test.mjs', '--hu', 'abc'], 1, /Falta el id de la HU/],
    [['congelar', 'app/tests/a.test.mjs', '--hu'], 1, /--hu necesita un valor/],
    [['congelar', 'app/tests/a.test.mjs', '--hu', '7', '--forzar'], 1, /Opción desconocida: --forzar/],
    [['verificar', 'app/tests/a.test.mjs'], 1, /verificar no recibe archivos/],
    [['verificar', '--hu', '7'], 1, /No existe \.ai\/locks\/hu-7\.sha256/],
    [['verificar', '--root', join(ws, 'no-existe')], 2, /--root no es una carpeta/],
  ];
  for (const [args, codigo, error] of casos) {
    const r = cli(ws, ...args);
    assert.equal(r.code, codigo, args.join(' '));
    assert.match(r.json.error, error, args.join(' '));
  }
  // Sin workspace del kit (ni perfil ni --root).
  const vacio = mkdtempSync(join(tmpdir(), 'locks-vacio-'));
  const r = cli(vacio, 'verificar');
  assert.equal(r.code, 2);
  assert.match(r.json.error, /No encontré el workspace del kit/);
});

test('locks: sin --hu toma el id de la rama de la HU', { skip: !HAS_GIT && 'sin git' }, () => {
  const ws = workspace();
  const git = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=locks', '-c', 'user.email=locks@example.com', ...args], { cwd: ws, encoding: 'utf8' }).status, 0);
  git('init', '-q', '-b', 'feature/42_Login');
  const r = cli(ws, 'congelar', 'app/tests/a.test.mjs');
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.lock, '.ai/locks/hu-42.sha256');
  git('symbolic-ref', 'HEAD', 'refs/heads/topic');
  const sinHu = cli(ws, 'congelar', 'app/tests/b.test.mjs');
  assert.equal(sinHu.code, 1);
  assert.match(sinHu.json.error, /Falta el id de la HU: pasa --hu <id> o trabaja en una rama feature\/<id>_… o dummy\/<id>_…/);
});

test('locks: verificar compara los hashes con la tolerancia del gate a LF y CRLF', () => {
  const ws = workspace();
  assert.equal(cli(ws, 'congelar', 'app/tests', '--hu', '7').code, 0);
  let r = cli(ws, 'verificar');
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json, { ok: true, locks: [{ lock: '.ai/locks/hu-7.sha256', archivos: 3, cambiaron: [], faltan: [], invalidas: [] }], cambiaron: [], faltan: [] });

  // El mismo contenido con CRLF (core.autocrlf) sigue coincidiendo.
  writeFileSync(join(ws, 'app/tests/a.test.mjs'), 'test a\r\n');
  assert.equal(cli(ws, 'verificar', '--hu', '7').code, 0);

  writeFileSync(join(ws, 'app/tests/b.test.mjs'), 'otro\n');
  rmSync(join(ws, 'app/tests/sub/c.test.mjs'));
  r = cli(ws, 'verificar');
  assert.equal(r.code, 1);
  assert.equal(r.json.ok, false);
  assert.deepEqual(r.json.cambiaron, ['app/tests/b.test.mjs']);
  assert.deepEqual(r.json.faltan, ['app/tests/sub/c.test.mjs']);

  // Un lock ilegible (UTF-16 de PowerShell) lo corrige un humano.
  writeFileSync(join(ws, '.ai/locks/hu-9.sha256'), Buffer.from(`﻿${sha('x')}  app/x\n`, 'utf16le'));
  r = cli(ws, 'verificar');
  assert.equal(r.code, 2);
  assert.match(r.json.locks.find((l) => l.lock.endsWith('hu-9.sha256')).invalidas[0], /no es texto UTF-8/);
  const conflicto = cli(ws, 'congelar', 'app/src/app.mjs', '--hu', '7');
  assert.equal(conflicto.code, 2);
  assert.match(conflicto.json.error, /El lock \.ai\/locks\/hu-9\.sha256 tiene problemas/);

  // Sin locks: nada que verificar.
  const vacio = workspace();
  r = cli(vacio, 'verificar');
  assert.equal(r.code, 0);
  assert.equal(r.json.aviso, 'no hay .ai/locks/*.sha256');
});

test('locks: se importa sin correr la CLI y sus funciones cuadran con el formato del gate', () => {
  const ws = workspace();
  const r = congelar({ archivos: ['app/tests/a.test.mjs'], hu: 5, raiz: ws, cwd: ws, dryRun: true });
  assert.equal(r.lock, '.ai/locks/hu-5.sha256');
  assert.equal(verificar({ raiz: ws }).ok, true);
  assert.equal(lineaLock('a'.repeat(64), 'x/y.mjs'), `${'a'.repeat(64)}  x/y.mjs`);
  assert.equal(lineaLock('a'.repeat(64), 'x\\y\nz'), `\\${'a'.repeat(64)}  x\\\\y\\nz`, 'como sha256sum: \\ y salto de línea escapados');
  writeFileSync(join(ws, 'l.sha256'), `${lineaLock(sha('1'), 'a b/c.mjs')}\n${sha('2')} *d.bin\n# comentario\n`);
  assert.deepEqual(leerLock(join(ws, 'l.sha256')), { entradas: [{ hash: sha('1'), ruta: 'a b/c.mjs' }, { hash: sha('2'), ruta: 'd.bin' }], invalidas: [] });
  assert.equal(coincide(Buffer.from('a\r\nb\r\n'), sha('a\nb\n')), true);
  assert.equal(coincide(Buffer.from('a\nb\n'), sha('a\r\nb\r\n')), true);
  assert.equal(coincide(Buffer.from('a\nc\n'), sha('a\nb\n')), false);
});

test('locks + test-lock: lo que congela locks.mjs, el hook no deja editarlo', () => {
  const ws = workspace();
  escribir(ws, { '.git/HEAD': 'ref: refs/heads/feature/7_X\n' });
  assert.equal(cli(ws, 'congelar', 'app/tests/a.test.mjs', '--hu', '7').code, 0);
  const editar = (ruta) => decidirTestLock({ toolName: 'edit', toolArgs: JSON.stringify({ path: ruta, old_str: 'a', new_str: 'b' }) }, ws);
  assert.match(editar('app/tests/a.test.mjs')?.permissionDecisionReason ?? '', /`app\/tests\/a\.test\.mjs` está congelado en \.ai\/locks\/hu-7\.sha256/);
  assert.equal(editar('app/tests/b.test.mjs'), null);
  // El hook no ve lo que hace locks.mjs por dentro: congelar desde la terminal pasa.
  assert.equal(decidirTestLock({ toolName: 'bash', toolArgs: JSON.stringify({ command: `node "${LOCKS}" congelar app/tests/b.test.mjs --hu 7` }) }, ws), null);
});
