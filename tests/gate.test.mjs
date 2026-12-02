import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync, chmodSync, renameSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, delimiter, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  compararContratos, parsearCobertura, parsearLcov, parsearIstanbul, leerReporteCobertura, combinarCobertura, nombresRepetidos, FAST_STEPS, FULL_STEPS,
} from '../plugins/hu/scripts/gate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const GATE = resolve(HERE, '../plugins/hu/scripts/gate.mjs');
const FX = join(HERE, 'fixtures');
const CONTRATO = join(FX, 'contrato');
const COBERTURA = join(CONTRATO, 'cobertura');
const TEMPLATE = resolve(HERE, '../plugins/hu/skills/api-practices/assets/openapi-3.0-template.yaml');
const WIN = process.platform === 'win32';

const OK = 'node -e "process.exit(0)"';
const sha = (s) => createHash('sha256').update(s).digest('hex');

// Imprime un archivo (salida real de dotnet test / vitest) y sale con el código indicado.
const PRINT = "const [f, c] = process.argv.slice(2); if (f) process.stdout.write(require('fs').readFileSync(f, 'utf8')); process.exitCode = Number(c ?? 0);";

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'gate-fx-'));
  write(root, files);
  return root;
}

function write(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
}

function profile(project = {}, extra = {}) {
  return {
    version: 1, confirmed: true, workspaceRoot: '.', gitRoot: null,
    docs: {
      root: 'docs',
      sprintDir: { template: 'sprint-{n1}_{n2}_{n3}', regex: '^sprint-(\\d+)_(\\d+)_(\\d+)$', examples: [] },
      huDir: { template: 'HU-{id}-{slug}', regex: '^HU-(\\d+)(?:[-_ ].*)?$', examples: [] },
      aiSubdir: '_ai',
    },
    projects: [{
      name: 'app', root: 'app', kind: 'api', stack: 'node', entry: 'app/package.json', zones: [], openapiSpecs: [],
      ...project,
      commands: { build: OK, test: OK, format: null, lint: null, e2e: null, ...project.commands },
    }],
    notes: [],
    ...extra,
  };
}

const workspace = (prof, files = {}) => fixture({ '.ai/repo-profile.json': prof, 'app/package.json': '{}', 'app/print.cjs': PRINT, ...files });

// Ejecutable falso en `dir`: un .cmd en Windows, un script sh en Linux; ambos delegan en node + un .cjs.
function fakeTool(dir, name, source) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.cjs`), source);
  if (WIN) {
    writeFileSync(join(dir, `${name}.cmd`), `@"${process.execPath}" "%~dp0${name}.cjs" %*\r\n@exit /b %ERRORLEVEL%\r\n`);
  } else {
    writeFileSync(join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "\${0%/*}/${name}.cjs" "$@"\n`);
    chmodSync(join(dir, name), 0o755);
  }
}

// Carpeta con solo `node` (un shim): un PATH controlado no depende de qué más hay junto al node real
// (en Linux suele ser /usr/bin, con git y dotnet).
const NODE_ONLY = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-node-'));
  if (WIN) writeFileSync(join(dir, 'node.cmd'), `@"${process.execPath}" %*\r\n@exit /b %ERRORLEVEL%\r\n`);
  else { writeFileSync(join(dir, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`); chmodSync(join(dir, 'node'), 0o755); }
  return dir;
})();

// PATH controlado (en Windows, sin duplicar la clave Path/PATH).
function envWithPath(...dirs) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
  env.PATH = dirs.join(delimiter);
  return env;
}

function gate(cwd, args, env) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [GATE, ...args], { cwd, encoding: 'utf8', env: env ?? process.env });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* sin JSON */ }
  return { code: r.status, json, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - started };
}

const step = (json, id, project) => json.steps.find((s) => s.id === id && (!project || s.project === project));
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=gate', '-c', 'user.email=gate@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function gitRepo(ws) {
  git(ws, 'init', '-q', '-b', 'main');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', 'base');
}

// equipo.json fuera del workspace (así no cambia su huella).
function equipoJson(json) {
  const p = join(mkdtempSync(join(tmpdir(), 'gate-equipo-')), 'equipo.json');
  writeFileSync(p, typeof json === 'string' ? json : JSON.stringify(json));
  return p;
}

const HAS_GIT = spawnSync('git', ['--version']).status === 0;
const GIT_DIR = HAS_GIT ? spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim() : null;
const noGit = !HAS_GIT && 'sin git';

test('todo verde desde una subcarpeta: pasos fast en orden, lint incluido y reporte en .ai/gate-report.json', () => {
  const ws = workspace(profile({ commands: { lint: OK, format: OK } }), { 'app/src/x.ts': 'export {};\n' });
  const r = gate(join(ws, 'app', 'src'), ['--mode', 'fast']);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.status, 'pass');
  assert.equal(r.json.partial, undefined);
  assert.deepEqual(r.json.steps.map((s) => s.id), ['locks', 'suppressions', 'build', 'format', 'lint', 'test', 'openapi', 'contrato']);
  assert.match(step(r.json, 'locks').reason, /no hay \.ai\/locks/);
  assert.equal(step(r.json, 'suppressions').status, 'skipped');
  for (const id of ['build', 'format', 'lint', 'test']) {
    const s = step(r.json, id, 'app');
    assert.equal(s.status, 'pass');
    assert.equal(s.exitCode, 0);
    assert.equal(s.tail, undefined, 'el tail solo va cuando el paso falla');
    assert.equal(typeof s.durationMs, 'number');
  }
  assert.match(step(r.json, 'openapi').reason, /sin openapiSpecs/);
  assert.match(step(r.json, 'contrato').reason, /sin openapiSpecs/);
  assert.equal(r.json.out, '.ai/gate-report.json');
  assert.deepEqual(readJson(join(ws, '.ai/gate-report.json')), r.json);
  assert.deepEqual(r.json.summary, { pass: 4, fail: 0, error: 0, skipped: 4 });
});

test('entorno fijo de los subprocesos: CI, NO_COLOR, DOTNET_*, MSBuild sin procesos residentes y sin FORCE_COLOR', () => {
  const check = 'node -e "const e = process.env; const want = { CI: \'true\', NO_COLOR: \'1\', DOTNET_NOLOGO: \'1\', DOTNET_CLI_TELEMETRY_OPTOUT: \'1\', '
    + 'DOTNET_CLI_UI_LANGUAGE: \'en\', MSBUILDDISABLENODEREUSE: \'1\', UseSharedCompilation: \'false\' }; '
    + 'const bad = Object.keys(want).filter((k) => e[k] !== want[k]); if (e.FORCE_COLOR !== undefined) bad.push(\'FORCE_COLOR\'); '
    + 'console.log(\'mal: \' + bad.join(\',\')); process.exitCode = bad.length ? 1 : 0"';
  const ws = workspace(profile({ commands: { test: check } }));
  // En Windows las variables no distinguen mayúsculas: USESHAREDCOMPILATION=true no puede ganarle al valor fijo.
  const r = gate(ws, ['--mode', 'fast', '--only', 'test'], { ...process.env, FORCE_COLOR: '1', CI: 'false', USESHAREDCOMPILATION: 'true' });
  assert.equal(r.code, 0, JSON.stringify(step(r.json, 'test')?.tail));
});

test('test rojo: tail con las últimas 40 líneas sin ANSI ni barras de progreso, failures de vitest y exit 1', () => {
  const noisy = [
    "const fs = require('fs');",
    "process.stdout.write(fs.readFileSync('vitest.txt', 'utf8'));",
    "for (let i = 1; i <= 100; i++) console.log('\\u001b[31mlinea ' + i + '\\u001b[0m');",
    "process.stdout.write('progreso 10%\\rprogreso 100%\\n');",
    'process.exitCode = 3;',
  ].join('\n');
  const ws = workspace(profile({ commands: { test: 'node noisy.cjs' } }), { 'app/noisy.cjs': noisy });
  copyFileSync(join(FX, 'gate/vitest-failed.txt'), join(ws, 'app/vitest.txt'));
  const r = gate(ws, ['--mode', 'fast']);
  assert.equal(r.code, 1);
  assert.equal(r.json.status, 'fail');
  const t = step(r.json, 'test', 'app');
  assert.equal(t.status, 'fail');
  assert.equal(t.exitCode, 3);
  assert.equal(t.tail.length, 40);
  assert.equal(t.tail[0], 'linea 62');
  assert.equal(t.tail.at(-1), 'progreso 100%');
  assert.ok(t.tail.every((l) => !l.includes('\u001b')));
  assert.deepEqual(t.failures, [
    { test: 'src/a.test.ts > Poliza > calcula la prima', message: 'AssertionError: expected 2 to be 3 // Object.is equality' },
    { test: 'src/a.test.ts > Poliza > anidado > lanza error', message: 'Error: boom inesperado' },
    { test: 'src/b.test.ts > objeto igual', message: 'AssertionError: expected { a: 1, b: [ 1, 2 ] } to deeply equal { a: 2, b: [ 1, 2 ] }' },
  ]);
});

test('failures de vitest con errores idénticos agrupados (salida real): cada test lleva su mensaje', () => {
  const ws = workspace(profile({ commands: { test: 'node print.cjs grouped.txt 1' } }));
  copyFileSync(join(FX, 'gate/vitest-grouped.txt'), join(ws, 'app/grouped.txt'));
  const r = gate(ws, ['--mode', 'fast', '--only', 'test']);
  assert.deepEqual(step(r.json, 'test').failures, [
    { test: 'src/g.test.ts > Repo > guarda', message: 'Error: sin conexión' },
    { test: 'src/g.test.ts > Repo > lee', message: 'Error: sin conexión' },
    { test: 'src/g.test.ts > Poliza > caso 1', message: 'AssertionError: expected 1 to be 3 // Object.is equality' },
    { test: 'src/g.test.ts > Poliza > caso 2', message: 'AssertionError: expected 2 to be 3 // Object.is equality' },
    { test: 'src/g.test.ts > Poliza > distinto', message: "AssertionError: expected 'a' to be 'b' // Object.is equality" },
  ]);
});

test('si el build falla, test queda skipped; los pasos independientes corren igual; el tail usa rutas relativas', () => {
  const build = `node -e "console.log(process.cwd() + require('path').sep + 'Foo.cs(1,1): error CS1002'); process.exitCode = 1"`;
  const ws = workspace(profile({ commands: { build, lint: OK } }));
  const r = gate(ws, ['--mode', 'fast']);
  assert.equal(r.code, 1);
  assert.equal(step(r.json, 'build', 'app').status, 'fail');
  assert.deepEqual(step(r.json, 'build', 'app').tail, [`app${sep}Foo.cs(1,1): error CS1002`]);
  assert.equal(step(r.json, 'lint', 'app').status, 'pass');
  assert.deepEqual(step(r.json, 'test', 'app'), { id: 'test', project: 'app', status: 'skipped', exitCode: null, durationMs: 0, reason: 'el build falló' });
});

test('varios proyectos: el build roto de uno no afecta al otro; --project corre solo el elegido', () => {
  const prof = profile({ commands: { build: 'node -e "process.exit(1)"' } });
  prof.projects.push({ ...prof.projects[0], name: 'api', root: 'api', entry: 'api/package.json', commands: { build: OK, test: OK } });
  const ws = workspace(prof, { 'api/package.json': '{}' });
  let r = gate(ws, ['--mode', 'fast', '--only', 'build,test']);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.steps.map((s) => `${s.id}:${s.project}:${s.status}`), ['build:app:fail', 'test:app:skipped', 'build:api:pass', 'test:api:pass']);
  r = gate(ws, ['--mode', 'fast', '--only', 'build', '--only', 'test', '--project', 'api']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.projects, ['api']);
  assert.deepEqual(r.json.steps.map((s) => `${s.id}:${s.project}`), ['build:api', 'test:api']);
});

test('failures de dotnet test con salidas reales: Microsoft.Testing.Platform y VSTest', () => {
  const ws = workspace(profile({ commands: { test: 'node print.cjs mtp.txt 1', architecture: 'node print.cjs vstest.txt 1' } }));
  copyFileSync(join(FX, 'gate/mtp-failed.txt'), join(ws, 'app/mtp.txt'));
  copyFileSync(join(FX, 'gate/vstest-failed.txt'), join(ws, 'app/vstest.txt'));
  const r = gate(ws, ['--mode', 'fast', '--only', 'test']);
  assert.equal(r.code, 1);
  assert.equal(r.json.partial, true);
  assert.deepEqual(r.json.steps.map((s) => s.id), ['test', 'architecture']);
  assert.deepEqual(step(r.json, 'test').failures, [
    { test: 'CleanArchitecture.UnitTests.GateProbeTests.Suma_falla', message: 'Assert.Equal() Failure: Values differ | Expected: 3 | Actual:   2' },
    { test: 'CleanArchitecture.UnitTests.GateProbeTests.Lanza_excepcion', message: 'System.InvalidOperationException : boom inesperado' },
    { test: 'CleanArchitecture.UnitTests.GateProbeTests.Teoria_falla(x: 1)', message: 'x=1 no es mayor que 5' },
    { test: 'CleanArchitecture.UnitTests.GateProbeTests.Teoria_falla(x: 2)', message: 'x=2 no es mayor que 5' },
  ]);
  assert.deepEqual(step(r.json, 'architecture').failures, [
    { test: 'vsx.UnitTest1.Teoria(x: 1)', message: 'x=1 no es mayor que 5' },
    { test: 'vsx.UnitTest1.Lanza', message: 'System.InvalidOperationException : boom inesperado' },
    { test: 'vsx.UnitTest1.Suma_falla', message: 'Assert.Equal() Failure: Values differ | Expected: 3 | Actual:   2' },
  ]);
});

test('locks: archivo alterado o borrado es fail; tolera CRLF/LF; un lock mal formado es error (lo arregla un humano)', () => {
  const content = 'uno\ndos\n';
  const ws = workspace(profile(), {
    'app/tests/a.test.js': content,
    '.ai/locks/tests.sha256': `# tests aprobados\n${sha(content)}  app/tests/a.test.js\n`,
  });
  const only = ['--mode', 'fast', '--only', 'locks'];
  let r = gate(ws, only);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.steps.map((s) => s.id), ['locks']);
  assert.equal(r.json.steps[0].status, 'pass');

  writeFileSync(join(ws, 'app/tests/a.test.js'), 'uno\r\ndos\r\n');
  assert.equal(gate(ws, only).code, 0, 'un checkout con core.autocrlf no es una alteración');

  writeFileSync(join(ws, 'app/tests/a.test.js'), 'uno\ndos modificado\n');
  writeFileSync(join(ws, '.ai/locks/config.sha256'), `${sha('x')} *app/tests/borrado.test.js\n`);
  r = gate(ws, only);
  assert.equal(r.code, 1);
  assert.equal(r.json.steps[0].status, 'fail');
  assert.deepEqual(r.json.steps[0].tail, [
    'app/tests/borrado.test.js: falta (bloqueado en config.sha256)',
    'app/tests/a.test.js: el hash no coincide (bloqueado en tests.sha256)',
  ]);

  writeFileSync(join(ws, '.ai/locks/config.sha256'), 'esto no es un lock\n');
  r = gate(ws, only);
  assert.equal(r.code, 2);
  assert.equal(r.json.steps[0].status, 'error');
  assert.match(r.json.steps[0].tail[0], /^\.ai\/locks\/config\.sha256:1: línea inválida/);
  assert.ok(r.json.steps[0].tail.includes('app/tests/a.test.js: el hash no coincide (bloqueado en tests.sha256)'));

  writeFileSync(join(ws, '.ai/locks/config.sha256'), Buffer.from(`${String.fromCharCode(0xFEFF)}${sha('x')}  app/x\n`, 'utf16le'));
  assert.match(gate(ws, only).json.steps[0].tail[0], /no es texto UTF-8/);
});

test('supresiones: solo las agregadas desde el merge-base (commit, sin stage y sin trackear), con huella del árbol', { skip: noGit }, () => {
  const ws = workspace(profile(), {
    '.gitignore': 'node_modules/\n',
    'app/src/legacy.ts': 'const a = 1; // eslint-disable-line\n',
    'app/src/Old.cs': '#pragma warning disable CS0168\nclass Old {}\n',
  });
  gitRepo(ws);
  git(ws, 'checkout', '-q', '-b', 'feature');
  write(ws, { 'app/src/Foo.cs': '#pragma warning disable CS0168\nclass Foo {}\n' });
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', 'feature');
  // En main, después de ramificar, se quita el eslint-disable: contra main se vería "agregado"; contra el merge-base no.
  git(ws, 'checkout', '-q', 'main');
  writeFileSync(join(ws, 'app/src/legacy.ts'), 'const a = 1;\n');
  git(ws, 'commit', '-q', '-am', 'limpieza en main');
  git(ws, 'checkout', '-q', 'feature');
  const head = git(ws, 'rev-parse', 'HEAD');

  write(ws, {
    'app/src/legacy.ts': 'const a = 1; // eslint-disable-line\nconst b = 2; // @ts-ignore\n',
    'app/tests/nuevo.test.ts': "import { it } from 'vitest';\nit.only('x', () => {});\n",
    'app/src/repo.ts': 'export const page = () => db.find().skip(10);\n',
    'app/src/Query.cs': 'var q = items.Skip(10).Take(5); var p = new Page { Skip = 0 };\n',
    'app/App.csproj': '<Project><PropertyGroup><NoWarn>CS1591</NoWarn></PropertyGroup></Project>\n',
    '.editorconfig': '[*.cs]\ndotnet_diagnostic.CA1000.severity = none\n',
    '.ai/scripts/otro.mjs': '// eslint-disable\n',
    'README.md': 'Usar NOSONAR con cuidado\n',
  });

  const r = gate(join(ws, 'app'), ['--mode', 'fast']);
  assert.equal(r.code, 1, r.stderr);
  const s = step(r.json, 'suppressions');
  assert.equal(s.status, 'fail');
  assert.equal(s.reason, '5 supresiones nuevas en el diff contra main');
  assert.deepEqual([...s.tail].sort(), [
    '.editorconfig:2: [severidad rebajada] dotnet_diagnostic.CA1000.severity = none',
    'app/App.csproj:1: [<NoWarn>] <Project><PropertyGroup><NoWarn>CS1591</NoWarn></PropertyGroup></Project>',
    'app/src/Foo.cs:1: [#pragma warning disable] #pragma warning disable CS0168',
    'app/src/legacy.ts:2: [@ts-ignore] const b = 2; // @ts-ignore',
    "app/tests/nuevo.test.ts:2: [.only(] it.only('x', () => {});",
  ]);
  assert.equal(r.json.base, 'main');
  assert.equal(r.json.head, head);
  assert.match(r.json.diffSha256, /^[0-9a-f]{64}$/);

  // La huella no cambia por escribir el reporte, sí por tocar el código.
  const fp = gate(ws, ['--fingerprint']);
  assert.equal(fp.code, 0);
  assert.deepEqual([fp.json.head, fp.json.diffSha256], [r.json.head, r.json.diffSha256]);
  writeFileSync(join(ws, 'app/src/repo.ts'), 'export const page = 1;\n');
  assert.notEqual(gate(ws, ['--fingerprint']).json.diffSha256, r.json.diffSha256);

  assert.equal(gate(ws, ['--mode', 'fast', '--only', 'suppressions', '--base', 'main']).json.base, 'main');
  assert.equal(gate(ws, ['--mode', 'fast', '--only=suppressions', '--base=main']).json.base, 'main', 'también --flag=valor');
  const missing = gate(ws, ['--mode', 'fast', '--base', 'no-existe']);
  assert.equal(missing.code, 2);
  assert.match(missing.json.error, /--base no-existe no existe/);
  assert.match(gate(ws, ['--mode', 'fast', '--base=no-existe']).json.error, /--base no-existe no existe/);
  const injected = gate(ws, ['--mode', 'fast', '--base', '-c']);
  assert.equal(injected.code, 2);
  assert.match(injected.json.error, /--base inválido/);
});

test('supresiones: variantes de sintaxis, carpetas de test (también las del perfil), rutas con espacio, renombres sin git mv y reindentación', { skip: noGit }, () => {
  const prof = profile({ csprojs: [{ path: 'app/qa/Verificacion/Verificacion.csproj', kind: 'test' }] });
  const ws = workspace(prof, {
    'app/src/Old.cs': 'namespace A {\n    [SuppressMessage("x", "y")]\n    class Old {}\n}\n',
    'app/src/Legacy.cs': '#pragma warning disable CS0168\nclass Legacy { int a; int b; int c; }\n',
    'app/src/My File.ts': 'export const a = 1;\n',
  });
  gitRepo(ws);
  // Paso a namespace de archivo con CRLF: cambia la sangría de todo el archivo, pero la supresión ya existía.
  writeFileSync(join(ws, 'app/src/Old.cs'), 'namespace A;\r\n[SuppressMessage("x", "y")]\r\nclass Old {}\r\n');
  // Movido con el sistema de archivos, sin git mv ni stage.
  mkdirSync(join(ws, 'app/src/Moved'));
  renameSync(join(ws, 'app/src/Legacy.cs'), join(ws, 'app/src/Moved/Legacy.cs'));
  write(ws, {
    'app/src/My File.ts': 'export const a = 1;\n// @ts-nocheck\n',
    'app/tests/a b.test.ts': "it.only.each([1])('x', () => {});\ndescribe.skip.each([1])('y', () => {});\nit.skipIf(true)('z', () => {});\n",
    'app/App.csproj': '<Project>\n<PropertyGroup>\n<NoWarn Condition="\'$(CI)\' == \'true\'">$(NoWarn);CS1591</NoWarn>\n<TreatWarningsAsErrors Condition="true">false</TreatWarningsAsErrors>\n</PropertyGroup>\n</Project>\n',
    'app/src/Attrs.cs': '[SuppressMessageAttribute("a","b")]\n[ExcludeFromCodeCoverageAttribute]\n[UnconditionalSuppressMessage("c","d")]\nclass Attrs {}\n',
    'app/src/App.Tests.Unit/CalculatorShould.cs': '[Fact(Skip = Motivos.Pendiente)]\n[Test, Ignore("x")]\n',
    'app/src/app-latest/repo.ts': 'db.find().skip(10);\n',
    'app/qa/Verificacion/Casos.cs': '[Fact(Skip = "x")]\n',
  });

  const r = gate(ws, ['--mode', 'fast', '--only', 'suppressions']);
  assert.equal(r.code, 1, r.stdout);
  assert.deepEqual([...step(r.json, 'suppressions').tail].sort(), [
    'app/App.csproj:3: [<NoWarn>] <NoWarn Condition="\'$(CI)\' == \'true\'">$(NoWarn);CS1591</NoWarn>',
    'app/App.csproj:4: [TreatWarningsAsErrors>false] <TreatWarningsAsErrors Condition="true">false</TreatWarningsAsErrors>',
    'app/qa/Verificacion/Casos.cs:1: [Skip =] [Fact(Skip = "x")]',
    'app/src/App.Tests.Unit/CalculatorShould.cs:1: [Skip =] [Fact(Skip = Motivos.Pendiente)]',
    'app/src/App.Tests.Unit/CalculatorShould.cs:2: [[Ignore] [Test, Ignore("x")]',
    'app/src/Attrs.cs:1: [SuppressMessage] [SuppressMessageAttribute("a","b")]',
    'app/src/Attrs.cs:2: [ExcludeFromCodeCoverage] [ExcludeFromCodeCoverageAttribute]',
    'app/src/Attrs.cs:3: [SuppressMessage] [UnconditionalSuppressMessage("c","d")]',
    'app/src/My File.ts:2: [@ts-nocheck] // @ts-nocheck',
    "app/tests/a b.test.ts:1: [.only(] it.only.each([1])('x', () => {});",
    "app/tests/a b.test.ts:2: [.skip(] describe.skip.each([1])('y', () => {});",
    "app/tests/a b.test.ts:3: [.skip(] it.skipIf(true)('z', () => {});",
  ]);

  // La huella no depende del índice (git add) ni de la bitácora de la HU (_ai/).
  const before = gate(ws, ['--fingerprint']).json.diffSha256;
  assert.equal(before, r.json.diffSha256);
  // Stage con la misma configuración de git que usa el gate (sin forzar core.autocrlf).
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: ws }).status, 0);
  write(ws, { 'docs/sprint-1_1_1/HU-1-x/_ai/plan.json': '{"tareas":[]}', 'docs/sprint-1_1_1/HU-1-x/_ai/progress.md': '- gate ok\n' });
  assert.equal(gate(ws, ['--fingerprint']).json.diffSha256, before);
});

test('si git existe pero falla (p. ej. safe.directory), los pasos del diff son error, no skipped', { skip: noGit }, () => {
  const ws = workspace(profile(), { 'app/src/a.ts': 'export {};\n' });
  gitRepo(ws);
  const env = { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' };
  if (spawnSync('git', ['status'], { cwd: ws, env }).status === 0) return; // git sin safe.directory: no aplica
  const r = gate(ws, ['--mode', 'fast', '--only', 'suppressions'], env);
  assert.equal(r.code, 2);
  assert.equal(step(r.json, 'suppressions').status, 'error');
  assert.match(step(r.json, 'suppressions').reason, /^git falló: .*dubious ownership/);
});

test('herramientas opcionales ausentes (full): skipped con motivo, no fail', () => {
  const ws = workspace(profile(), { 'app/stryker.config.json': '{}' });
  const r = gate(ws, ['--mode', 'full'], envWithPath(NODE_ONLY));
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json.steps.map((s) => s.id), ['locks', 'suppressions', 'build', 'format', 'lint', 'test', 'openapi', 'contrato', 'coverage', 'e2e', 'stryker', 'semgrep', 'gitleaks']);
  assert.equal(step(r.json, 'suppressions').reason, 'git no está instalado');
  assert.equal(step(r.json, 'coverage').reason, 'sin commands.coverage en el perfil');
  assert.equal(step(r.json, 'e2e').reason, 'sin commands.e2e en el perfil');
  assert.match(step(r.json, 'stryker').reason, /StrykerJS no está instalado/);
  assert.equal(step(r.json, 'semgrep').reason, 'semgrep no está instalado');
  assert.equal(step(r.json, 'gitleaks').reason, 'gitleaks no está instalado');
  assert.ok(r.json.steps.every((s) => s.status === 'pass' || s.status === 'skipped'));
});

test('semgrep y gitleaks presentes: solo cuentan hallazgos en líneas agregadas (rutas con espacio incluidas); si se rompen, error', { skip: noGit }, () => {
  const file = 'app/src/mi config.ts';
  const ws = workspace(profile(), { [file]: 'export const a = 1;\n' });
  gitRepo(ws);
  writeFileSync(join(ws, file), "export const a = 1;\nconst token = 'ghp_fake';\n");

  const bin = mkdtempSync(join(tmpdir(), 'gate-bin-'));
  // semgrep falso: reporta un hallazgo nuevo y uno viejo, solo para los archivos que recibió.
  fakeTool(bin, 'semgrep', `
    const args = process.argv.slice(2);
    if (process.env.FAKE_SEMGREP === 'roto') { console.error('Traceback: boom'); process.exit(1); }
    const out = args[args.indexOf('--output') + 1];
    const results = args.includes(${JSON.stringify(file)}) ? [
      { check_id: 'js.nuevo', path: ${JSON.stringify(file)}, start: { line: 2 }, end: { line: 2 }, extra: { message: 'token en el código' } },
      { check_id: 'js.viejo', path: ${JSON.stringify(file)}, start: { line: 1 }, end: { line: 1 }, extra: { message: 'deuda anterior' } },
    ] : [];
    require('fs').writeFileSync(out, JSON.stringify({ results }));`);
  // gitleaks falso: verifica que el espejo tenga solo las líneas agregadas, en su número de línea.
  fakeTool(bin, 'gitleaks', `
    const fs = require('fs');
    const args = process.argv.slice(2);
    if (process.env.FAKE_GITLEAKS === 'roto') { console.error('config inválida'); process.exit(1); }
    const mirror = fs.readFileSync(${JSON.stringify(file)}, 'utf8').split('\\n');
    const ok = mirror[0] === '' && mirror[1].includes('ghp_fake') && !fs.existsSync('app/package.json');
    fs.writeFileSync(args[args.indexOf('--report-path') + 1], JSON.stringify([
      { RuleID: 'generic-api-key', File: ${JSON.stringify(file)}, StartLine: 2, Description: ok ? 'espejo ok' : 'espejo mal' },
    ]));
    process.exit(Number(args[args.indexOf('--exit-code') + 1]));`);
  const env = envWithPath(bin, NODE_ONLY, GIT_DIR);

  let r = gate(ws, ['--mode', 'full'], env);
  assert.equal(r.code, 1, r.stdout);
  const sg = step(r.json, 'semgrep');
  assert.equal(sg.status, 'fail');
  assert.equal(sg.exitCode, 0);
  assert.deepEqual(sg.tail, [`${file}:2: js.nuevo token en el código`]);
  const gl = step(r.json, 'gitleaks');
  assert.equal(gl.status, 'fail');
  assert.equal(gl.reason, '1 secreto detectado en líneas agregadas');
  assert.deepEqual(gl.tail, [`${file}:2: generic-api-key (espejo ok)`]);

  r = gate(ws, ['--mode', 'full', '--only', 'semgrep,gitleaks'], { ...env, FAKE_GITLEAKS: 'roto', FAKE_SEMGREP: 'roto' });
  assert.equal(r.code, 2);
  assert.equal(r.json.status, 'error');
  assert.equal(step(r.json, 'semgrep').status, 'error');
  assert.equal(step(r.json, 'gitleaks').status, 'error');
});

test('stryker: StrykerJS local con --incremental; Stryker.NET con --since:<merge-base> y skipped si no está restaurado', { skip: noGit }, () => {
  const record = "require('fs').writeFileSync(require('path').join(process.env.RECORD_DIR, 'args.json'), JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));";
  const js = workspace(profile(), { 'app/stryker.config.mjs': 'export default {};\n' });
  fakeTool(join(js, 'app/node_modules/.bin'), 'stryker', record);
  let r = gate(js, ['--mode', 'full', '--only', 'stryker'], { ...envWithPath(NODE_ONLY), RECORD_DIR: js });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(step(r.json, 'stryker').command, 'stryker run --incremental');
  assert.deepEqual(readJson(join(js, 'args.json')).args, ['run', '--incremental']);

  const tools = { version: 1, isRoot: true, tools: { 'dotnet-stryker': { version: '4.8.1', commands: ['dotnet-stryker'] } } };
  const net = workspace(profile({ stack: 'dotnet', csprojs: [{ path: 'app/tests/App.UnitTests/App.UnitTests.csproj', kind: 'test' }] }), {
    '.config/dotnet-tools.json': tools,
    'app/tests/App.UnitTests/stryker-config.json': '{ "stryker-config": {} }',
  });
  gitRepo(net);
  const sha = git(net, 'rev-parse', 'HEAD');
  const bin = mkdtempSync(join(tmpdir(), 'gate-bin-'));
  fakeTool(bin, 'dotnet', record);
  const packages = mkdtempSync(join(tmpdir(), 'gate-nuget-'));
  const env = { ...envWithPath(bin, NODE_ONLY, GIT_DIR), RECORD_DIR: net, NUGET_PACKAGES: packages };

  r = gate(net, ['--mode', 'full', '--only', 'stryker'], env);
  assert.equal(step(r.json, 'stryker').status, 'skipped');
  assert.match(step(r.json, 'stryker').reason, /dotnet-stryker 4\.8\.1 está en el manifiesto pero sin restaurar/);

  mkdirSync(join(packages, 'dotnet-stryker', '4.8.1'), { recursive: true });
  r = gate(net, ['--mode', 'full', '--only', 'stryker'], env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(step(r.json, 'stryker').command, `dotnet stryker --since:${sha}`);
  const call = readJson(join(net, 'args.json'));
  assert.deepEqual(call.args, ['stryker', `--since:${sha}`]);
  assert.ok(call.cwd.endsWith(join('tests', 'App.UnitTests')), call.cwd);
});

test('perfil sin confirmar, sin perfil o flags inválidas: exit 2 sin correr pasos, y no queda un reporte viejo en verde', () => {
  const unconfirmed = workspace({ ...profile(), confirmed: false }, { '.ai/gate-report.json': '{"status":"pass"}' });
  let r = gate(unconfirmed, ['--mode', 'fast']);
  assert.equal(r.code, 2);
  assert.equal(r.json.status, 'config-error');
  assert.match(r.json.error, /no está confirmado/);
  assert.equal(r.json.steps, undefined);
  assert.equal(readJson(join(unconfirmed, '.ai/gate-report.json')).status, 'config-error');

  const proposed = fixture({ '.ai/repo-profile.proposed.json': profile() });
  r = gate(proposed, ['--mode', 'fast']);
  assert.equal(r.code, 2);
  assert.match(r.json.error, /Solo hay un perfil propuesto/);

  const bare = fixture({ 'README.md': '# sin kit' });
  r = gate(bare, ['--mode', 'fast']);
  assert.equal(r.code, 2);
  assert.match(r.json.error, /No existe el perfil/);
  assert.ok(!existsSync(join(bare, '.ai')), 'no crea .ai/ en una carpeta sin kit');

  const ws = workspace(profile());
  for (const [args, re] of [
    [['--mode', 'fast', '--project', 'otro'], /No hay un proyecto "otro" en el perfil \(app\)/],
    [['--mode', 'lento'], /Uso: gate\.mjs --mode fast\|full/],
    [['--mode', 'fast', '--only', 'e2e'], /e2e no es un paso de --mode fast/],
    [['--mode', 'fast', '--timeout', '0'], /--timeout inválido/],
    [['--mode', 'fast', '--timeout', '3000000'], /--timeout inválido: 3000000 \(entre 1 y 2147483 segundos\)/],
    [['--mode', 'fast', '--hu'], /--hu requiere un único valor/],
    [['--mode', 'fast', '--bse', 'main'], /Argumentos desconocidos: --bse$/],
    [['--mode', 'fast', 'fast'], /Argumentos desconocidos: fast/],
  ]) {
    r = gate(ws, args);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.json.error, re);
  }
});

test('--hu escribe el reporte en la carpeta de la HU (vía repo.mjs hu-dir); --out manda sobre --hu', () => {
  const ws = workspace(profile(), { 'docs/sprint-26_3_4/HU-12345-crear-poliza/hu.md': '# HU 12345' });
  let r = gate(join(ws, 'app'), ['--mode', 'fast', '--hu', '12345']);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.hu, '12345');
  assert.equal(r.json.out, 'docs/sprint-26_3_4/HU-12345-crear-poliza/_ai/gate-report.json');
  assert.deepEqual(readJson(join(ws, r.json.out)), r.json);

  r = gate(join(ws, 'app'), ['--mode', 'fast', '--hu=12345', '--out', 'reportes/gate.json']);
  assert.equal(r.json.out, 'reportes/gate.json');
  assert.ok(existsSync(join(ws, 'reportes/gate.json')), '--out es relativo a la raíz, no al cwd');

  r = gate(ws, ['--mode', 'fast', '--hu', '99999']);
  assert.equal(r.code, 2);
  assert.match(r.json.error, /HU 99999/);
});

test('timeout: fail con reason timeout y mata el árbol de procesos (también los nietos)', async () => {
  const ws = workspace(profile({ commands: { test: 'node hang.cjs' } }), {
    'app/hang.cjs': "require('child_process').spawn(process.execPath, ['late.cjs'], { stdio: 'inherit' }); setInterval(() => {}, 1000);",
    'app/late.cjs': "require('fs').writeFileSync('started.txt', 'x'); setTimeout(() => require('fs').writeFileSync('late.txt', 'sigo vivo'), 4000);",
  });
  const r = gate(ws, ['--mode', 'fast', '--only', 'test', '--timeout', '2']);
  assert.equal(r.code, 1);
  const t = step(r.json, 'test');
  assert.equal(t.status, 'fail');
  assert.equal(t.reason, 'timeout');
  assert.equal(t.exitCode, null);
  assert.ok(r.ms < 12_000, `tardó ${r.ms} ms`);
  assert.ok(existsSync(join(ws, 'app/started.txt')), 'el nieto no llegó a arrancar: el test no probaría nada');
  await sleep(5000);
  assert.ok(!existsSync(join(ws, 'app/late.txt')), 'el nieto siguió corriendo después del timeout');
});

test('un proceso en segundo plano que retiene la salida se termina al acabar el comando (no queda huérfano)', async () => {
  const server = "require('fs').writeFileSync('server.pid', String(process.pid)); setInterval(() => {}, 1000);";
  const command = WIN ? 'start /b node server.cjs & node -e "setTimeout(() => {}, 500)"' : 'node server.cjs & node -e "setTimeout(() => {}, 500)"';
  const ws = workspace(profile({ commands: { test: command } }), { 'app/server.cjs': server });
  const r = gate(ws, ['--mode', 'fast', '--only', 'test']);
  assert.equal(r.code, 0, r.stdout);
  assert.match(step(r.json, 'test').reason, /se terminaron \d+ procesos? que seguía/);
  const pid = Number(readFileSync(join(ws, 'app/server.pid'), 'utf8'));
  await sleep(500);
  assert.throws(() => process.kill(pid, 0), 'el proceso en segundo plano sigue vivo');
});

test('test es obligatorio: sin commands.test el paso da error (exit 2), no skipped, y los demás pasos corren', () => {
  const ws = workspace(profile({ commands: { test: null } }));
  const r = gate(ws, ['--mode', 'fast']);
  assert.equal(r.code, 2);
  assert.equal(r.json.status, 'error');
  const t = step(r.json, 'test', 'app');
  assert.equal(t.status, 'error');
  assert.match(t.reason, /sin commands\.test en el perfil.*\/hu:repo-preparar/);
  assert.equal(step(r.json, 'build', 'app').status, 'pass');
});

test('test es obligatorio: un comando que no ejecuta ningún test, o .NET sin proyectos de test, da error', () => {
  const cero = workspace(profile({ commands: { test: 'node -e "console.log(\'# tests 0\')"' } }));
  let r = gate(cero, ['--mode', 'fast', '--only', 'test']);
  assert.equal(r.code, 2);
  assert.match(step(r.json, 'test', 'app').reason, /no ejecutó ningún test/);

  const placeholder = workspace(profile({ commands: { test: 'node -e "console.log(\'Error: no test specified\'); process.exit(1)"' } }));
  r = gate(placeholder, ['--mode', 'fast', '--only', 'test']);
  assert.equal(step(r.json, 'test', 'app').status, 'error', 'no es que el código falle: no hay tests');

  const net = workspace(profile({ stack: 'dotnet', csprojs: [{ path: 'app/src/Lib.csproj', kind: 'library' }] }));
  r = gate(net, ['--mode', 'fast', '--only', 'test']);
  assert.equal(r.code, 2);
  assert.match(step(r.json, 'test', 'app').reason, /no tiene ningún proyecto de tests/);
});

test('comando inexistente (también en la segunda parte de una cadena): status error y exit 2, sin ocultar los fail', () => {
  const ws = workspace(profile({ commands: { build: 'comando-que-no-existe-xyz --version', lint: 'node -e "process.exit(4)"' } }));
  let r = gate(ws, ['--mode', 'fast']);
  assert.equal(r.code, 2);
  assert.equal(r.json.status, 'error');
  const b = step(r.json, 'build', 'app');
  assert.equal(b.status, 'error');
  assert.equal(b.reason, 'comando no encontrado: comando-que-no-existe-xyz');
  assert.equal(b.exitCode, null);
  assert.equal(step(r.json, 'lint', 'app').status, 'fail');
  assert.equal(step(r.json, 'test', 'app').status, 'skipped');
  assert.deepEqual(r.json.summary, { pass: 0, fail: 1, error: 1, skipped: 6 });

  const chained = workspace(profile({ commands: { test: `${OK} && otro-que-no-existe-xyz run` } }));
  r = gate(chained, ['--mode', 'fast', '--only', 'test']);
  assert.equal(step(r.json, 'test').reason, 'comando no encontrado: otro-que-no-existe-xyz');

  // Lo que el gate no puede ver antes (p. ej. el binario de un script npm sin node_modules) lo delata la salida:
  // en Windows cmd sale con 1 y "no se reconoce como un comando…"; en Linux sh sale con 127.
  const notFound = WIN ? 'node print.cjs notrec.txt 1' : 'node -e "process.exitCode = 127"';
  const npmLike = workspace(profile({ commands: { test: notFound } }), {
    'app/notrec.txt': "\n> vitest run\n\n'vitest' no se reconoce como un comando interno o externo,\nprograma o archivo por lotes ejecutable.\n",
  });
  r = gate(npmLike, ['--mode', 'fast', '--only', 'test']);
  assert.equal(r.code, 2);
  assert.equal(step(r.json, 'test').status, 'error');
  assert.equal(step(r.json, 'test').reason, 'comando no encontrado');
});

test('openapi: lint-openapi por cada spec del perfil; violaciones resumidas en tail; sus errores (config, Spectral caído) son error', () => {
  const ws = workspace(profile({ openapiSpecs: ['app/openapi/ok.yaml', 'app/openapi/bad.yaml'] }));
  mkdirSync(join(ws, 'app/openapi'));
  copyFileSync(TEMPLATE, join(ws, 'app/openapi/ok.yaml'));
  copyFileSync(join(FX, 'openapi/bad.yaml'), join(ws, 'app/openapi/bad.yaml'));
  let r = gate(ws, ['--mode', 'fast', '--only', 'openapi']);
  assert.equal(r.code, 1, r.stdout);
  const o = step(r.json, 'openapi');
  assert.equal(o.status, 'fail');
  assert.match(o.reason, /violaciones que bloquean \(lint-openapi\)/);
  assert.ok(o.tail.every((l) => l.startsWith('bad.yaml:')), o.tail.join('\n'));
  assert.ok(o.tail.some((l) => l.includes('API-001-openapi-3-0')));

  const okOnly = workspace(profile({ openapiSpecs: ['app/ok.yaml'] }));
  copyFileSync(TEMPLATE, join(okOnly, 'app/ok.yaml'));
  assert.equal(gate(okOnly, ['--mode', 'fast', '--only', 'openapi']).json.steps[0].status, 'pass');

  // Spectral no llegó a correr (p. ej. npx sin red: exit 1 sin salida): antes lint-openapi daba pass.
  write(okOnly, { 'spectral-caido.mjs': "console.error('npm ERR! code ENOTCACHED'); process.exit(1);" });
  r = gate(okOnly, ['--mode', 'fast', '--only', 'openapi'], { ...process.env, SPECTRAL_CLI: join(okOnly, 'spectral-caido.mjs') });
  assert.equal(r.code, 2);
  assert.match(r.json.steps[0].reason, /^lint-openapi: Spectral falló \(exit 1\)/);

  const broken = workspace(profile({ openapiSpecs: ['app/no-existe.yaml'] }));
  r = gate(broken, ['--mode', 'fast', '--only', 'openapi']);
  assert.equal(r.code, 2);
  assert.equal(r.json.steps[0].status, 'error');
  assert.match(r.json.steps[0].reason, /^lint-openapi: No existe/);

  // lint-openapi se cae sin reporte (p. ej. un baseline corrupto): es error, no fail.
  write(okOnly, { '.ai/baselines/openapi-ok.json': '{ corrupto' });
  r = gate(okOnly, ['--mode', 'fast', '--only', 'openapi']);
  assert.equal(r.json.steps[0].status, 'error');
  assert.match(r.json.steps[0].reason, /^lint-openapi: terminó sin reporte \(exit 1\)/);
});

test('.NET: los tests de arquitectura corren con test si la solución los incluye; si no, en su propio paso', () => {
  const csprojs = [
    { path: 'app/tests/App.ArchitectureTests/App.ArchitectureTests.csproj', kind: 'test' },
    { path: 'app/tests/App.UnitTests/App.UnitTests.csproj', kind: 'test' },
    { path: 'app/src/CleanArchitecture.Api/CleanArchitecture.Api.csproj', kind: 'web' },
  ];
  const dotnet = (commands = {}) => profile({ stack: 'dotnet', testRunner: 'mtp', entry: 'app/App.slnx', csprojs, commands: { test: `${OK} App.slnx`, ...commands } });
  const slnx = (...paths) => `<Solution>${paths.map((p) => `<Project Path="${p}" />`).join('')}</Solution>`;

  let ws = workspace(dotnet(), { 'app/App.slnx': slnx('tests/App.ArchitectureTests/App.ArchitectureTests.csproj', 'tests/App.UnitTests/App.UnitTests.csproj') });
  let r = gate(ws, ['--mode', 'fast', '--only', 'test']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.steps.map((s) => s.id), ['test']);
  assert.deepEqual(step(r.json, 'test').architectureTests, ['App.ArchitectureTests']);
  r = gate(ws, ['--mode', 'fast', '--only', 'architecture']);
  assert.deepEqual(r.json.steps.map((s) => s.id), ['test'], '--only architecture corre test cuando la solución los incluye');

  ws = workspace(dotnet(), { 'app/App.slnx': slnx('tests/App.UnitTests/App.UnitTests.csproj') });
  r = gate(ws, ['--mode', 'fast', '--only', 'test'], envWithPath(NODE_ONLY));
  const a = step(r.json, 'architecture');
  assert.equal(a.command, 'dotnet test --project "tests/App.ArchitectureTests/App.ArchitectureTests.csproj" -c Release');
  assert.equal(a.status, 'error', 'sin dotnet en PATH: comando no encontrado');
  assert.equal(r.code, 2);

  ws = workspace(dotnet({ architecture: OK }), { 'app/App.slnx': slnx() });
  r = gate(ws, ['--mode', 'fast', '--only', 'test']);
  assert.equal(r.code, 0);
  assert.equal(step(r.json, 'architecture').status, 'pass');

  r = gate(workspace(profile()), ['--mode', 'fast', '--only', 'architecture']);
  assert.equal(r.json.steps[0].status, 'skipped');
  assert.match(r.json.steps[0].reason, /sin tests de arquitectura/);
});

test('limpieza: los temporales del gate no quedan en el directorio temporal', { skip: noGit }, () => {
  const ws = workspace(profile(), { 'app/a.ts': 'export {};\n' });
  gitRepo(ws);
  const tmp = mkdtempSync(join(tmpdir(), 'gate-tmp-'));
  gate(ws, ['--mode', 'fast', '--only', 'suppressions'], { ...process.env, TMP: tmp, TEMP: tmp, TMPDIR: tmp });
  assert.deepEqual(spawnSync(process.execPath, ['-e', `console.log(require('fs').readdirSync(${JSON.stringify(tmp)}).join(','))`], { encoding: 'utf8' }).stdout.trim(), '');
  rmSync(tmp, { recursive: true, force: true });
});

test('huella de contenido: el árbol verificado es el del commit que lo contiene; --rev valida el commit', { skip: noGit }, () => {
  const ws = workspace(profile(), { 'app/src/a.ts': 'export const a = 1;\n' });
  gitRepo(ws);
  write(ws, { 'app/src/a.ts': 'export const a = 2;\n', 'app/src/nuevo.ts': 'export {};\n', 'docs/sprint-1_1_1/HU-1-x/_ai/plan.json': '{}' });
  const r = gate(ws, ['--mode', 'fast']);
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.json.tree, /^[0-9a-f]{40,64}$/);
  assert.equal(gate(ws, ['--fingerprint']).json.tree, r.json.tree);

  // Commit de todo (incluida la bitácora _ai/ y el reporte): el árbol del commit sin esas rutas es el verificado.
  git(ws, 'add', '-A', '-f');
  git(ws, 'commit', '-q', '-m', 'cambio');
  const rev = gate(ws, ['--fingerprint', '--rev', 'HEAD']);
  assert.equal(rev.code, 0, rev.stdout);
  assert.equal(rev.json.tree, r.json.tree);
  assert.equal(rev.json.commit, git(ws, 'rev-parse', 'HEAD'));
  assert.equal(gate(ws, ['--fingerprint', '--rev', 'HEAD~1']).json.tree !== r.json.tree, true);

  assert.match(gate(ws, ['--fingerprint', '--rev', 'no-existe']).json.error, /no es un commit/);
  assert.match(gate(ws, ['--fingerprint', '--rev', '-x']).json.error, /--rev inválido/);
  const sinFingerprint = gate(ws, ['--mode', 'fast', '--rev', 'HEAD']);
  assert.equal(sinFingerprint.code, 2);
  assert.match(sinFingerprint.json.error, /--rev solo se usa con --fingerprint/);
});

test('bloqueo de Windows (Control de aplicaciones o Smart App Control): error, no fail, en cualquier paso; la línea del bloqueo va en el tail', () => {
  const MOTIVO = /^Windows bloqueó un ejecutable .*Es un bloqueo del entorno, no un fallo del código.*Lo resuelve el dev o TI/;
  // Salida de dotnet test con el .exe de los tests de integración bloqueado: la línea del bloqueo queda arriba.
  const dotnet = [
    'Iniciando la ejecución de pruebas, espere...',
    'Unhandled exception. System.ComponentModel.Win32Exception (4551): Una directiva de Control de aplicaciones bloqueó este archivo.',
    ...Array.from({ length: 60 }, (_, i) => `   at System.Diagnostics.Process.Frame${i}()`),
    'Test run failed.',
  ].join('\n');
  let ws = workspace(profile({ commands: { test: 'node print.cjs bloqueo.txt 1' } }), { 'app/bloqueo.txt': dotnet });
  let r = gate(ws, ['--mode', 'fast', '--only', 'test']);
  assert.equal(r.code, 2, r.stdout);
  assert.equal(r.json.status, 'error');
  const t = step(r.json, 'test', 'app');
  assert.equal(t.status, 'error', 'no es que el código falle: Windows bloqueó el ejecutable');
  assert.equal(t.exitCode, 1);
  assert.match(t.reason, MOTIVO);
  assert.equal(t.tail.length, 40);
  assert.match(t.tail[0], /Win32Exception \(4551\)/, 'la línea del bloqueo va en el tail aunque quede arriba');
  assert.equal(t.tail.at(-1), 'Test run failed.');
  assert.equal(t.failures, undefined);

  // En inglés y en otro paso (build): error, y los pasos que dependen del build quedan skipped.
  ws = workspace(profile({ commands: { build: 'node print.cjs bloqueo.txt 1' } }), {
    'app/bloqueo.txt': 'Build started.\nAn Application Control policy has blocked this file.\nBuild FAILED.\n',
  });
  r = gate(ws, ['--mode', 'fast', '--only', 'build,test']);
  assert.equal(r.code, 2, r.stdout);
  const b = step(r.json, 'build', 'app');
  assert.equal(b.status, 'error');
  assert.match(b.reason, MOTIVO);
  assert.deepEqual(b.tail, ['Build started.', 'An Application Control policy has blocked this file.', 'Build FAILED.']);
  assert.equal(step(r.json, 'test', 'app').status, 'skipped');

  // Mensaje de cmd en español en su página de códigos (la "ó" llega mal decodificada) y sin el código 4551.
  ws = workspace(profile({ commands: { lint: 'node print.cjs bloqueo.txt 1' } }));
  writeFileSync(join(ws, 'app/bloqueo.txt'), Buffer.from('Una directiva de Control de aplicaciones bloqueó este archivo.\r\n', 'latin1'));
  r = gate(ws, ['--mode', 'fast', '--only', 'lint']);
  assert.equal(step(r.json, 'lint', 'app').status, 'error', r.stdout);
  assert.match(step(r.json, 'lint', 'app').reason, MOTIVO);

  // AppLocker o una directiva de grupo (Win32 1260): también es del entorno.
  ws = workspace(profile({ commands: { test: 'node print.cjs bloqueo.txt 1' } }), {
    'app/bloqueo.txt': 'This program is blocked by group policy. For more information, contact your system administrator.\n',
  });
  assert.equal(step(gate(ws, ['--mode', 'fast', '--only', 'test']).json, 'test').status, 'error');

  // Si el comando terminó bien, el texto solo no lo convierte en error.
  ws = workspace(profile({ commands: { test: 'node print.cjs bloqueo.txt 0' } }), { 'app/bloqueo.txt': dotnet });
  r = gate(ws, ['--mode', 'fast', '--only', 'test']);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(step(r.json, 'test').status, 'pass');
});

test('base del diff: feature/<id>_… sale de develop y dummy/<id>_… de main; el diff solo ve lo de la rama; --base manda', { skip: noGit }, () => {
  const commit = (ws, files, msg) => { write(ws, files); git(ws, 'add', '-A'); git(ws, 'commit', '-q', '-m', msg); };
  const suppressions = (ws, ...extra) => gate(ws, ['--mode', 'fast', '--only', 'suppressions', ...extra]);
  const tail = (r) => [...step(r.json, 'suppressions').tail].sort();

  const ws = workspace(profile(), { 'app/src/a.ts': 'export const a = 1;\n' });
  gitRepo(ws);
  // develop tiene commits que main no tiene, y main un hotfix posterior que develop no tiene.
  git(ws, 'checkout', '-q', '-b', 'develop');
  commit(ws, { 'app/src/develop.ts': 'export const d = 1; // @ts-ignore\n' }, 'en develop');
  git(ws, 'checkout', '-q', 'main');
  commit(ws, { 'app/src/hotfix.ts': 'export const h = 1; // eslint-disable-line\n' }, 'hotfix en main');

  git(ws, 'checkout', '-q', '-b', 'feature/1_X', 'develop');
  commit(ws, { 'app/src/x.ts': 'export const x = 1; // NOSONAR\n' }, 'HU 1');
  let r = suppressions(ws);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.branch, 'feature/1_X');
  assert.equal(r.json.base, 'develop');
  assert.equal(r.json.mergeBase, git(ws, 'rev-parse', 'develop'));
  assert.equal(step(r.json, 'suppressions').reason, '1 supresión nueva en el diff contra develop');
  assert.deepEqual(tail(r), ['app/src/x.ts:1: [NOSONAR] export const x = 1; // NOSONAR']);

  // Contra main, el diff también vería lo de develop: --base sigue mandando.
  r = suppressions(ws, '--base', 'main');
  assert.equal(r.json.base, 'main');
  assert.deepEqual(tail(r), [
    'app/src/develop.ts:1: [@ts-ignore] export const d = 1; // @ts-ignore',
    'app/src/x.ts:1: [NOSONAR] export const x = 1; // NOSONAR',
  ]);

  // La rama remota va antes que la local.
  git(ws, 'update-ref', 'refs/remotes/origin/develop', git(ws, 'rev-parse', 'develop'));
  assert.equal(suppressions(ws).json.base, 'origin/develop');
  git(ws, 'update-ref', '-d', 'refs/remotes/origin/develop');

  git(ws, 'checkout', '-q', '-b', 'dummy/2_Y', 'main');
  commit(ws, { 'app/src/y.ts': 'export const y = 1; // nosemgrep\n' }, 'HU 2');
  r = suppressions(ws);
  assert.equal(r.json.branch, 'dummy/2_Y');
  assert.equal(r.json.base, 'main');
  assert.equal(r.json.mergeBase, git(ws, 'rev-parse', 'main'));
  assert.deepEqual(tail(r), ['app/src/y.ts:1: [nosemgrep] export const y = 1; // nosemgrep'], 'contra develop vería también el hotfix de main');

  // HEAD suelto: no es una rama dummy, así que va contra develop.
  git(ws, 'checkout', '-q', '--detach');
  r = suppressions(ws);
  assert.equal(r.json.branch, null);
  assert.equal(r.json.base, 'develop');

  // Sin ninguna de las bases: skipped con las candidatas en el orden de la rama.
  const trunk = workspace(profile(), { 'app/src/a.ts': 'export {};\n' });
  git(trunk, 'init', '-q', '-b', 'trunk');
  commit(trunk, {}, 'base');
  r = suppressions(trunk);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(step(r.json, 'suppressions').status, 'skipped');
  assert.equal(step(r.json, 'suppressions').reason, 'sin base: no existe origin/develop, develop, origin/main ni main (pasar --base)');
  git(trunk, 'checkout', '-q', '-b', 'dummy/3_Z');
  assert.equal(step(suppressions(trunk).json, 'suppressions').reason, 'sin base: no existe origin/main, main, origin/develop ni develop (pasar --base)');
});

test('base del diff: sale de ramas.feature.base y ramas.dummy.base de equipo.json; develop y main solo de respaldo, con aviso', { skip: noGit }, () => {
  const commit = (ws, files, msg) => { write(ws, files); git(ws, 'add', '-A'); git(ws, 'commit', '-q', '-m', msg); };
  const conEquipo = (ramas) => equipoJson({ ramas });
  const siniestros = (tipoId) => JSON.stringify({
    openapi: '3.0.3', info: { title: 'x', version: '1' },
    paths: { '/v1/siniestros/{id}': { get: { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: tipoId } }], responses: { 200: { description: 'ok' } } } } },
  });
  const vacio = JSON.stringify({ openapi: '3.0.3', info: { title: 'x', version: '1' }, paths: {} });

  // main y dev; el equipo saca las feature de dev. En dev se agrega GET /v1/siniestros/{id} con id string.
  const ws = workspace(profile({ openapiSpecs: ['app/api.json'] }), { 'app/api.json': vacio });
  gitRepo(ws);
  git(ws, 'checkout', '-q', '-b', 'dev');
  commit(ws, { 'app/api.json': siniestros('string'), 'app/src/dev.ts': 'export const d = 1; // @ts-ignore\n' }, 'endpoint en dev');
  git(ws, 'checkout', '-q', '-b', 'feature/77_Cambio');
  commit(ws, { 'app/api.json': siniestros('integer') }, 'id a integer');
  const equipoDev = conEquipo({ feature: { prefijo: 'feature/', base: 'dev' }, dummy: { prefijo: 'dummy/', base: 'main' } });
  const env = envWithPath(NODE_ONLY, GIT_DIR); // sin oasdiff
  let r = gate(ws, ['--mode', 'fast', '--only', 'contrato,suppressions', '--config', equipoDev], env);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.base, 'dev');
  assert.equal(r.json.mergeBase, git(ws, 'rev-parse', 'dev'));
  assert.equal(r.json.avisos, undefined, 'la base del equipo existe: sin aviso');
  const c = step(r.json, 'contrato');
  assert.equal(c.status, 'fail', JSON.stringify(c));
  assert.match(c.tail[0], /^app\/api\.json: GET \/v1\/siniestros\/\{id\}: /);
  assert.equal(c.nuevos, undefined);
  assert.equal(step(r.json, 'suppressions').status, 'pass', 'la supresión de dev no es de la rama');

  // HU_EQUIPO_CONFIG también vale; la rama remota del equipo va antes que la local.
  git(ws, 'update-ref', 'refs/remotes/origin/dev', git(ws, 'rev-parse', 'dev'));
  r = gate(ws, ['--mode', 'fast', '--only', 'suppressions'], { ...env, HU_EQUIPO_CONFIG: equipoDev });
  assert.equal(r.json.base, 'origin/dev');
  git(ws, 'update-ref', '-d', 'refs/remotes/origin/dev');

  // La base del equipo no existe: respaldo en main (develop tampoco existe), con un aviso en el reporte.
  r = gate(ws, ['--mode', 'fast', '--only', 'contrato', '--config', conEquipo({ feature: { base: 'integracion' }, dummy: { base: 'produccion' } })], env);
  assert.equal(r.json.base, 'main');
  assert.equal(r.json.avisos.length, 1, JSON.stringify(r.json.avisos));
  assert.match(r.json.avisos[0], /^La base del diff es main, de respaldo: no existe origin\/integracion, integracion, origin\/produccion ni produccion \(ramas\.feature\.base y ramas\.dummy\.base de equipo\.json\)/);
  assert.deepEqual(step(r.json, 'contrato').nuevos, ['GET /v1/siniestros/{id}'], 'contra main, el endpoint de dev parece nuevo: por eso el aviso');

  // Una feature cuya base del equipo no existe pero la del otro tipo sí: va contra esa, con aviso.
  r = gate(ws, ['--mode', 'fast', '--only', 'suppressions', '--config', conEquipo({ feature: { base: 'integracion' }, dummy: { base: 'dev' } })], env);
  assert.equal(r.json.base, 'dev');
  assert.match(r.json.avisos[0], /^No existe origin\/integracion ni integracion \(ramas\.feature\.base de equipo\.json\): la base del diff es dev \(ramas\.dummy\.base\)\./);

  // dummy con prefijo y base propios del equipo.
  git(ws, 'checkout', '-q', '-b', 'release', 'main');
  git(ws, 'checkout', '-q', '-b', 'hotfix/8_Arreglo', 'release');
  const equipoHotfix = conEquipo({ feature: { base: 'dev' }, dummy: { prefijo: 'hotfix/', base: 'release' } });
  r = gate(ws, ['--mode', 'fast', '--only', 'suppressions', '--config', equipoHotfix], env);
  assert.equal(r.json.base, 'release');
  assert.equal(r.json.avisos, undefined);

  // --base manda sobre equipo.json; sin equipo.json legible, los pasos del diff dan error (lo resuelve un humano).
  r = gate(ws, ['--mode', 'fast', '--only', 'suppressions', '--config', equipoHotfix, '--base', 'dev'], env);
  assert.equal(r.json.base, 'dev');
  r = gate(ws, ['--mode', 'fast', '--only', 'suppressions,contrato', '--config', equipoJson('{ roto')], env);
  assert.equal(r.code, 2, r.stdout);
  assert.match(step(r.json, 'suppressions').reason, /^La configuración del equipo \(.*\) no es JSON válido.*base del diff/);
  assert.equal(step(r.json, 'contrato').status, 'error');
  r = gate(ws, ['--mode', 'fast', '--only', 'suppressions', '--config', conEquipo({ feature: { base: '-x' } })], env);
  assert.equal(r.code, 2, r.stdout);
  assert.match(step(r.json, 'suppressions').reason, /^ramas\.feature\.base no es una rama válida en la configuración del equipo \("-x"\)/);
  r = gate(ws, ['--mode', 'fast', '--only', 'suppressions', '--config', equipoJson('{ roto'), '--base', 'main'], env);
  assert.equal(r.json.base, 'main', 'con --base no hace falta equipo.json');
  assert.equal(step(r.json, 'suppressions').status, 'pass');
  // La huella no depende de la base ni de equipo.json.
  assert.equal(gate(ws, ['--fingerprint', '--config', equipoJson('{ roto')], env).code, 0);
});

test('nombres de proyecto repetidos en el perfil: config-error sin correr pasos', () => {
  assert.deepEqual(nombresRepetidos([{ name: 'api' }, { name: 'web' }, { name: 'api' }, { name: 'web' }, { name: 'lib' }]), ['api', 'web']);
  assert.deepEqual(nombresRepetidos([{ name: 'api' }, { name: 'web' }]), []);
  const prof = profile();
  prof.projects.push({ ...prof.projects[0], root: '.' });
  const r = gate(workspace(prof), ['--mode', 'fast']);
  assert.equal(r.code, 2, r.stdout);
  assert.equal(r.json.status, 'config-error');
  assert.match(r.json.error, /^El perfil tiene nombres de proyecto repetidos \(app\).*\/hu:repo-preparar/);
  assert.equal(r.json.steps, undefined);
});

// ───────────────────────────── contrato ─────────────────────────────

const BASE_SPEC = readFileSync(join(CONTRATO, 'base.json'), 'utf8');
const AGREGADO_SPEC = readFileSync(join(CONTRATO, 'solo-agregado.json'), 'utf8');
const YAML_SPEC = readFileSync(join(CONTRATO, 'api.yaml'), 'utf8');
const clon = (texto) => JSON.parse(texto);
const operaciones = (cambios) => cambios.map((c) => `${c.operacion} ${c.ruta}`).sort();
const LISTAR = 'GET /api/v1/polizas';
const CREAR = 'POST /api/v1/polizas';
const OBTENER = 'GET /api/v1/polizas/{id}';
const CATEGORIAS = 'GET /api/v1/categorias';

test('contrato (comparador): el mismo contrato escrito de otra forma, más un endpoint nuevo, no cambia nada', () => {
  // solo-agregado.json reordena claves, renombra schemas (Poliza → PolizaV1, Nodo → NodoCategoria), inlinea un
  // $ref, mueve un header del path item a cada operación, cambia textos y ejemplos y agrega un endpoint v2.
  const r = compararContratos(clon(BASE_SPEC), clon(AGREGADO_SPEC));
  assert.deepEqual(r.cambios, []);
  assert.equal(r.iguales, 4);
  assert.deepEqual(r.nuevos, ['GET /api/v2/polizas/{polizaId}']);
  assert.deepEqual(r.avisos, []);

  // Solo documentación: descripciones, summary, title, ejemplos, externalDocs, false por defecto y el orden de enum y required.
  const doc = clon(BASE_SPEC);
  const listar = doc.paths['/api/v1/polizas'].get;
  listar.summary = 'Listado';
  listar.parameters[1].description = 'Otro texto';
  listar.parameters[1].schema.enum.reverse();
  listar.responses['200'].content['application/json'].example = { items: [{ id: 'x' }] };
  doc.paths['/api/v1/polizas/{id}'].get.deprecated = false;
  doc.paths['/api/v1/polizas/{id}'].get.externalDocs = { url: 'https://docs.example.com/polizas' };
  doc.components.schemas.Persona.title = 'Titular';
  doc.components.schemas.Poliza.required.reverse();
  doc.components.securitySchemes.bearerAuth.description = 'Otro proveedor';
  doc.components.responses.Problema.description = 'Problema';
  assert.deepEqual(compararContratos(clon(BASE_SPEC), doc).cambios, []);

  // Al revés, el endpoint v2 desaparece: eso sí cambia el contrato.
  const inverso = compararContratos(clon(AGREGADO_SPEC), clon(BASE_SPEC));
  assert.deepEqual(inverso.cambios.map((c) => [c.tipo, c.operacion, c.ruta, c.detalle]), [['quitado', 'GET', '/api/v2/polizas/{polizaId}', 'se quitó el endpoint']]);
});

test('contrato (comparador): cualquier cambio en un endpoint que ya existía cuenta, aunque sea aditivo o llegue por un component compartido', () => {
  const casos = [
    ['campo opcional nuevo en un schema compartido', (d) => { d.components.schemas.Persona.properties.apellido = { type: 'string', maxLength: 100 }; }, [LISTAR, CREAR, OBTENER]],
    ['una propiedad llamada description sí es contrato', (d) => { d.components.schemas.Problema.properties.description.maxLength = 501; }, [LISTAR, CREAR, OBTENER]],
    ['parámetro de query que pasa a obligatorio', (d) => { d.paths['/api/v1/polizas'].get.parameters[0].required = true; }, [LISTAR]],
    ['valor nuevo en un enum', (d) => { d.paths['/api/v1/polizas'].get.parameters[1].schema.enum.push('SUSPENDIDA'); }, [LISTAR]],
    ['header del path item que se quita', (d) => { delete d.paths['/api/v1/polizas'].parameters; }, [LISTAR, CREAR]],
    ['código de respuesta nuevo', (d) => { d.paths['/api/v1/polizas'].post.responses['409'] = { $ref: '#/components/responses/Problema' }; }, [CREAR]],
    ['request body que deja de ser obligatorio', (d) => { d.paths['/api/v1/polizas'].post.requestBody.required = false; }, [CREAR]],
    ['additionalProperties: false que se quita', (d) => { delete d.components.schemas.NuevaPoliza.additionalProperties; }, [CREAR]],
    ['otro media type', (d) => {
      const r200 = d.paths['/api/v1/polizas/{id}'].get.responses['200'];
      r200.content = { 'application/xml': r200.content['application/json'] };
    }, [OBTENER]],
    ['endpoint deprecado', (d) => { d.paths['/api/v1/polizas/{id}'].get.deprecated = true; }, [OBTENER]],
    ['operationId renombrado', (d) => { d.paths['/api/v1/polizas/{id}'].get.operationId = 'getPoliza'; }, [OBTENER]],
    ['endpoint público que pasa a heredar la seguridad global', (d) => { delete d.paths['/api/v1/categorias'].get.security; }, [CATEGORIAS]],
    ['definición del esquema de seguridad', (d) => { d.components.securitySchemes.bearerAuth.bearerFormat = 'opaque'; }, [LISTAR, CREAR, OBTENER]],
    ['seguridad global que se quita', (d) => { delete d.security; }, [LISTAR, CREAR, OBTENER]],
    ['schema recursivo que apunta a otro lado', (d) => { d.components.schemas.Nodo.properties.categoria = { $ref: '#/components/schemas/Persona' }; }, [CATEGORIAS]],
    ['maxLength del error compartido', (d) => { d.components.schemas.Problema.properties.title.maxLength = 300; }, [LISTAR, CREAR, OBTENER]],
  ];
  for (const [nombre, mutar, esperadas] of casos) {
    const nuevo = clon(BASE_SPEC);
    mutar(nuevo);
    const r = compararContratos(clon(BASE_SPEC), nuevo);
    assert.deepEqual(operaciones(r.cambios), [...esperadas].sort(), nombre);
    assert.ok(r.cambios.every((c) => c.tipo === 'cambiado' && c.detalle), nombre);
    assert.deepEqual(r.nuevos, [], nombre);
  }

  // El detalle dice dónde cambió, con los $ref resueltos (Persona está en dos propiedades de Poliza).
  const persona = clon(BASE_SPEC);
  persona.components.schemas.Persona.properties.apellido = { type: 'string', maxLength: 100 };
  const detalle = compararContratos(clon(BASE_SPEC), persona).cambios.find((c) => c.ruta === '/api/v1/polizas/{id}').detalle;
  assert.equal(detalle, [
    'se agregó responses.200.content.application/json.schema.properties.beneficiarios.items.properties.apellido',
    'se agregó responses.200.content.application/json.schema.properties.titular.properties.apellido',
  ].join('; '));

  // Quitar un endpoint.
  const sinPost = clon(BASE_SPEC);
  delete sinPost.paths['/api/v1/polizas'].post;
  assert.deepEqual(compararContratos(clon(BASE_SPEC), sinPost).cambios, [{ tipo: 'quitado', operacion: 'POST', ruta: '/api/v1/polizas', detalle: 'se quitó el endpoint' }]);

  // Renombrar el parámetro de ruta: es el mismo endpoint para un cliente, y el cambio se ve en sus parámetros.
  const renombrado = clon(BASE_SPEC);
  const item = renombrado.paths['/api/v1/polizas/{id}'];
  delete renombrado.paths['/api/v1/polizas/{id}'];
  item.get.parameters[0].name = 'polizaId';
  renombrado.paths['/api/v1/polizas/{polizaId}'] = item;
  const r = compararContratos(clon(BASE_SPEC), renombrado);
  assert.deepEqual(r.cambios.map((c) => [c.tipo, c.operacion, c.ruta]), [['cambiado', 'GET', '/api/v1/polizas/{id}']]);
  assert.match(r.cambios[0].detalle, /parameters\.path:/);
  assert.deepEqual(r.nuevos, []);
});

test('contrato (comparador): $ref en ciclo, roto o externo no cuelgan ni pasan en silencio; Swagger 2.0', () => {
  const doc = (raiz, schemas, paths = {}) => ({
    openapi: '3.0.3',
    paths: {
      '/v1/arbol': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { $ref: `#/components/schemas/${raiz}` } } } } } } },
      ...paths,
    },
    components: { schemas },
  });
  const recursivo = (nombre, hijo = nombre) => ({ [nombre]: { type: 'object', properties: { hijos: { type: 'array', maxItems: 10, items: { $ref: `#/components/schemas/${hijo}` } } } } });

  // Ciclo directo (A → A) y ciclo solo de $ref (A → B → A): terminan.
  let r = compararContratos(doc('A', recursivo('A')), doc('A', recursivo('A')));
  assert.deepEqual([r.cambios, r.iguales], [[], 1]);
  const soloRefs = doc('A', { A: { $ref: '#/components/schemas/B' }, B: { $ref: '#/components/schemas/A' } });
  r = compararContratos(soloRefs, structuredClone(soloRefs));
  assert.deepEqual([r.cambios, r.iguales], [[], 1]);

  // Renombrar un schema recursivo no cambia el contrato; cambiar a dónde apunta el ciclo, sí.
  assert.deepEqual(compararContratos(doc('A', recursivo('A')), doc('Nodo', recursivo('Nodo'))).cambios, []);
  const otro = doc('A', { ...recursivo('A', 'Hoja'), Hoja: { type: 'object', properties: { id: { type: 'string', maxLength: 10 } } } });
  assert.deepEqual(operaciones(compararContratos(doc('A', recursivo('A')), otro).cambios), ['GET /v1/arbol']);

  // $ref roto: se avisa (y no se confunde con un schema vacío).
  const roto = doc('NoExiste', {});
  r = compararContratos(roto, structuredClone(roto));
  assert.deepEqual(r.cambios, []);
  assert.deepEqual(r.avisos, ['$ref que no existe en el spec: #/components/schemas/NoExiste']);
  assert.deepEqual(operaciones(compararContratos(doc('A', { A: { type: 'object' } }), doc('NoExiste', {})).cambios), ['GET /v1/arbol']);

  // $ref externo: no se sigue; se compara su texto y se avisa. Lo mismo un path item externo.
  const externo = (destino) => doc('A', { A: { $ref: destino } }, { '/v1/otro': { $ref: 'paths.yaml#/otro' } });
  r = compararContratos(externo('comunes.yaml#/Poliza'), externo('comunes.yaml#/Poliza'));
  assert.deepEqual(r.cambios, []);
  assert.deepEqual(r.avisos.sort(), [
    '$ref externo sin resolver (se compara el texto del $ref): comunes.yaml#/Poliza',
    'path item con $ref externo sin resolver (sus operaciones no se comparan): /v1/otro → paths.yaml#/otro',
  ]);
  assert.deepEqual(operaciones(compararContratos(externo('comunes.yaml#/Poliza'), externo('comunes.yaml#/PolizaV2')).cambios), ['GET /v1/arbol']);

  // Path item local por $ref: se resuelve.
  const porRef = doc('A', { A: { type: 'object' } });
  porRef.paths['/v1/alias'] = { $ref: '#/paths/~1v1~1arbol' };
  r = compararContratos(porRef, structuredClone(porRef));
  assert.deepEqual([r.cambios, r.iguales, r.avisos], [[], 2, []]);

  // Swagger 2.0: definitions y securityDefinitions; la descripción de un scope no es contrato, el scope sí.
  const swagger = (scopes, requeridos, tipoId = 'string') => ({
    swagger: '2.0',
    securityDefinitions: { oauth: { type: 'oauth2', flow: 'implicit', authorizationUrl: 'https://login.example.com', scopes } },
    security: [{ oauth: requeridos }],
    paths: { '/v1/polizas': { get: { parameters: [{ name: 'q', in: 'query', type: 'string' }], responses: { 200: { description: 'ok', schema: { $ref: '#/definitions/Poliza' } } } } } },
    definitions: { Poliza: { type: 'object', properties: { id: { type: tipoId } } } },
  });
  const v1 = swagger({ leer: 'Leer pólizas' }, ['leer']);
  assert.deepEqual(compararContratos(v1, swagger({ leer: 'Consultar pólizas' }, ['leer'])).cambios, []);
  assert.equal(compararContratos(v1, swagger({ leer: 'x', escribir: 'y' }, ['leer'])).cambios.length, 1);
  assert.equal(compararContratos(v1, swagger({ leer: 'x', escribir: 'y' }, ['leer', 'escribir'])).cambios.length, 1);
  assert.equal(compararContratos(v1, swagger({ leer: 'Leer pólizas' }, ['leer'], 'integer')).cambios.length, 1);
});

test('contrato (comparador): discriminator.mapping se resuelve como $ref (herencia por allOf de NSwag y Swashbuckle)', () => {
  // El endpoint referencia solo la base; los subtipos se alcanzan únicamente por el mapping.
  const spec = (auto, mapping = { Auto: '#/components/schemas/SiniestroAuto' }, nombreAuto = 'SiniestroAuto') => ({
    openapi: '3.0.3',
    paths: { '/api/v1/siniestros/{id}': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Siniestro' } } } } } } } },
    components: {
      schemas: {
        Siniestro: { type: 'object', required: ['tipo'], properties: { tipo: { type: 'string' } }, discriminator: { propertyName: 'tipo', mapping } },
        [nombreAuto]: { allOf: [{ $ref: '#/components/schemas/Siniestro' }, { type: 'object', properties: auto }] },
      },
    },
  });
  const patente = { patente: { type: 'string', maxLength: 10 } };
  let r = compararContratos(spec(patente), spec(patente));
  assert.deepEqual([r.cambios, r.iguales, r.avisos], [[], 1, []]);

  // Cambiar el subtipo (se quita patente y aparece matricula integer): es un cambio del endpoint.
  r = compararContratos(spec(patente), spec({ matricula: { type: 'integer' } }));
  assert.deepEqual(operaciones(r.cambios), ['GET /api/v1/siniestros/{id}']);
  assert.match(r.cambios[0].detalle, /discriminator\.mapping\.Auto\.allOf\[1\]\.properties/, r.cambios[0].detalle);

  // Renombrar el subtipo, o escribir el mapping con el nombre del schema en vez del $ref, no cambia el contrato.
  assert.deepEqual(compararContratos(spec(patente), spec(patente, { Auto: '#/components/schemas/SiniestroVehiculo' }, 'SiniestroVehiculo')).cambios, []);
  assert.deepEqual(compararContratos(spec(patente), spec(patente, { Auto: 'SiniestroAuto' })).cambios, []);
  // Un valor nuevo en el mapping, o un mapping que apunta a otro schema, sí.
  assert.equal(compararContratos(spec(patente), spec(patente, { Auto: '#/components/schemas/SiniestroAuto', Moto: '#/components/schemas/SiniestroAuto' })).cambios.length, 1);
  const otro = spec(patente, { Auto: '#/components/schemas/Siniestro' });
  assert.equal(compararContratos(spec(patente), otro).cambios.length, 1);
  // Un mapping que apunta a un schema que no existe: se avisa.
  r = compararContratos(spec(patente, { Auto: 'NoExiste' }), spec(patente, { Auto: 'NoExiste' }));
  assert.deepEqual([r.cambios, r.avisos], [[], ['$ref que no existe en el spec: #/components/schemas/NoExiste']]);
  // Un nombre con punto es un schema si existe (Siniestro.Auto); si no, una referencia externa, que se avisa.
  assert.deepEqual(compararContratos(spec(patente), spec(patente, { Auto: 'Siniestro.Auto' }, 'Siniestro.Auto')).cambios, []);
  r = compararContratos(spec(patente, { Auto: 'comunes.json' }), spec(patente, { Auto: 'comunes.json' }));
  assert.deepEqual([r.cambios, r.avisos], [[], ['$ref externo sin resolver (se compara el texto del $ref): comunes.json']]);
});

test('contrato (comparador): en OpenAPI 3.1 los hermanos de $ref cuentan; en 3.0 no', () => {
  const spec = (version, moneda) => ({
    openapi: version,
    paths: { '/v1/primas': { get: { parameters: [{ name: 'moneda', in: 'query', schema: moneda }], responses: { 200: { description: 'ok' } } } } },
    components: { schemas: { Moneda: { type: 'string', maxLength: 3 } } },
  });
  const ref = { $ref: '#/components/schemas/Moneda' };
  for (const [antes, despues] of [
    [{ ...ref, default: 'CLP' }, { ...ref, default: 'USD', deprecated: true }],
    [{ ...ref, default: 'CLP' }, { ...ref, default: 'CLP', enum: ['CLP'] }],
    [{ ...ref }, { ...ref, maxLength: 2 }],
  ]) {
    const r = compararContratos(spec('3.1.0', antes), spec('3.1.0', despues));
    assert.deepEqual(operaciones(r.cambios), ['GET /v1/primas'], JSON.stringify(despues));
    assert.deepEqual(compararContratos(spec('3.0.3', antes), spec('3.0.3', despues)).cambios, [], `3.0 ignora los hermanos: ${JSON.stringify(despues)}`);
  }
  // Solo documentación junto al $ref (description, $comment, deprecated: false): no cambia nada.
  assert.deepEqual(compararContratos(spec('3.1.0', ref), spec('3.1.0', { ...ref, description: 'Moneda ISO 4217', $comment: 'ISO', deprecated: false })).cambios, []);
  // El detalle dice qué hermano cambió y, si cambió el destino, lo muestra bajo $ref.
  assert.equal(compararContratos(spec('3.1.0', { ...ref, default: 'CLP' }), spec('3.1.0', { ...ref, default: 'USD' })).cambios[0].detalle, 'cambió parameters.query:moneda.schema.default');
  const otraMoneda = spec('3.1.0', { ...ref, default: 'CLP' });
  otraMoneda.components.schemas.Moneda.maxLength = 4;
  assert.equal(compararContratos(spec('3.1.0', { ...ref, default: 'CLP' }), otraMoneda).cambios[0].detalle, 'cambió parameters.query:moneda.schema.$ref.maxLength');
  // Los hermanos que no cambian, tampoco.
  assert.deepEqual(compararContratos(spec('3.1.0', { ...ref, default: 'CLP' }), spec('3.1.1', { default: 'CLP', ...ref })).cambios, []);
});

test('contrato (comparador): servers (3.x) y basePath, consumes y produces (Swagger 2.0) son parte de cada endpoint', () => {
  const v3 = (servers, item = {}) => ({
    openapi: '3.0.3', ...(servers ? { servers } : {}),
    paths: { '/polizas': { ...item, get: { responses: { 200: { description: 'ok' } } } }, '/clientes': { get: { responses: { 200: { description: 'ok' } } } } },
  });
  const base = v3([{ url: 'https://api.example.com/seguros/v1', description: 'prod' }]);
  const cambia = (nuevo) => operaciones(compararContratos(base, nuevo).cambios);
  assert.deepEqual(cambia(v3([{ url: 'https://api.example.com/seguros/v2' }])), ['GET /clientes', 'GET /polizas']);
  // El host varía por entorno: no cuenta. Tampoco la barra final ni la descripción.
  assert.deepEqual(cambia(v3([{ url: 'https://qa.example.com/seguros/v1/' }])), []);
  assert.deepEqual(cambia(v3([{ url: 'http://localhost:5000/seguros/v1', description: 'local' }])), []);
  // Variables del server con su default.
  assert.deepEqual(cambia(v3([{ url: 'https://{entorno}.example.com/seguros/{version}', variables: { entorno: { default: 'api' }, version: { default: 'v1' } } }])), []);
  assert.deepEqual(cambia(v3([{ url: 'https://api.example.com/seguros/{version}', variables: { version: { default: 'v2' } } }])), ['GET /clientes', 'GET /polizas']);
  // servers del path item o de la operación mandan sobre los globales.
  assert.deepEqual(cambia(v3(base.servers, { servers: [{ url: 'https://otro.example.com/legacy' }] })), ['GET /polizas']);
  assert.deepEqual(cambia(v3(base.servers, { servers: [{ url: 'https://otro.example.com/seguros/v1' }] })), []);
  // Sin servers es "/": agregarlos con una ruta cambia la URL de todos los endpoints.
  assert.deepEqual(operaciones(compararContratos(v3(null), v3([{ url: 'https://api.example.com' }])).cambios), []);
  assert.deepEqual(operaciones(compararContratos(v3(null), v3([{ url: '/api' }])).cambios), ['GET /clientes', 'GET /polizas']);

  // Swagger 2.0: basePath, y consumes y produces efectivos (los de la operación o, si no tiene, los globales).
  const v2 = (extra = {}, op = {}) => ({
    swagger: '2.0', host: 'api.example.com', basePath: '/api', consumes: ['application/json'], produces: ['application/json'], ...extra,
    paths: { '/polizas': { post: { parameters: [{ name: 'b', in: 'body', schema: { type: 'object' } }], responses: { 200: { description: 'ok' } }, ...op } } },
  });
  const cambia2 = (nuevo, antes = v2()) => operaciones(compararContratos(antes, nuevo).cambios);
  assert.deepEqual(cambia2(v2({ host: 'qa.example.com' })), []);
  assert.deepEqual(cambia2(v2({ basePath: '/api/v2' })), ['POST /polizas']);
  assert.deepEqual(cambia2(v2({ produces: ['application/xml'] })), ['POST /polizas']);
  assert.deepEqual(cambia2(v2({ consumes: ['application/xml'] })), ['POST /polizas']);
  assert.deepEqual(cambia2(v2({ produces: ['application/xml', 'application/json'] }), v2({ produces: ['application/json', 'application/xml'] })), [], 'el orden no cuenta');
  // La operación declara los suyos: el global ya no la afecta; los mismos que el global, sin cambio.
  assert.deepEqual(cambia2(v2({ produces: ['application/xml'] }, { produces: ['application/json'] }), v2({}, { produces: ['application/json'] })), []);
  assert.deepEqual(cambia2(v2({}, { produces: ['application/json'] })), []);
  // consumes solo aplica a una operación con cuerpo (in: body o formData); produces, a todas.
  const sinCuerpo = { parameters: [{ name: 'q', in: 'query', type: 'string' }] };
  assert.deepEqual(cambia2(v2({ consumes: ['application/xml'] }, sinCuerpo), v2({}, sinCuerpo)), []);
  assert.deepEqual(cambia2(v2({ produces: ['application/xml'] }, sinCuerpo), v2({}, sinCuerpo)), ['POST /polizas']);
  assert.match(compararContratos(v2(), v2({ basePath: '/api/v2/' })).cambios[0].detalle, /^cambió basePath$/);
});

test('contrato (comparador): grafos de schemas muy conectados se comparan sin explosión (pares visitados)', () => {
  // n schemas en anillo, cada uno referencia a los `k` siguientes: expandir cada camino es exponencial.
  const anillo = (n, k, extra = {}) => {
    const schemas = {};
    for (let i = 0; i < n; i++) {
      const props = { id: { type: 'string', maxLength: 36 } };
      for (let d = 1; d <= k; d++) props[`r${d}`] = { $ref: `#/components/schemas/E${(i + d) % n}` };
      schemas[`E${i}`] = { type: 'object', properties: props, ...extra[`E${i}`] };
    }
    const paths = {};
    for (let i = 0; i < n; i += 5) paths[`/v1/e${i}`] = { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { $ref: `#/components/schemas/E${i}` } } } } } } };
    return { openapi: '3.0.3', paths, components: { schemas } };
  };
  let t = Date.now();
  let r = compararContratos(anillo(40, 3), anillo(40, 3));
  assert.deepEqual([r.cambios, r.iguales], [[], 8]);
  assert.ok(Date.now() - t < 3000, `tardó ${Date.now() - t} ms`);
  // Un cambio en un solo schema se ve en todos los endpoints (todos lo alcanzan por el anillo).
  t = Date.now();
  r = compararContratos(anillo(40, 3), anillo(40, 3, { E17: { required: ['id'] } }));
  assert.equal(r.cambios.length, 8);
  assert.ok(r.cambios.every((c) => c.detalle), JSON.stringify(r.cambios));
  assert.ok(Date.now() - t < 3000, `tardó ${Date.now() - t} ms`);

  // Árbol bidireccional (padre e hijos[]) de 60 entidades con 20 relaciones cruzadas, renombradas en el nuevo.
  const arbol = (prefijo, cambio = false) => {
    const schemas = {};
    const nombre = (i) => `${prefijo}${i}`;
    for (let i = 0; i < 60; i++) {
      const props = { id: { type: 'integer' } };
      if (i > 0) props.padre = { $ref: `#/components/schemas/${nombre(Math.floor((i - 1) / 2))}` };
      const hijos = [2 * i + 1, 2 * i + 2].filter((h) => h < 60);
      if (hijos.length) props.hijos = { type: 'array', items: { oneOf: hijos.map((h) => ({ $ref: `#/components/schemas/${nombre(h)}` })) } };
      if (i < 20) props.cruzada = { $ref: `#/components/schemas/${nombre((i * 7 + 13) % 60)}` };
      if (cambio && i === 59) props.id = { type: 'string' };
      schemas[nombre(i)] = { type: 'object', properties: props };
    }
    return { openapi: '3.0.3', paths: { '/v1/raiz': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { $ref: `#/components/schemas/${nombre(0)}` } } } } } } } }, components: { schemas } };
  };
  t = Date.now();
  assert.deepEqual(compararContratos(arbol('Ent'), arbol('Entidad')).cambios, []);
  assert.deepEqual(operaciones(compararContratos(arbol('Ent'), arbol('Entidad', true)).cambios), ['GET /v1/raiz']);
  assert.ok(Date.now() - t < 3000, `tardó ${Date.now() - t} ms`);
});

test('contrato (comparador): un subschema que cambia y otro endpoint que lo alcanza por un ciclo, también cambia', () => {
  // GET /a devuelve A y GET /b devuelve B; A → B → A. Cambia un campo propio de A: los dos endpoints cambian,
  // aunque al comparar /a el par (B, B) se haya visto mientras (A, A) estaba en curso.
  const spec = (maxLength) => ({
    openapi: '3.0.3',
    paths: {
      '/a': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/A' } } } } } } },
      '/b': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/B' } } } } } } },
    },
    components: { schemas: {
      A: { type: 'object', properties: { b: { $ref: '#/components/schemas/B' }, nombre: { type: 'string', maxLength } } },
      B: { type: 'object', properties: { a: { $ref: '#/components/schemas/A' } } },
    } },
  });
  const r = compararContratos(spec(10), spec(20));
  assert.deepEqual(operaciones(r.cambios), ['GET /a', 'GET /b']);
  assert.equal(r.cambios.find((c) => c.ruta === '/b').detalle, 'cambió responses.200.content.application/json.schema.properties.a.properties.nombre.maxLength');
  // Y el schema en línea en vez de por $ref (o al revés) no cambia nada, aunque sea recursivo.
  const inline = spec(10);
  inline.paths['/b'].get.responses[200].content['application/json'].schema = { type: 'object', properties: { a: { $ref: '#/components/schemas/A' } } };
  assert.deepEqual(compararContratos(spec(10), inline).cambios, []);
  assert.deepEqual(compararContratos(inline, spec(10)).cambios, []);
});

test('contrato (comparador): un "iguales" que se apoyó en un par que resultó distinto se descarta (oneOf reordenado)', () => {
  // R = oneOf [A, B] en la base y [B, A] en el nuevo. Al probar el par (A, B), el par (C, D) se da por igual
  // mientras (A, B) y (R, R) están en curso; después (A, B) resulta distinto. GET /c devuelve C en la base y D en
  // el nuevo: C apunta a A y D a B, así que cambió, aunque (C, D) se haya visto "igual" durante GET /r.
  const ref = (n) => ({ $ref: `#/components/schemas/${n}` });
  const ok = (schema) => ({ get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema } } } } } });
  const spec = (orden, devuelveC) => ({
    openapi: '3.0.3',
    paths: { '/r': ok(ref('R')), '/c': ok(ref(devuelveC)) },
    components: { schemas: {
      R: { oneOf: orden.map(ref) },
      A: { type: 'object', properties: { c: ref('C'), tipo: { type: 'string', enum: ['a'] } } },
      B: { type: 'object', properties: { c: ref('D'), tipo: { type: 'string', enum: ['b'] } } },
      C: { type: 'object', properties: { a: ref('A'), r: ref('R') } },
      D: { type: 'object', properties: { a: ref('B'), r: ref('R') } },
    } },
  });
  const r = compararContratos(spec(['A', 'B'], 'C'), spec(['B', 'A'], 'D'));
  assert.deepEqual(operaciones(r.cambios), ['GET /c']);
  assert.match(r.cambios[0].detalle, /properties\.a\.properties\.(c|tipo)/, r.cambios[0].detalle);
  assert.equal(r.iguales, 1);
  // Sin el cambio de /c, todo igual.
  assert.deepEqual(compararContratos(spec(['A', 'B'], 'C'), spec(['B', 'A'], 'C')).cambios, []);
});

test('contrato (comparador): una cadena de schemas muy profunda no revienta la pila: en el gate corre en un hilo con más pila', { skip: noGit }, () => {
  const cadena = (n, maxLength = 10) => {
    const schemas = {};
    for (let i = 0; i < n; i++) schemas[`S${i}`] = { type: 'object', properties: i + 1 < n ? { sig: { $ref: `#/components/schemas/S${i + 1}` } } : { fin: { type: 'string', maxLength } } };
    return { openapi: '3.0.3', info: { title: 'x', version: '1' }, paths: { '/v1/x': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/S0' } } } } } } } }, components: { schemas } };
  };
  // Llamado directo, en el hilo principal: si la pila no alcanza, error de contrato (no una excepción suelta).
  assert.throws(() => compararContratos(cadena(50_000), cadena(50_000)), /demasiada profundidad para el comparador propio: instala oasdiff/);

  const ws = workspace(profile({ openapiSpecs: ['app/api.json'] }), { 'app/api.json': JSON.stringify(cadena(5000)) });
  gitRepo(ws);
  git(ws, 'checkout', '-q', '-b', 'feature/1_Profundo');
  const env = envWithPath(NODE_ONLY, GIT_DIR); // sin oasdiff
  let r = gate(ws, ['--mode', 'fast', '--only', 'contrato', '--base', 'main'], env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(step(r.json, 'contrato').reason, '1 endpoint existente sin cambios contra main');
  writeFileSync(join(ws, 'app/api.json'), JSON.stringify(cadena(5000, 20)));
  r = gate(ws, ['--mode', 'fast', '--only', 'contrato', '--base', 'main'], env);
  assert.equal(r.code, 1, r.stdout);
  assert.match(step(r.json, 'contrato').tail[0], /^app\/api\.json: GET \/v1\/x: cambió responses\.200\.content\.application\/json\.schema\.properties\.sig\.properties\.sig\./);
});

test('contrato (paso del gate): cada spec contra su versión en el merge-base; JSON con el comparador propio, YAML sin oasdiff es error', { skip: noGit }, () => {
  const ws = workspace(profile({ openapiSpecs: ['app/openapi/api.json'] }), { 'app/openapi/api.json': BASE_SPEC });
  gitRepo(ws);
  git(ws, 'checkout', '-q', '-b', 'feature/1_Contrato');
  const env = envWithPath(NODE_ONLY, GIT_DIR); // sin oasdiff
  const contrato = (cwd = ws, extra = []) => gate(cwd, ['--mode', 'fast', '--only', 'contrato', ...extra], env);
  const spec = (texto) => writeFileSync(join(ws, 'app/openapi/api.json'), texto);

  let r = contrato();
  assert.equal(r.code, 0, r.stdout);
  let c = step(r.json, 'contrato', 'app');
  assert.deepEqual([c.status, c.herramienta, c.reason], ['pass', 'comparador', '4 endpoints existentes sin cambios contra main']);

  // El mismo contrato escrito de otra forma más un endpoint nuevo, sin commitear y después commiteado: pasa.
  spec(AGREGADO_SPEC);
  r = contrato();
  assert.equal(r.code, 0, r.stdout);
  c = step(r.json, 'contrato', 'app');
  assert.equal(c.reason, '4 endpoints existentes sin cambios contra main; 1 endpoint nuevo');
  assert.deepEqual(c.nuevos, ['GET /api/v2/polizas/{polizaId}']);
  git(ws, 'commit', '-q', '-am', 'v2');
  assert.equal(contrato().code, 0, 'commiteado en la rama: el merge-base sigue siendo main');

  // Un campo nuevo en un schema que usan endpoints existentes: fail, con el detalle de cada uno.
  const cambiado = clon(AGREGADO_SPEC);
  cambiado.components.schemas.PolizaV1.properties.prima = { type: 'number', format: 'double' };
  spec(JSON.stringify(cambiado, null, 2));
  r = contrato();
  assert.equal(r.code, 1, r.stdout);
  c = step(r.json, 'contrato', 'app');
  assert.equal(c.status, 'fail');
  assert.equal(c.reason, '3 cambios en endpoints que ya existían en main: su contrato no se cambia, solo se agregan endpoints nuevos');
  assert.ok(c.tail.includes('app/openapi/api.json: GET /api/v1/polizas/{id}: se agregó responses.200.content.application/json.schema.properties.prima'), c.tail.join('\n'));
  assert.deepEqual(c.tail.map((l) => l.split(': ')[1]).sort(), [CREAR, LISTAR, OBTENER].sort());

  // Desde una subcarpeta, y con --base manda la base indicada (HEAD ya tiene el endpoint v2).
  assert.equal(contrato(join(ws, 'app', 'openapi')).code, 1);
  r = contrato(ws, ['--base', 'HEAD']);
  assert.equal(step(r.json, 'contrato').reason, '3 cambios en endpoints que ya existían en HEAD: su contrato no se cambia, solo se agregan endpoints nuevos');

  // El spec actual roto: fail (lo arregla el agente).
  spec('{ "openapi": "3.0.3", ');
  r = contrato();
  assert.equal(r.code, 1, r.stdout);
  assert.match(step(r.json, 'contrato').tail[0], /^app\/openapi\/api\.json: no es JSON válido/);

  // YAML sin oasdiff: error (lo resuelve un humano). Un spec que no estaba en la base pasa.
  const yaml = workspace(profile({ openapiSpecs: ['app/api.yaml', 'app/nuevo.json'] }), { 'app/api.yaml': YAML_SPEC });
  gitRepo(yaml);
  write(yaml, { 'app/nuevo.json': BASE_SPEC });
  r = contrato(yaml);
  assert.equal(r.code, 2, r.stdout);
  c = step(r.json, 'contrato');
  assert.equal(c.status, 'error');
  assert.match(c.reason, /^1 spec no se pudo comparar con main \(lo resuelve un humano\)$/);
  assert.match(c.tail[0], /^app\/api\.yaml es YAML y oasdiff no está en el PATH: .*Instala oasdiff/);
  write(yaml, { '.ai/repo-profile.json': profile({ openapiSpecs: ['app/nuevo.json'] }) });
  r = contrato(yaml);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(step(r.json, 'contrato').reason, 'app/nuevo.json no estaba en main (todo es nuevo)');

  // El spec del perfil no existe: error.
  write(yaml, { '.ai/repo-profile.json': profile({ openapiSpecs: ['app/no-existe.json'] }) });
  r = contrato(yaml);
  assert.equal(r.code, 2);
  assert.match(step(r.json, 'contrato').tail[0], /^app\/no-existe\.json: no existe/);

  // Sin base del diff: skipped con el motivo.
  const trunk = workspace(profile({ openapiSpecs: ['app/api.json'] }), { 'app/api.json': BASE_SPEC });
  git(trunk, 'init', '-q', '-b', 'trunk');
  git(trunk, 'add', '-A');
  git(trunk, 'commit', '-q', '-m', 'base');
  c = step(contrato(trunk).json, 'contrato');
  assert.deepEqual([c.status, c.reason], ['skipped', 'sin base: no existe origin/develop, develop, origin/main ni main (pasar --base)']);
});

// oasdiff falso: registra sus argumentos y el spec base que recibió, e imprime lo que diga OASDIFF_SALIDA.
const OASDIFF_FALSO = `
  const fs = require('fs');
  const args = process.argv.slice(2);
  fs.writeFileSync(process.env.OASDIFF_REGISTRO, JSON.stringify({ args, base: fs.readFileSync(args[1], 'utf8') }));
  if (process.env.OASDIFF_ERROR) console.error(process.env.OASDIFF_ERROR);
  process.stdout.write(process.env.OASDIFF_SALIDA || '');
  process.exitCode = Number(process.env.OASDIFF_CODIGO || 0);`;

test('contrato con oasdiff en el PATH: manda su changelog contra el spec de la base y solo pasa endpoint-added', { skip: noGit }, () => {
  const ws = workspace(profile({ openapiSpecs: ['app/api.yaml'] }), { 'app/api.yaml': YAML_SPEC });
  gitRepo(ws);
  write(ws, { 'app/api.yaml': `${YAML_SPEC}  /api/v2/polizas/{polizaId}:\n    get:\n      responses:\n        '200':\n          description: ok\n` });
  const bin = mkdtempSync(join(tmpdir(), 'gate-bin-'));
  fakeTool(bin, 'oasdiff', OASDIFF_FALSO);
  const registro = join(bin, 'registro.json');
  const contrato = (vars = {}) => gate(ws, ['--mode', 'fast', '--only', 'contrato'], { ...envWithPath(bin, NODE_ONLY, GIT_DIR), OASDIFF_REGISTRO: registro, ...vars });
  const agregado = { id: 'endpoint-added', text: 'endpoint added', level: 1, operation: 'GET', path: '/api/v2/polizas/{polizaId}', source: 'app/api.yaml' };
  const quitado = { id: 'response-property-removed', text: "removed the optional property 'numero' from the response with the '200' status", level: 2, operation: 'GET', path: '/api/v1/polizas/{id}' };

  // Sin entradas (oasdiff no imprime nada): pasa. Recibe el spec de la base (de git, no el del árbol) y el actual.
  let r = contrato();
  assert.equal(r.code, 0, r.stdout);
  let c = step(r.json, 'contrato', 'app');
  assert.deepEqual([c.status, c.herramienta, c.reason], ['pass', 'oasdiff', 'oasdiff: sin cambios en los endpoints que ya existían en main']);
  const llamada = readJson(registro);
  assert.deepEqual([llamada.args[0], ...llamada.args.slice(3)], ['changelog', '-f', 'json']);
  assert.match(llamada.args[1], /base-0\.yaml$/);
  assert.ok(llamada.args[2].endsWith(join('app', 'api.yaml')), llamada.args[2]);
  assert.equal(llamada.base, YAML_SPEC);

  // Solo endpoint-added: pasa y lista el endpoint nuevo. Un array vacío o "null" también pasan.
  r = contrato({ OASDIFF_SALIDA: JSON.stringify([agregado]) });
  assert.equal(r.code, 0, r.stdout);
  c = step(r.json, 'contrato', 'app');
  assert.deepEqual(c.nuevos, ['GET /api/v2/polizas/{polizaId}']);
  assert.equal(c.reason, 'oasdiff: sin cambios en los endpoints que ya existían en main; 1 endpoint nuevo');
  assert.equal(contrato({ OASDIFF_SALIDA: '[]' }).code, 0);
  assert.equal(contrato({ OASDIFF_SALIDA: 'null' }).code, 0);

  // Cualquier otra entrada, aunque sea de nivel INFO o WARN: fail.
  r = contrato({ OASDIFF_SALIDA: JSON.stringify([agregado, quitado]) });
  assert.equal(r.code, 1, r.stdout);
  c = step(r.json, 'contrato', 'app');
  assert.equal(c.status, 'fail');
  assert.deepEqual(c.tail, ["app/api.yaml: GET /api/v1/polizas/{id}: [response-property-removed] removed the optional property 'numero' from the response with the '200' status"]);
  r = contrato({ OASDIFF_SALIDA: JSON.stringify({ changes: [{ ...quitado, id: 'request-parameter-enum-value-added', level: 1 }] }) });
  assert.equal(r.code, 1, 'también el formato { changes: [...] }');

  // oasdiff falla o imprime algo que no es JSON: error, no fail.
  r = contrato({ OASDIFF_CODIGO: '1', OASDIFF_ERROR: 'Error: failed to load base spec' });
  assert.equal(r.code, 2, r.stdout);
  c = step(r.json, 'contrato', 'app');
  assert.equal(c.status, 'error');
  assert.equal(c.tail[0], 'app/api.yaml: oasdiff changelog terminó con 1 (error de la herramienta o del spec)');
  assert.ok(c.tail.includes('Error: failed to load base spec'), c.tail.join('\n'));
  r = contrato({ OASDIFF_SALIDA: 'no soy JSON' });
  assert.equal(r.code, 2);
  assert.equal(step(r.json, 'contrato').tail[0], 'app/api.yaml: oasdiff changelog terminó con 0 sin un JSON que se pueda leer (error de la herramienta o del spec)');
});

// ───────────────────────────── cobertura ─────────────────────────────

const redondo = (n) => Math.round(n * 100) / 100;
// Map archivo → Map línea → hits, como objeto (para deepEqual).
const detalle = (archivos) => Object.fromEntries([...archivos].map(([f, lineas]) => [f, Object.fromEntries(lineas)]));
const fxCobertura = (f) => readFileSync(join(COBERTURA, f), 'utf8');

test('cobertura: lectores de Cobertura (lines-covered/lines-valid o line-rate), lcov (LF y LH) e Istanbul (total.lines.pct)', () => {
  const { archivos: detalleCob, ...cob } = parsearCobertura(fxCobertura('coverage.cobertura.xml'));
  assert.deepEqual({ ...cob, porcentaje: redondo(cob.porcentaje) }, { formato: 'cobertura', cubiertas: 12, totales: 14, porcentaje: 85.71 });
  // El detalle por archivo y línea: filename relativo a <source>; las líneas de <methods> repiten las de la clase.
  assert.deepEqual(detalle(detalleCob), { '/repo/src/CleanArchitecture.Domain/Orders/Order.cs': {
    8: 5, 9: 5, 10: 5, 12: 3, 13: 3, 14: 0, 15: 3, 20: 2, 21: 2, 22: 2, 23: 0, 24: 2, 30: 1, 31: 1,
  } });
  const tasa = parsearCobertura(fxCobertura('solo-line-rate.cobertura.xml'));
  assert.deepEqual({ ...tasa, porcentaje: redondo(tasa.porcentaje) }, { formato: 'cobertura', porcentaje: 92.34 }, 'sin <line>, no hay detalle');
  // lcov: LH sobre LF de todos los registros (el segundo trae más líneas que DA: mandan LF y LH).
  const { archivos: detalleLcov, ...lcov } = parsearLcov(fxCobertura('lcov.info'));
  assert.deepEqual(lcov, { formato: 'lcov', cubiertas: 36, totales: 40, porcentaje: 90 });
  assert.deepEqual(detalle(detalleLcov), {
    'src/poliza.ts': { 1: 4, 2: 4, 3: 4, 4: 0, 5: 4, 6: 4, 7: 4, 8: 4, 9: 4, 10: 4 },
    'src/repositorio.ts': { 1: 1, 2: 1, 3: 0, 4: 0, 5: 0, 6: 1 },
  });
  const { archivos: _, ...soloDa } = parsearLcov('SF:a.ts\nDA:1,1\nDA:2,0\nDA:3,5\nDA:4,0\nend_of_record\n');
  assert.deepEqual(soloDa, { formato: 'lcov', cubiertas: 2, totales: 4, porcentaje: 50 }, 'sin LF, cuenta las líneas DA');
  assert.equal(parsearLcov('SF:a.ts\nLF:4\nLH:2\nend_of_record\n').archivos, undefined, 'sin DA, no hay detalle');
  // Cobertura: filename absoluto, varias <source>, entidades XML y <class/> vacía.
  const varias = parsearCobertura([
    '<coverage lines-covered="2" lines-valid="3"><sources><source>C:\\repo\\src</source><source>D:\\otro</source></sources>',
    '<packages><package><classes><class name="A" filename="C:\\repo\\src\\A&amp;B.cs"><lines><line number="1" hits="1"/><line number="2" hits="0"/></lines></class>',
    '<class name="B" filename="Lib\\B.cs"><lines><line number="7" hits="4" /></lines></class><class name="C" filename="C.cs"/></classes></package></packages></coverage>',
  ].join(''));
  assert.deepEqual(detalle(varias.archivos), { 'C:/repo/src/A&B.cs': { 1: 1, 2: 0 }, 'Lib/B.cs': { 7: 4 } });
  assert.deepEqual(varias.fuentes, ['C:/repo/src', 'D:/otro'], 'con varias <source>, el filename relativo se resuelve después');
  assert.deepEqual(parsearIstanbul(fxCobertura('coverage-summary.json')), { formato: 'istanbul', porcentaje: 89.5, cubiertas: 179, totales: 200 });

  // El lector se elige por la extensión o por el contenido; tolera BOM y CRLF.
  const bom = String.fromCharCode(0xFEFF);
  const crlf = (t) => t.split('\n').join(String.fromCharCode(13, 10));
  assert.equal(leerReporteCobertura(fxCobertura('lcov.info'), 'coverage/lcov.info').formato, 'lcov');
  assert.equal(leerReporteCobertura(fxCobertura('coverage.cobertura.xml'), 'reporte').formato, 'cobertura');
  assert.equal(leerReporteCobertura(bom + fxCobertura('coverage-summary.json'), 'reporte').porcentaje, 89.5);
  assert.equal(leerReporteCobertura(crlf(fxCobertura('lcov.info')), 'reporte').porcentaje, 90);
  assert.match(leerReporteCobertura(fxCobertura('lcov.info'), 'coverage-summary.json').error, /no es JSON válido/);

  // Reportes que no sirven: error con el motivo.
  assert.match(parsearCobertura('<report />').error, /no es un reporte Cobertura/);
  assert.match(parsearCobertura('<coverage lines-covered="0" lines-valid="0">').error, /lines-valid en 0/);
  assert.match(parsearCobertura('<coverage version="1.9">').error, /ni line-rate/);
  assert.match(parsearLcov('hola').error, /no es un reporte lcov/);
  assert.match(parsearLcov('SF:a.ts\nLF:0\nLH:0\nend_of_record\n').error, /LF en 0/);
  assert.match(parsearIstanbul('{"total":{}}').error, /falta total\.lines/);
  assert.match(parsearIstanbul('{"total":{"lines":{"total":0,"covered":0,"skipped":0,"pct":"Unknown"}}}').error, /no tiene líneas medibles/);

  // Un solo reporte: su total, como venga.
  assert.deepEqual(combinarCobertura([{ formato: 'lcov', cubiertas: 9, totales: 10, porcentaje: 90 }]), { formato: 'lcov', cubiertas: 9, totales: 10, porcentaje: 90 });
  assert.deepEqual(combinarCobertura([{ formato: 'istanbul', porcentaje: 89.5 }]), { formato: 'istanbul', porcentaje: 89.5 });
});

// Reporte con detalle: { archivo: [[línea, hits], ...] } → parte de combinarCobertura.
const parte = (formato, archivos, extra = {}) => ({ formato, porcentaje: 0, archivos: new Map(Object.entries(archivos).map(([f, l]) => [f, new Map(l)])), ...extra });
const lineasDe = (desde, hasta, hits) => Array.from({ length: hasta - desde + 1 }, (_, i) => [desde + i, hits(desde + i)]);

test('cobertura de varios reportes: unión por archivo y línea (una línea cuenta si tiene hits en algún reporte), no la suma', () => {
  // UnitTests cubre 2900 de 3000 líneas de Domain y Application; ArchitectureTests carga las mismas capas y cubre 20.
  const unit = parte('cobertura', { '/repo/src/Domain/A.cs': lineasDe(1, 1500, (l) => (l <= 1450 ? 3 : 0)), '/repo/src/Application/B.cs': lineasDe(1, 1500, (l) => (l <= 1450 ? 1 : 0)) });
  const arch = parte('cobertura', { '/repo/src/Domain/A.cs': lineasDe(1, 1500, (l) => (l <= 20 ? 1 : 0)), '/repo/src/Application/B.cs': lineasDe(1, 1500, () => 0) });
  let r = combinarCobertura([unit, arch]);
  assert.deepEqual({ ...r, porcentaje: redondo(r.porcentaje) }, { formato: 'cobertura', cubiertas: 2900, totales: 3000, porcentaje: 96.67, combinacion: 'unión por archivo y línea de 2 reportes' });

  // Al revés: Domain 1000/1000 en dos reportes y Api 300/1000 en uno es 65 %, no 76,67 %.
  const domain = { '/repo/src/Domain/A.cs': lineasDe(1, 1000, () => 1) };
  r = combinarCobertura([parte('cobertura', { ...domain, '/repo/src/Api/C.cs': lineasDe(1, 1000, (l) => (l <= 300 ? 1 : 0)) }), parte('cobertura', domain)]);
  assert.deepEqual([r.cubiertas, r.totales, r.porcentaje], [1300, 2000, 65]);

  // Las rutas se comparan normalizadas (separadores, ./ y ..); una línea sin hits en un reporte y con hits en otro, cuenta.
  r = combinarCobertura([
    parte('lcov', { 'C:\\repo\\src\\x.ts': [[1, 0], [2, 1]] }),
    parte('cobertura', { 'C:/repo/src/./lib/../x.ts': [[1, 2], [3, 0]] }),
  ]);
  assert.deepEqual([r.formato, r.cubiertas, r.totales, r.porcentaje], ['lcov+cobertura', 2, 3, (100 * 2) / 3]);

  // Un reporte sin el detalle por línea (Istanbul json-summary, Cobertura con solo line-rate, lcov sin DA): error.
  r = combinarCobertura([unit, { formato: 'istanbul', porcentaje: 89.5, cubiertas: 179, totales: 200, reporte: 'web/coverage/coverage-summary.json' }]);
  assert.match(r.error, /^web\/coverage\/coverage-summary\.json no trae el detalle por línea \(istanbul\): con 2 reportes hace falta para no contar dos veces las mismas líneas\. Genera un solo reporte combinado/);
  assert.equal(r.porcentaje, undefined);
  assert.match(combinarCobertura([unit, { formato: 'cobertura', porcentaje: 92.34 }]).error, /^el reporte 2 no trae el detalle por línea \(cobertura\)/);
  assert.match(combinarCobertura([parte('lcov', {}), parte('lcov', {})]).error, /no tienen líneas medibles/);
});

// Comando de cobertura falso: copia cada par <origen> <destino> (con fecha de ahora) y sale con el código indicado.
const COPIAR = "const fs = require('fs'), path = require('path'); const [codigo, ...pares] = process.argv.slice(2); for (let i = 0; i < pares.length; i += 2) { fs.mkdirSync(path.dirname(pares[i + 1]), { recursive: true }); fs.writeFileSync(pares[i + 1], fs.readFileSync(pares[i])); } process.exitCode = Number(codigo);";
const FX_COBERTURA = Object.fromEntries(['coverage-summary.json', 'coverage.cobertura.xml', 'lcov.info', 'solo-line-rate.cobertura.xml'].map((f) => [`app/fx/${f}`, fxCobertura(f)]));
const coberturaWs = (project, files = {}) => workspace(profile(project), { 'app/cov.cjs': COPIAR, ...FX_COBERTURA, ...files });
const equipo = equipoJson;
const SIN_MINIMO = equipo({ gate: {} });
const cobertura = (ws, args = [], env) => gate(ws, ['--mode', 'full', '--only', 'coverage', ...args], env);

test('coverage: corre commands.coverage, lee coverageReport y falla bajo el mínimo (coverageMin, gate.coberturaMinima o 90)', () => {
  const istanbul = { commands: { coverage: 'node cov.cjs 0 fx/coverage-summary.json coverage/coverage-summary.json' }, coverageReport: 'coverage/coverage-summary.json' };
  let ws = coberturaWs(istanbul);

  // Sin gate.coberturaMinima: 90 por defecto. 89,5 % no alcanza.
  let r = cobertura(ws, ['--config', SIN_MINIMO]);
  assert.equal(r.code, 1, r.stdout);
  let c = step(r.json, 'coverage', 'app');
  assert.equal(c.status, 'fail');
  assert.equal(c.reason, 'cobertura de líneas 89,5 %, bajo el mínimo de 90 % (mínimo por defecto del kit)');
  assert.deepEqual(c.cobertura, { lineas: 89.5, minimo: 90, origenMinimo: 'mínimo por defecto del kit', formato: 'istanbul', reportes: ['app/coverage/coverage-summary.json'] });
  assert.equal(c.command, istanbul.commands.coverage);

  // gate.coberturaMinima de equipo.json (--config, o HU_EQUIPO_CONFIG; --config manda).
  r = cobertura(ws, ['--config', equipo({ gate: { coberturaMinima: 85 } })]);
  assert.equal(r.code, 0, r.stdout);
  c = step(r.json, 'coverage', 'app');
  assert.equal(c.reason, 'cobertura de líneas 89,5 % (mínimo 85 %)');
  assert.equal(c.cobertura.origenMinimo, 'gate.coberturaMinima de equipo.json');
  r = cobertura(ws, [], { ...process.env, HU_EQUIPO_CONFIG: equipo({ gate: { coberturaMinima: 89.5 } }) });
  assert.equal(r.code, 0, 'el mínimo exacto pasa');
  r = cobertura(ws, ['--config', SIN_MINIMO], { ...process.env, HU_EQUIPO_CONFIG: equipo({ gate: { coberturaMinima: 50 } }) });
  assert.equal(r.code, 1, '--config manda sobre HU_EQUIPO_CONFIG');

  // coverageMin del proyecto manda sobre equipo.json.
  ws = coberturaWs({ ...istanbul, coverageMin: 95 });
  r = cobertura(ws, ['--config', equipo({ gate: { coberturaMinima: 50 } })]);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(step(r.json, 'coverage').reason, 'cobertura de líneas 89,5 %, bajo el mínimo de 95 % (coverageMin del perfil)');

  // lcov.info: LH sobre LF.
  ws = coberturaWs({ commands: { coverage: 'node cov.cjs 0 fx/lcov.info coverage/lcov.info' }, coverageReport: 'coverage/lcov.info' });
  r = cobertura(ws, ['--config', SIN_MINIMO]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual([step(r.json, 'coverage').cobertura.lineas, step(r.json, 'coverage').cobertura.formato], [90, 'lcov']);

  // Cobertura XML con glob: un reporte por proyecto de tests de .NET; se unen por archivo y línea (no se suman).
  const dos = 'node cov.cjs 0 fx/coverage.cobertura.xml tests/A.Tests/TestResults/r1/coverage.cobertura.xml fx/coverage.cobertura.xml tests/B.Tests/TestResults/r2/coverage.cobertura.xml';
  ws = coberturaWs({ commands: { coverage: dos }, coverageReport: '**/TestResults/*/coverage.cobertura.xml', coverageMin: 85 });
  r = cobertura(ws, ['--config', SIN_MINIMO]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(step(r.json, 'coverage').cobertura, {
    lineas: 85.71, minimo: 85, origenMinimo: 'coverageMin del perfil', formato: 'cobertura', combinacion: 'unión por archivo y línea de 2 reportes',
    reportes: ['app/tests/A.Tests/TestResults/r1/coverage.cobertura.xml', 'app/tests/B.Tests/TestResults/r2/coverage.cobertura.xml'],
  });

  // Cobertura con solo line-rate.
  ws = coberturaWs({ commands: { coverage: 'node cov.cjs 0 fx/solo-line-rate.cobertura.xml TestResults/coverage.cobertura.xml' }, coverageReport: 'TestResults/coverage.cobertura.xml' });
  r = cobertura(ws, ['--config', SIN_MINIMO]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(step(r.json, 'coverage').reason, 'cobertura de líneas 92,34 % (mínimo 90 %)');
});

// Cobertura XML de coverlet: { archivo relativo a source: [[línea, hits], ...] }.
const xmlCobertura = (source, archivos) => {
  const clases = Object.entries(archivos).map(([f, lineas]) => `<class name="${f}" filename="${f}"><lines>${lineas.map(([n, h]) => `<line number="${n}" hits="${h}" branch="false" />`).join('')}</lines></class>`);
  const todas = Object.values(archivos).flat();
  const cubiertas = todas.filter(([, h]) => h > 0).length;
  return `<?xml version="1.0"?>\n<coverage line-rate="${cubiertas / todas.length}" lines-covered="${cubiertas}" lines-valid="${todas.length}" version="1.9">`
    + `<sources><source>${source}</source></sources><packages><package name="p"><classes>${clases.join('')}</classes></package></packages></coverage>\n`;
};

test('coverage con varios reportes: unión por archivo y línea; sin el detalle por línea, error que pide un reporte combinado', () => {
  // UnitTests: 2900/3000 líneas de Domain y Application. ArchitectureTests (NetArchTest) carga Domain y cubre 20
  // líneas, con otra <source> (coverlet usa la raíz común de lo que carga). La suma daría 64,89 %; la unión, 96,67 %.
  const src = WIN ? 'C:\\repo\\src\\' : '/repo/src/';
  const unit = xmlCobertura(src, { 'Domain/A.cs': lineasDe(1, 1500, (l) => (l <= 1450 ? 3 : 0)), 'Application/B.cs': lineasDe(1, 1500, (l) => (l <= 1450 ? 1 : 0)) });
  const arch = xmlCobertura(`${src}Domain${WIN ? '\\' : '/'}`, { 'A.cs': lineasDe(1, 1500, (l) => (l <= 20 ? 1 : 0)) });
  const comando = 'node cov.cjs 0 fx/unit.xml tests/Unit.Tests/TestResults/a/coverage.cobertura.xml fx/arch.xml tests/Arch.Tests/TestResults/b/coverage.cobertura.xml';
  let ws = coberturaWs({ commands: { coverage: comando }, coverageReport: '**/TestResults/*/coverage.cobertura.xml' }, { 'app/fx/unit.xml': unit, 'app/fx/arch.xml': arch });
  let r = cobertura(ws, ['--config', SIN_MINIMO]);
  assert.equal(r.code, 0, r.stdout);
  let c = step(r.json, 'coverage');
  assert.equal(c.reason, 'cobertura de líneas 96,67 % (mínimo 90 %)');
  assert.equal(c.cobertura.combinacion, 'unión por archivo y línea de 2 reportes');

  // lcov de un monorepo: cada paquete escribe SF relativo a su carpeta. src/index.ts de a y de b son archivos
  // distintos: no se unen. a: 1/2 líneas; b: 2/2 → 75 %.
  const lcov = (lineas) => `TN:\nSF:src/index.ts\n${lineas.map(([n, h]) => `DA:${n},${h}`).join('\n')}\nLF:${lineas.length}\nLH:${lineas.filter(([, h]) => h).length}\nend_of_record\n`;
  ws = coberturaWs({ commands: { coverage: 'node cov.cjs 0 fx/a.info packages/a/coverage/lcov.info fx/b.info packages/b/coverage/lcov.info' }, coverageReport: 'packages/*/coverage/lcov.info', coverageMin: 70 }, {
    'app/fx/a.info': lcov([[1, 1], [2, 0]]), 'app/fx/b.info': lcov([[1, 1], [2, 3]]),
    'app/packages/a/src/index.ts': 'a\nb\n', 'app/packages/b/src/index.ts': 'a\nb\n',
  });
  r = cobertura(ws, ['--config', SIN_MINIMO]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(step(r.json, 'coverage').cobertura.lineas, 75);
  // El mismo archivo en dos corridas (unit e integración, SF relativo a la raíz del proyecto): se une.
  ws = coberturaWs({ commands: { coverage: 'node cov.cjs 0 fx/a.info coverage/unit/lcov.info fx/b.info coverage/int/lcov.info' }, coverageReport: 'coverage/*/lcov.info' }, {
    'app/fx/a.info': lcov([[1, 1], [2, 0]]), 'app/fx/b.info': lcov([[1, 0], [2, 3]]), 'app/src/index.ts': 'a\nb\n',
  });
  r = cobertura(ws, ['--config', SIN_MINIMO]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(step(r.json, 'coverage').cobertura.lineas, 100);

  // Dos coverage-summary.json de Istanbul: no traen líneas, no se pueden unir. Error que pide un reporte combinado.
  ws = coberturaWs({ commands: { coverage: 'node cov.cjs 0 fx/coverage-summary.json web-a/coverage-summary.json fx/coverage-summary.json web-b/coverage-summary.json' }, coverageReport: 'web-*/coverage-summary.json' });
  r = cobertura(ws, ['--config', SIN_MINIMO]);
  assert.equal(r.code, 2, r.stdout);
  c = step(r.json, 'coverage');
  assert.equal(c.status, 'error');
  assert.match(c.reason, /^app\/web-a\/coverage-summary\.json no trae el detalle por línea \(istanbul\): con 2 reportes hace falta .*Genera un solo reporte combinado .*ReportGenerator/);
  assert.equal(c.cobertura, undefined);
});

test('coverage: tests en rojo es fail; sin reporte nuevo, reporte ilegible o configuración inválida es error; sin comando, skipped', () => {
  const reporte = 'coverage/coverage-summary.json';
  const con = (coverage, extra = {}) => coberturaWs({ commands: { coverage }, coverageReport: reporte, ...extra });

  // Los tests fallan dentro del comando de cobertura: fail (lo repara el agente).
  let r = cobertura(con(`node cov.cjs 1 fx/coverage-summary.json ${reporte}`), ['--config', SIN_MINIMO]);
  assert.equal(r.code, 1, r.stdout);
  let c = step(r.json, 'coverage');
  assert.equal(c.status, 'fail');
  assert.equal(c.cobertura, undefined);

  // El comando no deja el reporte, o lo que hay es de una corrida anterior: error.
  r = cobertura(con(OK), ['--config', SIN_MINIMO]);
  assert.equal(r.code, 2, r.stdout);
  assert.match(step(r.json, 'coverage').reason, /^commands\.coverage terminó bien pero no dejó coverage\/coverage-summary\.json \(no existe o es de una corrida anterior\)\. Corrígelo con \/hu:repo-preparar/);
  const viejo = con(OK, {});
  write(viejo, { [`app/${reporte}`]: fxCobertura('coverage-summary.json') });
  utimesSync(join(viejo, 'app', reporte), new Date('2020-01-01'), new Date('2020-01-01'));
  r = cobertura(viejo, ['--config', SIN_MINIMO]);
  assert.equal(step(r.json, 'coverage').status, 'error');
  assert.match(step(r.json, 'coverage').reason, /no dejó coverage\/coverage-summary\.json/);

  // El reporte no es del formato que dice su nombre.
  r = cobertura(con(`node cov.cjs 0 fx/lcov.info ${reporte}`), ['--config', SIN_MINIMO]);
  assert.equal(r.code, 2);
  assert.match(step(r.json, 'coverage').reason, /^app\/coverage\/coverage-summary\.json: no es JSON válido/);

  // Falta coverageReport, o el mínimo no es válido: error sin correr el comando.
  const marca = "require('fs').writeFileSync('corrio.txt', 'x')";
  let ws = coberturaWs({ commands: { coverage: `node -e "${marca}"` } });
  r = cobertura(ws, ['--config', SIN_MINIMO]);
  assert.equal(r.code, 2);
  assert.match(step(r.json, 'coverage').reason, /^falta coverageReport en el perfil\./);
  assert.ok(!existsSync(join(ws, 'app/corrio.txt')));
  ws = con(`node -e "${marca}"`, { coverageMin: 150 });
  assert.match(step(cobertura(ws, ['--config', SIN_MINIMO]).json, 'coverage').reason, /^coverageMin inválido en el perfil \(150\)/);
  ws = con(`node -e "${marca}"`);
  for (const [config, re] of [
    [equipo({ gate: { coberturaMinima: '90' } }), /^gate\.coberturaMinima inválido en la configuración del equipo \("90"\)/],
    [equipo('{ roto'), /^La configuración del equipo \(.*\) no es JSON válido/],
    [join(tmpdir(), 'no-existe-equipo-xyz.json'), /^No existe la configuración del equipo que indica --config/],
  ]) {
    r = cobertura(ws, ['--config', config]);
    assert.equal(r.code, 2, r.stdout);
    assert.match(step(r.json, 'coverage').reason, re);
  }
  r = cobertura(ws, [], { ...process.env, HU_EQUIPO_CONFIG: join(tmpdir(), 'no-existe-equipo-xyz.json') });
  assert.match(step(r.json, 'coverage').reason, /que indica HU_EQUIPO_CONFIG/);
  assert.ok(!existsSync(join(ws, 'app/corrio.txt')));

  // Sin commands.coverage: skipped. Solo existe en full. Con el build roto: skipped.
  r = cobertura(workspace(profile()), ['--config', SIN_MINIMO]);
  assert.deepEqual([step(r.json, 'coverage').status, step(r.json, 'coverage').reason], ['skipped', 'sin commands.coverage en el perfil']);
  r = gate(con(OK), ['--mode', 'fast', '--only', 'coverage']);
  assert.equal(r.code, 2);
  assert.match(r.json.error, /coverage no es un paso de --mode fast/);
  ws = coberturaWs({ commands: { build: 'node -e "process.exit(1)"', coverage: `node -e "${marca}"` }, coverageReport: reporte });
  r = gate(ws, ['--mode', 'full', '--only', 'build,coverage', '--config', SIN_MINIMO]);
  assert.deepEqual([step(r.json, 'coverage').status, step(r.json, 'coverage').reason], ['skipped', 'el build falló']);
  assert.ok(!existsSync(join(ws, 'app/corrio.txt')));
});

test('coverage: el reporte de cobertura no entra en la huella del árbol', { skip: noGit }, () => {
  const ws = coberturaWs({ commands: { coverage: 'node cov.cjs 0 fx/lcov.info reportes/lcov.info' }, coverageReport: 'reportes/lcov.info' });
  gitRepo(ws);
  const antes = gate(ws, ['--fingerprint']).json;
  const r = cobertura(ws, ['--config', SIN_MINIMO]);
  assert.equal(r.code, 0, r.stdout);
  assert.ok(existsSync(join(ws, 'app/reportes/lcov.info')));
  assert.equal(r.json.tree, antes.tree);
  const despues = gate(ws, ['--fingerprint']).json;
  assert.deepEqual([despues.tree, despues.diffSha256], [antes.tree, antes.diffSha256]);
  write(ws, { 'app/reportes/otro.txt': 'sí cuenta' });
  assert.notEqual(gate(ws, ['--fingerprint']).json.tree, antes.tree, 'otro archivo en la misma carpeta sí cuenta');
});

test('coverage: con coverage/ en .gitignore y la carpeta presente, el gate y la huella siguen funcionando', { skip: noGit }, () => {
  // Lo normal en Node: coverage/ ignorada. Las exclusiones (coverage/** y el coverageReport) no pueden ir a git add.
  const ws = coberturaWs({ commands: { coverage: 'node cov.cjs 0 fx/lcov.info coverage/lcov.info' }, coverageReport: 'coverage/lcov.info' }, {
    '.gitignore': 'coverage/\n', 'app/src/a.ts': 'export const a = 1;\n',
  });
  gitRepo(ws);
  const antes = gate(ws, ['--fingerprint']).json;
  let r = cobertura(ws, ['--config', SIN_MINIMO]);
  assert.equal(r.code, 0, r.stdout);
  assert.ok(existsSync(join(ws, 'app/coverage/lcov.info')));
  assert.equal(r.json.tree, antes.tree);

  // Segunda corrida, con coverage/ ya creada: los pasos del diff y la huella no pueden romperse.
  write(ws, { 'app/src/b.ts': 'export const b = 1; // NOSONAR\n' });
  r = gate(ws, ['--mode', 'fast', '--only', 'suppressions'], undefined);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(step(r.json, 'suppressions').status, 'fail', JSON.stringify(step(r.json, 'suppressions')));
  assert.deepEqual(step(r.json, 'suppressions').tail, ['app/src/b.ts:1: [NOSONAR] export const b = 1; // NOSONAR']);
  assert.match(r.json.tree ?? '', /^[0-9a-f]{40,64}$/, r.stdout);
  assert.match(r.json.diffSha256 ?? '', /^[0-9a-f]{64}$/, r.stdout);
  const huella = gate(ws, ['--fingerprint']);
  assert.equal(huella.code, 0, huella.stdout);
  assert.equal(huella.json.tree, r.json.tree);
  assert.equal(huella.json.treeError, undefined);
  // Un archivo dentro de la carpeta ignorada no cambia la huella; uno fuera, sí.
  write(ws, { 'app/coverage/otro.json': '{}' });
  assert.equal(gate(ws, ['--fingerprint']).json.tree, r.json.tree);
  // Lo mismo si la carpeta excluida está versionada y además ignorada (un reporte viejo commiteado por error).
  git(ws, 'add', '-f', 'app/coverage/lcov.info');
  git(ws, 'commit', '-q', '-m', 'reporte versionado');
  const conVersionado = gate(ws, ['--fingerprint']);
  assert.equal(conVersionado.code, 0, conVersionado.stdout);
  assert.equal(gate(ws, ['--fingerprint', '--rev', 'HEAD']).json.tree, gate(ws, ['--fingerprint', '--rev', 'HEAD~1']).json.tree, 'el reporte versionado no cuenta en la huella del commit');
});

// Racy git: el gate copia el índice real a uno temporal. Si la copia no conserva la fecha del índice, git
// confía en stat y no ve un archivo reescrito con el mismo tamaño en el mismo segundo del commit: la huella
// saldría igual a la del commit y la guardia de push dejaría pasar un cambio sin verificar (pasó en el CI de Linux).
test('huella: un archivo reescrito con el mismo tamaño justo después del commit cambia la huella', { skip: noGit }, () => {
  const ws = fixture({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}', 'app/src/a.ts': 'export const a = 1;\n' });
  gitRepo(ws);
  const delCommit = gate(ws, ['--fingerprint', '--rev', 'HEAD']).json.tree;
  for (let i = 2; i <= 6; i++) {
    writeFileSync(join(ws, 'app/src/a.ts'), `export const a = ${i};\n`); // mismo tamaño, enseguida
    const r = gate(ws, ['--fingerprint']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.notEqual(r.json.tree, delCommit, `vuelta ${i}: la huella no vio el cambio`);
  }
});
