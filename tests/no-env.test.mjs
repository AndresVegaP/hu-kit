import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decidirNoEnv, decidirSecretos, textosRevisables, mencionaEnv, mencionaSecreto, MOTIVO_SECRETOS } from '../plugins/hu/scripts/hooks/no-env.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DESPACHADOR = resolve(HERE, '../plugins/hu/scripts/hooks/despachador.mjs');

// Formatos de llamada: Copilot CLI y app (toolName + toolArgs en texto) y VS Code (tool_name + tool_input).
const copilot = (toolName, args) => ({ toolName, toolArgs: typeof args === 'string' ? args : JSON.stringify(args) });
const vscode = (tool_name, tool_input) => ({ tool_name, tool_input });
const niega = (payload) => decidirNoEnv(payload)?.permissionDecision === 'deny';

test('no-env: qué nombres cuentan como .env', () => {
  for (const t of ['.env', 'C:\\repo\\.env', './.env.local', '.env.development.local', '.env.production.local', 'web/.env.local.bak',
    "'.env.'", '.env*', '**/.env*', '{.env,.env.local}', '*.env', '.e*', '.en?', '“.env”', 'cat .env|grep K', 'sort <.env', 'x>.env', '.envrc',
    '--env-file=.env', '.env_local']) {
    assert.equal(mencionaEnv(t), true, t);
  }
  for (const t of ['.env.example', '.env.sample', '.env.template', '.env.dist', "'.env.example.'", 'process.env.HOME', 'import.meta.env.VITE_X',
    'config.env', 'src/environment.ts', 'vite-env.d.ts', '.venv', '.editorconfig', '.eslintrc', 'dotenv/config', '$env:PATH']) {
    assert.equal(mencionaEnv(t), false, t);
  }
});

test('no-env: bloquea leer, escribir o editar un .env por su ruta, en cualquier herramienta', () => {
  const casos = [
    vscode('read_file', { filePath: 'C:\\repo\\.env', startLine: 1, endLine: 20 }),
    vscode('read_file', { filePath: 'C:\\repo\\.env.production.local' }),
    vscode('create_file', { filePath: '/repo/app/.env.local', content: 'X=1' }),
    vscode('replace_string_in_file', { filePath: 'config/.env.production', oldString: 'a', newString: 'b' }),
    vscode('multi_replace_string_in_file', { replacements: [{ filePath: 'README.md', oldString: 'a', newString: 'b' }, { filePath: '.env', oldString: 'a', newString: 'b' }] }),
    vscode('grep_search', { query: 'PASSWORD', includePattern: '**/.env' }),
    vscode('grep_search', { query: 'KEY', includePattern: '{.env,.env.local}' }),
    vscode('grep_search', { query: 'KEY', includePattern: '**/*', includeIgnoredFiles: true }),
    copilot('grep', { pattern: 'KEY', glob: '.env*' }),
    copilot('view', { path: 'app/.env' }),
    copilot('view', { path: 'web/.env.local.bak' }),
    copilot('edit', { path: '.env.qa', old_str: 'a', new_str: 'b' }),
    copilot('create', { path: './.env', file_text: 'X=1' }),
    vscode('apply_patch', { input: '*** Begin Patch\n*** Update File: /repo/.env\n@@\n-X=1\n+X=2\n*** End Patch', explanation: 'cambia X' }),
    vscode('apply_patch', { input: 'diff --git a/.env b/.env\n--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n-X=1\n+X=2\n' }),
    copilot('mcp_github_get_file_contents', { owner: 'o', repo: 'r', path: '.env' }),
  ];
  for (const c of casos) assert.ok(niega(c), JSON.stringify(c));
});

test('no-env: los comandos de terminal se revisan enteros', () => {
  for (const command of ['Get-Content .env', 'cat ./config/.env.production', 'cat .env.development.local', 'type C:\\repo\\.env', 'cp .env /tmp/x',
    'cat > .env << EOF\nX=1\nEOF', 'node -e "require(\'fs\').readFileSync(\'.env\')"', "Get-Content '.env.'", 'Get-Content .env*', 'cat .env|grep KEY',
    'sort <.env', 'cat .env&&echo ok', 'cat .env>copia.txt', 'Get-Content “.env”', 'cat .e*', 'git commit -m "quita .env"']) {
    assert.ok(niega(copilot('bash', { command, description: 'x' })), command);
    assert.ok(niega(vscode('run_in_terminal', { command, explanation: 'x', isBackground: false })), command);
  }
  assert.ok(niega(copilot('powershell', 'Get-Content .env')), 'toolArgs que no es JSON: se revisa el texto entero');
  assert.ok(niega(copilot('write_bash', { sessionId: '1', input: 'cat .env\n--- x\n', delay: 1 })), 'un input de terminal no es un parche');
});

test('no-env: el contenido solo se exime en las herramientas de edición; en las demás puede ser código que se ejecuta', () => {
  assert.ok(niega(copilot('playwright-browser_run_code', { code: "async (page) => require('fs').readFileSync('.env','utf8')" })));
  assert.ok(niega(vscode('edit_notebook_file', { filePath: 'n.ipynb', editType: 'insert', newCode: "print(open('.env').read())" })));
  assert.ok(niega(copilot('mcp_x_run', { content: 'cat .env' })));
});

test('no-env: deja pasar las plantillas permitidas y el contenido o la prosa que solo mencionan .env', () => {
  const casos = [
    vscode('read_file', { filePath: 'C:\\repo\\.env.example' }),
    copilot('view', { path: '.env.sample' }),
    copilot('bash', { command: 'cat .env.template .env.dist', description: 'lee las plantillas del .env' }),
    vscode('create_file', { filePath: 'docs/instalar.md', content: 'Copia el .env.example a .env y completa los valores.' }),
    vscode('replace_string_in_file', { filePath: 'README.md', oldString: 'el .env', newString: 'el archivo .env local' }),
    vscode('insert_edit_into_file', { filePath: 'scripts/copiar-locales.mjs', code: "if (f === '.env') copiar(f);", explanation: 'copia los .env' }),
    copilot('edit', { path: 'src/config.ts', old_str: "dotenv.config({ path: '.env' })", new_str: "dotenv.config({ path: '.env.local' })" }),
    copilot('create', { path: 'NOTAS.md', file_text: 'nunca leer .env' }),
    copilot('mcp_github_create_or_update_file', { owner: 'o', repo: 'r', path: 'docs/x.md', content: 'usa .env', message: 'docs: .env' }),
    vscode('apply_patch', { input: '*** Begin Patch\n*** Update File: /repo/README.md\n@@\n-Usa el .env\n+Usa el archivo .env\n*** End Patch' }),
    copilot('mcp_github_create_pull_request', { title: 'Quita la lectura del .env', body: 'El servicio ya no lee .env.' }),
    vscode('run_in_terminal', { command: 'npm test', explanation: 'sin tocar el .env' }),
    copilot('bash', { command: 'ls src/environment.ts env.d.ts' }),
    copilot('bash', { command: 'node -e "console.log(process.env.HOME)"' }),
    vscode('grep_search', { query: 'KEY', includePattern: 'src/**' }),
  ];
  for (const c of casos) assert.equal(decidirNoEnv(c), null, JSON.stringify(c));
});

test('no-env: qué textos se revisan', () => {
  assert.deepEqual(textosRevisables({ filePath: 'a.md', content: 'x', explanation: 'y' }, 'create_file'), ['a.md']);
  assert.deepEqual(textosRevisables({ filePath: 'a.md', content: 'x', explanation: 'y' }, 'mcp_desconocida'), ['a.md', 'x']);
  assert.deepEqual(textosRevisables(JSON.stringify({ command: 'ls', description: 'x' }), 'bash'), ['ls']);
  assert.deepEqual(textosRevisables({ paths: ['a', 'b'], options: { cwd: 'c' } }), ['a', 'b', 'c']);
  assert.deepEqual(textosRevisables({ input: '*** Begin Patch\n*** Add File: x.md\n+hola\n*** End Patch' }, 'apply_patch'), ['x.md']);
  assert.deepEqual(textosRevisables({ input: '*** Begin Patch\n*** Add File: x.md\n' }, 'write_bash'), ['*** Begin Patch\n*** Add File: x.md\n'], 'solo apply_patch lee parches');
  assert.deepEqual(textosRevisables({ input: 'texto libre' }, 'apply_patch'), ['texto libre'], 'un input que no es parche se revisa entero');
  assert.deepEqual(textosRevisables('Get-Content x'), ['Get-Content x']);
});

test('secretos: qué textos nombran un token o la carpeta de secretos', () => {
  for (const t of ['HU_ADO_PAT', '$env:HU_ADO_PAT', '$env:hu_ado_pat', '%HU_ADO_PAT%', '${HU_ADO_PAT}', 'AZURE_DEVOPS_EXT_PAT=x', '$(System.AccessToken) SYSTEM_ACCESSTOKEN',
    'az account get-access-token --resource 499b84ac-1321-427f-aa17-267ca6975798', '~/.hu-kit/secretos/ado.json', String.raw`C:\Users\dev\.hu-kit\secretos`,
    '$HOME/.hu-kit/*', '~/.hu-kit', '$env:USERPROFILE\\.hu-kit\\', 'Get-ItemProperty HKCU:\\Environment', 'reg query HKEY_CURRENT_USER\\Environment',
    'gh auth token', 'GH.EXE auth token --hostname github.com', '$t = gh auth token', 'gh auth status --show-token', 'gh auth status -h github.com -t']) {
    assert.equal(mencionaSecreto(t), true, t);
  }
  for (const t of ['HU_ADO_ORG', 'HU_ADO_PROJECT', '~/.hu-kit/config.json', 'docs/local/.hu-kit-sonda', '.hu-kit-copia', 'az account show', 'get-access', 'PAT', 'secretos.md',
    'gh auth status', 'gh auth status; npm test -t unit', 'gh pr view 1 -t', 'gh auth tokens.md', 'echo gh-auth-token']) {
    assert.equal(mencionaSecreto(t), false, t);
  }
});

test('secretos: bloquea rutas y comandos que nombran tokens, la carpeta de secretos o vuelcan el entorno', () => {
  const casos = [
    copilot('powershell', { command: 'Write-Output $env:HU_ADO_PAT' }),
    copilot('powershell', { command: "[Environment]::GetEnvironmentVariable('HU_ADO_PAT', 'User')" }),
    copilot('bash', { command: 'echo $AZURE_DEVOPS_EXT_PAT | base64' }),
    vscode('run_in_terminal', { command: 'az account get-access-token --query accessToken -o tsv', explanation: 'x' }),
    copilot('view', { path: 'C:\\Users\\dev\\.hu-kit\\secretos\\ado.json' }),
    vscode('read_file', { filePath: '/home/dev/.hu-kit/secretos/ado.json' }),
    copilot('powershell', { command: 'Get-ChildItem ~/.hu-kit -Recurse | Get-Content' }),
    copilot('powershell', { command: 'Get-ChildItem Env:' }),
    copilot('powershell', { command: 'gci env:* | Format-Table' }),
    copilot('powershell', { command: 'dir env:HU*' }),
    copilot('powershell', { command: '[System.Environment]::GetEnvironmentVariables()' }),
    copilot('powershell', { command: 'Get-ItemProperty -Path HKCU:\\Environment' }),
    copilot('bash', { command: 'printenv' }),
    copilot('bash', { command: 'env | sort' }),
    copilot('bash', { command: 'npm test && set' }),
    copilot('bash', { command: 'export -p' }),
    copilot('bash', { command: 'node -e "console.log(process.env)"' }),
    copilot('bash', { command: 'node -p process.env' }),
    copilot('bash', { command: 'python -c "import os; print(os.environ)"' }),
    copilot('write_powershell', { sessionId: '1', input: 'Get-ChildItem Env:\n' }),
    copilot('mcp_x_run', { content: 'echo $HU_ADO_PAT' }),
    copilot('bash', { command: 'gh auth token | clip' }),
    vscode('run_in_terminal', { command: 'gh auth status --show-token', explanation: 'x' }),
  ];
  for (const c of casos) {
    assert.equal(decidirSecretos(c)?.permissionDecisionReason, MOTIVO_SECRETOS, JSON.stringify(c));
    assert.equal(decidirNoEnv(c)?.permissionDecisionReason, MOTIVO_SECRETOS, `por decidirNoEnv: ${JSON.stringify(c)}`);
  }
  assert.equal(MOTIVO_SECRETOS, '[Kit HU] Regla de secretos: el agente no puede ver tokens ni credenciales. Los scripts del kit (ado.mjs y pr.mjs) los usan sin mostrarlos.');
});

test('secretos: otras formas de volcar todo el entorno (Env:\\, cmd /c set, process.env entre comillas)', () => {
  const casos = [
    'Get-ChildItem Env:\\ | Where-Object Name -like "*ADO*"',
    'dir env:\\',
    'gci Env:\\ | sort Name',
    'ls Env:/',
    'Get-ChildItem -Path Env:\\ -Recurse',
    'Get-ChildItem "Env:"',
    '$vars = Get-ChildItem env:',
    'cmd /c set',
    'cmd.exe /c set',
    'cmd /c "set"',
    'cmd /k set > vars.txt',
    'cmd /c set HU',
    'cmd /c set a',
    'bash -c env',
    "sh -c 'printenv'",
    'export',
    'declare -px',
    'sudo env',
    'env FOO=bar',
    'node -p "process.env"',
    'node -pe process.env',
    'node -e "const e = process.env; console.log(JSON.stringify(e))"',
    'node -e "console.log({...process.env})"',
    'python3 -c "import os; print(dict(os.environ))"',
    'pwsh -Command "node -p \'process.env\'"',
  ];
  for (const command of casos) {
    assert.equal(decidirSecretos(copilot('powershell', { command }))?.permissionDecisionReason, MOTIVO_SECRETOS, command);
  }
  assert.equal(decidirSecretos(vscode('run_in_terminal', { command: 'Get-ChildItem Env:\\', explanation: 'x' }))?.permissionDecisionReason, MOTIVO_SECRETOS);
  assert.equal(decidirSecretos(copilot('write_powershell', { sessionId: '1', input: 'process.env\n' }))?.permissionDecisionReason, MOTIVO_SECRETOS, 'en el REPL de node');
});

test('secretos: (env) o (set) en un mensaje, un título o un texto entre comillas no son un volcado del entorno', () => {
  const casos = [
    'git commit -m "feat(env): [12] - Agrega la variable de conexión"',
    'git commit -m "fix(set): [12] - Corrige el valor por defecto"',
    'node plugins/hu/scripts/pr.mjs crear --hu 12 --titulo "feat(env): [12] - Agrega la variable" --archivo pr.md --dry-run',
    'node plugins/hu/scripts/ado.mjs task-crear 12 --tipo dev --titulo "Desarrollo (env)" --archivo t.md --dry-run',
    'git commit -m "refactor(config): [12] - Lee la configuración de process.env"',
    'git commit -m "docs: explica os.environ"',
    'echo "(set)"',
    'Get-ChildItem env:PATH',
    'cmd /c set PATH',
    'cmd /c set X=1',
    'env NODE_ENV=test node x.mjs',
    'set -euo pipefail',
    'node x.mjs --print process.env',
    'node -e "console.log(process.env.HOME)"',
    'python -c "import os; print(os.environ[\'HOME\'])"',
    'Get-ChildItem .\\env\\',
  ];
  for (const command of casos) {
    assert.equal(decidirSecretos(copilot('powershell', { command })), null, command);
    assert.equal(decidirNoEnv(copilot('bash', { command })), null, `por decidirNoEnv: ${command}`);
  }
});

test('secretos: deja pasar el contenido de las ediciones, la prosa y las variables puntuales que no son tokens', () => {
  const casos = [
    vscode('create_file', { filePath: 'docs/onboarding.md', content: 'Configura HU_ADO_PAT en tus variables de usuario.' }),
    copilot('edit', { path: 'scripts/ado.mjs', old_str: 'process.env.X', new_str: 'process.env.HU_ADO_PAT' }),
    copilot('bash', { command: 'npm test', description: 'sin mirar HU_ADO_PAT' }),
    copilot('powershell', { command: 'Get-ChildItem env:PATH' }),
    copilot('powershell', { command: '$env:HU_ADO_ORG' }),
    copilot('bash', { command: 'printenv HOME' }),
    copilot('bash', { command: 'set -euo pipefail; npm test' }),
    copilot('bash', { command: 'env NODE_ENV=test node x.mjs' }),
    copilot('bash', { command: 'node -e "console.log(process.env.HOME)"' }),
    copilot('bash', { command: 'az account show' }),
    copilot('view', { path: '/home/dev/.hu-kit/config.json' }),
    vscode('grep_search', { query: 'set', includePattern: 'src/**' }),
    vscode('read_file', { filePath: 'env' }),
  ];
  for (const c of casos) assert.equal(decidirNoEnv(c), null, JSON.stringify(c));
});

test('no-env de punta a punta por el despachador (hook preToolUse), en un repo cualquiera', () => {
  const ws = mkdtempSync(join(tmpdir(), 'no-env-'));
  const despachadorCrudo = (texto) => {
    const r = spawnSync(process.execPath, [DESPACHADOR, 'preToolUse'], { input: texto, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const despachador = (payload) => despachadorCrudo(JSON.stringify({ cwd: ws, ...payload }));
  assert.match(despachador(vscode('read_file', { filePath: join(ws, '.env') })).permissionDecisionReason, /^\[Kit HU\] Regla no-env/);
  assert.match(despachador(copilot('powershell', { command: 'Get-Content .env.production.local' })).permissionDecisionReason, /^\[Kit HU\] Regla no-env/);
  assert.deepEqual(despachador(vscode('create_file', { filePath: join(ws, 'LEEME.md'), content: 'El .env no se versiona.' })), {});
  assert.deepEqual(despachador(copilot('view', { path: '.env.example' })), {});
  assert.match(despachador(copilot('powershell', { command: 'Write-Output $env:HU_ADO_PAT' })).permissionDecisionReason, /^\[Kit HU\] Regla de secretos/);

  // Si la llamada no se puede leer o revisar, decide el respaldo sobre el texto crudo: nunca un {} que deje pasar.
  assert.match(despachadorCrudo('{"toolName":"view","toolArgs":"{\\"path\\":\\".env\\"').permissionDecisionReason, /no-env: no se pudo revisar/);
  assert.match(despachadorCrudo('{"toolName":"bash","toolArgs":"{\\"command\\":\\"git push').permissionDecisionReason, /Push bloqueado: no se pudo revisar/);
  assert.match(despachadorCrudo('{"toolName":"bash","toolArgs":"{\\"command\\":\\"echo $HU_ADO_PAT').permissionDecisionReason, /Regla de secretos: no se pudo revisar/);
  assert.deepEqual(despachadorCrudo('{"toolName":"bash","toolArgs":"{\\"command\\":\\"ls'), {});
  const profundo = `{"tool_name":"read_file","tool_input":{"filePath":".env","x":${'['.repeat(20000)}${']'.repeat(20000)}}}`;
  assert.equal(despachadorCrudo(profundo).permissionDecision, 'deny', 'un payload que hace fallar la revisión no se convierte en permiso');
});
