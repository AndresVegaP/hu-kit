import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decidirPush, detectarPushes, analizarArgs, comandosDe } from '../plugins/hu/scripts/hooks/guardia-push.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const GATE = resolve(HERE, '../plugins/hu/scripts/gate.mjs');
const DESPACHADOR = resolve(HERE, '../plugins/hu/scripts/hooks/despachador.mjs');
const OK = 'node -e "process.exit(0)"';
const HAS_GIT = spawnSync('git', ['--version']).status === 0;
const noGit = !HAS_GIT && 'sin git';
const HU_DIR = 'docs/local/sprint-1_1_1/HU-12';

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

// Mismo git que usa el dev (sin forzar core.autocrlf), con autor fijo.
function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=guardia', '-c', 'user.email=guardia@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// Repo con commit en main y la carpeta docs/local fuera de git (como deja hu-dir --create).
function repo(files) {
  const ws = mkdtempSync(join(tmpdir(), 'guardia-'));
  write(ws, files);
  git(ws, 'init', '-q', '-b', 'main');
  writeFileSync(join(ws, '.git', 'info', 'exclude'), 'docs/local/\n');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', 'base');
  return ws;
}

const commitTodo = (ws, msg = 'cambio') => { git(ws, 'add', '-A'); git(ws, 'commit', '-q', '-m', msg); };

function gate(ws, ...args) {
  const r = spawnSync(process.execPath, [GATE, ...args], { cwd: ws, encoding: 'utf8' });
  return { code: r.status, json: JSON.parse(r.stdout) };
}

// Llamada del Copilot CLI / app: toolArgs es un JSON en texto.
const bash = (ws, command) => decidirPush({ toolName: 'bash', toolArgs: JSON.stringify({ command }) }, ws);
const motivo = (d) => d.permissionDecisionReason ?? '';

test('detecta git push en bash y PowerShell, y no lo confunde con otros comandos', () => {
  const base = resolve('base');
  const uno = (c) => detectarPushes(c, base);
  assert.deepEqual(uno('git push'), [{ args: [], dir: base }]);
  assert.deepEqual(uno('git -C ../otro push origin feature/1_A'), [{ args: ['origin', 'feature/1_A'], dir: resolve(base, '../otro') }]);
  assert.deepEqual(uno('cd repo && git push -u origin HEAD'), [{ args: ['-u', 'origin', 'HEAD'], dir: resolve(base, 'repo') }]);
  assert.deepEqual(uno('Set-Location -Path sub; & "C:\\Program Files\\Git\\cmd\\git.exe" push 2>&1 | Out-Null'), [{ args: [], dir: resolve(base, 'sub') }]);
  assert.equal(uno('bash -c "git push origin x"').length, 1);
  assert.equal(uno('powershell -NoProfile -Command "git push"').length, 1);
  assert.equal(uno('GIT_TRACE=1 git --no-pager -c core.x=y push > salida.txt').length, 1);
  assert.deepEqual(uno('git push origin x > log.txt')[0].args, ['origin', 'x']);
  for (const c of ['git stash push -m x', 'git commit -m "listo para git push"', 'echo git push', 'git status', 'npm run push', 'gitk push']) {
    assert.deepEqual(uno(c), [], c);
  }
});

test('detecta git push después de una asignación de PowerShell y en cmd /c o pwsh -Command sin comillas', () => {
  const base = resolve('base');
  const uno = (c) => detectarPushes(c, base);
  assert.deepEqual(uno('$out = git push origin main 2>&1; $out'), [{ args: ['origin', 'main'], dir: base }]);
  assert.deepEqual(uno('$r = git push -u origin feature/12_crear-endpoint 2>&1'), [{ args: ['-u', 'origin', 'feature/12_crear-endpoint'], dir: base }]);
  assert.deepEqual(uno('$null = git push origin main'), [{ args: ['origin', 'main'], dir: base }]);
  assert.deepEqual(uno('$out=git push origin main'), [{ args: ['origin', 'main'], dir: base }]);
  assert.deepEqual(uno('[string]$out = git push'), [{ args: [], dir: base }]);
  assert.deepEqual(uno('$script:r += git push origin x'), [{ args: ['origin', 'x'], dir: base }]);
  assert.deepEqual(uno('cmd /c git push origin main'), [{ args: ['origin', 'main'], dir: base }]);
  assert.deepEqual(uno('cmd.exe /C git push origin main'), [{ args: ['origin', 'main'], dir: base }]);
  assert.deepEqual(uno('pwsh -NoProfile -Command git push origin main'), [{ args: ['origin', 'main'], dir: base }]);
  assert.deepEqual(uno('$r = cmd /c git push origin main'), [{ args: ['origin', 'main'], dir: base }]);
  assert.deepEqual(uno('Push-Location sub; git push'), [{ args: [], dir: resolve(base, 'sub') }]);
  assert.equal(uno('cmd /c "git push origin main"').length, 1, 'con comillas se sigue viendo una sola vez');
  assert.deepEqual(uno('if git push origin x; then echo ok; fi'), [{ args: ['origin', 'x'], dir: base }]);
  assert.deepEqual(uno('npm test; then git push'), [{ args: [], dir: base }]);
  for (const c of ['$msg = "git push"', 'cmd /c echo git push', '$x = 1', '$git = "push"', 'cmd /c git status']) {
    assert.deepEqual(uno(c), [], c);
  }
});

test('lee el input de write_powershell y write_bash (escribir en una sesión abierta de la Copilot CLI)', () => {
  assert.deepEqual(comandosDe({ toolName: 'write_powershell', toolArgs: '{"sessionId":"pwsh-1","input":"git push origin main\\n","delay":5}' }), ['git push origin main\n']);
  assert.deepEqual(comandosDe({ toolName: 'write_bash', toolArgs: { sessionId: '1', input: 'git push\n' } }), ['git push\n']);
  assert.deepEqual(comandosDe({ toolName: 'apply_patch', toolArgs: { input: 'git push' } }), [], 'el input de una herramienta que no es terminal no es un comando');
});

test('opciones de git push: dry-run, borrado, masivos y refspecs', () => {
  assert.equal(analizarArgs(['--dry-run']).dryRun, true);
  assert.equal(analizarArgs(['-un', 'origin']).dryRun, true);
  assert.equal(analizarArgs(['--delete', 'origin', 'x']).borrado, true);
  assert.equal(analizarArgs(['-d', 'origin', 'x']).borrado, true);
  assert.equal(analizarArgs(['--all']).masivo, '--all');
  assert.equal(analizarArgs(['--tags', 'origin']).masivo, '--tags');
  const a = analizarArgs(['-4', '-o', 'ci.skip', '--force-with-lease=x', 'origin', '+HEAD:feature/1_A']);
  assert.equal(a.remoto, 'origin');
  assert.deepEqual(a.refspecs, ['+HEAD:feature/1_A']);
  assert.equal(a.dryRun || a.borrado || Boolean(a.masivo), false);
});

test('lee el comando de la llamada en los formatos de Copilot y de VS Code, nunca el contenido de un archivo', () => {
  assert.deepEqual(comandosDe({ toolName: 'bash', toolArgs: JSON.stringify({ command: 'git push', description: 'x' }) }), ['git push']);
  assert.deepEqual(comandosDe({ tool_name: 'run_in_terminal', tool_input: { command: 'git push', explanation: 'x', isBackground: false } }), ['git push']);
  assert.deepEqual(comandosDe({ toolName: 'create', toolArgs: { path: 'README.md', file_text: 'git push' } }), []);
  assert.deepEqual(comandosDe({ toolName: 'powershell', toolArgs: 'git push' }), ['git push']);
  assert.deepEqual(comandosDe({ toolName: 'edit', toolArgs: 'git push' }), []);
});

test('con perfil y rama de HU: el push pasa solo con el gate en verde sobre el contenido que se empuja', { skip: noGit }, () => {
  const ws = repo({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}', 'app/src/a.ts': 'export const a = 1;\n' });
  git(ws, 'checkout', '-q', '-b', 'feature/12_Prueba');
  mkdirSync(join(ws, HU_DIR), { recursive: true });
  const reporte = join(ws, HU_DIR, '_ai', 'gate-report.json');

  // Gate en verde ANTES del commit: el push del commit con exactamente eso pasa.
  write(ws, { 'app/src/a.ts': 'export const a = 2;\n' });
  assert.equal(gate(ws, '--mode', 'full', '--hu', '12').code, 0);
  let d = bash(ws, 'git push -u origin feature/12_Prueba');
  assert.equal(d.permissionDecision, 'deny', 'el cambio todavía no está commiteado');
  assert.match(motivo(d), /verificó un contenido distinto/);
  assert.match(motivo(d), /M app\/src\/a\.ts/);
  commitTodo(ws);
  for (const c of ['git push -u origin feature/12_Prueba', 'git push', 'git push origin HEAD', 'git push --dry-run origin develop']) {
    assert.deepEqual(bash(ws, c), {}, c);
  }

  // Lo que queda sin commitear no se empuja: no cuenta.
  write(ws, { 'app/src/borrador.ts': 'export {};\n' });
  assert.deepEqual(bash(ws, 'git push'), {});
  // Un commit posterior al gate sí bloquea, con la lista de diferencias.
  commitTodo(ws, 'otro');
  d = bash(ws, 'git push');
  assert.match(motivo(d), /A app\/src\/borrador\.ts/);
  assert.equal(gate(ws, '--mode', 'full', '--hu', '12').code, 0);
  assert.deepEqual(bash(ws, 'git push'), {}, 'el gate corrido sobre el último commit vale');

  // Destinos y formas que el agente nunca usa.
  assert.match(motivo(bash(ws, 'git push origin HEAD:develop')), /no empuja a develop/);
  assert.match(motivo(bash(ws, 'git push origin feature/12_Prueba:refs/heads/main')), /no empuja a main/);
  assert.match(motivo(bash(ws, 'git push --all')), /varias ramas o tags/);
  assert.match(motivo(bash(ws, 'git push origin :feature/12_Prueba')), /borrar ramas remotas/);
  assert.match(motivo(bash(ws, 'git push origin --delete feature/12_Prueba')), /borrar ramas remotas/);
  assert.match(motivo(bash(ws, 'git push origin a b')), /una sola rama/);
  git(ws, 'checkout', '-q', 'main');
  assert.match(motivo(bash(ws, 'git push')), /no empuja a main/);
  git(ws, 'checkout', '-q', 'feature/12_Prueba');

  // Reportes que no sirven.
  const bueno = readFileSync(reporte, 'utf8');
  const con = (cambios) => writeFileSync(reporte, JSON.stringify({ ...JSON.parse(bueno), ...cambios }));
  con({ status: 'fail', steps: [{ id: 'test', project: 'app', status: 'fail' }] });
  assert.match(motivo(bash(ws, 'git push')), /terminó en fail \(test de app: fail\)/);
  con({ partial: true });
  assert.match(motivo(bash(ws, 'git push')), /fue parcial/);
  con({ projects: [] });
  assert.match(motivo(bash(ws, 'git push')), /no verificó app/);
  // Un reporte en pass sin tests en verde (gate anterior a la 0.3.1, o editado) tampoco sirve.
  const pasos = JSON.parse(bueno).steps;
  con({ steps: pasos.map((s) => (s.id === 'test' ? { ...s, status: 'skipped', reason: 'sin commands.test en el perfil' } : s)) });
  assert.match(motivo(bash(ws, 'git push')), /no corrió en verde los tests de todos los proyectos \(app: skipped, sin commands\.test en el perfil\)/);
  con({ steps: pasos.filter((s) => s.id !== 'test') });
  assert.match(motivo(bash(ws, 'git push')), /\(app: sin paso test\)/);
  con({ projects: ['app', 'app'] });
  assert.match(motivo(bash(ws, 'git push')), /\(app: sin paso test\)/, 'dos proyectos con el mismo nombre necesitan dos tests en pass');
  con({ tree: undefined });
  assert.match(motivo(bash(ws, 'git push')), /no tiene la huella de contenido/);
  rmSync(reporte);
  assert.match(motivo(bash(ws, 'git push')), /no hay reporte del gate.*\/hu:gate full --hu 12/);

  // Sin --hu, el reporte general de .ai/ también vale.
  assert.equal(gate(ws, '--mode', 'full').code, 0);
  assert.deepEqual(bash(ws, 'git push'), {});

  // Perfil sin confirmar.
  write(ws, { '.ai/repo-profile.json': profile({ confirmed: false }) });
  commitTodo(ws, 'perfil');
  assert.match(motivo(bash(ws, 'git push')), /no está confirmado/);
});

test('el perfil del kit sin versionar no cuenta en la huella (caso del piloto del 2026-11-26)', { skip: noGit }, () => {
  const ws = repo({ 'app/package.json': '{}', 'app/src/a.ts': 'export const a = 1;\n' });
  // Perfil local: ni commiteado ni ignorado, como queda si nadie responde si se versiona.
  write(ws, { '.ai/repo-profile.json': profile(), '.ai/repo-profile.proposed.json': profile({ confirmed: false }) });
  git(ws, 'checkout', '-q', '-b', 'feature/12_Prueba');
  mkdirSync(join(ws, HU_DIR), { recursive: true });
  write(ws, { 'app/src/a.ts': 'export const a = 2;\n' });
  assert.equal(gate(ws, '--mode', 'full', '--hu', '12').code, 0);
  git(ws, 'add', 'app/src/a.ts');
  git(ws, 'commit', '-q', '-m', 'fix(app): [12] - cambio');
  assert.deepEqual(bash(ws, 'git push -u origin feature/12_Prueba'), {}, 'el commit trae exactamente el código verificado');

  // Un archivo de código nuevo sin commitear sí cuenta: si estuvo en lo que pasó el gate, el push se bloquea.
  write(ws, { 'app/src/nuevo.ts': 'export {};\n' });
  assert.equal(gate(ws, '--mode', 'full', '--hu', '12').code, 0);
  assert.match(motivo(bash(ws, 'git push')), /app\/src\/nuevo\.ts/);
  assert.doesNotMatch(motivo(bash(ws, 'git push')), /repo-profile/);
});

test('una asignación de PowerShell, cmd /c o write_powershell no esquivan la guardia (caso de la revisión)', { skip: noGit }, () => {
  const ws = repo({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}' });
  git(ws, 'checkout', '-q', '-b', 'feature/12_crear-endpoint');
  const cli = (command) => decidirPush({ toolName: 'powershell', toolArgs: JSON.stringify({ command }) }, ws);
  assert.match(motivo(cli('$out = git push origin main 2>&1; $out')), /no empuja a main/);
  assert.match(motivo(cli('$null = git push origin main')), /no empuja a main/);
  assert.match(motivo(cli('cmd /c git push origin main')), /no empuja a main/);
  assert.match(motivo(cli('$r = git push -u origin feature/12_crear-endpoint 2>&1')), /no hay reporte del gate/);
  assert.match(motivo(decidirPush({ tool_name: 'run_in_terminal', tool_input: { command: '$out = git push origin main 2>&1', explanation: 'x' } }, ws)), /no empuja a main/);
  for (const toolName of ['write_powershell', 'write_bash']) {
    const d = decidirPush({ toolName, toolArgs: JSON.stringify({ sessionId: 'pwsh-1', input: 'git push origin main\n', delay: 5 }) }, ws);
    assert.match(motivo(d), /no empuja a main/, toolName);
  }
});

test('el push exige el gate full en verde, y el gate más reciente sobre ese contenido tiene que estar en verde', { skip: noGit }, () => {
  // e2e solo corre en el gate full: con HU_E2E_OK pasa, sin ella falla. El fast no lo corre.
  const e2e = 'node -e "process.exit(process.env.HU_E2E_OK ? 0 : 1)"';
  const conE2e = profile({ projects: [{ ...profile().projects[0], commands: { ...profile().projects[0].commands, e2e } }] });
  const ws = repo({ '.ai/repo-profile.json': conE2e, 'app/package.json': '{}', 'app/src/a.ts': 'export const a = 1;\n' });
  git(ws, 'checkout', '-q', '-b', 'feature/12_Prueba');
  mkdirSync(join(ws, HU_DIR), { recursive: true });
  write(ws, { 'app/src/a.ts': 'export const a = 2;\n' });
  commitTodo(ws);
  const gateEnv = (env, ...args) => {
    const r = spawnSync(process.execPath, [GATE, ...args], { cwd: ws, encoding: 'utf8', env: { ...process.env, HU_E2E_OK: '', ...env } });
    return r.status;
  };
  const push = () => bash(ws, 'git push -u origin feature/12_Prueba');
  const reporteHu = join(ws, HU_DIR, '_ai', 'gate-report.json');
  const reporteAi = join(ws, '.ai', 'gate-report.json');
  const fecha = (abs, ms) => utimesSync(abs, new Date(ms), new Date(ms));

  // Un gate fast en verde no alcanza para empujar.
  assert.equal(gateEnv({}, '--mode', 'fast', '--hu', '12'), 0);
  let d = push();
  assert.equal(d.permissionDecision, 'deny');
  assert.match(motivo(d), /corrió en modo fast.*gate full en verde.*corre \/hu:gate full --hu 12/);

  // Caso de la revisión: el full falla (e2e) y después un fast pasa sobre el mismo commit.
  assert.equal(gateEnv({}, '--mode', 'full', '--hu', '12'), 1);
  assert.match(motivo(push()), /terminó en fail \(e2e de app: fail\)/);
  assert.equal(gateEnv({}, '--mode', 'fast'), 0);
  assert.match(motivo(push()), /modo fast.*corre \/hu:gate full --hu 12/, 'un fast en verde no tapa el full en rojo');

  // El full en verde sobre el commit deja empujar, aunque después se haya corrido un fast en verde.
  assert.equal(gateEnv({ HU_E2E_OK: '1' }, '--mode', 'full', '--hu', '12'), 0);
  fecha(reporteAi, Date.now() - 60_000);
  assert.deepEqual(push(), {});
  fecha(reporteAi, Date.now() + 60_000);
  assert.deepEqual(push(), {}, 'un fast posterior en verde no contradice al full');

  // Uno viejo en verde no tapa uno nuevo en rojo sobre el mismo contenido.
  assert.equal(gateEnv({}, '--mode', 'full'), 1);
  fecha(reporteAi, Date.now() + 60_000);
  d = push();
  assert.match(motivo(d), /el gate más reciente sobre este contenido \(\.ai\/gate-report\.json\) terminó en fail \(e2e de app: fail\)/);
  assert.match(motivo(d), /corre \/hu:gate full --hu 12/);
  // Si el rojo es más viejo que el verde, decide el verde.
  fecha(reporteAi, Date.now() - 120_000);
  assert.deepEqual(push(), {});
  // La fecha del reporte, si la tiene, manda sobre la del archivo.
  const rojo = JSON.parse(readFileSync(reporteAi, 'utf8'));
  writeFileSync(reporteAi, JSON.stringify({ ...rojo, finishedAt: new Date(Date.now() + 3_600_000).toISOString() }));
  fecha(reporteAi, Date.now() - 120_000);
  assert.match(motivo(push()), /más reciente sobre este contenido \(\.ai\/gate-report\.json\) terminó en fail/);
  writeFileSync(reporteAi, JSON.stringify({ ...rojo, finishedAt: '2000-01-01T00:00:00.000Z' }));
  assert.deepEqual(push(), {}, 'un reporte en rojo con fecha vieja no tapa al verde más nuevo');
  // Un reporte en rojo sobre otro contenido no cuenta.
  writeFileSync(reporteAi, JSON.stringify({ ...rojo, tree: '0'.repeat(40) }));
  fecha(reporteAi, Date.now() + 60_000);
  assert.deepEqual(push(), {});
  rmSync(reporteAi);

  // El reporte del hook agentStop (build y tests) también cuenta como el más reciente sobre ese contenido.
  const verde = JSON.parse(readFileSync(reporteHu, 'utf8'));
  const stop = join(ws, HU_DIR, '_ai', 'gate-agent-stop.json');
  writeFileSync(stop, JSON.stringify({ ...verde, mode: 'fast', partial: true, status: 'fail', steps: [{ id: 'test', project: 'app', status: 'fail' }] }));
  fecha(stop, Date.now() + 60_000);
  assert.match(motivo(push()), /más reciente sobre este contenido \(docs\/local\/sprint-1_1_1\/HU-12\/_ai\/gate-agent-stop\.json\) terminó en fail \(test de app: fail\)/);
  fecha(stop, Date.now() - 120_000);
  assert.deepEqual(push(), {});
  // Solo, sin un reporte del gate full, no alcanza.
  rmSync(reporteHu);
  assert.match(motivo(push()), /no hay reporte del gate.*corre \/hu:gate full --hu 12/);
});

test('fuera del kit no interviene; con rama de HU o perfil propuesto exige preparar el repo', { skip: noGit }, () => {
  const ws = repo({ 'a.txt': 'a\n' });
  git(ws, 'checkout', '-q', '-b', 'topic');
  assert.deepEqual(bash(ws, 'git push origin topic'), {});
  assert.deepEqual(bash(ws, 'git push --all'), {});
  git(ws, 'checkout', '-q', 'main');
  assert.deepEqual(bash(ws, 'git push'), {}, 'en un repo ajeno al kit, ni siquiera main');

  git(ws, 'checkout', '-q', '-b', 'dummy/7_Ajuste');
  assert.match(motivo(bash(ws, 'git push')), /perfil confirmado.*\/hu:repo-preparar.*\/hu:gate full --hu 7/);
  git(ws, 'checkout', '-q', 'topic');
  write(ws, { '.ai/repo-profile.proposed.json': profile({ confirmed: false }) });
  assert.match(motivo(bash(ws, 'git push')), /perfil confirmado/);

  // Fuera de un repo git: no opina.
  assert.deepEqual(bash(mkdtempSync(join(tmpdir(), 'guardia-sin-git-')), 'git push'), {});
});

test('herramientas MCP que escriben directo en GitHub: bloqueadas en los repos del kit', { skip: noGit }, () => {
  const kit = repo({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}' });
  const ajeno = repo({ 'a.txt': 'a\n' });
  for (const nombre of ['github-mcp-server-push_files', 'mcp_github_create_or_update_file', 'delete_file']) {
    assert.match(motivo(decidirPush({ toolName: nombre, toolArgs: { owner: 'o', repo: 'r' } }, kit)), /escribe directo en GitHub/, nombre);
    assert.deepEqual(decidirPush({ toolName: nombre, toolArgs: {} }, ajeno), {}, nombre);
  }
  assert.deepEqual(decidirPush({ toolName: 'github-mcp-server-get_file_contents', toolArgs: {} }, kit), {});
});

test('de punta a punta por el despachador (hook preToolUse): formatos de Copilot y de VS Code', { skip: noGit }, () => {
  const ws = repo({ '.ai/repo-profile.json': profile(), 'app/package.json': '{}' });
  git(ws, 'checkout', '-q', '-b', 'feature/12_Prueba');
  const despachadorCrudo = (texto) => {
    const r = spawnSync(process.execPath, [DESPACHADOR, 'preToolUse'], { input: texto, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const despachador = (payload) => despachadorCrudo(JSON.stringify({ cwd: ws, ...payload }));
  const copilot = despachador({ toolName: 'powershell', toolArgs: JSON.stringify({ command: 'git push origin HEAD:main' }) });
  assert.equal(copilot.permissionDecision, 'deny');
  assert.match(copilot.permissionDecisionReason, /^\[Kit HU\] Push bloqueado: el agente no empuja a main/);
  const vscode = despachador({ tool_name: 'run_in_terminal', tool_input: { command: 'git push -u origin feature/12_Prueba' } });
  assert.match(vscode.permissionDecisionReason, /no hay reporte del gate/);
  assert.deepEqual(despachador({ toolName: 'bash', toolArgs: JSON.stringify({ command: 'git status' }) }), {});
  assert.deepEqual(despachador({ toolName: 'create', toolArgs: JSON.stringify({ path: 'NOTAS.md', file_text: 'después: git push' }) }), {});

  // Respaldo: una llamada cortada que menciona git push se bloquea, aunque no se pueda leer el repo.
  assert.match(despachadorCrudo(`{"cwd":${JSON.stringify(ws)},"toolName":"powershell","toolArgs":"{\\"command\\":\\"git push origin`).permissionDecisionReason,
    /^\[Kit HU\] Push bloqueado: no se pudo revisar la llamada \(JSON inválido o incompleto/);
  const anidado = `{"cwd":${JSON.stringify(ws)},"toolName":"bash","toolArgs":{"command":"git push","x":${'['.repeat(20000)}${']'.repeat(20000)}}}`;
  assert.equal(despachadorCrudo(anidado).permissionDecision, 'deny', 'un payload que hace fallar la revisión no se convierte en permiso');
});
