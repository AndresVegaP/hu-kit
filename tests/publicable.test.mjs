import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  revisarPublicable, describirProblemas, leerFrasesProhibidas, quitarComentariosHtml, FRASES_POR_DEFECTO,
} from '../plugins/hu/scripts/lib/publicable.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLICABLE = resolve(HERE, '../plugins/hu/scripts/lib/publicable.mjs');
const CONFIG_PLUGIN = resolve(HERE, '../plugins/hu/config/equipo.json');
const FIX = resolve(HERE, 'fixtures/ado');

const temporales = [];
const carpeta = () => {
  const dir = mkdtempSync(join(tmpdir(), 'publicable-'));
  temporales.push(dir);
  return dir;
};
function archivo(nombre, contenido) {
  const ruta = join(carpeta(), nombre);
  writeFileSync(ruta, contenido);
  return ruta;
}
after(() => { for (const dir of temporales) rmSync(dir, { recursive: true, force: true }); });

// Los tokens se arman en tiempo de ejecución: ningún archivo del repo trae algo con forma de secreto.
const unir = (...partes) => partes.join('');
const TOKEN_GH = unir('gh', 'p_', 'Ab3dEf6hIj'.repeat(4));
const TOKEN_GH_FINO = unir('github', '_pat_', '11AAAAAAA0', 'x'.repeat(40));
const PAT_ADO = 'abcdefghijklmnopqrstuvwxyz234567'.repeat(2).slice(0, 52);
const PAT_ADO_NUEVO = unir('A1b2C3d4'.repeat(9), 'Q1w2', 'AZDO', 'Z9y8');
const CLAVE_AWS = unir('AK', 'IA', 'ABCDEFGHIJKLMNOP');
const JWT = unir('ey', 'JhbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', '.', 'abcdefghijklmnopqrstu');
const CLAVE_PRIVADA = unir('-----BEGIN', ' RSA PRIVATE', ' KEY-----');
const BEARER = unir('Bea', 'rer ', 'abcdefghijklmnopqrstuvwxyz0123456789');

const reglas = (texto, opciones) => revisarPublicable(texto, opciones).problemas.map((p) => p.regla);
const fragmentos = (texto, opciones) => revisarPublicable(texto, opciones).problemas.map((p) => p.fragmento);

function cli(args, { entrada, env = {} } = {}) {
  const r = spawnSync(process.execPath, [PUBLICABLE, ...args], {
    input: entrada ?? '', encoding: 'utf8', windowsHide: true,
    env: { ...process.env, HU_EQUIPO_CONFIG: '', ...env },
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* sin JSON */ }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

// ───────────────────────────── lo que sí se publica ─────────────────────────────

test('un PR normal pasa: archivos de código del repo, rutas de API, URL, AB#, ${{ }} y marcadores <...>', () => {
  const texto = [
    '## Cambios',
    '',
    'AB#1234: nuevo endpoint `GET /api/v2/pagos/pendientes`; `/api/Users/{id}` y /Users/{id} no cambian.',
    '',
    '- `src/Pagos/PagosController.cs` y `src/Pagos/Pagos.Application/ConsultarPagos.cs`',
    '- `tests/Pagos.Tests/PagosTests.cs`, package.json, README.md y .github/workflows/tests.yml',
    '- plugins/hu/scripts/ado.mjs y ./home/index.html (rutas relativas del repo)',
    '',
    'Pipeline: https://dev.azure.com/miorg/Proyecto%20HU/_build/results?buildId=77 y https://github.com/org/repo/pull/12.',
    'En el workflow: runs-on: ${{ matrix.os }}. Cabecera de ejemplo: Authorization: Bearer <token-de-prueba>.',
    'La vista /Home/Index de MVC, el copiloto del avión y la sesión de las 10:30 tampoco son problemas.',
    'Variables de la API: password=<tu-clave> y api_key: {{ no es un marcador porque tiene salto',
    '}} queda abierto.',
  ].join('\n');
  assert.deepEqual(revisarPublicable(texto), { ok: true, problemas: [] });
});

test('entradas vacías, nulas o que no son texto: publicables', () => {
  for (const v of ['', '   \n\n', null, undefined]) assert.deepEqual(revisarPublicable(v), { ok: true, problemas: [] });
  assert.deepEqual(revisarPublicable(1234), { ok: true, problemas: [] });
});

// ───────────────────────────── reglas ─────────────────────────────

test('ruta-local: Windows, UNC, Linux, macOS, WSL, file://, ~ y variables de entorno', () => {
  const casos = {
    'Ver C:\\Users\\dev\\repo\\a.txt.': 'C:\\Users\\dev\\repo\\a.txt',
    'Copiado de D:/repos/pagos-api': 'D:/repos/pagos-api',
    'En `c:\\temp\\x.log`': 'c:\\temp\\x.log',
    'Compartido en \\\\servidor\\equipo\\notas.docx': '\\\\servidor\\equipo\\notas.docx',
    'Está en /home/dev/proyectos/x': '/home/dev/proyectos/x',
    'Está en /Users/ana/Documents/hu.md': '/Users/ana/Documents/hu.md',
    'Desde WSL: /mnt/c/repos/pagos': '/mnt/c/repos/pagos',
    'Como root: /root/.bashrc': '/root/.bashrc',
    'Abrir file:///C:/repos/a.html': 'file:///C:/repos/a.html',
    'Ver ~/notas/hu.md': '~/notas/hu.md',
    'En %USERPROFILE%\\Desktop': '%USERPROFILE%',
    'En $env:USERPROFILE\\x': '$env:USERPROFILE',
    'En $HOME/x': '$HOME/',
    '[enlace](/home/dev/a.md)': '/home/dev/a.md',
  };
  for (const [texto, fragmento] of Object.entries(casos)) {
    const r = revisarPublicable(texto);
    assert.equal(r.ok, false, texto);
    assert.deepEqual(r.problemas, [{ regla: 'ruta-local', fragmento, linea: 1 }], texto);
  }
});

test('ruta-local: rutas de Git Bash, MSYS y Cygwin (/c/Users/..., /d/repos/..., /cygdrive/c/...)', () => {
  const casos = {
    'Ejecutado en /c/Users/dev/source/repos/pagos': '/c/Users/dev/source/repos/pagos',
    'Resultado: ver /c/src/pagos-api/TestResults/coverage.cobertura.xml': '/c/src/pagos-api/TestResults/coverage.cobertura.xml',
    'Clonado en /d/repos/pagos-api.': '/d/repos/pagos-api',
    'Desde Cygwin: /cygdrive/c/Users/dev/x.txt': '/cygdrive/c/Users/dev/x.txt',
    'Mira /c/Users': '/c/Users',
    'Carpeta actual: /e/proyectos/hu': '/e/proyectos/hu',
  };
  for (const [texto, fragmento] of Object.entries(casos)) {
    const r = revisarPublicable(texto);
    assert.deepEqual(r.problemas, [{ regla: 'ruta-local', fragmento, linea: 1 }], texto);
  }
  // Lo que publica markdownAHtml de ado.mjs tampoco la lleva: el texto se rechaza antes.
  assert.equal(revisarPublicable('Ejecutado en /c/Users/dev/source/repos/pagos').ok, false);
  // No son rutas de la máquina: una sola letra dentro de una ruta relativa o de una URL.
  for (const texto of ['src/a/b/c.cs', './c/d/e', 'https://example.com/c/Users/x', 'y/o', 'Pagos/c/x', 'la opción a/b/c']) {
    assert.equal(revisarPublicable(texto, { frasesProhibidas: [] }).ok, true, texto);
  }
});

test('ruta-local: temporales de la máquina y variables con llaves (/tmp/, /var/folders/, /private/var/, ${HOME})', () => {
  const casos = {
    'Salida en /tmp/hu-1234/salida.json': '/tmp/hu-1234/salida.json',
    'Caché en /var/folders/xy/abc123/T/hu': '/var/folders/xy/abc123/T/hu',
    'Ver /private/var/folders/xy/T/x.log': '/private/var/folders/xy/T/x.log',
    'Y /private/tmp/hu/a.txt': '/private/tmp/hu/a.txt',
    'En /var/tmp/hu/a.txt': '/var/tmp/hu/a.txt',
    'Clonado en ${HOME}/repos/pagos': '${HOME}',
    'Perfil en ${USERPROFILE}': '${USERPROFILE}',
    'Temporal en $TMPDIR/hu': '$TMPDIR/',
  };
  for (const [texto, fragmento] of Object.entries(casos)) {
    const r = revisarPublicable(texto);
    assert.deepEqual(r.problemas, [{ regla: 'ruta-local', fragmento, linea: 1 }], texto);
  }
  // ${{ ... }} de GitHub Actions y una ruta /tmp sin nada detrás no son rutas de la máquina.
  for (const texto of ['runs-on: ${{ matrix.os }}', 'el directorio /tmp', 'GET /api/tmp/1']) {
    assert.equal(revisarPublicable(texto).ok, true, texto);
  }
});

test('ruta-local: un endpoint /Users/... o /home/... no es una ruta de la máquina', () => {
  for (const texto of [
    'Endpoints: GET /Users/search y GET /Users/me/roles',
    'Ruta nueva: /home/resumen',
    'La ruta /Users/me/roles cambia',
    '| GET | /Users/me/roles/admin |',
    'POST `/home/dev/acciones/1`',
    'GET /api/Users/15 y /Users/{id}',
  ]) {
    assert.deepEqual(revisarPublicable(texto).problemas, [], texto);
  }
  // Sí lo es con una carpeta típica de la máquina, un archivo o dos segmentos tras el usuario.
  const casos = {
    'Ver /Users/ana/Library/Logs': '/Users/ana/Library/Logs',
    'Ver /home/dev/.ssh': '/home/dev/.ssh',
    'Ver /home/dev/a.md': '/home/dev/a.md',
    'Ver /Users/ana/Desktop': '/Users/ana/Desktop',
    'Ver /home/dev/proyectos/x': '/home/dev/proyectos/x',
  };
  for (const [texto, fragmento] of Object.entries(casos)) {
    assert.deepEqual(revisarPublicable(texto).problemas, [{ regla: 'ruta-local', fragmento, linea: 1 }], texto);
  }
});

test('carpeta-de-trabajo: docs/local, _ai/ y .ai/, también mencionadas sueltas', () => {
  assert.deepEqual(fragmentos('Detalle en docs/local/sprint-26_4_3/HU-1234.'), ['docs/local/sprint-26_4_3/HU-1234']);
  assert.deepEqual(fragmentos('Detalle en docs\\local\\x'), ['docs\\local\\x']);
  assert.deepEqual(fragmentos('Ver _ai/estado.json'), ['_ai/estado.json']);
  assert.deepEqual(fragmentos('Locks en .ai/locks/hu-1234.sha256'), ['.ai/locks/hu-1234.sha256']);
  assert.deepEqual(fragmentos('Todo está en la carpeta .ai y en _ai.'), ['.ai', '_ai']);
  assert.deepEqual(reglas('Ver docs/local'), ['carpeta-de-trabajo']);
  // No son carpetas de trabajo: nombres que solo las contienen.
  for (const texto of ['openai.ai.com', 'mi_ai_helper', 'docs/locales/es.json', 'docs/local-dev.md', 'archivo.ai.json', 'repo/.air/x']) {
    assert.equal(revisarPublicable(texto, { frasesProhibidas: [] }).ok, true, texto);
  }
});

test('documento-de-trabajo: 00-preanalisis.md, 01-analisis.md, 02-todo.md y 03-cierre.md, con o sin extensión', () => {
  assert.deepEqual(fragmentos('Ver 00-preanalisis.md, 01-analisis.md, 02-todo.md y 03-cierre.md.'), ['00-preanalisis.md', '01-analisis.md', '02-todo.md', '03-cierre.md']);
  assert.deepEqual(fragmentos('Según el 01-análisis y el 00-pre-analisis'), ['01-análisis', '00-pre-analisis']);
  assert.deepEqual(reglas('Datos en gate-report.json'), ['documento-de-trabajo']);
  assert.deepEqual(reglas('Ver 01-ANALISIS.MD'), ['documento-de-trabajo']);
  for (const texto of ['v01-analisis', '04-cierre.md', '01-analisis-de-riesgo.md', 'x02-todo.md']) assert.equal(revisarPublicable(texto).ok, true, texto);
});

test('marcador-sin-llenar: {{...}} de una plantilla; ${{ }} de GitHub Actions no', () => {
  assert.deepEqual(revisarPublicable('Responsable: {{responsable}} y {{ fecha fin }}').problemas, [
    { regla: 'marcador-sin-llenar', fragmento: '{{responsable}}', linea: 1 },
    { regla: 'marcador-sin-llenar', fragmento: '{{ fecha fin }}', linea: 1 },
  ]);
  assert.equal(revisarPublicable('if: ${{ github.event_name == \'push\' }}').ok, true);
  assert.equal(revisarPublicable('{{}}').ok, false);
});

test('contexto-ia: sin distinguir mayúsculas ni tildes, como palabras completas y con su plural', () => {
  assert.deepEqual(fragmentos('COMO MODELO DE LENGUAJE no puedo.'), ['COMO MODELO DE LENGUAJE']);
  assert.deepEqual(fragmentos('Segun mi contexto, va así.'), ['Segun mi contexto']);
  assert.deepEqual(fragmentos('según   mi\ncontexto'), ['según   mi\ncontexto'.replace(/\s+/g, ' ')]);
  assert.deepEqual(fragmentos('Lo revisaron los subagentes y dos LLMs.'), ['subagentes', 'LLMs']);
  assert.deepEqual(fragmentos('Hecho con Claude Code; ver /hu:dev y el hu-verificador.'), ['Claude Code', '/hu:', 'hu-verificador']);
  assert.deepEqual(reglas('Generated by AI.'), ['contexto-ia']);
  // Palabras que solo contienen una frase: pasan.
  for (const texto of ['El copiloto del avión', 'LLMA no es nada', 'subagenteria', 'Copilotos', 'el promptuario']) {
    assert.equal(revisarPublicable(texto).ok, true, texto);
  }
});

test('frasesProhibidas: la lista configurada reemplaza a la de por defecto y no apaga las otras reglas', () => {
  const opciones = { frasesProhibidas: ['frase vetada', 'Área Secreta'] };
  assert.deepEqual(revisarPublicable('Una FRASE VETADA y el area secreta.', opciones).problemas, [
    { regla: 'contexto-ia', fragmento: 'FRASE VETADA', linea: 1 },
    { regla: 'contexto-ia', fragmento: 'area secreta', linea: 1 },
  ]);
  assert.equal(revisarPublicable('Lo escribió Copilot.', opciones).ok, true, 'Copilot ya no está en la lista');
  assert.equal(revisarPublicable('Lo escribió Copilot.').ok, false, 'sin lista vale la de por defecto');
  const vacia = { frasesProhibidas: [] };
  assert.equal(revisarPublicable('como modelo de lenguaje', vacia).ok, true);
  assert.deepEqual(reglas('C:\\x y {{y}} y 02-todo.md', vacia), ['ruta-local', 'marcador-sin-llenar', 'documento-de-trabajo']);
  assert.equal(revisarPublicable('texto', { frasesProhibidas: ['', '   ', 42, null] }).ok, true, 'las entradas que no son frases se ignoran');
});

test('secreto: tokens de GitHub y ADO, Bearer, JWT, claves y asignaciones; el valor nunca sale en el fragmento', () => {
  const casos = [
    `token ${TOKEN_GH}`, `token ${TOKEN_GH_FINO}`, `PAT ${PAT_ADO}`, `PAT ${PAT_ADO_NUEVO}`, `Authorization: ${BEARER}`,
    `jwt ${JWT}`, CLAVE_PRIVADA, `aws ${CLAVE_AWS}`, 'HU_ADO_PAT=valorSecreto123', 'GITHUB_TOKEN: "otroValor456"',
    'password=supersecreto123', 'contraseña: "abcdefgh12"', 'client_secret=abcDEF123456',
  ];
  for (const texto of casos) {
    const r = revisarPublicable(texto);
    assert.deepEqual(r.problemas.map((p) => p.regla), ['secreto'], texto);
    const [{ fragmento }] = r.problemas;
    assert.match(fragmento, /\[REDACTADO\]$/, texto);
    for (const valor of [TOKEN_GH, TOKEN_GH_FINO, PAT_ADO, PAT_ADO_NUEVO, JWT, CLAVE_AWS, 'valorSecreto123', 'otroValor456', 'supersecreto123', 'abcdefgh12', 'abcDEF123456']) {
      assert.ok(!fragmento.includes(valor), `${texto}: ${fragmento}`);
    }
  }
  assert.equal(revisarPublicable(`${TOKEN_GH} C:\\x`).problemas[0].regla, 'secreto', 'un token se informa como secreto aunque haya otros problemas');
  // Lo que no es un secreto: placeholders y palabras sueltas.
  for (const texto of ['password=<tu-clave>', 'api_key: {API_KEY}', 'secret=*****', 'Basic authentication', 'el password es obligatorio', 'Bearer <token>']) {
    assert.equal(revisarPublicable(texto).ok, true, texto);
  }
});

test('secreto: credenciales de Azure (AccountKey, SharedAccessKey, sig de una SAS), tokens y la contraseña de una cadena de conexión', () => {
  // Los valores se arman en tiempo de ejecución: ningún archivo del repo trae algo con forma de clave.
  const clave = unir('q1w2e3r4', 'T5y6U7i8'.repeat(10), '==');
  const sas = unir('AbCdEf01', '23456789', '%2B%2FxYz', '%3D');
  const casos = [
    [`DefaultEndpointsProtocol=https;AccountName=stpagosqa;AccountKey=${clave};EndpointSuffix=core.windows.net`, clave],
    [`Endpoint=sb://bus-qa.servicebus.windows.net/;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=${clave}`, clave],
    [`https://stqa.blob.core.windows.net/c/x.pdf?sv=2022-11-02&se=2026-12-31&sp=r&sig=${sas}`, sas],
    ['Server=sqlqa;Database=Pagos;User Id=app;Password=Qa2026!;', 'Qa2026'],
    ['Server=sqlqa;Pwd=Qa2026;Encrypt=true', 'Qa2026'],
    [`{"access_token": "${unir('tok', 'en0123456789abc')}"}`, unir('tok', 'en0123456789abc')],
    [`token=${unir('abc', 'DEF123456789')}`, unir('abc', 'DEF123456789')],
    [`"accessToken": "${unir('abc', 'DEF123456789')}"`, unir('abc', 'DEF123456789')],
    [`refresh_token=${unir('abc', 'DEF123456789')}`, unir('abc', 'DEF123456789')],
  ];
  for (const [texto, valor] of casos) {
    const r = revisarPublicable(texto);
    assert.deepEqual(r.problemas.map((p) => p.regla), ['secreto'], texto);
    assert.match(r.problemas[0].fragmento, /\[REDACTADO\]$/, texto);
    assert.ok(!r.problemas[0].fragmento.includes(valor), `${texto}: ${r.problemas[0].fragmento}`);
  }
  // Placeholders, nombres de clave sin valor y palabras sueltas: pasan.
  for (const texto of [
    'AccountKey=<clave-de-la-cuenta>', 'Password=<clave>;', 'Server=sqlqa;Password=***;', 'SharedAccessKeyName=RootManageSharedAccessKey;',
    'El token se renueva cada hora.', 'tokenType: Bearer', 'la firma (sig) de la SAS', 'pwd muestra la carpeta actual',
    'UPDATE Usuarios SET Pwd = @pwd;', 'SET pwd = :pwd;', 'Server=x;Pwd=$pwd;',
  ]) {
    assert.equal(revisarPublicable(texto).ok, true, texto);
  }
});

test('línea y orden: cuenta desde 1, con CRLF; un fragmento no se informa dos veces', () => {
  const r = revisarPublicable('línea 1\r\nlínea 2 {{y}} y C:\\x\r\n\r\nlínea 4 Copilot');
  assert.deepEqual(r.problemas, [
    { regla: 'marcador-sin-llenar', fragmento: '{{y}}', linea: 2 },
    { regla: 'ruta-local', fragmento: 'C:\\x', linea: 2 },
    { regla: 'contexto-ia', fragmento: 'Copilot', linea: 4 },
  ]);
  // La carpeta .ai y el documento dentro de una ruta local: un solo problema por fragmento.
  assert.deepEqual(revisarPublicable('C:\\repo\\.ai\\01-analisis.md').problemas, [{ regla: 'ruta-local', fragmento: 'C:\\repo\\.ai\\01-analisis.md', linea: 1 }]);
  assert.deepEqual(revisarPublicable('docs/local/HU-1/01-analisis.md').problemas, [{ regla: 'carpeta-de-trabajo', fragmento: 'docs/local/HU-1/01-analisis.md', linea: 1 }]);
});

test('el fragmento se recorta a 80 caracteres', () => {
  const ruta = `C:\\${'carpeta\\'.repeat(20)}a.txt`;
  const [p] = revisarPublicable(ruta).problemas;
  assert.equal(p.fragmento, `${ruta.slice(0, 80)}…`);
});

test('el fixture no publicable de ado.mjs cae en cada regla', () => {
  const r = revisarPublicable(readFileSync(join(FIX, 'no-publicable.md'), 'utf8'));
  assert.deepEqual(r.problemas, [
    { regla: 'ruta-local', fragmento: 'C:\\Users\\dev\\proyectos\\pagos-api\\docs\\notas.txt', linea: 3 },
    { regla: 'documento-de-trabajo', fragmento: '01-analisis.md', linea: 4 },
    { regla: 'carpeta-de-trabajo', fragmento: 'docs/local/sprint-26_4_3/HU-1234', linea: 4 },
    { regla: 'marcador-sin-llenar', fragmento: '{{responsable}}', linea: 5 },
    { regla: 'contexto-ia', fragmento: 'Como modelo de lenguaje', linea: 6 },
  ]);
  assert.equal(revisarPublicable(readFileSync(join(FIX, 'comentario.md'), 'utf8')).ok, true);
  assert.equal(revisarPublicable(readFileSync(join(FIX, 'task.md'), 'utf8')).ok, true);
});

// ───────────────────────────── utilidades exportadas ─────────────────────────────

test('quitarComentariosHtml: quita las notas <!-- --> y deja sus saltos de línea (la usan ado.mjs y pr.mjs)', () => {
  assert.equal(quitarComentariosHtml('a<!-- oculto -->b'), 'ab');
  assert.equal(quitarComentariosHtml('uno\n<!-- nota\nde dos líneas -->\ndos'), 'uno\n\n\ndos');
  assert.equal(quitarComentariosHtml('﻿a\r\n<!-- x -->\r\nb'), 'a\n\nb');
  assert.equal(quitarComentariosHtml('<!-- sin cerrar'), '<!-- sin cerrar');
  assert.equal(quitarComentariosHtml(null), '');
  // Lo que queda es lo que se revisa: la nota de la plantilla ya no rechaza el texto.
  const md = '## Resumen\n\n<!-- No cites 02-todo.md ni la carpeta .ai -->\nAlta de clientes.\n';
  assert.equal(revisarPublicable(md).ok, false);
  assert.equal(revisarPublicable(quitarComentariosHtml(md)).ok, true);
});

test('describirProblemas: regla en palabras, línea, campo y "y N más"', () => {
  assert.equal(describirProblemas([{ regla: 'ruta-local', fragmento: 'C:\\x', linea: 3 }]), 'ruta local en la línea 3 (C:\\x)');
  assert.equal(describirProblemas([{ campo: 'titulo', regla: 'contexto-ia', fragmento: 'Copilot', linea: 1 }]), 'contexto de la IA en la línea 1 de titulo (Copilot)');
  const muchos = Array.from({ length: 7 }, (_v, k) => ({ regla: 'marcador-sin-llenar', fragmento: `{{m${k}}}`, linea: k + 1 }));
  const texto = describirProblemas(muchos);
  assert.match(texto, /^marcador sin llenar en la línea 1 \(\{\{m0\}\}\); /);
  assert.match(texto, / y 2 más$/);
  assert.equal(describirProblemas([{ regla: 'otra', fragmento: 'x', linea: 2 }]), 'otra en la línea 2 (x)');
});

test('leerFrasesProhibidas: la del plugin, HU_EQUIPO_CONFIG o --config; errores de configuración', () => {
  const previa = process.env.HU_EQUIPO_CONFIG;
  try {
    delete process.env.HU_EQUIPO_CONFIG;
    assert.deepEqual(leerFrasesProhibidas(), JSON.parse(readFileSync(CONFIG_PLUGIN, 'utf8')).publicacion.frasesProhibidas);
    assert.deepEqual(leerFrasesProhibidas(), [...FRASES_POR_DEFECTO]);

    const propia = archivo('equipo.json', JSON.stringify({ publicacion: { frasesProhibidas: ['uno', '', 'dos', 3] } }));
    assert.deepEqual(leerFrasesProhibidas({ config: propia }), ['uno', 'dos']);
    process.env.HU_EQUIPO_CONFIG = propia;
    assert.deepEqual(leerFrasesProhibidas(), ['uno', 'dos']);

    const sinLista = archivo('equipo.json', '\uFEFF{"ado": {}}');
    assert.deepEqual(leerFrasesProhibidas({ config: sinLista }), [...FRASES_POR_DEFECTO]);

    const roto = archivo('roto.json', '{ no es JSON');
    assert.throws(() => leerFrasesProhibidas({ config: roto }), (e) => e.causa === 'configuracion' && /JSON válido/.test(e.message));
    assert.throws(() => leerFrasesProhibidas({ config: join(carpeta(), 'no-existe.json') }), (e) => e.causa === 'configuracion' && /No existe/.test(e.message));
  } finally {
    if (previa === undefined) delete process.env.HU_EQUIPO_CONFIG; else process.env.HU_EQUIPO_CONFIG = previa;
  }
});

test('FRASES_POR_DEFECTO está congelada', () => {
  assert.ok(Object.isFrozen(FRASES_POR_DEFECTO));
  assert.ok(FRASES_POR_DEFECTO.includes('como modelo de lenguaje'));
});

// ───────────────────────────── CLI ─────────────────────────────

test('CLI: archivo publicable exit 0 y no publicable exit 3, con JSON en stdout', () => {
  const ok = cli([join(FIX, 'comentario.md')]);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.deepEqual(ok.json, { ok: true, problemas: [] });

  const malo = cli([join(FIX, 'no-publicable.md')]);
  assert.equal(malo.code, 3, malo.stdout);
  assert.equal(malo.json.ok, false);
  assert.deepEqual(malo.json.problemas.map((p) => p.regla), ['ruta-local', 'documento-de-trabajo', 'carpeta-de-trabajo', 'marcador-sin-llenar', 'contexto-ia']);
  assert.equal(malo.stderr, '');
});

test('CLI: lee stdin sin argumento o con "-", y quita el BOM', () => {
  const sinArg = cli([], { entrada: '\uFEFFTexto limpio para el PR.' });
  assert.equal(sinArg.code, 0, sinArg.stdout);
  assert.equal(sinArg.json.ok, true);
  const guion = cli(['-'], { entrada: 'hola {{x}}\n' });
  assert.equal(guion.code, 3, guion.stdout);
  assert.deepEqual(guion.json.problemas, [{ regla: 'marcador-sin-llenar', fragmento: '{{x}}', linea: 1 }]);
});

test('CLI: el token nunca sale por stdout', () => {
  const r = cli([], { entrada: `Usa ${TOKEN_GH} y ${PAT_ADO}` });
  assert.equal(r.code, 3, r.stdout);
  assert.deepEqual(r.json.problemas.map((p) => p.regla), ['secreto', 'secreto']);
  assert.ok(!r.stdout.includes(TOKEN_GH) && !r.stdout.includes(PAT_ADO), r.stdout);
});

test('CLI: --config y HU_EQUIPO_CONFIG eligen las frases prohibidas', () => {
  const config = archivo('equipo.json', JSON.stringify({ publicacion: { frasesProhibidas: ['frase vetada'] } }));
  const texto = archivo('texto.md', 'Una frase vetada. Copilot no está en la lista.');
  const conFlag = cli([texto, '--config', config]);
  assert.equal(conFlag.code, 3, conFlag.stdout);
  assert.deepEqual(conFlag.json.problemas, [{ regla: 'contexto-ia', fragmento: 'frase vetada', linea: 1 }]);
  const conVariable = cli([texto], { env: { HU_EQUIPO_CONFIG: config } });
  assert.deepEqual(conVariable.json, conFlag.json);
  const porDefecto = cli([texto]);
  assert.deepEqual(porDefecto.json.problemas.map((p) => p.fragmento), ['Copilot']);
});

test('CLI: uso incorrecto o archivo inexistente exit 1; configuración inexistente o inválida exit 2', () => {
  for (const args of [['--x'], ['a.md', 'b.md'], ['--config'], [join(carpeta(), 'no-existe.md')]]) {
    const r = cli(args);
    assert.equal(r.code, 1, `${args.join(' ')}: ${r.stdout}`);
    assert.equal(r.json.causa, 'uso');
  }
  const roto = archivo('roto.json', '{ no');
  for (const config of [join(carpeta(), 'no-existe.json'), roto]) {
    const r = cli([join(FIX, 'comentario.md'), '--config', config]);
    assert.equal(r.code, 2, r.stdout);
    assert.equal(r.json.causa, 'configuracion');
  }
});

test('importar el módulo no ejecuta la CLI', () => {
  const codigo = `const m = await import(${JSON.stringify(pathToFileURL(PUBLICABLE).href)}); console.log(typeof m.revisarPublicable, typeof m.main);`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', codigo], { input: '', encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'function function');
});
