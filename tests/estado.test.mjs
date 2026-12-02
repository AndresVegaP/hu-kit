import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { baseDeLaHu, decidirSiguiente, problemaDelReporte, ultimaFase, mezclar, resumenPr, FASES } from '../plugins/hu/scripts/estado.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ESTADO = resolve(HERE, '../plugins/hu/scripts/estado.mjs');
const GATE = resolve(HERE, '../plugins/hu/scripts/gate.mjs');
const OK = 'node -e "process.exit(0)"';
const HAS_GIT = spawnSync('git', ['--version']).status === 0;
const noGit = !HAS_GIT && 'sin git';
const HU_DIR = 'docs/local/sprint-1_1_1/HU-12';
const REPORTE_HU = `${HU_DIR}/_ai/gate-report.json`;
const ESTADO_HU = `${HU_DIR}/_ai/estado.json`;

// Config del equipo de prueba con los valores acordados: no depende del equipo.json del plugin.
const CONFIG_DIR = mkdtempSync(join(tmpdir(), 'estado-config-'));
const CONFIG = join(CONFIG_DIR, 'equipo.json');
writeFileSync(CONFIG, JSON.stringify({
  ramas: { feature: { prefijo: 'feature/', base: 'develop' }, dummy: { prefijo: 'dummy/', base: 'main' }, largoMaximo: 60 },
  pr: { base: 'develop' },
  gate: { coberturaMinima: 90 },
}));
const ENV = { ...process.env, HU_EQUIPO_CONFIG: CONFIG };

function write(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
}

// Perfil confirmado con la convención del kit (docs/local/sprint-{n1}_{n2}_{n3}/HU-{id}).
const profile = (extra = {}) => ({
  version: 1, confirmed: true, workspaceRoot: '.', gitRoot: null,
  docs: {
    root: 'docs/local',
    sprintDir: { template: 'sprint-{n1}_{n2}_{n3}', regex: '^sprint-(\\d+)_(\\d+)_(\\d+)$', examples: [] },
    huDir: { template: 'HU-{id}', regex: '^HU-(\\d+)(?:[-_ ].*)?$', examples: [] },
    aiSubdir: '_ai',
  },
  projects: [{ name: 'app', root: 'app', kind: 'api', stack: 'node', entry: 'app/package.json', zones: [], openapiSpecs: [], commands: { build: OK, test: OK, format: null, lint: null, e2e: null } }],
  notes: [],
  ...extra,
});

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=estado', '-c', 'user.email=estado@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// Repo con commit en main y la carpeta docs/local fuera de git (como deja hu-dir --create).
function repo(files) {
  const ws = mkdtempSync(join(tmpdir(), 'estado-'));
  write(ws, files);
  git(ws, 'init', '-q', '-b', 'main');
  writeFileSync(join(ws, '.git', 'info', 'exclude'), 'docs/local/\n');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', 'base');
  return ws;
}

const commitTodo = (ws, msg = 'fix(app): [12] - cambio') => { git(ws, 'add', '-A'); git(ws, 'commit', '-q', '-m', msg); };

function gate(ws, ...args) {
  return spawnSync(process.execPath, [GATE, ...args], { cwd: ws, encoding: 'utf8', env: ENV }).status;
}

// El reporte del gate de la HU como si hubiera corrido en modo full (la huella no cambia): los tests no
// dependen de que la máquina tenga semgrep o gitleaks.
function aFull(ws) {
  const abs = join(ws, REPORTE_HU);
  writeFileSync(abs, JSON.stringify({ ...JSON.parse(readFileSync(abs, 'utf8')), mode: 'full' }));
}

function correr(cwd, ...args) {
  const r = spawnSync(process.execPath, [ESTADO, ...args], { cwd, encoding: 'utf8', env: ENV });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* sin JSON */ }
  assert.ok(json, `estado.mjs no devolvió JSON: ${r.stdout} ${r.stderr}`);
  return { status: r.status, json };
}

function estado(cwd, ...args) {
  const r = correr(cwd, ...args);
  assert.equal(r.status, 0, JSON.stringify(r.json));
  return r.json;
}

function marcar(cwd, fase, datos, ...args) {
  const r = correr(cwd, 'marcar', fase, ...(datos ? ['--json', JSON.stringify(datos)] : []), ...args);
  assert.equal(r.status, 0, JSON.stringify(r.json));
  return r.json;
}

const siguiente = (e) => [e.siguiente.paso, e.siguiente.comando];
const ts = { ts: '2026-11-26T12:00:00.000Z' };

// Repo del kit en la rama de la HU, con carpeta, preanálisis y las fases hasta dev: listo para el gate.
function huEnDev() {
  const ws = repo({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}', 'app/src/a.ts': 'export const a = 1;\n' });
  git(ws, 'checkout', '-q', '-b', 'feature/12_Prueba');
  write(ws, {
    [`${HU_DIR}/00-preanalisis.md`]: '# Preanálisis\n',
    [ESTADO_HU]: { hu: 12, fases: { preanalisis: ts, activada: { ...ts, rama: 'feature/12_Prueba' }, analisis: ts, plan: ts, dev: ts } },
  });
  return ws;
}

test('sin repo git o con una carpeta que no existe: no cae y dice el motivo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'estado-sin-git-'));
  let e = estado(dir);
  assert.equal(e.repo, null);
  assert.equal(e.siguiente.paso, 'repo');
  assert.match(e.git.motivo, /no está en un repositorio git/);

  e = estado(dir, '--root', join(dir, 'no-existe'));
  assert.equal(e.siguiente.paso, 'repo');
  assert.match(e.git.motivo, /no existe la carpeta/);

  for (const args of [['--otra'], ['otra'], ['--json', '{}'], ['--hu', 'abc'], ['--root']]) {
    const r = correr(dir, ...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.equal(r.json.causa, 'uso');
  }
  assert.match(correr(dir, '--otra').json.error, /Uso: node estado\.mjs/);
});

test('sin perfil, perfil propuesto o sin confirmar: el siguiente paso es /hu:repo-preparar', { skip: noGit }, () => {
  const ws = repo({ 'a.txt': 'a\n' });
  let e = estado(ws);
  assert.equal(e.repo, git(ws, 'rev-parse', '--show-toplevel'));
  assert.equal(e.rama, 'main');
  assert.equal(e.perfil, 'ausente');
  assert.deepEqual(siguiente(e), ['repo-preparar', '/hu:repo-preparar']);

  // El perfil va antes que la rama: con rama de HU y perfil propuesto, primero se confirma.
  git(ws, 'checkout', '-q', '-b', 'feature/12_Prueba');
  write(ws, { '.ai/repo-profile.proposed.json': profile({ confirmed: false }) });
  e = estado(ws);
  assert.equal(e.perfil, 'propuesto');
  assert.deepEqual(e.hu, { id: '12', tipo: 'feature', enRama: true });
  assert.deepEqual(siguiente(e), ['confirmar-perfil', '/hu:repo-preparar']);
  assert.match(e.siguiente.motivo, /perfil propuesto/);
  assert.equal(e.carpetaHu.existe, false);
  assert.match(e.carpetaHu.motivo, /sin perfil confirmado/);

  write(ws, { '.ai/repo-profile.json': profile({ confirmed: false }) });
  e = estado(ws);
  assert.equal(e.perfil, 'sin-confirmar');
  assert.deepEqual(siguiente(e), ['confirmar-perfil', '/hu:repo-preparar']);
  assert.match(e.siguiente.motivo, /confirmed=false/);

  write(ws, { '.ai/repo-profile.json': '{ no es json' });
  e = estado(ws);
  assert.equal(e.perfil, 'sin-confirmar');
  assert.match(e.siguiente.motivo, /no es JSON válido/);
});

test('recorre la HU por fases: preanálisis, activar, análisis, plan, dev (gate, commit, push), entregar, PR, QA y cierre', { skip: noGit }, () => {
  const ws = repo({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}', 'app/src/a.ts': 'export const a = 1;\n' });
  const remoto = mkdtempSync(join(tmpdir(), 'estado-remoto-'));
  git(remoto, 'init', '-q', '--bare');
  git(ws, 'remote', 'add', 'origin', remoto);

  // En main, sin HU: una HU nueva empieza con el preanálisis.
  let e = estado(ws);
  assert.equal(e.perfil, 'confirmado');
  assert.equal(e.hu, null);
  assert.deepEqual(e.husEnCurso, []);
  assert.deepEqual(siguiente(e), ['preanalisis', '/hu:preanalisis <id>']);
  assert.match(e.siguiente.motivo, /La rama actual \(main\) no es de una HU.*\/hu:activar <id> crea la rama feature\/<id>_<Nombre> desde develop/);

  // Con --hu y sin carpeta: el preanálisis de esa HU. hu-dir pide --iteration: la carpeta todavía no existe.
  e = estado(ws, '--hu', '12');
  assert.deepEqual(e.hu, { id: '12', tipo: null, enRama: false });
  assert.equal(e.carpetaHu.estado, 'no-existe');
  assert.match(e.carpetaHu.motivo, /--iteration/);
  assert.equal(e.fases, null);
  assert.deepEqual(siguiente(e), ['preanalisis', '/hu:preanalisis 12']);
  assert.equal(existsSync(join(ws, 'docs')), false, 'estado.mjs no crea la carpeta de la HU');

  // Carpeta sin preanálisis; marcar exige la carpeta.
  mkdirSync(join(ws, HU_DIR), { recursive: true });
  e = estado(ws, '--hu', '12');
  assert.equal(e.carpetaHu.ruta, HU_DIR);
  assert.deepEqual(siguiente(e), ['preanalisis', '/hu:preanalisis 12']);
  assert.match(e.siguiente.motivo, /no tiene 00-preanalisis\.md/);

  // Con preanálisis (aunque no esté marcado, como en las HU de la 0.4): falta activarla.
  write(ws, { [`${HU_DIR}/00-preanalisis.md`]: '# Preanálisis\n' });
  e = estado(ws, '--hu', '12');
  assert.deepEqual(siguiente(e), ['activar', '/hu:activar 12']);
  let m = marcar(ws, 'preanalisis', { sp: 3 }, '--hu', '12');
  assert.deepEqual([m.ok, m.hu, m.fase, m.archivo], [true, 12, 'preanalisis', ESTADO_HU]);
  assert.deepEqual(m.avisos, []);
  e = estado(ws, '--hu', '12');
  assert.equal(e.archivoEstado, ESTADO_HU);
  assert.deepEqual(Object.keys(e.fases), ['preanalisis']);
  assert.deepEqual(siguiente(e), ['activar', '/hu:activar 12']);

  // Activada (la rama la crea rama.mjs; aquí basta con marcarla): desde ahí la HU se trabaja en su rama.
  marcar(ws, 'activada', { rama: 'feature/12_Prueba', sp: 3, tasks: { analisis: [101] } }, '--hu', '12');
  e = estado(ws, '--hu', '12');
  assert.equal(e.hu.tipo, 'feature', 'el tipo sale de la rama de activada');
  assert.deepEqual(siguiente(e), ['rama', 'git switch feature/12_Prueba']);
  assert.match(e.siguiente.motivo, /La HU 12 está activada y se trabaja en su rama \(feature\/12_Prueba\), pero estás en main/);
  git(ws, 'checkout', '-q', '-b', 'feature/12_Prueba');
  e = estado(ws);
  assert.deepEqual(siguiente(e), ['analisis', '/hu:analisis 12']);
  assert.match(e.siguiente.motivo, /rama feature\/12_Prueba/);

  // Análisis: en la rama sigue el plan; fuera de ella, primero la rama.
  marcar(ws, 'analisis', null);
  assert.deepEqual(siguiente(estado(ws)), ['plan', '/hu:plan 12']);
  git(ws, 'checkout', '-q', 'main');
  e = estado(ws, '--hu', '12');
  assert.deepEqual(siguiente(e), ['rama', 'git switch feature/12_Prueba']);
  assert.match(e.siguiente.motivo, /está en análisis .* pero estás en main/);
  marcar(ws, 'plan', { tasks: { desarrollo: [201] } }, '--hu', '12');

  // El plan y el desarrollo también van en la rama de la HU.
  e = estado(ws, '--hu', '12');
  assert.deepEqual(siguiente(e), ['rama', 'git switch feature/12_Prueba']);
  assert.match(e.siguiente.motivo, /está en plan .* pero estás en main/);
  git(ws, 'checkout', '-q', 'feature/12_Prueba');
  e = estado(ws);
  assert.deepEqual(e.hu, { id: '12', tipo: 'feature', enRama: true });
  assert.deepEqual(siguiente(e), ['dev', '/hu:dev 12']);
  assert.match(e.siguiente.motivo, /tests \(en rojo\)/);

  // En dev, sin gate todavía: sigue /hu:dev. marcar toma la HU de la rama.
  m = marcar(ws, 'dev', { inicio: '2026-11-30T09:00' });
  assert.equal(m.hu, 12);
  e = estado(ws);
  assert.deepEqual(siguiente(e), ['dev', '/hu:dev 12']);
  assert.match(e.siguiente.motivo, /todavía no hay gate/);

  // Gate en verde sobre un cambio sin commitear: falta el commit.
  write(ws, { 'app/src/a.ts': 'export const a = 2;\n' });
  assert.equal(gate(ws, '--mode', 'fast', '--hu', '12'), 0);
  e = estado(ws);
  assert.equal(e.gate.reporte, REPORTE_HU);
  assert.deepEqual([e.gate.status, e.gate.mode, e.gate.partial, e.gate.problema], ['pass', 'fast', false, null]);
  assert.deepEqual([e.gate.coincideTrabajo, e.gate.coincideHead], [true, false]);
  assert.deepEqual(e.git.archivos, ['M app/src/a.ts'], 'estado.json no cuenta como cambio');
  assert.deepEqual(siguiente(e), ['commit', 'git commit -m "tipo(scope): [12] - Mensaje"']);
  assert.match(e.siguiente.motivo, /M app\/src\/a\.ts/);

  // Commiteado y sin push, con el gate fast: la guardia de push exige el gate full antes de empujar.
  git(ws, 'add', 'app/src/a.ts');
  git(ws, 'commit', '-q', '-m', 'fix(app): [12] - cambio');
  e = estado(ws);
  assert.equal(e.gate.coincideHead, true, 'el commit trae exactamente lo verificado');
  assert.deepEqual([e.git.limpio, e.git.upstream, e.git.remoto, e.git.sinEmpujar], [true, null, 'origin', 2]);
  assert.deepEqual(siguiente(e), ['gate', '/hu:gate full --hu 12']);
  assert.match(e.siguiente.motivo, /es fast: la guardia de push exige el gate full/);

  // Con el gate full sobre HEAD, la rama todavía no tiene upstream: push -u.
  aFull(ws);
  e = estado(ws);
  assert.deepEqual(siguiente(e), ['push', 'git push -u origin feature/12_Prueba']);
  assert.match(e.siguiente.motivo, /guardia de push lo permite/);

  // Todo empujado: toca entregar.
  git(ws, 'push', '-q', '-u', 'origin', 'feature/12_Prueba');
  e = estado(ws);
  assert.deepEqual([e.git.upstream, e.git.sinEmpujar, e.git.atrasados], ['origin/feature/12_Prueba', 0, 0]);
  assert.deepEqual(siguiente(e), ['entregar', '/hu:entregar 12']);
  assert.match(e.siguiente.motivo, /abre el PR hacia develop con AB#12/);

  // Otro commit con el gate fast corrido después del commit: antes del push, el gate full.
  write(ws, { 'app/src/b.ts': 'export const b = 1;\n' });
  commitTodo(ws, 'feat(app): [12] - b');
  assert.equal(gate(ws, '--mode', 'fast', '--hu', '12'), 0);
  e = estado(ws);
  assert.equal(e.git.sinEmpujar, 1);
  assert.deepEqual(siguiente(e), ['gate', '/hu:gate full --hu 12']);
  aFull(ws);
  e = estado(ws);
  assert.deepEqual(siguiente(e), ['push', 'git push']);
  assert.match(e.siguiente.motivo, /1 commit sin empujar a origin\/feature\/12_Prueba/);

  // Un cambio después del gate: el reporte ya no coincide con el árbol de trabajo.
  write(ws, { 'app/src/a.ts': 'export const a = 3;\n' });
  e = estado(ws);
  assert.deepEqual([e.gate.coincideTrabajo, e.gate.coincideHead], [false, true]);
  assert.deepEqual(siguiente(e), ['gate', '/hu:gate fast --hu 12']);
  assert.match(e.siguiente.motivo, /hubo cambios después del gate/);
  git(ws, 'checkout', '-q', '--', 'app/src/a.ts');
  git(ws, 'push', '-q');

  // Entregada: el PR decide entre /hu:pr, esperar el merge (lo hace un humano) y /hu:qa. Cada caso está en el
  // test de --pr-json; aquí, el recorrido. Nunca se consulta GitHub en los tests.
  marcar(ws, 'entregada', { pr: { numero: 5, url: 'https://example.test/pr/5' } });
  e = estado(ws, '--sin-pr');
  assert.equal(e.pr.error, 'no se consultó (--sin-pr)');
  assert.deepEqual(siguiente(e), ['pr', '/hu:pr 12']);
  assert.match(e.siguiente.motivo, /no pude leer el estado del PR/);

  const prJson = (datos) => {
    const abs = join(mkdtempSync(join(tmpdir(), 'estado-pr-')), 'pr.json');
    writeFileSync(abs, JSON.stringify(datos));
    return abs;
  };
  const pr = { numero: 5, url: 'https://example.test/pr/5', estado: 'OPEN' };
  e = estado(ws, '--pr-json', prJson({ ...pr, hilosSinResolver: 2, checks: [{ nombre: 'build', estado: 'pending', url: null }, { nombre: 'sonar', estado: 'pass', url: null }] }));
  assert.deepEqual(e.pr, { ...pr, hilosSinResolver: 2, checks: 2, checksFallidos: [], checksPendientes: ['build'] });
  assert.deepEqual(siguiente(e), ['pr', '/hu:pr 12']);
  assert.match(e.siguiente.motivo, /El PR #5 tiene 2 hilos de revisión sin resolver y checks pendientes \(build\)/);
  e = estado(ws, '--pr-json', prJson({ ...pr, hilosSinResolver: 0, checks: [{ nombre: 'build', estado: 'pass' }] }));
  assert.deepEqual(siguiente(e), ['esperar', null]);
  e = estado(ws, '--pr-json', prJson({ ...pr, estado: 'MERGED', hilosSinResolver: 1, checks: [] }));
  assert.deepEqual(siguiente(e), ['qa', '/hu:qa 12']);
  assert.match(e.siguiente.motivo, /ya está fusionado/);

  // QA y cierre.
  marcar(ws, 'qa', { testCases: [301], tasks: { documentacion: [401], certificacion: [402] } });
  e = estado(ws);
  assert.equal(e.pr, undefined, 'fuera de entregada no se consulta el PR');
  assert.deepEqual(siguiente(e), ['cerrar', '/hu:cerrar 12']);
  m = marcar(ws, 'cerrada', null);
  assert.deepEqual(m.avisos, []);
  e = estado(ws);
  assert.deepEqual(siguiente(e), ['fin', null]);

  const guardado = JSON.parse(readFileSync(join(ws, ESTADO_HU), 'utf8'));
  assert.equal(guardado.hu, 12);
  assert.deepEqual(Object.keys(guardado.fases), FASES);
  assert.deepEqual(guardado.fases.activada.tasks, { analisis: [101] });
  assert.equal(guardado.fases.entregada.pr.numero, 5);
  for (const f of FASES) assert.match(guardado.fases[f].ts, /^\d{4}-\d{2}-\d{2}T/);
});

test('marcar: mezcla los datos, une las listas, conserva ts y avisa de las fases salteadas', { skip: noGit }, () => {
  const ws = repo({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}' });
  mkdirSync(join(ws, HU_DIR), { recursive: true });
  const antes = git(ws, 'status', '--porcelain', '--untracked-files=all');

  let m = marcar(ws, 'activada', { rama: 'feature/12_X', sp: 3, tasks: { analisis: [101] }, ts: 'no-se-usa' }, '--hu', '12');
  assert.deepEqual(m.avisos, ['Se marcó activada sin preanalisis.']);
  const primero = m.fases.activada.ts;
  assert.notEqual(primero, 'no-se-usa');
  assert.equal(m.fases.activada.actualizado, undefined);

  m = marcar(ws, 'activada', { sp: 5, tasks: { analisis: [102, 101] }, repo: 'api' }, '--hu', '12');
  assert.deepEqual(m.fases.activada, { ts: primero, rama: 'feature/12_X', sp: 5, tasks: { analisis: [101, 102] }, repo: 'api', actualizado: m.fases.activada.actualizado });
  assert.match(m.fases.activada.actualizado, /^\d{4}-/);

  m = marcar(ws, 'activada', { rama: 'feature/12_Y' }, '--hu', '12', '--reemplazar');
  assert.deepEqual(Object.keys(m.fases.activada), ['ts', 'rama', 'actualizado']);
  assert.equal(m.fases.activada.ts, primero);

  // --json-archivo, para la PowerShell 5.1.
  const archivo = join(mkdtempSync(join(tmpdir(), 'estado-json-')), 'datos.json');
  writeFileSync(archivo, JSON.stringify({ tasks: { desarrollo: [201] } }));
  m = correr(ws, 'marcar', 'plan', '--json-archivo', archivo, '--hu', '12').json;
  assert.deepEqual(m.fases.plan.tasks, { desarrollo: [201] });
  assert.deepEqual(m.avisos, ['Se marcó plan sin preanalisis, analisis.']);

  // estado.json vive en la carpeta _ai de la HU, fuera de git: no ensucia el árbol.
  assert.equal(git(ws, 'status', '--porcelain', '--untracked-files=all'), antes);
});

test('marcar: errores de uso con exit 1 y de configuración con exit 2', { skip: noGit }, () => {
  const ws = repo({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}' });
  const error = (status, causa, patron, ...args) => {
    const r = correr(ws, ...args);
    assert.deepEqual([r.status, r.json.causa], [status, causa], `${args.join(' ')}: ${JSON.stringify(r.json)}`);
    assert.match(r.json.error, patron);
  };
  error(1, 'uso', /Falta la fase/, 'marcar');
  error(1, 'uso', /La fase debe ser una de preanalisis, activada/, 'marcar', 'probando', '--hu', '12');
  error(1, 'uso', /Falta --hu <id>/, 'marcar', 'dev');
  error(1, 'no-existe', /no tiene carpeta de trabajo: la crea \/hu:preanalisis 12/, 'marcar', 'dev', '--hu', '12');
  mkdirSync(join(ws, HU_DIR, '_ai'), { recursive: true });
  error(1, 'uso', /no es JSON válido.*--json-archivo/, 'marcar', 'dev', '--hu', '12', '--json', '{rama:feature/12_X}');
  error(1, 'uso', /debe ser un objeto JSON/, 'marcar', 'dev', '--hu', '12', '--json', '[1]');
  error(1, 'uso', /no los dos/, 'marcar', 'dev', '--hu', '12', '--json', '{}', '--json-archivo', 'x.json');
  error(1, 'uso', /No existe --json-archivo/, 'marcar', 'dev', '--hu', '12', '--json-archivo', join(ws, 'no.json'));
  error(1, 'uso', /no se usa con marcar/, 'marcar', 'dev', '--hu', '12', '--sin-pr');
  error(1, 'uso', /solo se usa con marcar/, '--reemplazar');

  writeFileSync(join(ws, ESTADO_HU), '{ roto');
  error(2, 'configuracion', /estado\.json no es JSON válido/, 'marcar', 'dev', '--hu', '12');
  writeFileSync(join(ws, ESTADO_HU), JSON.stringify({ hu: 99, fases: {} }));
  error(2, 'configuracion', /es de la HU 99, no de la 12/, 'marcar', 'dev', '--hu', '12');
  // Lo lee igual, con un aviso.
  const e = estado(ws, '--hu', '12');
  assert.match(e.avisos.join(' '), /es de la HU 99/);

  write(ws, { '.ai/repo-profile.json': profile({ confirmed: false }) });
  error(2, 'configuracion', /Sin perfil confirmado/, 'marcar', 'dev', '--hu', '12');
});

test('reportes del gate que no sirven: fail vuelve a /hu:dev; error, parcial o incompleto, a /hu:gate', { skip: noGit }, () => {
  const ws = huEnDev();
  write(ws, { 'app/src/a.ts': 'export const a = 2;\n' });
  assert.equal(gate(ws, '--mode', 'fast', '--hu', '12'), 0);
  const abs = join(ws, REPORTE_HU);
  const bueno = readFileSync(abs, 'utf8');
  const con = (cambios) => writeFileSync(abs, JSON.stringify({ ...JSON.parse(bueno), ...cambios }));
  const motivo = (esperado = ['gate', '/hu:gate fast --hu 12']) => {
    const e = estado(ws);
    assert.deepEqual(siguiente(e), esperado);
    return e.siguiente.motivo;
  };

  con({ status: 'fail', steps: [{ id: 'test', project: 'app', status: 'fail' }] });
  assert.match(motivo(['dev', '/hu:dev 12']), /terminó en fail \(test de app: fail\)\. Un paso en fail lo repara el agente/);
  con({ status: 'error', steps: [{ id: 'build', project: 'app', status: 'error' }] });
  assert.match(motivo(), /terminó en error \(build de app: error\)\. Un paso en error .* lo resuelve el dev/);
  con({ status: 'config-error', error: 'El perfil no está confirmado' });
  assert.match(motivo(), /terminó en config-error \(El perfil no está confirmado\)/);
  con({ partial: true });
  assert.equal(estado(ws).gate.partial, true);
  assert.match(motivo(), /fue parcial \(--only\)/);
  con({ projects: [] });
  assert.match(motivo(), /no verificó app/);
  const pasos = JSON.parse(bueno).steps;
  con({ steps: pasos.map((s) => (s.id === 'test' ? { ...s, status: 'skipped', reason: 'sin commands.test' } : s)) });
  assert.match(motivo(), /no corrió en verde los tests de todos los proyectos \(app: skipped, sin commands\.test\)/);
  con({ tree: undefined });
  assert.match(motivo(), /no tiene la huella de contenido/);
  writeFileSync(abs, '{ roto');
  assert.match(motivo(), /no es JSON válido/);

  // Con dos reportes, vale el más reciente: un gate general en fail después del de la HU.
  writeFileSync(abs, bueno);
  write(ws, { '.ai/gate-report.json': { ...JSON.parse(bueno), status: 'fail', steps: [{ id: 'lint', project: 'app', status: 'fail' }] } });
  const ahora = Date.now() / 1000;
  utimesSync(abs, ahora - 60, ahora - 60);
  utimesSync(join(ws, '.ai', 'gate-report.json'), ahora, ahora);
  let e = estado(ws);
  assert.equal(e.gate.reporte, '.ai/gate-report.json');
  assert.match(e.siguiente.motivo, /lint de app: fail/);
  utimesSync(abs, ahora + 60, ahora + 60);
  e = estado(ws);
  assert.equal(e.gate.reporte, REPORTE_HU);
  assert.equal(e.siguiente.paso, 'commit');
});

test('solo lectura: no crea carpetas ni toca el repo; funciona con --root desde otra carpeta', { skip: noGit }, () => {
  const ws = huEnDev();
  write(ws, { 'app/src/a.ts': 'export const a = 2;\n' });
  assert.equal(gate(ws, '--mode', 'fast', '--hu', '12'), 0);
  const antes = {
    status: git(ws, 'status', '--porcelain', '--untracked-files=all', '--ignored'),
    reporte: readFileSync(join(ws, REPORTE_HU), 'utf8'),
    estado: readFileSync(join(ws, ESTADO_HU), 'utf8'),
  };

  const otra = mkdtempSync(join(tmpdir(), 'estado-otra-'));
  const e = estado(otra, '--root', join(ws, 'app'));
  assert.equal(e.workspace, e.repo, 'sube desde app/ hasta la carpeta con .ai/repo-profile.json');
  assert.equal(e.siguiente.paso, 'commit');

  assert.equal(git(ws, 'status', '--porcelain', '--untracked-files=all', '--ignored'), antes.status);
  assert.equal(readFileSync(join(ws, REPORTE_HU), 'utf8'), antes.reporte);
  assert.equal(readFileSync(join(ws, ESTADO_HU), 'utf8'), antes.estado);
  assert.equal(existsSync(join(ws, '.ai', 'gate-report.json')), false);
});

test('ramas: dummy deduce el tipo; el prefijo de la configuración también cuenta', { skip: noGit }, () => {
  const ws = repo({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}' });
  git(ws, 'checkout', '-q', '-b', 'dummy/7_Ajuste');
  let e = estado(ws);
  assert.deepEqual(e.hu, { id: '7', tipo: 'dummy', enRama: true });
  assert.deepEqual(siguiente(e), ['preanalisis', '/hu:preanalisis 7']);

  git(ws, 'checkout', '-q', '-b', 'feat/8_Otra');
  assert.equal(estado(ws).hu, null);
  const cfg = join(mkdtempSync(join(tmpdir(), 'estado-cfg-')), 'equipo.json');
  writeFileSync(cfg, JSON.stringify({ ramas: { feature: { prefijo: 'feat/' } } }));
  e = estado(ws, '--config', cfg);
  assert.deepEqual(e.hu, { id: '8', tipo: 'feature', enRama: true });

  // Una config que no se puede leer no tumba la lectura: avisa y usa los valores del kit.
  e = estado(ws, '--config', join(ws, 'no-existe.json'));
  assert.match(e.avisos.join(' '), /No existe la configuración del equipo.*Uso los valores por defecto del kit/);
});

test('sin rama de HU: avisa de las HU en curso del repo', { skip: noGit }, () => {
  const ws = repo({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}' });
  write(ws, {
    'docs/local/sprint-1_1_1/HU-12/_ai/estado.json': { hu: 12, fases: { activada: { ...ts, rama: 'feature/12_Pagos' }, dev: ts } },
    'docs/local/sprint-1_1_1/HU-13/_ai/estado.json': { hu: 13, fases: { cerrada: ts } },
    'docs/local/sprint-1_1_2/HU-14/_ai/estado.json': { hu: 14, fases: { preanalisis: ts } },
    'docs/local/sprint-1_1_2/HU-15/00-preanalisis.md': '# sin estado\n',
  });
  const e = estado(ws);
  assert.deepEqual(e.husEnCurso, [
    { id: '12', fase: 'dev', rama: 'feature/12_Pagos', ruta: 'docs/local/sprint-1_1_1/HU-12' },
    { id: '14', fase: 'preanalisis', rama: null, ruta: 'docs/local/sprint-1_1_2/HU-14' },
  ]);
  assert.deepEqual(siguiente(e), ['preanalisis', '/hu:preanalisis <id>']);
  assert.match(e.siguiente.motivo, /HU en curso en este repo: 12 \(dev, rama feature\/12_Pagos\); 14 \(preanalisis\)/);
});

test('entregada con --pr-json: el PR decide entre /hu:pr, esperar el merge de un humano y /hu:qa', { skip: noGit }, () => {
  const ws = repo({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}' });
  git(ws, 'checkout', '-q', '-b', 'feature/12_Prueba');
  write(ws, {
    [`${HU_DIR}/00-preanalisis.md`]: '# Preanálisis\n',
    [ESTADO_HU]: {
      hu: 12,
      fases: { preanalisis: ts, activada: { ...ts, rama: 'feature/12_Prueba' }, analisis: ts, plan: ts, dev: ts, entregada: { ...ts, pr: { numero: 5, url: 'https://example.test/pr/5' } } },
    },
  });
  const dir = mkdtempSync(join(tmpdir(), 'estado-pr-'));
  let n = 0;
  const archivoPr = (datos) => {
    const abs = join(dir, `pr-${n++}.json`);
    writeFileSync(abs, typeof datos === 'string' ? datos : JSON.stringify(datos));
    return abs;
  };
  const conPr = (datos) => estado(ws, '--pr-json', archivoPr(datos));
  // La salida de pr.mjs estado, con sus valores en español.
  const pr = {
    numero: 5, url: 'https://example.test/pr/5', titulo: 'feat(app): [12] - Prueba', estado: 'abierto', borrador: false,
    rama: 'feature/12_Prueba', base: 'develop', revision: 'revision-pendiente', resumenChecks: { total: 1 },
  };
  const verde = [{ nombre: 'build', estado: 'pasa', url: null }];

  // Abierto con hilos sin resolver, cambios pedidos o checks en rojo o pendientes: /hu:pr.
  for (const [cambios, patron] of [
    [{ hilosSinResolver: 2 }, /El PR #5 tiene 2 hilos de revisión sin resolver: \/hu:pr te muestra/],
    [{ revision: 'cambios-pedidos' }, /El PR #5 tiene cambios pedidos en la revisión/],
    [{ checks: [{ nombre: 'build', estado: 'falla', url: null }] }, /El PR #5 tiene checks en rojo \(build\)/],
    [{ checks: [...verde, { nombre: 'sonar', estado: 'pendiente', url: null }] }, /El PR #5 tiene checks pendientes \(sonar\)/],
  ]) {
    const e = conPr({ ...pr, hilosSinResolver: 0, checks: verde, ...cambios });
    assert.deepEqual(siguiente(e), ['pr', '/hu:pr 12'], JSON.stringify(cambios));
    assert.match(e.siguiente.motivo, patron);
  }

  // Abierto, limpio y en verde: falta la aprobación y el merge, que hace un humano. No hay comando.
  let e = conPr({ ...pr, hilosSinResolver: 0, checks: verde });
  assert.deepEqual(e.pr, {
    numero: 5, url: 'https://example.test/pr/5', estado: 'abierto', borrador: false, revision: 'revision-pendiente',
    hilosSinResolver: 0, checks: 1, checksFallidos: [], checksPendientes: [],
  });
  assert.deepEqual(siguiente(e), ['esperar', null]);
  assert.equal(e.siguiente.motivo, 'El PR #5 está listo: falta la aprobación y el merge, que hace un humano; si llegan comentarios, /hu:pr 12.');
  // Aprobado también espera: el merge no lo hace el kit.
  assert.deepEqual(siguiente(conPr({ ...pr, revision: 'aprobado', hilosSinResolver: 0, checks: verde })), ['esperar', null]);

  // Fusionado: sigue QA, aunque queden hilos o checks del PR.
  e = conPr({ ...pr, estado: 'fusionado', hilosSinResolver: 1, checks: [{ nombre: 'build', estado: 'falla', url: null }] });
  assert.deepEqual(siguiente(e), ['qa', '/hu:qa 12']);
  assert.match(e.siguiente.motivo, /El PR #5 ya está fusionado: con el despliegue a QA hecho, \/hu:qa corre Bruno contra QA/);

  // Cerrado sin merge: /hu:pr, con el motivo.
  e = conPr({ ...pr, estado: 'cerrado', hilosSinResolver: 0, checks: verde });
  assert.deepEqual(siguiente(e), ['pr', '/hu:pr 12']);
  assert.match(e.siguiente.motivo, /El PR #5 se cerró sin merge/);

  // No se pudo leer: un error de pr.mjs, un JSON roto, una salida sin checks o un archivo que no existe.
  for (const [datos, patron] of [
    [{ error: 'gh no tiene sesión', causa: 'autenticacion' }, /no pude leer el estado del PR \(gh no tiene sesión\)/],
    ['{ roto', /no pude leer el estado del PR \(--pr-json .* no es JSON válido\)/],
    [{ numero: 5, estado: 'abierto' }, /no pude leer el estado del PR \(la salida de pr\.mjs estado no trae checks y hilosSinResolver\)/],
  ]) {
    e = conPr(datos);
    assert.ok(e.pr.error, JSON.stringify(datos));
    assert.deepEqual(siguiente(e), ['pr', '/hu:pr 12']);
    assert.match(e.siguiente.motivo, patron);
  }
  e = estado(ws, '--pr-json', join(dir, 'no-existe.json'));
  assert.deepEqual(siguiente(e), ['pr', '/hu:pr 12']);
  assert.match(e.siguiente.motivo, /no pude leer el estado del PR \(no existe --pr-json/);
});

test('base de la HU: la de activada (dummy desde un release) va en el --base del gate y del PR', { skip: noGit }, () => {
  const ws = repo({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}', 'app/src/a.ts': 'export const a = 1;\n' });
  const remoto = mkdtempSync(join(tmpdir(), 'estado-remoto-'));
  git(remoto, 'init', '-q', '--bare');
  git(ws, 'remote', 'add', 'origin', remoto);
  git(ws, 'branch', 'release/1.2');
  git(ws, 'push', '-q', 'origin', 'release/1.2');
  git(ws, 'checkout', '-q', '-b', 'dummy/12_Ajuste', 'origin/release/1.2');
  const fasesHasta = (activada) => ({ preanalisis: ts, activada: { ...ts, rama: 'dummy/12_Ajuste', ...activada }, analisis: ts, plan: ts, dev: ts });
  write(ws, { [`${HU_DIR}/00-preanalisis.md`]: '# Preanálisis\n', [ESTADO_HU]: { hu: 12, fases: fasesHasta({ base: 'release/1.2' }) } });

  let e = estado(ws);
  assert.deepEqual(e.base, { rama: 'release/1.2', origen: 'activada', gate: 'origin/release/1.2', pr: 'release/1.2', prConBase: true });
  write(ws, { 'app/src/a.ts': 'export const a = 2;\n' });
  e = estado(ws);
  assert.deepEqual(siguiente(e), ['dev', '/hu:dev 12'], 'sin gate todavía');
  assert.equal(gate(ws, '--mode', 'fast', '--hu', '12', '--base', 'origin/release/1.2'), 0);
  write(ws, { 'app/src/a.ts': 'export const a = 3;\n' });
  assert.deepEqual(siguiente(estado(ws)), ['gate', '/hu:gate fast --hu 12 --base origin/release/1.2']);

  // Con "origin/" en la base de activada, o solo con la base local, el ref del gate es el que existe.
  write(ws, { [ESTADO_HU]: { hu: 12, fases: fasesHasta({ base: 'origin/release/1.2' }) } });
  assert.equal(estado(ws).base.gate, 'origin/release/1.2');
  git(ws, 'branch', 'release/2.0');
  write(ws, { [ESTADO_HU]: { hu: 12, fases: fasesHasta({ base: 'release/2.0' }) } });
  assert.deepEqual(estado(ws).base, { rama: 'release/2.0', origen: 'activada', gate: 'release/2.0', pr: 'release/2.0', prConBase: true });

  // La base por defecto de su tipo (o sin base en activada): el gate y pr.mjs la eligen solos.
  write(ws, { [ESTADO_HU]: { hu: 12, fases: fasesHasta({ base: 'main' }) } });
  assert.deepEqual(estado(ws).base, { rama: 'main', origen: 'activada', gate: null, pr: 'main', prConBase: false });
  write(ws, { [ESTADO_HU]: { hu: 12, fases: fasesHasta({}) } });
  assert.deepEqual(estado(ws).base, { rama: 'main', origen: 'config', gate: null, pr: 'main', prConBase: false });
  git(ws, 'checkout', '-q', '-b', 'feature/13_Otra');
  assert.deepEqual(estado(ws).base, { rama: 'develop', origen: 'config', gate: null, pr: 'develop', prConBase: false });
  assert.equal(estado(ws, '--hu', '99').base, null, 'sin carpeta ni fases de la HU no hay base que decir');
});

test('baseDeLaHu: la base que el gate elige solo es la de ramas.<tipo>.base de la configuración, como en gate.mjs', () => {
  const op = { ramas: { feature: { prefijo: 'feature/', base: 'dev' }, dummy: { prefijo: 'dummy/', base: 'main' } }, prBase: 'dev' };
  const existe = (ref) => ['origin/dev', 'origin/develop', 'origin/main', 'origin/release/1.2'].includes(ref);
  // Sin base en activada, o con la de su tipo en la configuración: gate.mjs la elige solo, sin --base.
  assert.deepEqual(baseDeLaHu({ activada: { rama: 'feature/12_X' } }, 'feature', op, existe), { rama: 'dev', origen: 'config', gate: null, pr: 'dev', prConBase: false });
  assert.deepEqual(baseDeLaHu({ activada: { base: 'origin/dev' } }, 'feature', op, existe), { rama: 'dev', origen: 'activada', gate: null, pr: 'dev', prConBase: false });
  // Una feature que salió de develop en un equipo que usa dev: sin --base, el gate compararía contra origin/dev.
  assert.deepEqual(baseDeLaHu({ activada: { base: 'develop' } }, 'feature', op, existe), { rama: 'develop', origen: 'activada', gate: 'origin/develop', pr: 'develop', prConBase: true });
  // Con los valores del kit (develop y main).
  assert.equal(baseDeLaHu({ activada: { base: 'develop' } }, 'feature', {}, existe).gate, null);
  assert.equal(baseDeLaHu({ activada: { base: 'main' } }, 'dummy', {}, existe).gate, null);
  assert.equal(baseDeLaHu({ activada: { base: 'develop' } }, 'dummy', {}, existe).gate, 'origin/develop');
  assert.deepEqual(baseDeLaHu({ activada: { base: 'release/1.2' } }, 'dummy', op, existe), { rama: 'release/1.2', origen: 'activada', gate: 'origin/release/1.2', pr: 'release/1.2', prConBase: true });
});

test('componente: el nombre del repo en el remoto, no la carpeta local (otro clon o un worktree)', { skip: noGit }, () => {
  const ws = repo({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}' });
  let e = estado(ws);
  assert.deepEqual(e.componente, { nombre: git(ws, 'rev-parse', '--show-toplevel').split('/').pop(), origen: 'carpeta' });
  git(ws, 'remote', 'add', 'origin', 'https://git.example.invalid/equipo/Proyecto/_git/api-pagos');
  assert.deepEqual(estado(ws).componente, { nombre: 'api-pagos', origen: 'remoto' });
  git(ws, 'remote', 'set-url', 'origin', 'git@git.example.invalid:equipo/api-pagos.git');
  assert.deepEqual(estado(ws).componente, { nombre: 'api-pagos', origen: 'remoto' });

  // Un worktree con otro nombre de carpeta da el mismo componente.
  const wt = join(mkdtempSync(join(tmpdir(), 'estado-wt-')), 'api-pagos-hu1234');
  git(ws, 'worktree', 'add', '-q', wt);
  e = estado(wt);
  assert.match(e.repo, /api-pagos-hu1234$/);
  assert.deepEqual(e.componente, { nombre: 'api-pagos', origen: 'remoto' });
  git(ws, 'worktree', 'remove', '--force', wt);
});

// gh falso de los tests de pr.mjs: nunca sale a la red. Responde con un escenario {"<clave>": {"stdout"}}.
function ghFalso(escenario) {
  const dir = mkdtempSync(join(tmpdir(), 'estado-gh-'));
  const falso = resolve(HERE, 'fixtures/pr/gh-falso.mjs');
  if (process.platform === 'win32') writeFileSync(join(dir, 'gh.cmd'), `@echo off\r\n"${process.execPath}" "${falso}" %*\r\nexit /b %ERRORLEVEL%\r\n`);
  else {
    writeFileSync(join(dir, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${falso}" "$@"\n`);
    chmodSync(join(dir, 'gh'), 0o755);
  }
  writeFileSync(join(dir, 'escenario.json'), JSON.stringify(escenario));
  // El PATH de la máquina sin la carpeta del gh real, si lo hay: el falso va primero y es el único.
  const sinGh = String(process.env.PATH ?? '').split(delimiter).filter((d) => d && !['gh', 'gh.exe', 'gh.cmd'].some((n) => existsSync(join(d, n))));
  return { ...ENV, PATH: [dir, ...sinGh].join(delimiter), GH_FALSO_ESCENARIO: join(dir, 'escenario.json'), GH_FALSO_LOG: join(dir, 'llamadas.jsonl') };
}

test('entregada: un PR registrado que se cerró sin merge da paso al PR abierto o fusionado de la rama', { skip: noGit }, () => {
  const ws = repo({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}' });
  git(ws, 'checkout', '-q', '-b', 'dummy/12_Ajuste');
  write(ws, {
    [`${HU_DIR}/00-preanalisis.md`]: '# Preanálisis\n',
    [ESTADO_HU]: { hu: 12, fases: { preanalisis: ts, activada: { ...ts, rama: 'dummy/12_Ajuste', base: 'release/1.2' }, analisis: ts, plan: ts, dev: ts, entregada: { ...ts, pr: { numero: 7, url: 'https://github.com/org-prueba/api-pagos/pull/7' } } } },
  });
  const vista = (numero, state, base) => ({ stdout: JSON.stringify({ number: numero, url: `https://github.com/org-prueba/api-pagos/pull/${numero}`, state, isDraft: false, title: 'fix(app): [12] - Ajuste', headRefName: 'dummy/12_Ajuste', baseRefName: base, reviewDecision: null }) });
  const comun = {
    'pr checks': { stdout: '[]' },
    'graphql:hilos': { stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } }) },
  };
  const conGh = (escenario, ...args) => {
    const r = spawnSync(process.execPath, [ESTADO, ...args], { cwd: ws, encoding: 'utf8', env: ghFalso({ ...comun, ...escenario }) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };

  // La rama tiene un PR nuevo abierto hacia el release: estado lo muestra y pide registrarlo con /hu:pr.
  let e = conGh({ 'pr view 7': vista(7, 'CLOSED', 'main'), 'pr view': vista(9, 'OPEN', 'release/1.2') });
  assert.equal(e.pr.numero, 9);
  assert.deepEqual(e.pr.reemplazaA, { numero: 7, url: 'https://github.com/org-prueba/api-pagos/pull/7', estado: 'cerrado' });
  assert.deepEqual(siguiente(e), ['pr', '/hu:pr 12']);
  assert.match(e.siguiente.motivo, /El PR registrado #7 se cerró sin merge y la rama de la HU tiene el PR #9 \(abierto\)/);

  // Ya fusionado: igual se registra antes de QA.
  e = conGh({ 'pr view 7': vista(7, 'CLOSED', 'main'), 'pr view': vista(9, 'MERGED', 'release/1.2') });
  assert.deepEqual([e.pr.numero, e.pr.estado, e.siguiente.paso], [9, 'fusionado', 'pr']);

  // La rama no tiene otro PR (gh devuelve el mismo cerrado): /hu:pr ofrece abrir uno nuevo hacia la base de la HU.
  e = conGh({ 'pr view 7': vista(7, 'CLOSED', 'main'), 'pr view': vista(7, 'CLOSED', 'main') });
  assert.deepEqual([e.pr.numero, e.pr.estado, e.pr.reemplazaA], [7, 'cerrado', undefined]);
  assert.match(e.siguiente.motivo, /El PR #7 se cerró sin merge\. \/hu:pr te ofrece abrir un PR nuevo desde la rama de la HU hacia release\/1\.2/);

  // Registrado el PR nuevo (marcar entregada mezcla el número y la url), estado sigue con él.
  marcar(ws, 'entregada', { pr: { numero: 9, url: 'https://github.com/org-prueba/api-pagos/pull/9' }, prAnteriores: [{ numero: 7, estado: 'cerrado' }] });
  e = conGh({ 'pr view 9': vista(9, 'OPEN', 'release/1.2') });
  assert.deepEqual([e.pr.numero, e.pr.reemplazaA, e.siguiente.paso], [9, undefined, 'esperar']);
});

// Estado de una HU en dev, lista para entregar; cada caso cambia una parte.
const lista = (cambios = {}) => ({
  repo: 'C:/r', workspace: 'C:/r', rama: 'feature/12_X', hu: { id: '12', tipo: 'feature', enRama: true }, perfil: 'confirmado',
  carpetaHu: { ruta: 'docs/local/sprint-1_1_1/HU-12', existe: true, estado: 'existe' },
  documentos: { '00-preanalisis.md': true },
  fases: { preanalisis: ts, activada: { ...ts, rama: 'feature/12_X' }, analisis: ts, plan: ts, dev: ts },
  gate: { reporte: 'docs/local/sprint-1_1_1/HU-12/_ai/gate-report.json', status: 'pass', mode: 'fast', partial: false, coincideTrabajo: true, coincideHead: true, problema: null },
  git: { head: 'abc', limpio: true, cambios: 0, archivos: [], upstream: 'origin/feature/12_X', sinEmpujar: 0, atrasados: 0, remoto: 'origin' },
  avisos: [],
  ...cambios,
});
const fases = (...nombres) => Object.fromEntries(nombres.map((n) => [n, n === 'activada' ? { ...ts, rama: 'feature/12_X' } : ts]));

test('decidirSiguiente: cada fase lleva a su comando', () => {
  const s = (cambios, op) => { const r = decidirSiguiente(lista(cambios), op); return [r.paso, r.comando]; };
  assert.deepEqual(s(), ['entregar', '/hu:entregar 12']);
  assert.deepEqual(s({ fases: null }), ['activar', '/hu:activar 12']);
  assert.match(decidirSiguiente(lista({ fases: {} })).motivo, /Ya estás en su rama \(feature\/12_X\)/);
  assert.deepEqual(s({ fases: fases('preanalisis') }), ['activar', '/hu:activar 12']);
  assert.deepEqual(s({ fases: fases('preanalisis', 'activada') }), ['analisis', '/hu:analisis 12']);
  assert.deepEqual(s({ fases: fases('activada', 'analisis') }), ['plan', '/hu:plan 12']);
  assert.deepEqual(s({ fases: fases('activada', 'analisis', 'plan') }), ['dev', '/hu:dev 12']);
  assert.deepEqual(s({ fases: fases('dev', 'qa') }), ['cerrar', '/hu:cerrar 12']);
  assert.deepEqual(s({ fases: fases('dev', 'entregada', 'qa', 'cerrada') }), ['fin', null]);
  // Una fase sin datos (no es un objeto) no cuenta.
  assert.deepEqual(s({ fases: { ...fases('activada'), analisis: true } }), ['analisis', '/hu:analisis 12']);

  // Plan o dev fuera de la rama de la HU.
  assert.deepEqual(s({ rama: 'develop', hu: { id: '12', tipo: 'feature', enRama: false } }), ['rama', 'git switch feature/12_X']);
  assert.deepEqual(s({ rama: 'develop', hu: { id: '12', tipo: null, enRama: false }, fases: { plan: ts } }), ['rama', 'Cambiar a la rama de la HU 12']);

  // Activada y análisis también se trabajan en la rama de la HU.
  const fuera = { rama: 'develop', hu: { id: '12', tipo: 'feature', enRama: false } };
  assert.deepEqual(s({ ...fuera, fases: fases('preanalisis', 'activada') }), ['rama', 'git switch feature/12_X']);
  assert.deepEqual(s({ ...fuera, fases: fases('activada', 'analisis') }), ['rama', 'git switch feature/12_X']);
  assert.match(decidirSiguiente(lista({ ...fuera, fases: fases('activada') })).motivo, /^La HU 12 está activada y se trabaja en su rama \(feature\/12_X\), pero estás en develop\.$/);
  assert.match(decidirSiguiente(lista({ ...fuera, rama: null, fases: fases('activada', 'analisis') })).motivo, /^La HU 12 está en análisis y se trabaja en su rama \(feature\/12_X\), pero no estás en ninguna rama \(HEAD desacoplado\)\.$/);
  assert.deepEqual(s({ ...fuera, fases: { activada: ts } }), ['rama', 'Cambiar a la rama de la HU 12']);
  // Antes de activar todavía no hay rama; después de entregar, la rama ya no manda (tras el merge puede no existir).
  assert.deepEqual(s({ ...fuera, fases: fases('preanalisis') }), ['activar', '/hu:activar 12']);
  assert.deepEqual(s({ ...fuera, fases: fases('activada', 'dev', 'entregada', 'qa') }), ['cerrar', '/hu:cerrar 12']);

  // Dentro de dev: la lógica de gate, commit y push.
  assert.deepEqual(s({ gate: { ...lista().gate, reporte: null, problema: 'No hay reporte del gate para esta HU.' } }), ['dev', '/hu:dev 12']);
  assert.deepEqual(s({ gate: { ...lista().gate, status: 'fail', problema: 'El último gate terminó en fail.' } }), ['dev', '/hu:dev 12']);
  assert.deepEqual(s({ gate: { ...lista().gate, status: 'error', problema: 'El último gate terminó en error.' } }), ['gate', '/hu:gate fast --hu 12']);
  assert.deepEqual(s({ gate: { ...lista().gate, coincideTrabajo: null, motivo: 'no pude calcular la huella' } }), ['gate', '/hu:gate fast --hu 12']);
  assert.deepEqual(s({ gate: { ...lista().gate, coincideHead: false }, git: { ...lista().git, head: null } }), ['commit', 'git commit -m "tipo(scope): [12] - Mensaje"']);
  // Commit pendiente: con un gate fast, el motivo ya avisa que antes del push va el full; con uno full, no hace falta repetirlo.
  assert.match(decidirSiguiente(lista({ gate: { ...lista().gate, coincideHead: false } })).motivo, /El gate fue fast: después del commit y antes del push, corre \/hu:gate full --hu 12 \(la guardia de push exige el gate full\)\.$/);
  assert.match(decidirSiguiente(lista({ gate: { ...lista().gate, mode: 'full', coincideHead: false } })).motivo, /No hace falta repetir el gate: un commit con exactamente lo verificado tiene la misma huella\.$/);
  assert.deepEqual(s({ gate: { ...lista().gate, coincideHead: null } }), ['revisar', 'Revisar el error y volver a correr /hu:estado']);
  let r = decidirSiguiente(lista({ git: { ...lista().git, atrasados: 2, sinEmpujar: 1 } }));
  assert.deepEqual([r.paso, r.comando], ['actualizar', 'git pull']);
  assert.match(r.motivo, /2 commits que no están en tu rama.*vuelve a correr \/hu:gate full --hu 12/);
  assert.deepEqual(s({ git: { ...lista().git, upstream: null, remoto: null, sinEmpujar: 3 } }), ['remoto', 'git remote add origin <url-del-repo>']);
  // Antes de un push la guardia exige el gate full: un fast en verde sobre HEAD no alcanza.
  const full = { ...lista().gate, mode: 'full' };
  for (const git of [{ upstream: null, remoto: 'upstream', sinEmpujar: 3 }, { sinEmpujar: null }, { sinEmpujar: 2 }]) {
    r = decidirSiguiente(lista({ git: { ...lista().git, ...git } }));
    assert.deepEqual([r.paso, r.comando], ['gate', '/hu:gate full --hu 12'], JSON.stringify(git));
    assert.match(r.motivo, /coincide con HEAD, pero es fast: la guardia de push exige el gate full/);
  }
  assert.deepEqual(s({ gate: full, git: { ...lista().git, upstream: null, remoto: 'upstream', sinEmpujar: 3 } }), ['push', 'git push -u upstream feature/12_X']);
  assert.deepEqual(s({ gate: full, git: { ...lista().git, sinEmpujar: null } }), ['push', 'git push']);
  assert.deepEqual(s({ gate: full, git: { ...lista().git, sinEmpujar: 2 } }), ['push', 'git push']);
  // Todo empujado: entregar corre su propio gate full, así que un fast no lo frena.
  assert.deepEqual(s(), ['entregar', '/hu:entregar 12']);
  // El gate que no coincide con el árbol: fast mientras hay cambios sin commitear; full si lo que sigue es un push.
  const viejo = { ...lista().gate, coincideTrabajo: false };
  assert.deepEqual(s({ gate: viejo, git: { ...lista().git, limpio: false, sinEmpujar: 1 } }), ['gate', '/hu:gate fast --hu 12']);
  assert.deepEqual(s({ gate: viejo, git: { ...lista().git, limpio: true, sinEmpujar: 1 } }), ['gate', '/hu:gate full --hu 12']);
  assert.deepEqual(s({ gate: { ...viejo, status: 'error', problema: 'El último gate terminó en error.' }, git: { ...lista().git, upstream: null } }), ['gate', '/hu:gate full --hu 12']);

  // La base del PR sale de la configuración y, en una rama dummy, de ramas.dummy.base.
  r = decidirSiguiente(lista({ rama: 'dummy/12_X', hu: { id: '12', tipo: 'dummy', enRama: true } }), { ramas: { dummy: { base: 'release/26.4' } } });
  assert.match(r.motivo, /PR hacia release\/26\.4 con AB#12/);
  assert.match(decidirSiguiente(lista(), { prBase: 'qa' }).motivo, /PR hacia qa/);

  // Una HU que salió de otra base (dummy desde un release): el gate y el PR van contra esa base.
  const desdeRelease = { rama: 'dummy/12_X', hu: { id: '12', tipo: 'dummy', enRama: true }, base: { rama: 'release/1.2', origen: 'activada', gate: 'origin/release/1.2', pr: 'release/1.2', prConBase: true } };
  r = decidirSiguiente(lista(desdeRelease));
  assert.deepEqual([r.paso, r.comando], ['entregar', '/hu:entregar 12']);
  assert.match(r.motivo, /PR hacia release\/1\.2 con AB#12 \(pr\.mjs crear con --base release\/1\.2\)/);
  assert.deepEqual(s({ ...desdeRelease, gate: { ...lista().gate, status: 'error', problema: 'El último gate terminó en error.' } }), ['gate', '/hu:gate fast --hu 12 --base origin/release/1.2']);
  assert.deepEqual(s({ ...desdeRelease, git: { ...lista().git, sinEmpujar: 1 } }), ['gate', '/hu:gate full --hu 12 --base origin/release/1.2']);

  // Antes de las fases: repo, perfil, HU, carpeta y preanálisis.
  r = decidirSiguiente(lista({ rama: null, hu: null }));
  assert.equal(r.paso, 'preanalisis');
  assert.match(r.motivo, /HEAD desacoplado/);
  assert.deepEqual(s({ carpetaHu: { ruta: null, existe: false, estado: 'ambigua', motivo: 'hay 2 carpetas para la HU 12: a, b.' } }), ['revisar', 'Dejar una sola carpeta para la HU 12']);
  assert.deepEqual(s({ carpetaHu: { ruta: null, existe: false, estado: 'perfil-incompleto', motivo: 'docs.root no está definido en el perfil.' } }), ['repo-preparar', '/hu:repo-preparar']);
  assert.deepEqual(s({ carpetaHu: { ruta: null, existe: false, estado: 'error', motivo: 'repo.mjs hu-dir falló: x.' } }), ['revisar', 'Revisar el error y volver a correr /hu:estado']);
  assert.deepEqual(s({ documentos: { '00-preanalisis.md': false } }), ['preanalisis', '/hu:preanalisis 12']);
});

test('decidirSiguiente: la fase entregada mira el PR', () => {
  const entregada = (pr, numero = 5) => decidirSiguiente(lista({ fases: { ...lista().fases, entregada: { ...ts, ...(numero ? { pr: { numero } } : {}) } }, pr }));
  const limpio = { hilosSinResolver: 0, checksFallidos: [], checksPendientes: [] };
  let r = entregada(undefined);
  assert.deepEqual([r.paso, r.comando], ['pr', '/hu:pr 12']);
  assert.match(r.motivo, /no pude leer el estado del PR \(sin datos\)/);
  r = entregada({ error: 'no se consultó (--sin-pr)' });
  assert.deepEqual([r.paso, r.comando], ['pr', '/hu:pr 12']);
  assert.match(r.motivo, /La HU 12 está entregada, pero no pude leer el estado del PR \(no se consultó \(--sin-pr\)\)/);
  r = entregada({ numero: 5, estado: 'CLOSED', ...limpio });
  assert.deepEqual([r.paso, r.comando], ['pr', '/hu:pr 12']);
  assert.match(r.motivo, /El PR #5 se cerró sin merge/);
  r = entregada({ numero: 5, estado: 'OPEN', ...limpio, hilosSinResolver: 1 });
  assert.deepEqual([r.paso, r.comando], ['pr', '/hu:pr 12']);
  assert.match(r.motivo, /1 hilo de revisión sin resolver/);
  r = entregada({ numero: 5, estado: 'OPEN', ...limpio });
  assert.deepEqual([r.paso, r.comando], ['esperar', null]);
  assert.equal(r.motivo, 'El PR #5 está listo: falta la aprobación y el merge, que hace un humano; si llegan comentarios, /hu:pr 12.');
  r = entregada({ numero: 5, estado: 'MERGED', ...limpio });
  assert.deepEqual([r.paso, r.comando], ['qa', '/hu:qa 12']);

  // Los valores en español que da pr.mjs estado: abierto, cerrado, fusionado y cambios-pedidos.
  r = entregada({ numero: 5, estado: 'fusionado', hilosSinResolver: 2, checksFallidos: ['build'], checksPendientes: [] });
  assert.deepEqual([r.paso, r.comando], ['qa', '/hu:qa 12']);
  assert.match(r.motivo, /ya está fusionado: con el despliegue a QA hecho/);
  r = entregada({ numero: 5, estado: 'cerrado', ...limpio });
  assert.deepEqual([r.paso, r.comando], ['pr', '/hu:pr 12']);
  assert.match(r.motivo, /El PR #5 se cerró sin merge\. \/hu:pr te ofrece abrir un PR nuevo desde la rama de la HU hacia develop o registrar otro PR de la rama; reabrir el cerrado lo hace un humano en GitHub\./);

  // El PR registrado se cerró y la rama tiene otro (abierto o ya fusionado): primero se registra con /hu:pr.
  for (const estadoNuevo of ['abierto', 'fusionado']) {
    r = entregada({ numero: 9, url: 'u9', estado: estadoNuevo, ...limpio, reemplazaA: { numero: 5, url: 'u5', estado: 'cerrado' } });
    assert.deepEqual([r.paso, r.comando], ['pr', '/hu:pr 12'], estadoNuevo);
    assert.match(r.motivo, new RegExp(`^El PR registrado #5 se cerró sin merge y la rama de la HU tiene el PR #9 \\(${estadoNuevo}\\): /hu:pr lo registra en la HU y sigue con él\\.$`));
  }
  r = entregada({ numero: 5, estado: 'abierto', revision: 'cambios-pedidos', ...limpio });
  assert.deepEqual([r.paso, r.comando], ['pr', '/hu:pr 12']);
  assert.match(r.motivo, /El PR #5 tiene cambios pedidos en la revisión/);
  r = entregada({ numero: 5, estado: 'abierto', revision: 'aprobado', ...limpio });
  assert.deepEqual([r.paso, r.comando], ['esperar', null]);

  // En borrador también espera, y el motivo lo dice. Sin número, habla del PR de la HU.
  r = entregada({ numero: 5, estado: 'abierto', borrador: true, ...limpio });
  assert.deepEqual([r.paso, r.comando], ['esperar', null]);
  assert.match(r.motivo, /si llegan comentarios, \/hu:pr 12\. Está en borrador: antes de aprobarlo, un humano lo marca como listo para revisión\.$/);
  r = entregada({ estado: 'abierto', ...limpio }, null);
  assert.match(r.motivo, /^El PR de la HU está listo: falta la aprobación y el merge/);
});

test('resumenPr con la salida real de pr.mjs estado (checks en español)', () => {
  const r = resumenPr({
    numero: 9, url: 'https://example.test/pr/9', titulo: 't', estado: 'abierto', borrador: false, rama: 'feature/12_X', base: 'develop', revision: 'revision-pendiente',
    checks: ['pasa', 'omitido', 'falla', 'cancelado', 'pendiente'].map((estado, i) => ({ nombre: `c${i}`, estado, url: null })),
    resumenChecks: { total: 5 }, hilosSinResolver: 0,
  });
  assert.deepEqual(r, {
    numero: 9, url: 'https://example.test/pr/9', estado: 'abierto', borrador: false, revision: 'revision-pendiente',
    hilosSinResolver: 0, checks: 5, checksFallidos: ['c2', 'c3'], checksPendientes: ['c4'],
  });
  const d = decidirSiguiente(lista({ fases: { ...lista().fases, entregada: { ...ts, pr: { numero: 9 } } }, pr: r }));
  assert.deepEqual([d.paso, d.comando], ['pr', '/hu:pr 12']);
  assert.match(d.motivo, /El PR #9 tiene checks en rojo \(c2, c3\) y checks pendientes \(c4\)/);
  const verde = resumenPr({ numero: 9, estado: 'abierto', hilosSinResolver: 0, checks: [{ nombre: 'build', estado: 'pasa' }, { nombre: 'e2e', estado: 'omitido' }] });
  assert.deepEqual([verde.checksFallidos, verde.checksPendientes], [[], []]);
  const v = decidirSiguiente(lista({ fases: { ...lista().fases, entregada: { ...ts, pr: { numero: 9 } } }, pr: verde }));
  assert.deepEqual([v.paso, v.comando], ['esperar', null]);
});

test('resumenPr, ultimaFase y mezclar', () => {
  const r = resumenPr({
    numero: 7, url: 'u', estado: 'OPEN', hilosSinResolver: 0,
    checks: ['pass', 'SUCCESS', 'skipping', 'neutral', 'fail', 'FAILURE', 'cancelled', 'TIMED_OUT', 'pending', 'IN_PROGRESS', 'queued', '', undefined]
      .map((estado, i) => ({ nombre: `c${i}`, estado })),
  });
  assert.deepEqual(r.checksFallidos, ['c4', 'c5', 'c6', 'c7']);
  assert.deepEqual(r.checksPendientes, ['c8', 'c9', 'c10', 'c11', 'c12']);
  assert.equal(r.checks, 13);
  assert.match(resumenPr(null).error, /no es un objeto JSON/);
  assert.match(resumenPr({ numero: 1 }).error, /no trae checks y hilosSinResolver/);
  assert.equal(resumenPr({ error: 'sin sesión' }).error, 'sin sesión');

  assert.equal(ultimaFase(null), null);
  assert.equal(ultimaFase({}), null);
  assert.equal(ultimaFase({ dev: {}, activada: {} }), 'dev');
  assert.equal(ultimaFase({ dev: {}, otra: {} }), 'dev');

  assert.deepEqual(mezclar({ a: 1, l: [1, { x: 1 }], o: { p: 1 } }, { a: 2, l: [{ x: 1 }, 3], o: { q: 2 }, n: null }), { a: 2, l: [1, { x: 1 }, 3], o: { p: 1, q: 2 }, n: null });
  assert.deepEqual(mezclar({ l: [1] }, { l: 'texto' }), { l: 'texto' });
});

test('problemaDelReporte: mismas condiciones que la guardia de push', () => {
  const bien = { status: 'pass', mode: 'full', projects: ['app'], tree: 'abc', steps: [{ id: 'test', project: 'app', status: 'pass' }] };
  const perfil = { projects: [{ name: 'app' }] };
  assert.equal(problemaDelReporte(bien, perfil, 'r'), null);
  assert.match(problemaDelReporte({ ...bien, mode: undefined }, perfil, 'r'), /no dice en qué modo/);
  assert.match(problemaDelReporte({ ...bien, projects: ['app', 'app'] }, perfil, 'r'), /app: sin paso test/);
  assert.match(problemaDelReporte({ ...bien, tree: null, treeError: 'git write-tree falló' }, perfil, 'r'), /git write-tree falló/);
  assert.match(problemaDelReporte(null, perfil, 'r'), /no es JSON válido/);
});
