import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { decidirTestLock, rutasDe } from '../plugins/hu/scripts/hooks/tests-congelados.mjs';

const WIN = process.platform === 'win32';
const sha = (s) => createHash('sha256').update(s).digest('hex');

// Formatos de llamada: Copilot CLI (toolName + toolArgs en texto) y VS Code (tool_name + tool_input).
const copilot = (toolName, args) => ({ toolName, toolArgs: typeof args === 'string' ? args : JSON.stringify(args) });
const vscode = (tool_name, tool_input) => ({ tool_name, tool_input });
const razon = (d) => d?.permissionDecisionReason ?? '';

function escribir(raiz, archivos) {
  for (const [ruta, contenido] of Object.entries(archivos)) {
    mkdirSync(dirname(join(raiz, ruta)), { recursive: true });
    writeFileSync(join(raiz, ruta), contenido);
  }
}

// Workspace del kit con dos tests congelados por la HU 7 (formato de sha256sum, como lo escribe locks.mjs) y un
// baseline. La carpeta .git solo marca el límite del repo: test-lock no corre git.
function workspace() {
  const ws = mkdtempSync(join(tmpdir(), 'test-lock-'));
  escribir(ws, {
    '.git/HEAD': 'ref: refs/heads/feature/7_Login\n',
    '.ai/repo-profile.json': '{"confirmed":true}',
    '.ai/baselines/semgrep.json': '{}',
    'tests/a.test.mjs': 'test a',
    'tests/b.test.mjs': 'test b, sin congelar',
    'tests/sub/c.test.mjs': 'test c',
    'src/app.mjs': 'app',
  });
  escribir(ws, { '.ai/locks/hu-7.sha256': `${sha('test a')}  tests/a.test.mjs\n${sha('test c')}  tests/sub/c.test.mjs\n` });
  return ws;
}

test('test-lock: las herramientas de edición no tocan un test congelado; leer y editar lo demás pasa', () => {
  const ws = workspace();
  const en = (payload) => decidirTestLock(payload, ws);
  const congelado = join(ws, 'tests', 'a.test.mjs');
  const niegan = [
    vscode('replace_string_in_file', { filePath: congelado, oldString: 'a', newString: 'b' }),
    vscode('create_file', { filePath: congelado, content: 'otro' }),
    vscode('insert_edit_into_file', { filePath: 'tests/a.test.mjs', code: 'x', explanation: 'y' }),
    vscode('multi_replace_string_in_file', { explanation: 'x', replacements: [{ filePath: join(ws, 'src/app.mjs'), oldString: 'a', newString: 'b' }, { filePath: congelado, oldString: 'a', newString: 'b' }] }),
    vscode('edit_notebook_file', { filePath: congelado, editType: 'edit' }),
    copilot('edit', { path: 'tests/a.test.mjs', old_str: 'a', new_str: 'b' }),
    copilot('create', { path: 'tests/sub/c.test.mjs', file_text: 'x' }),
    copilot('str_replace_editor', { command: 'str_replace', path: congelado, old_str: 'a', new_str: 'b' }),
    copilot('Write', { file_path: congelado, content: 'x' }),
    copilot('MultiEdit', { file_path: 'tests/a.test.mjs', edits: [{ old_string: 'a', new_string: 'b' }] }),
    copilot('delete_file', { path: 'tests/a.test.mjs' }),
    copilot('move_file', { source: 'tests/a.test.mjs', destination: 'tests/viejo.mjs' }),
    copilot('rename_file', { oldPath: 'src/app.mjs', newPath: 'tests/a.test.mjs' }),
    copilot('copy_file', { source: 'src/app.mjs', destination: 'tests/a.test.mjs' }),
  ];
  for (const p of niegan) {
    const d = en(p);
    assert.equal(d?.permissionDecision, 'deny', JSON.stringify(p));
    assert.match(razon(d), /^\[Kit HU\] Tests congelados: `tests\/(?:a|sub\/c)\.test\.mjs` está congelado en \.ai\/locks\/hu-7\.sha256: el dev aprobó ese test y el agente no lo edita, mueve ni borra\. Repara el código de producción\./, JSON.stringify(p));
  }
  // Borrar la carpeta que contiene un test congelado también cuenta.
  assert.match(razon(en(copilot('delete_file', { path: 'tests/sub' }))), /contiene `tests\/sub\/c\.test\.mjs`, congelado en \.ai\/locks\/hu-7\.sha256/);

  const pasan = [
    vscode('read_file', { filePath: congelado, startLine: 1, endLine: 10 }),
    copilot('view', { path: 'tests/a.test.mjs' }),
    copilot('str_replace_editor', { command: 'view', path: congelado }),
    vscode('grep_search', { query: 'x', includePattern: 'tests/a.test.mjs' }),
    vscode('replace_string_in_file', { filePath: join(ws, 'tests', 'b.test.mjs'), oldString: 'b', newString: 'c' }),
    vscode('create_file', { filePath: join(ws, 'tests', 'nuevo.test.mjs'), content: 'menciona tests/a.test.mjs y .ai/locks' }),
    copilot('edit', { path: 'src/app.mjs', old_str: 'a', new_str: 'b' }),
    copilot('copy_file', { source: 'tests/a.test.mjs', destination: 'tests/copia.mjs' }),
    copilot('delete_file', { path: 'src' }),
  ];
  for (const p of pasan) assert.equal(en(p), null, JSON.stringify(p));
});

test('test-lock: los locks y los baselines del kit no se tocan; el perfil sí', () => {
  const ws = workspace();
  const en = (payload) => decidirTestLock(payload, ws);
  const kit = [
    [vscode('replace_string_in_file', { filePath: join(ws, '.ai', 'locks', 'hu-7.sha256'), oldString: 'a', newString: 'b' }), '.ai/locks/hu-7.sha256'],
    [vscode('create_file', { filePath: join(ws, '.ai', 'locks', 'hu-8.sha256'), content: 'x' }), '.ai/locks/hu-8.sha256'],
    [copilot('edit', { path: '.ai/baselines/semgrep.json', old_str: '{}', new_str: '[]' }), '.ai/baselines/semgrep.json'],
    [copilot('create', { path: '.ai/baselines/nuevo/x.json', file_text: '{}' }), '.ai/baselines/nuevo/x.json'],
    [vscode('create_directory', { dirPath: join(ws, '.ai', 'locks') }), '.ai/locks'],
  ];
  for (const [p, ruta] of kit) {
    assert.equal(razon(en(p)), `[Kit HU] Tests congelados: \`${ruta}\` es un archivo de lock o de baseline del kit. Los archivos de .ai/locks y .ai/baselines los cambia solo el dev; para congelar tests aprobados se usa node <plugin>/scripts/locks.mjs congelar.`, JSON.stringify(p));
  }
  assert.match(razon(en(copilot('delete_file', { path: '.ai' }))), /`.+\/\.ai` contiene \.ai\/(?:locks|baselines)\. Los archivos de \.ai\/locks/);
  // El perfil lo escribe /hu:repo-preparar; el reporte del gate, el gate.
  assert.equal(en(vscode('replace_string_in_file', { filePath: join(ws, '.ai', 'repo-profile.json'), oldString: 'a', newString: 'b' })), null);
  assert.equal(en(copilot('create', { path: '.ai/gate-report.json', file_text: '{}' })), null);
  assert.equal(en(copilot('create', { path: '.ai/locksmith.md', file_text: 'x' })), null);
  // Fuera de un workspace con .ai/locks también se protege cualquier ruta .ai/locks.
  const vacio = mkdtempSync(join(tmpdir(), 'test-lock-vacio-'));
  escribir(vacio, { '.git/HEAD': 'ref: refs/heads/main\n' });
  assert.equal(decidirTestLock(copilot('create', { path: '.ai/locks/hu-1.sha256', file_text: 'x' }), vacio)?.permissionDecision, 'deny');
  assert.equal(decidirTestLock(copilot('edit', { path: 'tests/a.test.mjs', old_str: 'a', new_str: 'b' }), vacio), null, 'sin locks no hay tests congelados');
});

test('test-lock: los parches (apply_patch y diff) se revisan por sus encabezados', () => {
  const ws = workspace();
  const parche = (input) => decidirTestLock(vscode('apply_patch', { input, explanation: 'x' }), ws);
  const abs = join(ws, 'tests', 'a.test.mjs');
  assert.equal(parche(`*** Begin Patch\n*** Update File: ${abs}\n@@\n-test a\n+test z\n*** End Patch`)?.permissionDecision, 'deny');
  assert.equal(parche('*** Begin Patch\n*** Delete File: tests/sub/c.test.mjs\n*** End Patch')?.permissionDecision, 'deny');
  assert.equal(parche('*** Begin Patch\n*** Add File: .ai/locks/hu-9.sha256\n+x\n*** End Patch')?.permissionDecision, 'deny');
  assert.equal(parche('*** Begin Patch\n*** Update File: src/app.mjs\n*** Move to: tests/a.test.mjs\n@@\n-app\n+x\n*** End Patch')?.permissionDecision, 'deny');
  assert.equal(parche('diff --git a/tests/a.test.mjs b/tests/a.test.mjs\n--- a/tests/a.test.mjs\n+++ b/tests/a.test.mjs\n@@ -1 +1 @@\n-test a\n+test z\n')?.permissionDecision, 'deny');
  assert.equal(parche(`*** Begin Patch\n*** Update File: ${join(ws, 'src', 'app.mjs')}\n@@\n-app\n+app 2\n*** End Patch`), null);
  assert.equal(parche('*** Begin Patch\n*** Add File: tests/nuevo.test.mjs\n+tests/a.test.mjs\n*** End Patch'), null);
  // Un parche como texto suelto (Copilot CLI) también.
  assert.equal(decidirTestLock(copilot('apply_patch', '*** Begin Patch\n*** Update File: tests/a.test.mjs\n*** End Patch'), ws)?.permissionDecision, 'deny');
  // El contenido de un archivo nuevo que empieza con "--- " no es un parche.
  assert.equal(decidirTestLock(copilot('create', { path: 'notas.md', file_text: '--- a/tests/a.test.mjs\n' }), ws), null);
  assert.deepEqual(rutasDe({ input: '*** Begin Patch\n*** Update File: x.mjs\n*** Move to: y.mjs\n*** End Patch' }), ['x.mjs', 'y.mjs']);
  assert.deepEqual(rutasDe({ source: 'a', destination: 'b' }, 'copiar'), ['b'], 'en una copia, el origen no se toca');
});

test('test-lock: en la terminal se niegan borrar, mover, sobrescribir o restaurar un test congelado', () => {
  const ws = workspace();
  const terminal = (command) => decidirTestLock(copilot('powershell', { command }), ws);
  const absoluto = join(ws, 'tests', 'a.test.mjs');
  const niegan = [
    'rm tests/a.test.mjs',
    'rm -f -- tests/a.test.mjs',
    `rm "${absoluto}"`,
    'rm -rf tests',
    'Remove-Item -Recurse -Force tests/sub',
    'Remove-Item -LiteralPath "tests/a.test.mjs"',
    'del /q tests/a.test.mjs',
    'mv tests/a.test.mjs tests/a.viejo',
    'Move-Item tests/b.test.mjs tests/a.test.mjs',
    'Rename-Item tests/a.test.mjs a.bak',
    'cp src/app.mjs tests/a.test.mjs',
    'cp otra/a.test.mjs tests',
    'Copy-Item -Path src/app.mjs -Destination tests/a.test.mjs -Force',
    'echo "x" > tests/a.test.mjs',
    'echo x >> tests/sub/c.test.mjs',
    'node gen.mjs 1>tests/a.test.mjs',
    'Set-Content -Path tests/a.test.mjs -Value x',
    'Get-Content src/app.mjs | Out-File tests/a.test.mjs',
    'Clear-Content tests/a.test.mjs',
    'New-Item -ItemType File -Path tests/a.test.mjs -Force',
    'sed -i "s/a/b/" tests/a.test.mjs',
    'sed --in-place=.bak -e "s/a/b/" tests/a.test.mjs',
    'perl -pi -e "s/a/b/" tests/a.test.mjs',
    'cat src/app.mjs | tee tests/a.test.mjs',
    'truncate -s 0 tests/a.test.mjs',
    'dd if=/dev/zero of=tests/a.test.mjs count=1',
    'git rm tests/a.test.mjs',
    'git rm -r --cached tests',
    'git mv tests/a.test.mjs tests/z.test.mjs',
    'git checkout -- tests/a.test.mjs',
    'git checkout HEAD~1 -- tests/sub/c.test.mjs',
    'git restore --source HEAD~1 tests/a.test.mjs',
    'git -C tests rm a.test.mjs',
    'cd tests && rm a.test.mjs',
    'cd tests; Remove-Item sub/c.test.mjs',
    'Set-Location tests/sub; del c.test.mjs',
    'bash -c "rm tests/a.test.mjs"',
    'powershell -NoProfile -Command "Remove-Item tests/a.test.mjs"',
    'cmd /c del tests/a.test.mjs',
    'rm tests/*.test.mjs',
    'rm tests/a.test.*',
    'rm -r tests/s*',
    `node -e "require('fs').writeFileSync('tests/a.test.mjs', '')"`,
    `node -e "require('fs').unlinkSync('${absoluto.replace(/\\/g, '/')}')"`,
    `python -c "open('tests/a.test.mjs', 'w').write('')"`,
    '[IO.File]::WriteAllText("tests/a.test.mjs", "x")',
    'npm test; rm tests/a.test.mjs',
  ];
  for (const c of niegan) assert.match(razon(terminal(c)), /^\[Kit HU\] Tests congelados: /, c);
  assert.match(razon(terminal('rm tests/a.test.mjs')), /`tests\/a\.test\.mjs` está congelado en \.ai\/locks\/hu-7\.sha256/);
  assert.match(razon(terminal('rm -rf tests')), /contiene `tests\/(?:a|sub\/c)\.test\.mjs`, congelado/);

  // Los locks y los baselines, también desde la terminal.
  for (const c of ['rm .ai/locks/hu-7.sha256', 'rm -rf .ai', 'Remove-Item -Recurse .ai/locks', 'echo x > .ai/baselines/semgrep.json',
    'git checkout -- .ai/locks/hu-7.sha256', `node -e "require('fs').rmSync('.ai/locks', { recursive: true })"`, 'mv .ai/baselines .ai/viejo']) {
    assert.match(razon(terminal(c)), /^\[Kit HU\] Tests congelados: .*(?:\.ai\/locks|\.ai\/baselines)/, c);
  }

  const pasan = [
    'cat tests/a.test.mjs',
    'Get-Content tests/a.test.mjs',
    'node --test tests/a.test.mjs',
    'npm test',
    'git status',
    'git diff tests/a.test.mjs',
    'git add -A',
    'git checkout -b feature/7_Login',
    'cp tests/a.test.mjs copia.mjs',
    'rm tests/b.test.mjs',
    'rm -rf src',
    'echo x > src/app.mjs',
    'echo x 2>&1',
    'sed "s/a/b/" tests/a.test.mjs',
    'node "C:/plugins/hu/scripts/locks.mjs" congelar tests/b.test.mjs --hu 7',
    'node locks.mjs verificar',
    `node -e "console.log(require('fs').readFileSync('tests/a.test.mjs', 'utf8'))"`,
    'git commit -m "rm tests/a.test.mjs"',
    'echo "rm tests/a.test.mjs"',
    'cat .ai/locks/hu-7.sha256',
    'mv src/app.mjs src/main.mjs',
    'node gate.mjs --mode fast --hu 7',
  ];
  for (const c of pasan) assert.equal(terminal(c), null, c);
});

test('test-lock: Push-Location, una asignación de PowerShell y la carpeta que la terminal conserva entre llamadas', () => {
  const ws = workspace();
  const terminal = (command) => decidirTestLock(copilot('powershell', { command }), ws);
  const niegan = [
    'Push-Location tests; Remove-Item sub/c.test.mjs',
    'Push-Location -Path tests/sub; del c.test.mjs',
    '$null = New-Item -ItemType File -Force tests/a.test.mjs',
    '$r = Remove-Item tests/a.test.mjs',
    // La terminal ya está en tests/ o tests/sub por un cd anterior (payload.cwd es la raíz).
    'Remove-Item c.test.mjs',
    'Remove-Item sub/c.test.mjs',
    'Remove-Item -Recurse -Force sub',
    'rm ./a.test.mjs',
    'echo x > a.test.mjs',
    'Set-Content a.test.mjs x',
    'sed -i "s/a/b/" a.test.mjs',
    'Move-Item a.test.mjs a.bak',
    'Copy-Item ../src/app.mjs a.test.mjs',
    'git checkout -- a.test.mjs',
    'git restore sub/c.test.mjs',
    'Remove-Item hu-7.sha256',
    'cd tests; Remove-Item c.test.mjs',
  ];
  for (const c of niegan) assert.match(razon(terminal(c)), /^\[Kit HU\] Tests congelados: /, c);
  assert.match(razon(terminal('Remove-Item c.test.mjs')), /`c\.test\.mjs` puede ser `tests\/sub\/c\.test\.mjs` \(la terminal conserva la carpeta entre llamadas\), congelado en \.ai\/locks\/hu-7\.sha256/);
  assert.match(razon(terminal('Remove-Item hu-7.sha256')), /\.ai\/locks\/hu-7\.sha256/);
  // Otro archivo con el mismo nombre en la raíz: la ruta desde la raíz es la misma y también se niega, así que el
  // motivo pide la ruta absoluta, que sí pasa.
  escribir(ws, { 'a.test.mjs': 'otro, sin congelar' });
  assert.match(razon(terminal('Remove-Item ./a.test.mjs')), /Si es otro archivo, usa su ruta absoluta\./);
  assert.equal(terminal(`Remove-Item "${join(ws, 'a.test.mjs')}"`), null);
  assert.match(razon(terminal('Remove-Item -Recurse sub')), /Si es otra carpeta, usa su ruta absoluta\./);

  const otra = mkdtempSync(join(tmpdir(), 'test-lock-otra-'));
  const pasan = [
    'Remove-Item b.test.mjs',
    'Remove-Item *.tmp',
    'rm -rf node_modules',
    `rm -rf ${basename(tmpdir())}`,
    `Set-Location "${otra}"; Remove-Item a.test.mjs`,
    `cd "${otra}" && echo x > a.test.mjs`,
    'git checkout main',
    'git checkout .',
    'echo x > salida.txt',
    'Push-Location src; Remove-Item app.mjs',
  ];
  for (const c of pasan) assert.equal(terminal(c), null, c);
});

test('test-lock: el código que escribe solo se niega si el destino es un archivo protegido, no por mencionarlo', () => {
  const ws = workspace();
  const terminal = (command) => decidirTestLock(copilot('powershell', { command }), ws);
  const marca = 'docs/local/sprint-1_1_1/HU-7/_ai/marca-dev.json';
  const pasan = [
    `node -e "require('fs').writeFileSync('${marca}', JSON.stringify({inicio:'x', tests:['tests/a.test.mjs'], lock:'.ai/locks/hu-7.sha256'}))"`,
    `node -e "const m = {lock: '.ai/locks/hu-7.sha256', tests: ['tests/a.test.mjs']}; require('fs').writeFileSync('${marca}', JSON.stringify(m))"`,
    `[IO.File]::WriteAllText("$PWD/${marca}", '{"inicio":"x","tests":["tests/a.test.mjs"],"lock":".ai/locks/hu-7.sha256"}')`,
    `python -c "import json; json.dump({'lock': '.ai/locks/hu-7.sha256'}, open('${marca}', 'w'))"`,
    `node -e "console.log('tests/a.test.mjs'); require('fs').writeFileSync('salida.txt', 'x')"`,
  ];
  for (const c of pasan) assert.equal(terminal(c), null, c);

  const niegan = [
    `node -e "const p = 'tests/a.test.mjs'; require('fs').writeFileSync(p, '')"`,
    `node -e "require('fs').renameSync('x.mjs', 'tests/a.test.mjs')"`,
    `node -e "require('fs').writeFileSync(require('path').resolve('tests/a.test.mjs'), '')"`,
    `node -e "require('fs').appendFileSync(\`tests/sub/c.test.mjs\`, 'x')"`,
    `[IO.File]::Delete('.ai/locks/hu-7.sha256')`,
    `[System.IO.File]::WriteAllText('tests/a.test.mjs', '{"lock":"x"}')`,
    `python -c "from pathlib import Path; Path('tests/a.test.mjs').write_text('')"`,
    `python -c "import shutil; shutil.move('x', 'tests/a.test.mjs')"`,
  ];
  for (const c of niegan) assert.match(razon(terminal(c)), /^\[Kit HU\] Tests congelados: /, c);
});

test('test-lock: la terminal se lee en los formatos de Copilot y de VS Code', () => {
  const ws = workspace();
  assert.equal(decidirTestLock(vscode('run_in_terminal', { command: 'rm tests/a.test.mjs', explanation: 'x', isBackground: false }), ws)?.permissionDecision, 'deny');
  assert.equal(decidirTestLock(copilot('bash', 'rm tests/a.test.mjs'), ws)?.permissionDecision, 'deny');
  assert.equal(decidirTestLock(copilot('write_bash', { sessionId: '1', input: 'rm tests/a.test.mjs\n' }), ws)?.permissionDecision, 'deny');
  assert.equal(decidirTestLock(copilot('bash', { command: 'ls tests' }), ws), null);
  assert.equal(decidirTestLock({}, ws), null);
  assert.equal(decidirTestLock(copilot('bash', 'no es JSON {'), ws), null);
});

test('test-lock: busca los locks hacia arriba desde lo que se toca, sin salir del repo', () => {
  // Workspace del kit en una subcarpeta del repo (api/.ai/locks).
  const repo = mkdtempSync(join(tmpdir(), 'test-lock-repo-'));
  escribir(repo, { '.git/HEAD': 'ref: refs/heads/feature/7_X\n', 'api/tests/x.test.mjs': 'x', 'web/tests/x.test.mjs': 'y' });
  escribir(repo, { 'api/.ai/locks/hu-7.sha256': `${sha('x')}  tests/x.test.mjs\n` });
  assert.equal(decidirTestLock(copilot('edit', { path: 'api/tests/x.test.mjs', old_str: 'x', new_str: 'y' }), repo)?.permissionDecision, 'deny');
  assert.equal(decidirTestLock(copilot('bash', { command: 'cd api && rm tests/x.test.mjs' }), repo)?.permissionDecision, 'deny');
  assert.equal(decidirTestLock(copilot('edit', { path: 'web/tests/x.test.mjs', old_str: 'y', new_str: 'z' }), repo), null, 'otra carpeta del repo');

  // Un lock por encima de la raíz del repo no cuenta.
  const padre = mkdtempSync(join(tmpdir(), 'test-lock-padre-'));
  escribir(padre, { '.ai/locks/hu-1.sha256': `${sha('z')}  hijo/tests/z.test.mjs\n`, 'hijo/.git/HEAD': 'ref: refs/heads/main\n', 'hijo/tests/z.test.mjs': 'z' });
  assert.equal(decidirTestLock(copilot('edit', { path: 'tests/z.test.mjs', old_str: 'z', new_str: 'w' }), join(padre, 'hijo')), null);
});

test('test-lock: acepta las variantes del formato de sha256sum que acepta el gate', () => {
  const ws = mkdtempSync(join(tmpdir(), 'test-lock-formato-'));
  escribir(ws, {
    '.git/HEAD': 'ref: refs/heads/main\n',
    'tests/binario.dat': 'b',
    'tests/crlf.test.mjs': 'c',
    'tests/punto.test.mjs': 'p',
    'tests/comentado.test.mjs': 'n',
  });
  escribir(ws, {
    '.ai/locks/hu-3.sha256': `\uFEFF# tests aprobados por el dev\r\n${sha('b')} *tests/binario.dat\r\n${sha('c').toUpperCase()}  tests/crlf.test.mjs\r\n${sha('p')}  ./tests/punto.test.mjs\r\n# ${sha('n')}  tests/comentado.test.mjs\r\nlínea inválida\r\n`,
  });
  const editar = (ruta) => decidirTestLock(copilot('edit', { path: ruta, old_str: 'a', new_str: 'b' }), ws);
  assert.equal(editar('tests/binario.dat')?.permissionDecision, 'deny');
  assert.equal(editar('tests/crlf.test.mjs')?.permissionDecision, 'deny');
  assert.equal(editar('tests/punto.test.mjs')?.permissionDecision, 'deny');
  assert.equal(editar('tests/comentado.test.mjs'), null, 'una línea comentada no congela nada');
  if (WIN) {
    assert.equal(editar('TESTS/CRLF.TEST.MJS')?.permissionDecision, 'deny', 'en Windows las rutas no distinguen mayúsculas');
    assert.equal(editar('tests\\crlf.test.mjs')?.permissionDecision, 'deny', 'barras de Windows');
    assert.equal(decidirTestLock(copilot('powershell', { command: 'Remove-Item tests\\crlf.test.mjs' }), ws)?.permissionDecision, 'deny');
  }
});
