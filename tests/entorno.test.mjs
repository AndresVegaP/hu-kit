import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ErrorKit, redactar, parseArgs, dato, leerEquipo, extraerVersion, compararVersiones, buscarEjecutable, ejecutar,
  ejecutarAsync, revisarEntorno, NODE_MINIMO,
} from '../plugins/hu/scripts/entorno.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENTORNO = resolve(HERE, '../plugins/hu/scripts/entorno.mjs');
const WIN = process.platform === 'win32';
// En una máquina con un Node anterior al mínimo, entorno.mjs avisa (y ok es false): lo esperado depende de eso.
const NODE_OK = compararVersiones(process.versions.node, NODE_MINIMO) >= 0;
const sinAvisoDeNode = (avisos) => avisos.filter((a) => !a.startsWith(`Node ${process.versions.node}:`));
const ORDEN = ['node', 'git', 'gh', 'az', 'bru', 'sql', 'oasdiff', 'dotnet', 'pwsh'];
const PAT_FALSO = 'pat-de-prueba-que-no-es-real-1234567890';

const temporales = [];
const carpeta = (prefijo) => {
  const dir = mkdtempSync(join(tmpdir(), prefijo));
  temporales.push(dir);
  return dir;
};
after(() => { for (const d of temporales) rmSync(d, { recursive: true, force: true }); });

// ───────────────────────────── herramientas falsas ─────────────────────────────

// Una herramienta falsa responde según escenario.json de su carpeta: {"<nombre>": {"<args>": {stdout, stderr,
// codigo, dormirMs}, "*": {...}}} y registra cada llamada en llamadas.jsonl. Nunca sale a la red.
const FALSA = `import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const aqui = dirname(fileURLToPath(import.meta.url));
const [nombre, ...args] = process.argv.slice(2);
appendFileSync(join(aqui, 'llamadas.jsonl'), JSON.stringify({ nombre, args }) + '\\n');
const escenario = JSON.parse(readFileSync(join(aqui, 'escenario.json'), 'utf8'))[nombre] ?? {};
const r = escenario[args.join(' ')] ?? escenario['*'] ?? {};
if (r.dormirMs) await new Promise((ok) => setTimeout(ok, r.dormirMs));
if (r.eco) process.stdout.write(JSON.stringify(args));
if (r.stdout) process.stdout.write(r.stdout);
if (r.stderr) process.stderr.write(r.stderr);
process.exit(r.codigo ?? 0);
`;

function herramientas(escenario) {
  const dir = carpeta('entorno-path-');
  const falsa = join(dir, 'falsa.mjs');
  writeFileSync(falsa, FALSA);
  writeFileSync(join(dir, 'escenario.json'), JSON.stringify(escenario));
  for (const nombre of Object.keys(escenario)) {
    if (WIN) {
      writeFileSync(join(dir, `${nombre}.cmd`), `@echo off\r\n"${process.execPath}" "${falsa}" ${nombre} %*\r\nexit /b %ERRORLEVEL%\r\n`);
    } else {
      writeFileSync(join(dir, nombre), `#!/bin/sh\nexec "${process.execPath}" "${falsa}" ${nombre} "$@"\n`);
      chmodSync(join(dir, nombre), 0o755);
    }
  }
  const log = join(dir, 'llamadas.jsonl');
  return { dir, llamadas: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

// Las salidas reales de cada herramienta, con sesión en gh y az.
const COMPLETO = {
  git: { '--version': { stdout: 'git version 2.47.1.windows.1\n' } },
  gh: {
    '--version': { stdout: 'gh version 2.63.2 (2024-12-05)\nhttps://github.com/cli/cli/releases/tag/v2.63.2\n' },
    'auth status': { stdout: 'github.com\n  ✓ Logged in to github.com account dev-prueba (keyring)\n' },
  },
  az: {
    'version --output json': { stdout: '{\n  "azure-cli": "2.67.0",\n  "azure-cli-core": "2.67.0",\n  "azure-cli-telemetry": "1.1.0",\n  "extensions": {"azure-devops": "1.0.1"}\n}\n' },
    'account show --output none': { codigo: 0 },
  },
  bru: { '--version': { stdout: '2.3.0\n' } },
  sql: { '-V': { stdout: 'SQLcl: Release 25.2.0.0 Production Build: 25.2.0.184.2054\n' } },
  oasdiff: { '--version': { stdout: 'oasdiff version 1.10.25\n' } },
  dotnet: { '--version': { stdout: '10.0.100\n' } },
  pwsh: { '--version': { stdout: 'PowerShell 7.4.6\n' } },
};

const SIN_SESION = {
  ...COMPLETO,
  gh: { ...COMPLETO.gh, 'auth status': { stderr: 'You are not logged into any GitHub hosts. To log in, run: gh auth login\n', codigo: 1 } },
  az: { ...COMPLETO.az, 'account show --output none': { stderr: "Please run 'az login' to setup account.\n", codigo: 1 } },
};

function config(datos) {
  const p = join(carpeta('entorno-config-'), 'equipo.json');
  writeFileSync(p, typeof datos === 'string' ? datos : JSON.stringify(datos));
  return p;
}

const CONFIG_COMPLETA = {
  ado: { organization: 'org-prueba', project: 'Proyecto HU', testPlan: { planId: 10, suiteId: 11 } },
  calidad: { sonarUrl: 'https://sonar.example.com/dashboard?id=api', veracodeUrl: 'https://analysiscenter.veracode.com/x', qaUrlBase: 'https://api.qa.example.com' },
};

// Entorno mínimo: solo el PATH pedido y las variables de ADO del caso. Nada de la máquina del dev.
function entorno(dir, extra = {}) {
  const env = { PATH: dir ?? carpeta('entorno-vacio-') };
  for (const k of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'SystemDrive', 'windir']) if (process.env[k]) env[k] = process.env[k];
  return { ...env, ...extra };
}

function correr(args, env) {
  const r = spawnSync(process.execPath, [ENTORNO, ...args], { env, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* sin JSON */ }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

const porNombre = (json) => Object.fromEntries(json.herramientas.map((h) => [h.nombre, h]));

// ───────────────────────────── funciones puras ─────────────────────────────

test('importar entorno.mjs no ejecuta la CLI', () => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(ENTORNO).href)}); console.log(typeof m.main, typeof m.revisarEntorno);`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'function function');
});

test('extraerVersion y compararVersiones', () => {
  assert.equal(extraerVersion('git version 2.47.1.windows.1'), '2.47.1');
  assert.equal(extraerVersion('PowerShell 7.4.6'), '7.4.6');
  assert.equal(extraerVersion('SQLcl: Release 25.2.0.0 Production'), '25.2.0.0');
  assert.equal(extraerVersion('v20'), '20');
  assert.equal(extraerVersion('sin versión'), null);
  assert.equal(compararVersiones('25.2.0.0', '25.2'), 0);
  assert.ok(compararVersiones('10.0.100', '10') > 0);
  assert.ok(compararVersiones('8.0.404', '10') < 0);
  assert.ok(compararVersiones('2.9', '2.10') < 0);
  assert.ok(compararVersiones('20.11.1', '20') > 0);
});

test('parseArgs, dato y ErrorKit', () => {
  const { posicionales, flags } = parseArgs(['--a', 'b', '--c=d=e', '--e', '--dry-run', 'x', '--f'], new Set(['dry-run']));
  assert.deepEqual(flags, { a: 'b', c: 'd=e', e: true, 'dry-run': true, f: true });
  assert.deepEqual(posicionales, ['x']);
  const datos = { pr: { base: ' main ' }, gate: { coberturaMinima: '90' }, vacio: '', lista: ['a'], nulo: null };
  assert.equal(dato(datos, 'pr.base', 'develop'), 'main');
  assert.equal(dato(datos, 'pr.otra', 'develop'), 'develop');
  assert.equal(dato(datos, 'gate.coberturaMinima', 90), 90); // tipo distinto: el valor por defecto
  assert.equal(dato(datos, 'vacio', 'x'), 'x');
  assert.equal(dato(datos, 'nulo', 'x'), 'x');
  assert.deepEqual(dato(datos, 'lista', []), ['a']);
  assert.deepEqual(dato(datos, 'pr', null), { base: ' main ' });
  assert.equal(dato(datos, 'pr.base.mas', 'z'), 'z');
  const e = new ErrorKit('publicable', 'x');
  assert.equal(e.codigo, 3);
  assert.equal(new ErrorKit('no-existe', 'x').codigo, 1);
  assert.equal(new ErrorKit('autenticacion', 'x').codigo, 2);
  assert.equal(new ErrorKit('rara', 'x').codigo, 2);
});

test('leerEquipo: --config manda, tolera el BOM y falla con un archivo inexistente o inválido', () => {
  const p = config('\uFEFF{"pr": {"base": "release"}}');
  assert.deepEqual(leerEquipo({ config: p }), { ruta: p, datos: { pr: { base: 'release' } } });
  assert.throws(() => leerEquipo({ config: join(carpeta('entorno-no-'), 'no.json') }), (e) => e.causa === 'configuracion');
  assert.throws(() => leerEquipo({ config: config('{ no es json') }), (e) => e.causa === 'configuracion' && /JSON válido/.test(e.message));
  assert.throws(() => leerEquipo({ config: config('[1, 2]') }), /objeto JSON/);
});

test('redactar quita tokens, cabeceras con credenciales y usuarios en URLs', () => {
  const texto = [
    // Tokens de ejemplo armados en tiempo de ejecución, para que el escáner de secretos no los confunda con reales.
    'token ' + ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'),
    ['github', 'pat', '11ABCDEFG0123456789', 'abcdefghijklmnopqrstuvwxyz'].join('_'),
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz.0123456789',
    'Basic ZGV2OnBhdC1kZS1wcnVlYmEtbm8tcmVhbA==',
    'https://dev:secreto@dev.azure.com/org',
    'pat ' + 'abcdefghijklmnopqrstuvwxyz234567' + 'abcdefghijklmnopqrst',
  ].join('\n');
  const r = redactar(texto);
  assert.doesNotMatch(r, /ghp_abc|github_pat_11|abcdefghijklmnopqrstuvwxyz\.0123|ZGV2OnBh|dev:secreto|234567abcdef/);
  assert.match(r, /Bearer \[REDACTADO\]/);
  assert.match(r, /https:\/\/\[REDACTADO\]@dev\.azure\.com\/org/);
});

// ───────────────────────────── ejecutables ─────────────────────────────

test('buscarEjecutable usa el PATH (y PATHEXT en Windows) y ejecutar no lanza por un código distinto de 0', () => {
  const h = herramientas({ uno: { '*': { stdout: 'hola\n', stderr: 'aviso\n', codigo: 5 } } });
  const env = entorno(h.dir);
  const exe = buscarEjecutable('uno', env);
  assert.ok(exe && exe.toLowerCase().startsWith(h.dir.toLowerCase()), String(exe));
  if (WIN) assert.match(exe, /\.cmd$/i);
  assert.equal(buscarEjecutable('no-existe', env), null);
  const r = ejecutar('uno', ['x'], { env });
  assert.equal(r.encontrado, true);
  assert.equal(r.codigo, 5);
  assert.equal(r.stdout.trim(), 'hola');
  assert.equal(r.stderr.trim(), 'aviso');
  assert.equal(r.timeout, false);
  assert.deepEqual(ejecutar('no-existe', [], { env }), { encontrado: false, ruta: null, codigo: null, stdout: '', stderr: '', timeout: false, error: null });
});

test('ejecutar pasa los argumentos intactos aunque tengan metacaracteres de cmd', async () => {
  const h = herramientas({ eco: { '*': { eco: true } } });
  const env = entorno(h.dir);
  const args = ['a b', 'x&y|z', '100%', '%PATH%', '!PATH!', '"comillas" dentro', '^', '<v2>', '(par)', 'C:\\ruta con espacio\\', 'a\\"b', '', 'ñandú'];
  assert.deepEqual(JSON.parse(ejecutar('eco', args, { env }).stdout), args);
  assert.deepEqual(JSON.parse((await ejecutarAsync('eco', args, { env })).stdout), args);
  if (WIN) {
    // cmd.exe cortaría la línea en un salto: el texto tiene que ir en un archivo.
    assert.throws(() => ejecutar('eco', ['a\nb'], { env }), (e) => e.causa === 'interno' && /salto de línea/.test(e.message));
  } else {
    assert.deepEqual(JSON.parse(ejecutar('eco', ['a\nb'], { env }).stdout), ['a\nb']);
  }
});

test('ejecutarAsync corta una herramienta que no responde', async () => {
  const h = herramientas({ lenta: { '*': { dormirMs: 30_000, stdout: 'tarde' } } });
  const inicio = Date.now();
  const r = await ejecutarAsync('lenta', [], { env: entorno(h.dir), timeoutMs: 1_000 });
  assert.equal(r.timeout, true);
  assert.equal(r.encontrado, true);
  assert.ok(Date.now() - inicio < 15_000, `tardó ${Date.now() - inicio} ms`);
});

// ───────────────────────────── revisión (CLI) ─────────────────────────────

test('con todo instalado, sesiones y ADO configurado: ok y sin avisos', () => {
  const h = herramientas(COMPLETO);
  const cfg = config(CONFIG_COMPLETA);
  const r = correr(['--config', cfg], entorno(h.dir, { HU_ADO_PAT: PAT_FALSO }));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, NODE_OK);
  assert.equal(r.json.plataforma, `${process.platform}-${process.arch}`);
  assert.deepEqual(r.json.herramientas.map((x) => x.nombre), ORDEN);
  for (const x of r.json.herramientas) {
    assert.equal(x.presente, true, x.nombre);
    assert.equal(x.ok, x.nombre === 'node' ? NODE_OK : true, x.nombre);
    assert.equal(typeof x.necesariaPara, 'string', x.nombre);
    assert.ok(x.necesariaPara.length > 5, x.nombre);
    assert.equal(typeof x.instalar, 'string', x.nombre);
  }
  const t = porNombre(r.json);
  assert.deepEqual(
    Object.fromEntries(ORDEN.slice(1).map((n) => [n, t[n].version])),
    { git: '2.47.1', gh: '2.63.2', az: '2.67.0', bru: '2.3.0', sql: '25.2.0.0', oasdiff: '1.10.25', dotnet: '10.0.100', pwsh: '7.4.6' },
  );
  assert.equal(t.node.version, process.versions.node);
  assert.equal(t.gh.sesion, true);
  assert.equal(t.az.sesion, true);
  assert.equal('sesion' in t.git, false);
  assert.equal(t.sql.minimo, '25.2');
  assert.equal(t.dotnet.minimo, '10');
  assert.deepEqual(r.json.ado, { configurado: true, faltan: [], organizacion: 'org-prueba', proyecto: 'Proyecto HU', autenticacion: 'pat', variable: 'HU_ADO_PAT', config: cfg });
  assert.deepEqual(sinAvisoDeNode(r.json.avisos), []);
  assert.equal(r.json.avisos.length, NODE_OK ? 0 : 1);
  // Ni el token ni la cuenta de gh salen en el JSON.
  assert.doesNotMatch(r.stdout, new RegExp(PAT_FALSO));
  assert.doesNotMatch(r.stdout, /dev-prueba/);
  // Solo consulta: nunca instala, inicia sesión ni cambia nada.
  const llamadas = h.llamadas();
  assert.deepEqual(llamadas.filter((l) => l.nombre === 'gh').map((l) => l.args), [['--version'], ['auth', 'status']]);
  assert.deepEqual(llamadas.filter((l) => l.nombre === 'az').map((l) => l.args), [['version', '--output', 'json'], ['account', 'show', '--output', 'none']]);
  assert.ok(llamadas.every((l) => !l.args.some((a) => /login|install|update|upgrade|logout|set/i.test(a))), JSON.stringify(llamadas));
});

test('con el PATH vacío: falta lo obligatorio y cada aviso dice cómo instalar', () => {
  const r = correr(['--config', config({})], entorno(null));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, false);
  const t = porNombre(r.json);
  assert.equal(t.node.presente, true);
  for (const n of ORDEN.slice(1)) {
    assert.equal(t[n].presente, false, n);
    assert.equal(t[n].version, null, n);
    assert.equal(t[n].ok, false, n);
    assert.ok(r.json.avisos.some((a) => a.startsWith(`${n} no está en el PATH`) && a.includes(t[n].instalar)), `${n}: ${JSON.stringify(r.json.avisos)}`);
  }
  assert.equal(t.gh.sesion, null);
  assert.equal(t.az.sesion, null);
  assert.match(t.bru.instalar, /npm install -g @usebruno\/cli/);
  assert.equal(r.json.ado.configurado, false);
  assert.equal(r.json.ado.autenticacion, null);
  assert.equal(r.json.ado.faltan.length, 3);
  assert.match(r.json.ado.faltan.join(' '), /ado\.organization.*ado\.project.*az login/);
  const avisos = r.json.avisos.join('\n');
  assert.match(avisos, /A la configuración de ADO le falta/);
  assert.match(avisos, /ado\.testPlan/);
  assert.match(avisos, /calidad\.qaUrlBase/);
  assert.match(avisos, /calidad\.sonarUrl/);
  assert.match(avisos, /calidad\.veracodeUrl/);
});

test('sin sesión en gh ni en az: lo avisa y ADO queda sin autenticación', () => {
  const h = herramientas(SIN_SESION);
  const r = correr(['--config', config(CONFIG_COMPLETA)], entorno(h.dir));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, NODE_OK); // con node y git, el resto se avisa
  const t = porNombre(r.json);
  assert.equal(t.gh.sesion, false);
  assert.equal(t.gh.ok, true); // la sesión va aparte de ok
  assert.equal(t.az.sesion, false);
  assert.equal(r.json.ado.autenticacion, null);
  assert.deepEqual(r.json.ado.faltan, ['autenticación: az login, o un PAT en HU_ADO_PAT']);
  const avisos = r.json.avisos.join('\n');
  assert.match(avisos, /gh no tiene sesión: corre gh auth login/);
  assert.match(avisos, /az no tiene sesión: corre az login/);
});

test('la sesión de az o AZURE_DEVOPS_EXT_PAT autentican ADO, y HU_ADO_ORG y HU_ADO_PROJECT mandan', () => {
  const h = herramientas(COMPLETO);
  let r = correr([], entorno(h.dir, { HU_EQUIPO_CONFIG: config({}), HU_ADO_ORG: 'org-variable', HU_ADO_PROJECT: 'Proyecto Variable' }));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ado.configurado, true);
  assert.equal(r.json.ado.autenticacion, 'az');
  assert.equal(r.json.ado.organizacion, 'org-variable');
  assert.equal(r.json.ado.proyecto, 'Proyecto Variable');
  assert.equal('variable' in r.json.ado, false);

  const s = herramientas(SIN_SESION);
  r = correr(['--config', config(CONFIG_COMPLETA)], entorno(s.dir, { AZURE_DEVOPS_EXT_PAT: PAT_FALSO }));
  assert.equal(r.json.ado.autenticacion, 'pat');
  assert.equal(r.json.ado.variable, 'AZURE_DEVOPS_EXT_PAT');
  // Con un PAT, la falta de sesión en az no es un aviso.
  assert.doesNotMatch(r.json.avisos.join('\n'), /az no tiene sesión/);
  assert.doesNotMatch(r.stdout, new RegExp(PAT_FALSO));
});

test('versiones viejas, una herramienta que no es la esperada o que falla: ok false con su aviso', () => {
  const h = herramientas({
    ...COMPLETO,
    dotnet: { '--version': { stdout: '8.0.404\n' } },
    sql: { '-V': { stdout: 'sql version 1.4.2 (otra herramienta)\n' } },
    oasdiff: { '--version': { stderr: 'segmentation fault\n', codigo: 139 } },
    pwsh: { '--version': { stdout: 'PowerShell 6.2.7\n' } },
  });
  const r = correr(['--config', config(CONFIG_COMPLETA)], entorno(h.dir, { HU_ADO_PAT: PAT_FALSO }));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, NODE_OK);
  const t = porNombre(r.json);
  assert.deepEqual([t.dotnet.presente, t.dotnet.version, t.dotnet.ok], [true, '8.0.404', false]);
  assert.deepEqual([t.sql.presente, t.sql.reconocida, t.sql.ok], [true, false, false]);
  assert.deepEqual([t.oasdiff.presente, t.oasdiff.version, t.oasdiff.ok, t.oasdiff.detalle], [true, null, false, 'segmentation fault']);
  assert.deepEqual([t.pwsh.version, t.pwsh.ok], ['6.2.7', false]);
  const avisos = r.json.avisos.join('\n');
  assert.match(avisos, /dotnet 8\.0\.404 es anterior a la mínima \(10\)/);
  assert.match(avisos, /pwsh 6\.2\.7 es anterior a la mínima \(7\)/);
  assert.match(avisos, /El sql del PATH .* no parece ser el esperado/);
  assert.match(avisos, /oasdiff: segmentation fault\./);
});

test('sin git el kit no funciona: ok false', () => {
  const { git, ...sinGit } = COMPLETO;
  const h = herramientas(sinGit);
  const r = correr(['--config', config(CONFIG_COMPLETA)], entorno(h.dir, { HU_ADO_PAT: PAT_FALSO }));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, false);
  assert.equal(porNombre(r.json).git.presente, false);
  assert.match(r.json.avisos.join('\n'), /git no está en el PATH: hace falta para ramas, commits, el gate y el push/);
});

test('una herramienta colgada se marca sin bloquear la revisión', async () => {
  const h = herramientas({ ...COMPLETO, az: { '*': { dormirMs: 30_000 } } });
  const inicio = Date.now();
  const r = await revisarEntorno({ config: config(CONFIG_COMPLETA) }, { env: entorno(h.dir), timeoutMs: 1_500 });
  assert.ok(Date.now() - inicio < 20_000, `tardó ${Date.now() - inicio} ms`);
  const az = r.herramientas.find((x) => x.nombre === 'az');
  assert.equal(az.presente, true);
  assert.equal(az.ok, false);
  assert.equal(az.sesion, null);
  assert.match(az.detalle, /no respondió a tiempo/);
  assert.equal(r.herramientas.find((x) => x.nombre === 'git').ok, true);
  assert.ok(r.avisos.some((a) => a.startsWith('az: ')), JSON.stringify(r.avisos));
});

test('argumentos: desconocidos son uso (exit 1) y una configuración rota es exit 2', () => {
  const env = entorno(null);
  for (const args of [['extra'], ['--otra'], ['--config']]) {
    const r = correr(args, env);
    assert.equal(r.code, 1, JSON.stringify(args));
    assert.equal(r.json.causa, 'uso');
  }
  let r = correr(['--config', join(carpeta('entorno-no-'), 'no.json')], env);
  assert.equal(r.code, 2);
  assert.equal(r.json.causa, 'configuracion');
  r = correr([], entorno(null, { HU_EQUIPO_CONFIG: config('{ roto') }));
  assert.equal(r.code, 2);
  assert.match(r.json.error, /no es JSON válido/);
});

// Los alias de ejecución de aplicaciones de Windows (WindowsApps\pwsh.exe de PowerShell 7 como MSIX, apps de la
// Microsoft Store) no se pueden leer con stat (EACCES), pero se ejecutan. Antes, entorno.mjs los daba por ausentes.
test('Windows: un alias de ejecución de aplicaciones (WindowsApps) cuenta como presente', { skip: !WIN && 'solo Windows' }, (t) => {
  const dir = join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps');
  let alias = null;
  try {
    for (const n of readdirSync(dir)) {
      if (!n.toLowerCase().endsWith('.exe')) continue;
      try { statSync(join(dir, n)); } catch (e) { if (e.code === 'EACCES') { alias = n; break; } }
    }
  } catch { /* sin la carpeta */ }
  if (!alias) { t.skip('esta máquina no tiene alias de ejecución de aplicaciones'); return; }
  const nombre = alias.replace(/\.exe$/i, '');
  assert.equal(buscarEjecutable(nombre, { PATH: dir, PATHEXT: '.EXE' })?.toLowerCase(), join(dir, alias).toLowerCase());
});
