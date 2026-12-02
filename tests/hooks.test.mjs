import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { enDesarrollo, testsEnVerde, pasosEnRojo } from '../plugins/hu/scripts/hooks/agent-stop.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = resolve(HERE, '../plugins/hu');
const HOOKS = join(PLUGIN, 'scripts/hooks');
const DESPACHADOR = join(HOOKS, 'despachador.mjs');
const GATE = join(PLUGIN, 'scripts/gate.mjs');
const HOOKS_JSON = join(PLUGIN, 'com.github.copilot/hooks/hooks.json');
const HAS_GIT = spawnSync('git', ['--version']).status === 0;
const ARCHIVOS_HOOKS = ['despachador.mjs', 'no-env.mjs', 'sql-solo-lectura.mjs', 'filtro-ado.mjs', 'filtro-github.mjs', 'tests-congelados.mjs', 'guardia-push.mjs', 'agent-stop.mjs'];
const HAS_POWERSHELL = process.platform === 'win32' && spawnSync('powershell.exe', ['-NoProfile', '-Command', 'exit 0']).status === 0;

// Entorno limpio: sin depuración ni carpetas de datos heredadas de quien corre los tests.
function entorno(extra = {}) {
  const env = { ...process.env };
  for (const k of ['HU_KIT_DEBUG', 'COPILOT_PLUGIN_DATA', 'CLAUDE_PLUGIN_DATA']) delete env[k];
  return { ...env, ...extra };
}

// Corre el despachador y comprueba el contrato: un único JSON en stdout y código 0.
function correr(evento, texto, { env = {}, script = DESPACHADOR, cwd } = {}) {
  const args = evento === undefined ? [script] : [script, evento];
  const r = spawnSync(process.execPath, args, { input: texto, encoding: 'utf8', env: entorno(env), cwd });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
const pre = (payload, opciones) => correr('preToolUse', JSON.stringify(payload), opciones);
const copilot = (toolName, args) => ({ toolName, toolArgs: typeof args === 'string' ? args : JSON.stringify(args) });
const vscode = (tool_name, tool_input) => ({ tool_name, tool_input });
const razon = (d) => d.permissionDecisionReason ?? '';

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=hooks', '-c', 'user.email=hooks@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function escribir(raiz, archivos) {
  for (const [ruta, contenido] of Object.entries(archivos)) {
    mkdirSync(dirname(join(raiz, ruta)), { recursive: true });
    writeFileSync(join(raiz, ruta), typeof contenido === 'string' ? contenido : JSON.stringify(contenido));
  }
}

// Repo git "de mentira": solo .git/HEAD, que es lo que lee sessionStart (no corre git).
function repoFalso(head, archivos = {}) {
  const raiz = mkdtempSync(join(tmpdir(), 'hooks-repo-'));
  escribir(raiz, { '.git/HEAD': `${head}\n`, ...archivos });
  return raiz;
}

test('hooks.json registra sessionStart, preToolUse y agentStop, hacia el despachador, sin sintaxis de PowerShell 7', () => {
  const { hooks } = JSON.parse(readFileSync(HOOKS_JSON, 'utf8'));
  assert.deepEqual(Object.keys(hooks).sort(), ['agentStop', 'preToolUse', 'sessionStart']);
  // agentStop puede correr build y tests: su timeout es amplio (el gate que lanza tiene un poco menos).
  for (const [evento, timeout] of [['sessionStart', 15], ['preToolUse', 30], ['agentStop', 900]]) {
    assert.equal(hooks[evento].length, 1);
    const h = hooks[evento][0];
    assert.equal(h.type, 'command');
    assert.equal(h.timeoutSec, timeout);
    assert.match(h.powershell, /\$env:PLUGIN_ROOT/);
    assert.match(h.powershell, /'\$\{PLUGIN_ROOT\}'/);
    assert.match(h.powershell, new RegExp(`Join-Path \\$r 'scripts/hooks/despachador\\.mjs'; if \\(Test-Path -LiteralPath \\$s\\) \\{ node \\$s ${evento} \\} else \\{ '\\{\\}' \\}`));
    assert.doesNotMatch(h.powershell, /&&|\?\?|\?\./, 'PowerShell 5.1 no entiende &&, ?? ni ?.');
    assert.match(h.bash, new RegExp(`/scripts/hooks/despachador\\.mjs"; if \\[ -f "\\$s" \\]; then node "\\$s" ${evento}; else echo '\\{\\}'; fi`));
  }
  assert.ok(existsSync(DESPACHADOR));
  for (const archivo of ARCHIVOS_HOOKS) assert.ok(existsSync(join(HOOKS, archivo)), archivo);
  assert.ok(!existsSync(join(HOOKS, 'sonda.mjs')), 'la sonda del piloto ya no existe');
});

test('despachador: cada regla deniega con su mensaje, y la primera que deniega gana', () => {
  const ws = mkdtempSync(join(tmpdir(), 'hooks-'));
  escribir(ws, { 'tests/a.test.mjs': 'a', '.ai/locks/hu-7.sha256': `${'0'.repeat(64)}  tests/a.test.mjs\n` });
  const en = (payload) => pre({ cwd: ws, ...payload });
  assert.match(razon(en(vscode('read_file', { filePath: join(ws, '.env') }))), /^\[Kit HU\] Regla no-env:/);
  assert.match(razon(en(copilot('powershell', { command: 'echo $env:HU_ADO_PAT' }))), /^\[Kit HU\] Regla de secretos:/);
  assert.match(razon(en(copilot('sqlcl-run-sql', { sql: 'DELETE FROM empleados' }))), /^\[Kit HU\] SQL de solo lectura: `DELETE` modifica datos\./);
  assert.match(razon(en(vscode('mcp_ado_wit_create_work_item', { title: 'x' }))), /^\[Kit HU\] Escritura directa en ADO: .* ado\.mjs \(task-crear, actualizar, comentar, testcase-crear\)/);
  assert.match(razon(en(vscode('mcp_github_create_pull_request', { title: 'x' }))), /^\[Kit HU\] Escritura directa en GitHub: .* pr\.mjs/);
  assert.match(razon(en(copilot('bash', { command: 'gh pr comment 1 -b listo' }))), /^\[Kit HU\] Escritura directa en GitHub: `gh pr comment`/);
  assert.match(razon(en(copilot('edit', { path: 'tests/a.test.mjs', old_str: 'a', new_str: 'b' }))), /^\[Kit HU\] Tests congelados: `tests\/a\.test\.mjs` está congelado en \.ai\/locks\/hu-7\.sha256/);
  assert.match(razon(en(copilot('create', { path: '.ai/baselines/x.json', file_text: '{}' }))), /^\[Kit HU\] Tests congelados: `\.ai\/baselines\/x\.json` es un archivo de lock o de baseline del kit/);
  // Orden: no-env → SQL → ADO → GitHub → test-lock (→ push, abajo).
  assert.match(razon(en(copilot('powershell', { command: 'Get-Content .env | sql -S hr@db' }))), /^\[Kit HU\] Regla no-env:/);
  assert.match(razon(en(copilot('powershell', { command: 'echo "DELETE FROM t;" | sql -S hr@db; az boards work-item create --title x' }))), /^\[Kit HU\] SQL de solo lectura:/);
  assert.match(razon(en(copilot('bash', { command: 'gh pr create --fill; az boards work-item create --title x' }))), /^\[Kit HU\] Escritura directa en ADO:/);
  assert.match(razon(en(copilot('bash', { command: 'rm tests/a.test.mjs; gh pr merge 1' }))), /^\[Kit HU\] Escritura directa en GitHub:/);
  // Lo que no toca ninguna regla pasa, y los comandos del kit son el camino para escribir afuera.
  assert.deepEqual(en(vscode('read_file', { filePath: join(ws, 'README.md') })), {});
  assert.deepEqual(en(copilot('sqlcl-run-sql', { sql: 'SELECT * FROM empleados' })), {});
  assert.deepEqual(en(copilot('ado-wit_get_work_item', { id: 12 })), {});
  assert.deepEqual(en(copilot('github-mcp-server-get_pull_request', { pullNumber: 1 })), {});
  assert.deepEqual(en(copilot('powershell', { command: 'git status' })), {});
  assert.deepEqual(en(copilot('powershell', { command: 'gh pr view 1 --json title' })), {});
  assert.deepEqual(en(copilot('view', { path: 'tests/a.test.mjs' })), {});
  assert.deepEqual(en(copilot('bash', { command: 'node ado.mjs task-crear 7 --tipo analisis --titulo "Análisis" --archivo task.md --dry-run' })), {});
  assert.deepEqual(en(copilot('bash', { command: 'node pr.mjs crear --hu 7 --titulo "feat: login" --archivo pr.md --dry-run' })), {});
  assert.deepEqual(en(copilot('bash', { command: 'node locks.mjs congelar tests/b.test.mjs --hu 7' })), {});
});

test('despachador: ADO y test-lock van antes que la guardia de push, que sigue funcionando', { skip: !HAS_GIT && 'sin git' }, () => {
  const ws = mkdtempSync(join(tmpdir(), 'hooks-git-'));
  escribir(ws, { 'a.txt': 'a\n', 'tests/a.test.mjs': 'a\n' });
  git(ws, 'init', '-q', '-b', 'main');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', 'base');
  git(ws, 'checkout', '-q', '-b', 'feature/7_Prueba');
  escribir(ws, { '.ai/locks/hu-7.sha256': `${'0'.repeat(64)}  tests/a.test.mjs\n` });
  const en = (payload) => pre({ cwd: ws, ...payload });
  assert.match(razon(en(copilot('powershell', { command: 'git push' }))), /^\[Kit HU\] Push bloqueado: el repo no tiene un perfil confirmado/);
  assert.match(razon(en(copilot('powershell', { command: 'az boards work-item update --id 7 --state Active; git push' }))), /^\[Kit HU\] Escritura directa en ADO/);
  assert.match(razon(en(copilot('powershell', { command: 'git rm tests/a.test.mjs; git push' }))), /^\[Kit HU\] Tests congelados:/);
});

test('despachador: los demás eventos no opinan', () => {
  const fuera = mkdtempSync(join(tmpdir(), 'hooks-fuera-'));
  for (const evento of ['postToolUse', 'userPromptSubmitted', 'subagentStart', 'subagentStop', 'sessionEnd', 'errorOccurred', 'cualquiera']) {
    assert.deepEqual(correr(evento, JSON.stringify({ cwd: fuera, ...copilot('view', { path: '.env' }) })), {}, evento);
  }
  assert.deepEqual(correr(undefined, '{}'), {}, 'sin evento');
  assert.deepEqual(correr('preToolUse', ''), {}, 'preToolUse sin datos');
  // agentStop fuera de un repo, sin datos o con el JSON roto: deja terminar.
  assert.deepEqual(correr('agentStop', JSON.stringify({ cwd: fuera })), {});
  assert.deepEqual(correr('agentStop', '', { cwd: fuera }), {});
  assert.deepEqual(correr('agentStop', '{"cwd":', { cwd: fuera }), {});
  assert.deepEqual(correr('agentStop', '[1, 2]', { cwd: fuera }), {});
});

test('despachador: falla cerrado cuando la llamada no se puede leer', () => {
  const cortado = (texto) => correr('preToolUse', texto);
  assert.match(razon(cortado('{"toolName":"view","toolArgs":"{\\"path\\":\\".env\\"')), /^\[Kit HU\] Regla no-env: no se pudo revisar la llamada \(JSON inválido o incompleto/);
  assert.match(razon(cortado('{"toolName":"bash","toolArgs":"{\\"command\\":\\"cat ~/.hu-kit/secretos/ado')), /^\[Kit HU\] Regla de secretos: no se pudo revisar/);
  assert.match(razon(cortado('{"toolName":"bash","toolArgs":"{\\"command\\":\\"gh auth token')), /^\[Kit HU\] Regla de secretos: no se pudo revisar/);
  assert.match(razon(cortado('{"toolName":"bash","toolArgs":"{\\"command\\":\\"git push origin')), /^\[Kit HU\] Push bloqueado: no se pudo revisar/);
  assert.match(razon(cortado('{"toolName":"sqlcl-run-sql","toolArgs":"{\\"sql\\":\\"DROP TABLE t')), /^\[Kit HU\] SQL de solo lectura: no se pudo revisar la llamada .* y menciona SQL con palabras de escritura\./);
  assert.match(razon(cortado('{"toolName":"powershell","toolArgs":"{\\"command\\":\\"sqlplus -S hr@db @limpiar')), /^\[Kit HU\] SQL de solo lectura: no se pudo revisar/);
  assert.match(razon(cortado('{"toolName":"ado-wit_update_work_item","toolArgs":"{\\"id')), /^\[Kit HU\] Escritura directa en ADO: no se pudo revisar la llamada .* y parece una escritura en ADO\. En el kit, ADO se escribe solo con los comandos de ado\.mjs/);
  assert.match(razon(cortado('{"toolName":"powershell","toolArgs":"{\\"command\\":\\"az boards work-item create --title')), /^\[Kit HU\] Escritura directa en ADO/);
  assert.match(razon(cortado('{"toolName":"bash","toolArgs":"{\\"command\\":\\"gh pr create --fill')), /^\[Kit HU\] Escritura directa en GitHub: no se pudo revisar la llamada .* y parece una escritura en GitHub\. En el kit, GitHub se escribe solo con pr\.mjs/);
  assert.match(razon(cortado('{"toolName":"mcp_github_merge_pull_request","toolArgs":"{\\"pullNumber')), /^\[Kit HU\] Escritura directa en GitHub/);
  assert.match(razon(cortado('{"toolName":"edit","toolArgs":"{\\"path\\":\\".ai/locks/hu-1.sha256')), /^\[Kit HU\] Tests congelados: no se pudo revisar la llamada .* y menciona \.ai\/locks o \.ai\/baselines/);
  assert.match(razon(cortado('{"toolName":"edit","toolArgs":"{\\"path\\":\\"C:\\\\\\\\repo\\\\\\\\.ai\\\\\\\\baselines\\\\\\\\x.json')), /^\[Kit HU\] Tests congelados: no se pudo revisar/, 'rutas de Windows escapadas en el JSON');
  assert.deepEqual(cortado('{"toolName":"bash","toolArgs":"{\\"command\\":\\"gh pr view 1'), {});
  assert.deepEqual(cortado('{"toolName":"edit","toolArgs":"{\\"path\\":\\".ai/locksmith.md'), {});
  assert.deepEqual(cortado('{"toolName":"bash","toolArgs":"{\\"command\\":\\"ls'), {});
  assert.deepEqual(cortado('{"toolName":"sqlcl-run-sql","toolArgs":"{\\"sql\\":\\"SELECT * FROM t'), {});
  // JSON válido que no es un objeto: tampoco se lee como una llamada.
  assert.match(razon(cortado('"git push origin main"')), /Push bloqueado: no se pudo revisar la llamada \(la llamada no es un objeto JSON\)/);
  assert.match(razon(cortado('["sqlcl-run-sql", "DELETE FROM t"]')), /^\[Kit HU\] SQL de solo lectura: no se pudo revisar/);
  assert.deepEqual(cortado('null'), {});
  // Anidado: una revisión que se cae (pila agotada) no se convierte en permiso.
  const profundo = (args) => `{"toolName":"sqlcl-run-sql","toolArgs":${JSON.stringify(args).slice(0, -1)},"x":${'['.repeat(20000)}${']'.repeat(20000)}}}`;
  assert.equal(cortado(profundo({ sql: 'DELETE FROM t' })).permissionDecision, 'deny');
});

// Copia del despachador con reglas a medida: así se prueba qué pasa si una regla no carga o falla.
function despachadorCon(reglas) {
  const dir = mkdtempSync(join(tmpdir(), 'hooks-copia-'));
  const hooks = join(dir, 'scripts', 'hooks');
  mkdirSync(hooks, { recursive: true });
  for (const archivo of ARCHIVOS_HOOKS) {
    if (reglas[archivo] === undefined) copyFileSync(join(HOOKS, archivo), join(hooks, archivo));
    else if (reglas[archivo] !== null) writeFileSync(join(hooks, archivo), reglas[archivo]);
  }
  return join(hooks, 'despachador.mjs');
}

test('despachador: si una regla no carga o lanza un error, decide el respaldo y siguen las demás', () => {
  const ws = mkdtempSync(join(tmpdir(), 'hooks-'));
  const conSqlRota = despachadorCon({ 'sql-solo-lectura.mjs': "throw new Error('regla rota');\n" });
  const en = (script, payload) => pre({ cwd: ws, ...payload }, { script });
  let d = en(conSqlRota, copilot('sqlcl-run-sql', { sql: 'DELETE FROM t' }));
  assert.match(razon(d), /^\[Kit HU\] SQL de solo lectura: no se pudo revisar la llamada \(sql-solo-lectura: regla rota\)/);
  assert.deepEqual(en(conSqlRota, copilot('sqlcl-run-sql', { sql: 'SELECT * FROM t' })), {}, 'el respaldo no ve escritura y las demás reglas no opinan');
  assert.match(razon(en(conSqlRota, vscode('read_file', { filePath: '.env' }))), /^\[Kit HU\] Regla no-env: el agente/, 'no-env corre antes y no se entera');
  assert.match(razon(en(conSqlRota, copilot('powershell', { command: 'az repos pr create --title x' }))), /^\[Kit HU\] Escritura directa en ADO/);

  // Una regla que falta, una que falla adentro y una sin la función esperada.
  const sinAdo = despachadorCon({ 'filtro-ado.mjs': null });
  d = en(sinAdo, copilot('ado-wit_create_work_item', { title: 'x' }));
  assert.match(razon(d), /^\[Kit HU\] Escritura directa en ADO: no se pudo revisar la llamada \(filtro-ado:/);
  assert.deepEqual(en(sinAdo, copilot('ado-wit_get_work_item', { id: 1 })), {});
  const adoQueFalla = despachadorCon({ 'filtro-ado.mjs': "export function decidirAdo() { throw new Error('falla adentro'); }\n" });
  assert.match(razon(en(adoQueFalla, copilot('powershell', { command: 'az boards work-item create --title x' }))), /filtro-ado: falla adentro/);
  const noEnvSinFuncion = despachadorCon({ 'no-env.mjs': 'export const otra = 1;\n' });
  assert.match(razon(en(noEnvSinFuncion, copilot('view', { path: '.env.local' }))), /^\[Kit HU\] Regla no-env: no se pudo revisar la llamada \(no-env:/);
  assert.match(razon(en(noEnvSinFuncion, copilot('sqlcl-run-sql', { sql: 'TRUNCATE TABLE t' }))), /^\[Kit HU\] SQL de solo lectura: no se pudo revisar/, 'el respaldo ya deniega');
  assert.match(razon(en(noEnvSinFuncion, copilot('sqlcl-run-sql', { sql: 'EXPLAIN PLAN FOR SELECT 1 FROM dual' }))), /^\[Kit HU\] SQL de solo lectura: `EXPLAIN` no es una consulta/,
    'el respaldo no ve escritura, pero la regla de SQL sigue aplicando');
  const pushRota = despachadorCon({ 'guardia-push.mjs': "throw new Error('sin guardia');\n" });
  assert.match(razon(en(pushRota, copilot('powershell', { command: 'git push origin feature/1_X' }))), /^\[Kit HU\] Push bloqueado: no se pudo revisar la llamada \(guardia-push: sin guardia\)/);
  assert.deepEqual(en(pushRota, copilot('powershell', { command: 'git status' })), {});

  // Los dos filtros nuevos también tienen respaldo.
  const sinGithub = despachadorCon({ 'filtro-github.mjs': null });
  assert.match(razon(en(sinGithub, copilot('bash', { command: 'gh pr create --fill' }))), /^\[Kit HU\] Escritura directa en GitHub: no se pudo revisar la llamada \(filtro-github:/);
  assert.match(razon(en(sinGithub, copilot('mcp_github_add_issue_comment', { body: 'x' }))), /^\[Kit HU\] Escritura directa en GitHub: no se pudo revisar/);
  assert.deepEqual(en(sinGithub, copilot('bash', { command: 'gh pr view 1' })), {});
  const lockRoto = despachadorCon({ 'tests-congelados.mjs': "export function decidirTestLock() { throw new Error('lock roto'); }\n" });
  assert.match(razon(en(lockRoto, copilot('create', { path: '.ai/baselines/x.json', file_text: '{}' }))), /^\[Kit HU\] Tests congelados: no se pudo revisar la llamada \(test-lock: lock roto\)/);
  assert.match(razon(en(lockRoto, copilot('bash', { command: 'rm -rf .ai/locks' }))), /^\[Kit HU\] Tests congelados: no se pudo revisar/);
  assert.deepEqual(en(lockRoto, copilot('edit', { path: 'src/x.mjs', old_str: 'a', new_str: 'b' })), {});
  // El respaldo de cualquier regla rota también bloquea un push.
  assert.match(razon(en(lockRoto, copilot('bash', { command: 'git push --all' }))), /^\[Kit HU\] Push bloqueado: no se pudo revisar la llamada \(test-lock: lock roto\)/);

  // agentStop con su módulo roto: nunca deja al agente atrapado.
  const stopRoto = despachadorCon({ 'agent-stop.mjs': "throw new Error('stop roto');\n" });
  assert.deepEqual(correr('agentStop', JSON.stringify({ cwd: ws }), { script: stopRoto }), {});
  const stopQueFalla = despachadorCon({ 'agent-stop.mjs': "export function decidirAgentStop() { throw new Error('falla adentro'); }\n" });
  assert.deepEqual(correr('agentStop', JSON.stringify({ cwd: ws }), { script: stopQueFalla }), {});
  const stopQueBloquea = despachadorCon({ 'agent-stop.mjs': "export function decidirAgentStop() { return { decision: 'block', reason: '[Kit HU] rojo', extra: 1 }; }\n" });
  assert.deepEqual(correr('agentStop', JSON.stringify({ cwd: ws }), { script: stopQueBloquea }), { decision: 'block', reason: '[Kit HU] rojo' });
});

test('sessionStart: contexto corto solo dentro de un repo del kit', () => {
  const fuera = mkdtempSync(join(tmpdir(), 'hooks-fuera-'));
  assert.deepEqual(correr('sessionStart', JSON.stringify({ cwd: fuera })), {}, 'fuera de un repo git');
  assert.deepEqual(correr('sessionStart', JSON.stringify({ cwd: repoFalso('ref: refs/heads/topic') })), {}, 'repo ajeno al kit');

  const conHu = repoFalso('ref: refs/heads/feature/123_Login', { 'src/app/x.ts': '' });
  assert.deepEqual(correr('sessionStart', JSON.stringify({ cwd: join(conHu, 'src', 'app') })), {
    additionalContext: '[Kit HU] Kit activo. Rama feature/123_Login (HU 123). Perfil: ausente (créalo con /hu:repo-preparar). Usa /hu:estado para ver en qué paso estás y el siguiente comando.',
  });

  const confirmado = repoFalso('ref: refs/heads/develop', { '.ai/repo-profile.json': { version: 1, confirmed: true } });
  assert.deepEqual(correr('sessionStart', JSON.stringify({ cwd: confirmado, sessionId: 's1', timestamp: 1 })), {
    additionalContext: '[Kit HU] Kit activo. Rama develop (sin HU). Perfil: confirmado. Usa /hu:estado para ver en qué paso estás y el siguiente comando.',
  });

  const propuesto = repoFalso('ref: refs/heads/dummy/9_Ajuste', { 'api/.ai/repo-profile.proposed.json': { confirmed: false }, 'api/src/x.cs': '' });
  assert.match(correr('sessionStart', JSON.stringify({ cwd: join(propuesto, 'api', 'src') })).additionalContext,
    /^\[Kit HU\] Kit activo\. Rama dummy\/9_Ajuste \(HU 9\)\. Perfil: propuesto \(confírmalo con \/hu:repo-preparar\)\./);
  const sinConfirmar = repoFalso('ref: refs/heads/main', { '.ai/repo-profile.json': { confirmed: false } });
  assert.match(correr('sessionStart', JSON.stringify({ cwd: sinConfirmar })).additionalContext, /Rama main \(sin HU\)\. Perfil: propuesto/);

  // Un perfil por encima de la raíz del repo no cuenta.
  const padre = mkdtempSync(join(tmpdir(), 'hooks-padre-'));
  escribir(padre, { '.ai/repo-profile.json': { confirmed: true }, 'repo/.git/HEAD': 'ref: refs/heads/topic\n' });
  assert.deepEqual(correr('sessionStart', JSON.stringify({ cwd: join(padre, 'repo') })), {});

  // Worktree (.git es un archivo) y HEAD separado.
  const wt = mkdtempSync(join(tmpdir(), 'hooks-wt-'));
  escribir(wt, { 'gitdirs/wt/HEAD': 'ref: refs/heads/feature/44_Pagos\n', 'trabajo/.git': 'gitdir: ../gitdirs/wt\n' });
  assert.match(correr('sessionStart', JSON.stringify({ cwd: join(wt, 'trabajo') })).additionalContext, /Rama feature\/44_Pagos \(HU 44\)/);
  const separado = repoFalso('0123456789abcdef0123456789abcdef01234567', { '.ai/repo-profile.json': { confirmed: true } });
  assert.match(correr('sessionStart', JSON.stringify({ cwd: separado })).additionalContext, /HEAD separado \(sin rama\)\. Perfil: confirmado/);

  // Sin cwd en el payload (o con el JSON roto) usa la carpeta del proceso.
  assert.match(correr('sessionStart', '{}', { cwd: conHu }).additionalContext, /HU 123/);
  assert.match(correr('sessionStart', '{"cwd":', { cwd: conHu }).additionalContext, /HU 123/);
  assert.deepEqual(correr('sessionStart', '{"cwd":', { cwd: fuera }), {});
});

test('sessionStart con un repo git real', { skip: !HAS_GIT && 'sin git' }, () => {
  const ws = mkdtempSync(join(tmpdir(), 'hooks-real-'));
  git(ws, 'init', '-q', '-b', 'feature/5_Real');
  assert.match(correr('sessionStart', JSON.stringify({ cwd: ws })).additionalContext, /^\[Kit HU\] Kit activo\. Rama feature\/5_Real \(HU 5\)\. Perfil: ausente/);
});

// ───────────────────────────── agentStop ─────────────────────────────

const OK = 'node -e "process.exit(0)"';
const HU_AI = 'docs/local/sprint-1_1_1/HU-7/_ai';
const sinGit = !HAS_GIT && 'sin git';

// Tests falsos del proyecto: cuentan cada corrida en HU_TEST_CONTADOR (un archivo fuera del repo, para no cambiar
// la huella) y, si existe app/ROJO, fallan con la salida de vitest.
const TESTS_FALSOS = [
  "const fs = require('fs');",
  "if (process.env.HU_TEST_CONTADOR) fs.appendFileSync(process.env.HU_TEST_CONTADOR, 'x');",
  "if (fs.existsSync('ROJO')) {",
  "  console.log('⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯');",
  "  console.log('');",
  "  console.log(' FAIL  tests/suma.test.mjs > suma > 2 + 2 da 4');",
  "  console.log('AssertionError: expected 5 to be 4');",
  '  process.exit(1);',
  '}',
  "console.log('# tests 3');",
  "console.log('# pass 3');",
].join('\n');

function perfilKit(commands = {}, extra = {}) {
  return {
    version: 1, confirmed: true, workspaceRoot: '.', gitRoot: null,
    docs: {
      root: 'docs/local',
      sprintDir: { template: 'sprint-{n1}_{n2}_{n3}', regex: '^sprint-(\\d+)_(\\d+)_(\\d+)$', examples: [] },
      huDir: { template: 'HU-{id}', regex: '^HU-(\\d+)(?:[-_ ].*)?$', examples: [] },
      aiSubdir: '_ai',
    },
    projects: [{
      name: 'app', root: 'app', kind: 'api', stack: 'node', entry: 'app/package.json', zones: [], openapiSpecs: [],
      commands: { build: OK, test: 'node tests.cjs', format: null, lint: null, e2e: null, ...commands },
    }],
    notes: [],
    ...extra,
  };
}

// estado.json como lo deja `estado.mjs marcar`: {hu, fases: {<fase>: {ts, ...datos}}}.
const fases = (...nombres) => ({ hu: '7', fases: Object.fromEntries(nombres.map((f) => [f, { ts: '2026-11-26T10:00:00.000Z' }])) });
const EN_DEV = fases('preanalisis', 'activada', 'analisis', 'plan', 'dev');

// Repo de la HU 7 en su rama, con docs/local fuera de git (como deja hu-dir --create).
function repoHu({ perfil = perfilKit(), estado = EN_DEV, rama = 'feature/7_Login', huAi = HU_AI, rojo = false } = {}) {
  const ws = mkdtempSync(join(tmpdir(), 'hooks-stop-'));
  escribir(ws, { '.ai/repo-profile.json': perfil, 'app/package.json': '{}', 'app/tests.cjs': TESTS_FALSOS, 'app/src/x.mjs': 'export {};\n' });
  git(ws, 'init', '-q', '-b', 'main');
  writeFileSync(join(ws, '.git', 'info', 'exclude'), 'docs/local/\n');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', 'base');
  git(ws, 'checkout', '-q', '-b', rama);
  if (estado) escribir(ws, { [`${huAi}/estado.json`]: estado });
  if (rojo) escribir(ws, { 'app/ROJO': '' });
  return ws;
}

// Cuántas veces corrieron los tests falsos.
function contador() {
  const archivo = join(mkdtempSync(join(tmpdir(), 'hooks-contador-')), 'corridas.txt');
  return { env: { HU_TEST_CONTADOR: archivo }, corridas: () => (existsSync(archivo) ? readFileSync(archivo, 'utf8').length : 0) };
}

const stop = (ws, payload = {}, env = {}) => correr('agentStop', JSON.stringify({ cwd: ws, ...payload }), { env });
const leerJson = (abs) => JSON.parse(readFileSync(abs, 'utf8'));

test('agentStop: piezas puras (fase dev, tests en verde, pasos en rojo)', () => {
  assert.equal(enDesarrollo(EN_DEV), true);
  assert.equal(enDesarrollo(fases('preanalisis', 'activada', 'analisis', 'plan')), false);
  for (const posterior of ['entregada', 'qa', 'cerrada']) assert.equal(enDesarrollo(fases('dev', posterior)), false, posterior);
  for (const raro of [null, {}, { fases: null }, { fases: 'dev' }]) assert.equal(enDesarrollo(raro), false, JSON.stringify(raro));

  const perfil = { projects: [{ name: 'api' }, { name: 'web' }] };
  const paso = (id, project, status) => ({ id, project, status });
  const verde = { tree: 't', projects: ['api', 'web'], steps: [paso('build', 'api', 'pass'), paso('test', 'api', 'pass'), paso('build', 'web', 'skipped'), paso('test', 'web', 'pass')] };
  assert.equal(testsEnVerde(verde, perfil), true);
  assert.equal(testsEnVerde({ ...verde, tree: undefined }, perfil), false, 'sin huella no sirve');
  assert.equal(testsEnVerde({ ...verde, projects: ['api'] }, perfil), false, 'no verificó todos los proyectos');
  assert.equal(testsEnVerde({ ...verde, steps: verde.steps.filter((s) => !(s.id === 'test' && s.project === 'web')) }, perfil), false, 'sin el paso test de web');
  assert.equal(testsEnVerde({ ...verde, steps: [...verde.steps, paso('architecture', 'api', 'fail')] }, perfil), false);
  assert.equal(testsEnVerde({ ...verde, steps: [...verde.steps, paso('lint', 'api', 'fail')] }, perfil), true, 'para terminar cuentan build y tests');
  assert.equal(testsEnVerde(verde, { projects: [] }), false);
  const reporte = { steps: [paso('build', 'api', 'fail'), paso('test', 'api', 'skipped'), paso('lint', 'web', 'fail'), paso('test', 'web', 'error'), paso('architecture', 'web', 'fail')] };
  assert.deepEqual(pasosEnRojo(reporte).map((s) => `${s.id}:${s.project}`), ['build:api', 'architecture:web']);
  assert.deepEqual(pasosEnRojo({ error: 'x' }), []);
});

test('agentStop: fuera de la fase dev de la HU deja terminar sin correr el gate', { skip: sinGit }, () => {
  const c = contador();
  assert.deepEqual(stop(mkdtempSync(join(tmpdir(), 'hooks-fuera-')), {}, c.env), {}, 'fuera de un repo');
  const casos = [
    ['rama sin HU', { rama: 'topic' }],
    ['sin estado.json', { estado: null }],
    ['todavía en el plan', { estado: fases('preanalisis', 'activada', 'analisis', 'plan') }],
    ['ya entregada', { estado: fases('plan', 'dev', 'entregada') }],
    ['en qa', { estado: fases('dev', 'entregada', 'qa') }],
    ['cerrada', { estado: fases('dev', 'entregada', 'qa', 'cerrada') }],
    ['estado.json ilegible', { estado: '{ no es JSON' }],
    ['perfil sin confirmar', { perfil: perfilKit({}, { confirmed: false }) }],
  ];
  for (const [caso, opciones] of casos) {
    assert.deepEqual(stop(repoHu({ ...opciones, rojo: true }), { sessionId: 's' }, c.env), {}, caso);
  }
  assert.equal(c.corridas(), 0, 'ningún caso corrió los tests');
});

test('agentStop: en la fase dev, con los tests en rojo, bloquea con las fallas hasta 3 veces por sesión', { skip: sinGit }, () => {
  const c = contador();
  const ws = repoHu({ rojo: true });
  const d = stop(ws, { sessionId: 's1' }, c.env);
  assert.deepEqual(Object.keys(d).sort(), ['decision', 'reason']);
  assert.equal(d.decision, 'block');
  assert.match(d.reason, /^\[Kit HU\] No termines todavía: la HU 7 está en desarrollo y el build o los tests están en rojo\. test de app: tests\/suma\.test\.mjs > suma > 2 \+ 2 da 4: AssertionError: expected 5 to be 4\. Repara el código de producción, sin tocar los tests congelados, y vuelve a correr \/hu:gate fast --hu 7 hasta que pase\. Aviso 1 de 3: si no lo puedes resolver, explícale al dev qué falla y por qué\.$/);
  assert.equal(c.corridas(), 1);
  // Corrió solo build y test, y su reporte queda aparte: no pisa el del gate completo (guardia de push, /hu:estado).
  const reporte = leerJson(join(ws, HU_AI, 'gate-agent-stop.json'));
  assert.equal(reporte.status, 'fail');
  assert.equal(reporte.partial, true);
  assert.equal(reporte.hu, '7');
  assert.deepEqual(reporte.steps.map((s) => s.id), ['build', 'test']);
  assert.match(reporte.tree, /^[0-9a-f]{40}$/, 'con la huella del árbol, aunque docs/local esté ignorada por git');
  assert.equal(reporte.out, `${HU_AI}/gate-agent-stop.json`);
  assert.ok(!existsSync(join(ws, HU_AI, 'gate-report.json')));
  assert.ok(!existsSync(join(ws, '.ai', 'gate-report.json')));

  assert.match(stop(ws, { sessionId: 's1' }, c.env).reason, /Aviso 2 de 3/);
  assert.match(stop(ws, { sessionId: 's1' }, c.env).reason, /Aviso 3 de 3/);
  assert.equal(c.corridas(), 3);
  assert.deepEqual(stop(ws, { sessionId: 's1' }, c.env), {}, 'después del tercer aviso deja terminar');
  assert.deepEqual(stop(ws, { sessionId: 's1' }, c.env), {});
  assert.equal(c.corridas(), 3, 'con el tope alcanzado no vuelve a correr build ni tests en cada parada');

  // Otra sesión cuenta aparte; el registro de depuración anota la HU y la decisión.
  const datos = mkdtempSync(join(tmpdir(), 'hooks-datos-'));
  assert.match(stop(ws, { sessionId: 's2' }, { ...c.env, HU_KIT_DEBUG: '1', COPILOT_PLUGIN_DATA: datos }).reason, /Aviso 1 de 3/);
  const registro = leerJson(join(datos, 'hu-kit', 'debug.jsonl'));
  assert.equal(registro.evento, 'agentStop');
  assert.equal(registro.decision, 'block');
  assert.equal(registro.hu, '7');
  assert.match(registro.detalle, /gate: fail/);
  const cuenta = leerJson(join(ws, HU_AI, 'agent-stop.json'));
  assert.equal(cuenta.sesiones.s1.bloqueos, 3);
  assert.equal(cuenta.sesiones.s2.bloqueos, 1);

  // Un build roto también bloquea (los tests ni corren).
  const buildRoto = repoHu({ perfil: perfilKit({ build: 'node -e "console.error(\'error CS1002: ; expected\'); process.exit(1)"' }) });
  assert.match(stop(buildRoto, { sessionId: 'b' }).reason, /en rojo\. build de app: .*error CS1002: ; expected/);
});

test('agentStop: en verde deja terminar, y no repite los tests si un reporte en verde coincide con el árbol', { skip: sinGit }, () => {
  const c = contador();
  const ws = repoHu();
  assert.deepEqual(stop(ws, { sessionId: 'v' }, c.env), {});
  assert.equal(c.corridas(), 1);
  assert.equal(leerJson(join(ws, HU_AI, 'gate-agent-stop.json')).status, 'pass');
  assert.deepEqual(stop(ws, { sessionId: 'v' }, c.env), {});
  assert.equal(c.corridas(), 1, 'el reporte del hook coincide con el árbol de trabajo: no se repiten los tests');

  // Un cambio en el código deja viejo el reporte.
  writeFileSync(join(ws, 'app/src/x.mjs'), 'export const x = 1;\n');
  assert.deepEqual(stop(ws, { sessionId: 'v' }, c.env), {});
  assert.equal(c.corridas(), 2);

  // El reporte del gate de la HU (/hu:gate fast --hu 7) también sirve si coincide con el árbol.
  rmSync(join(ws, HU_AI, 'gate-agent-stop.json'));
  const g = spawnSync(process.execPath, [GATE, '--mode', 'fast', '--hu', '7'], { cwd: ws, encoding: 'utf8', env: entorno(c.env) });
  assert.ok(JSON.parse(g.stdout).tree, g.stdout);
  assert.equal(c.corridas(), 3);
  assert.deepEqual(stop(ws, { sessionId: 'v' }, c.env), {});
  assert.equal(c.corridas(), 3, 'el gate de la HU ya verificó este árbol');

  // Tests en rojo después del último gate: el árbol cambió, se vuelven a correr y bloquea.
  writeFileSync(join(ws, 'app/ROJO'), '');
  assert.equal(stop(ws, { sessionId: 'v' }, c.env).decision, 'block');
  assert.equal(c.corridas(), 4);
});

test('agentStop: un error de configuración o de entorno no bloquea (no lo arregla el agente)', { skip: sinGit }, () => {
  for (const [caso, perfil] of [
    ['sin commands.test', perfilKit({ test: null })],
    ['comando que no existe', perfilKit({ test: 'comando-que-no-existe-xyz --run' })],
  ]) {
    const ws = repoHu({ perfil });
    assert.deepEqual(stop(ws, { sessionId: 'e' }), {}, caso);
    assert.equal(leerJson(join(ws, HU_AI, 'gate-agent-stop.json')).status, 'error', caso);
  }
});

test('agentStop: ubica estado.json en docs/local/**/HU-<id>/_ai cuando hu-dir no da con la carpeta', { skip: sinGit }, () => {
  // El perfil apunta a otra carpeta de documentos: hu-dir no la encuentra y se busca en docs/local.
  const docs = { ...perfilKit().docs, root: 'documentos' };
  const huAi = 'docs/local/sprint-2_1_1/HU-7-login/_ai';
  const ws = repoHu({ perfil: perfilKit({}, { docs }), huAi, rojo: true });
  assert.equal(stop(ws).decision, 'block');
  assert.equal(leerJson(join(ws, huAi, 'agent-stop.json')).sesiones['sin-sesion'].bloqueos, 1, 'sin id de sesión cuenta aparte');

  // Rama dummy y la sesión identificada por la ruta de la transcripción.
  const dummy = repoHu({ rama: 'dummy/7_Ajuste', rojo: true });
  assert.equal(stop(dummy, { transcriptPath: 'sesiones/abc.jsonl' }).decision, 'block');
  assert.equal(leerJson(join(dummy, HU_AI, 'agent-stop.json')).sesiones['sesiones/abc.jsonl'].bloqueos, 1);
});

test('depuración: solo con HU_KIT_DEBUG=1, sin valores de entorno y con los secretos redactados', () => {
  const datos = mkdtempSync(join(tmpdir(), 'hooks-datos-'));
  const registro = join(datos, 'hu-kit', 'debug.jsonl');
  const ws = mkdtempSync(join(tmpdir(), 'hooks-'));

  // Sin la variable (o con otro valor) no se escribe nada.
  pre({ cwd: ws, ...copilot('view', { path: '.env' }) }, { env: { COPILOT_PLUGIN_DATA: datos } });
  pre({ cwd: ws, ...copilot('view', { path: '.env' }) }, { env: { COPILOT_PLUGIN_DATA: datos, HU_KIT_DEBUG: '0' } });
  assert.ok(!existsSync(registro));

  const env = { COPILOT_PLUGIN_DATA: datos, HU_KIT_DEBUG: '1', HU_ADO_PAT: 'valor-del-pat-que-nunca-se-registra' };
  assert.equal(pre({ cwd: ws, ...copilot('view', { path: '.env' }) }, { env }).permissionDecision, 'deny');
  assert.deepEqual(pre({ cwd: ws, ...copilot('powershell', { command: 'git status' }) }, { env }), {});
  const token = `ghp_${'a1B2'.repeat(9)}`;
  const roto = correr('preToolUse', `{"toolName":"bash","toolArgs": ${token} git push`, { env });
  assert.equal(roto.permissionDecision, 'deny');
  assert.doesNotMatch(razon(roto), new RegExp(token), 'el motivo no repite el token');
  correr('sessionStart', JSON.stringify({ cwd: repoFalso('ref: refs/heads/feature/8_X') }), { env });

  const texto = readFileSync(registro, 'utf8');
  const lineas = texto.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lineas.length, 4);
  assert.deepEqual(lineas.map((l) => [l.evento, l.decision]), [['preToolUse', 'deny'], ['preToolUse', 'pasa'], ['preToolUse', 'deny'], ['sessionStart', 'contexto']]);
  assert.equal(lineas[0].toolName, 'view');
  assert.equal(lineas[0].regla, 'no-env');
  assert.match(lineas[0].motivo, /^\[Kit HU\] Regla no-env/);
  assert.match(lineas[2].error, /JSON inválido/);
  for (const l of lineas) assert.ok(!Number.isNaN(Date.parse(l.ts)), 'cada registro tiene la hora');
  assert.doesNotMatch(texto, /valor-del-pat-que-nunca-se-registra/);
  assert.doesNotMatch(texto, new RegExp(token));

  // Sin COPILOT_PLUGIN_DATA usa CLAUDE_PLUGIN_DATA.
  const otra = mkdtempSync(join(tmpdir(), 'hooks-datos-'));
  pre({ cwd: ws, ...copilot('powershell', { command: 'ls' }) }, { env: { CLAUDE_PLUGIN_DATA: otra, HU_KIT_DEBUG: '1' } });
  assert.ok(existsSync(join(otra, 'hu-kit', 'debug.jsonl')));

  // Si no se puede registrar (la carpeta de datos es un archivo), la decisión no cambia.
  const archivo = join(datos, 'no-es-carpeta');
  writeFileSync(archivo, 'x');
  const d = pre({ cwd: ws, ...copilot('view', { path: '.env' }) }, { env: { COPILOT_PLUGIN_DATA: archivo, HU_KIT_DEBUG: '1' } });
  assert.match(razon(d), /^\[Kit HU\] Regla no-env/);
});

test('hooks.json de punta a punta con Windows PowerShell 5.1', { skip: !HAS_POWERSHELL && 'solo en Windows con powershell.exe' }, () => {
  const { hooks } = JSON.parse(readFileSync(HOOKS_JSON, 'utf8'));
  const ps = (comando, entrada, env) => {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', comando], { input: entrada, encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const d = ps(hooks.preToolUse[0].powershell, JSON.stringify(copilot('view', { path: '.env' })), entorno({ PLUGIN_ROOT: PLUGIN }));
  assert.match(razon(d), /^\[Kit HU\] Regla no-env/);
  const repo = repoFalso('ref: refs/heads/feature/31_Ps');
  assert.match(ps(hooks.sessionStart[0].powershell, JSON.stringify({ cwd: repo }), entorno({ PLUGIN_ROOT: PLUGIN })).additionalContext, /HU 31/);
  assert.deepEqual(ps(hooks.agentStop[0].powershell, JSON.stringify({ cwd: mkdtempSync(join(tmpdir(), 'hooks-fuera-')) }), entorno({ PLUGIN_ROOT: PLUGIN })), {});
  const sinPlugin = entorno();
  delete sinPlugin.PLUGIN_ROOT;
  assert.deepEqual(ps(hooks.preToolUse[0].powershell, '{}', sinPlugin), {}, 'sin el plugin, el hook no rompe nada');
  assert.deepEqual(ps(hooks.agentStop[0].powershell, '{}', sinPlugin), {});
});
