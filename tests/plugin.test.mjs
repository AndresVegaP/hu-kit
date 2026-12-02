// Integridad del plugin: manifiestos, frontmatter de skills y agentes, rutas y subcomandos que citan las
// skills, hooks.json y ausencia de datos privados: rutas de usuario de Windows, correos reales y, si está
// definida HU_KIT_PALABRAS_PRIVADAS (palabras separadas por comas), esas palabras. Solo lee archivos del repo
// (y uno temporal propio): no corre los scripts ni sale a la red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const RAIZ = resolve(HERE, '..');
const PLUGINS = join(RAIZ, 'plugins');
const MARKETPLACE = join(RAIZ, '.github/plugin/marketplace.json');
const HU = join(PLUGINS, 'hu');
const SCRIPTS = join(HU, 'scripts');

// Scripts con subcomandos que citan las skills. gate, contexto, estimar y entorno solo reciben opciones.
const CON_SUBCOMANDOS = ['ado', 'pr', 'rama', 'estado', 'locks', 'bruno', 'repo'];
// estado.mjs sin subcomando calcula el estado; "marcar" es su único subcomando.
const SIN_SUBCOMANDO_VALIDO = new Set(['estado']);
// Eventos de hooks de los Agent Plugins de GitHub Copilot (CLI y VS Code), en camelCase.
const EVENTOS_HOOKS = new Set(['sessionStart', 'sessionEnd', 'userPromptSubmitted', 'preToolUse', 'postToolUse', 'agentStop', 'subagentStop', 'errorOccurred']);

// Datos privados. El repo es público: este archivo no nombra a nadie. Las palabras que no pueden aparecer
// (la organización, el nombre del autor, carpetas propias) vienen de la variable de entorno
// HU_KIT_PALABRAS_PRIVADAS, separadas por comas; sin ella, ese escaneo se salta. config/equipo.json no se
// escanea: es el archivo que cada equipo completa con su organización de ADO en su fork.
const EXCLUIDOS_DE_PRIVADOS = new Set(['plugins/hu/config/equipo.json']);
const RUTA_DE_USUARIO = /C:\\{1,2}Users\\{1,2}/gi;
// Usuarios de ejemplo que no son de nadie: los fixtures del filtro de publicación y de no-env necesitan una
// ruta de la carpeta de usuarios de Windows para probar que se detecta. Cualquier otro usuario es personal.
const USUARIOS_DE_EJEMPLO = new Set(['dev', 'usuario', 'user', 'test', '...', '…', '<usuario>', '<user>']);
const CORREO = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
// Dominios reservados para ejemplos (RFC 2606 y sus equivalentes en español): cualquier otro es un correo real.
const DOMINIO_DE_EJEMPLO = /(?:^|\.)(?:example|ejemplo)\.(?:com|org|net)$|(?:^|\.)(?:example|test|invalid|localhost)$/;

const palabrasPrivadas = (valor) => String(valor ?? '').split(',').map((p) => p.trim()).filter(Boolean);
const regexPrivada = (palabras) => new RegExp(palabras.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');

// ───────────────────────────── utilidades ─────────────────────────────

const rel = (p) => relative(RAIZ, p).split('\\').join('/');
const leer = (p) => readFileSync(p, 'utf8').replace(/^\uFEFF/, '');

function leerJson(p) {
  try {
    return JSON.parse(leer(p));
  } catch (e) {
    assert.fail(`${rel(p)} no es JSON válido: ${e.message}`);
  }
}

const esDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

function archivosBajo(dir, filtro = () => true) {
  const salida = [];
  if (!esDir(dir)) return salida;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) salida.push(...archivosBajo(p, filtro));
    else if (filtro(p)) salida.push(p);
  }
  return salida.sort();
}

const directoriosPlugin = () => readdirSync(PLUGINS, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(PLUGINS, e.name)).sort();
const skillsDe = (plugin) => (esDir(join(plugin, 'skills')) ? readdirSync(join(plugin, 'skills'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(plugin, 'skills', e.name)).sort() : []);
const todasLasSkills = () => directoriosPlugin().flatMap(skillsDe);
const agentesDe = (plugin) => archivosBajo(join(plugin, 'com.github.copilot/agents'), (p) => p.endsWith('.agent.md'));
const todosLosAgentes = () => directoriosPlugin().flatMap(agentesDe);

// Markdown que puede citar scripts: skills, agentes, reglas, plantillas, README y docs.
const markdownDelKit = () => [
  ...archivosBajo(PLUGINS, (p) => p.endsWith('.md')),
  ...archivosBajo(join(RAIZ, 'docs'), (p) => p.endsWith('.md')),
  join(RAIZ, 'README.md'),
].filter(existsSync);

// ─────────────────────── frontmatter (YAML mínimo) ───────────────────────
// Lo justo para el frontmatter de skills y agentes: "clave: valor" con escalares planos o entre comillas,
// listas en línea [a, 'b'], booleanos, números, comentarios y bloques | o > o listas "- x" indentados.
// Rechaza lo que un parser YAML real rechazaría en un escalar plano (": " o " #" en el medio, indicadores
// al principio) y las claves repetidas.

function sinComentarioFinal(v) {
  // Quita " # comentario" después de un valor entre comillas o de una lista en línea.
  if (/^["'[]/.test(v)) {
    const m = v.match(/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|\[[^\]]*\])(\s+#.*)?$/);
    if (m) return m[1];
  }
  return v;
}

function escalar(crudo) {
  const v = sinComentarioFinal(crudo.trim());
  if (v === '' || v === '~' || v === 'null') return { valor: null };
  if (v === 'true' || v === 'false') return { valor: v === 'true' };
  if (/^-?\d+(\.\d+)?$/.test(v)) return { valor: Number(v) };
  if (v.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(v)) return { error: `comillas dobles sin cerrar o con texto después: ${v.slice(0, 60)}` };
    try { return { valor: JSON.parse(v) }; } catch (e) { return { error: `cadena entre comillas dobles inválida (${e.message})` }; }
  }
  if (v.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(v)) return { error: `comillas simples sin cerrar o con texto después: ${v.slice(0, 60)}` };
    return { valor: v.slice(1, -1).replace(/''/g, "'") };
  }
  if (v.startsWith('[')) {
    if (!v.endsWith(']')) return { error: `lista en línea sin cerrar: ${v.slice(0, 60)}` };
    const interior = v.slice(1, -1).trim();
    if (!interior) return { valor: [] };
    const items = interior.match(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,]+/g).map((s) => s.trim()).filter((s) => s && s !== ',');
    const valores = [];
    for (const it of items) {
      const r = escalar(it);
      if (r.error) return { error: `elemento de lista inválido: ${r.error}` };
      valores.push(r.valor);
    }
    return { valor: valores };
  }
  if (/^[{}\]>|*&!%@`,]/.test(v) || /^[-?:](\s|$)/.test(v)) return { error: `un escalar plano no puede empezar con "${v[0]}": ${v.slice(0, 60)}` };
  if (/:(\s|$)/.test(v)) return { error: `un escalar plano no puede contener ": " (usa comillas): …${v.slice(Math.max(0, v.search(/:(\s|$)/) - 30), v.search(/:(\s|$)/) + 10)}…` };
  if (/\s#/.test(v)) return { error: `" #" empieza un comentario y corta el valor (usa comillas): ${v.slice(0, 60)}` };
  return { valor: v };
}

function frontmatter(texto) {
  const lineas = texto.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lineas[0] !== '---') return { datos: null, errores: ['no empieza con una línea "---"'] };
  const fin = lineas.indexOf('---', 1);
  if (fin < 0) return { datos: null, errores: ['el frontmatter no se cierra con "---"'] };
  const datos = {};
  const errores = [];
  for (let i = 1; i < fin; i++) {
    const l = lineas[i];
    if (!l.trim() || /^\s*#/.test(l)) continue;
    if (/^\s/.test(l)) { errores.push(`línea ${i + 1}: indentación inesperada (${l.trim().slice(0, 60)})`); continue; }
    const m = l.match(/^([A-Za-z][\w-]*):(?:[ \t]+(.*))?$/);
    if (!m) { errores.push(`línea ${i + 1}: no es "clave: valor" (${l.slice(0, 60)})`); continue; }
    const [, clave, crudo = ''] = m;
    if (Object.hasOwn(datos, clave)) errores.push(`línea ${i + 1}: la clave "${clave}" está repetida`);
    // Valor en las líneas siguientes: bloque | o >, o lista "- x".
    const hijas = [];
    while (i + 1 < fin && (/^\s+\S/.test(lineas[i + 1]) || !lineas[i + 1].trim())) hijas.push(lineas[++i]);
    while (hijas.length && !hijas.at(-1).trim()) hijas.pop();
    const bloque = crudo.trim().match(/^([|>])[-+]?\s*(#.*)?$/);
    if (bloque) {
      if (!hijas.length) { errores.push(`${clave}: bloque ${bloque[1]} vacío`); continue; }
      const textos = hijas.map((h) => h.trim());
      datos[clave] = bloque[1] === '|' ? textos.join('\n') : textos.join(' ').replace(/\s+/g, ' ');
      continue;
    }
    if (hijas.length) {
      if (crudo.trim() && !/^\s*#/.test(crudo)) { errores.push(`${clave}: tiene valor en la línea y además líneas indentadas`); continue; }
      const items = [];
      for (const h of hijas) {
        if (!h.trim() || /^\s*#/.test(h)) continue;
        const it = h.match(/^\s+-\s+(.*)$/);
        if (!it) { errores.push(`${clave}: línea indentada que no es un elemento "- x" (${h.trim().slice(0, 60)})`); continue; }
        const r = escalar(it[1]);
        if (r.error) errores.push(`${clave}: ${r.error}`); else items.push(r.valor);
      }
      datos[clave] = items;
      continue;
    }
    const r = escalar(crudo);
    if (r.error) errores.push(`línea ${i + 1} (${clave}): ${r.error}`);
    else datos[clave] = r.valor;
  }
  return { datos, errores };
}

// ─────────────────────── subcomandos de los scripts ───────────────────────

// Cuerpo de main(): desde "function main(" hasta la primera llave de cierre en la columna 0.
function cuerpoDeMain(fuente) {
  const i = fuente.search(/function main\s*\(/);
  if (i < 0) return '';
  const resto = fuente.slice(i);
  const fin = resto.search(/\n\}[ \t]*(\r?\n|$)/);
  return fin < 0 ? resto : resto.slice(0, fin + 2);
}

// Subcomandos que acepta main(): "case 'x':", "comando === 'x'", "posicionales[0] === 'x'" y
// "['x', 'y'].includes(comando)".
function subcomandosDe(fuente) {
  const cuerpo = cuerpoDeMain(fuente);
  const subs = new Set();
  for (const m of cuerpo.matchAll(/case\s+'([a-z][\w-]*)'\s*:/g)) subs.add(m[1]);
  for (const m of cuerpo.matchAll(/(?:comando|cmd|command|posicionales\[0\]|positional\[0\])\s*[!=]==?\s*'([a-z][\w-]*)'/g)) subs.add(m[1]);
  for (const m of cuerpo.matchAll(/\[([^\]]*)\]\.includes\((?:comando|cmd|command)\)/g)) {
    for (const s of m[1].matchAll(/'([a-z][\w-]*)'/g)) subs.add(s[1]);
  }
  return [...subs].sort();
}

// Fuente del script más la de sus módulos locales (un nivel), para buscar las opciones que lee.
function fuenteConImports(script) {
  const ruta = join(SCRIPTS, `${script}.mjs`);
  const fuente = leer(ruta);
  const partes = [fuente];
  for (const m of fuente.matchAll(/from\s+'(\.{1,2}\/[^']+\.mjs)'/g)) {
    const dep = resolve(dirname(ruta), m[1]);
    if (existsSync(dep)) partes.push(leer(dep));
  }
  return partes.join('\n');
}

const escaparRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// La opción --x aparece en el código como '--x', 'x' o flags.x.
function leeOpcion(fuente, opcion) {
  if (fuente.includes(`--${opcion}`)) return true;
  if (new RegExp(`['"\`]${escaparRegex(opcion)}['"\`]`).test(fuente)) return true;
  return /^[a-z]+$/.test(opcion) && new RegExp(`\\.${opcion}\\b`).test(fuente);
}

// Segmentos de código de un markdown: cada línea de un bloque ``` y cada `código en línea`. En texto
// normal solo cuenta una invocación con "node".
function segmentos(texto) {
  const salida = [];
  let enBloque = false;
  texto.split(/\r?\n/).forEach((linea, k) => {
    if (/^\s*(```|~~~)/.test(linea)) { enBloque = !enBloque; return; }
    if (enBloque) { salida.push({ linea: k + 1, codigo: linea, soloNode: true }); return; }
    for (const m of linea.matchAll(/`([^`]+)`/g)) salida.push({ linea: k + 1, codigo: m[1], soloNode: false });
    if (!linea.includes('`')) salida.push({ linea: k + 1, codigo: linea, soloNode: true });
  });
  return salida;
}

// Invocaciones de los scripts con subcomandos: {archivo, linea, script, subcomando|null, opciones[]}.
function invocaciones() {
  const re = new RegExp(String.raw`(?<![\w.-])(${CON_SUBCOMANDOS.join('|')})\.mjs["']?`, 'g');
  const vistas = new Set();
  const salida = [];
  for (const archivo of markdownDelKit()) {
    for (const { linea, codigo, soloNode } of segmentos(leer(archivo))) {
      for (const m of codigo.matchAll(re)) {
        const antes = codigo.slice(0, m.index);
        if (soloNode && !/\bnode\s+\S*$/.test(antes)) continue;
        // Lo que sigue al script hasta una tubería, una redirección o el fin de la orden.
        const resto = codigo.slice(m.index + m[0].length).split(/\s(?:\||>|&&|;)|;\s/)[0];
        const primero = resto.trim().split(/\s+/)[0] ?? '';
        const token = primero.replace(/^[[(]+/, '').replace(/[.,;:)\]`"']+$/, '');
        const subcomando = /^[a-z][a-z0-9-]*$/.test(token) ? token : null;
        const opciones = [...resto.matchAll(/(?<![\w-])--([a-z][a-z0-9-]*)/g)].map((x) => x[1]);
        const clave = `${archivo}:${linea}:${m.index}:${m[1]}:${codigo.length}`;
        if (vistas.has(clave)) continue;
        vistas.add(clave);
        salida.push({ archivo: rel(archivo), linea, script: m[1], primero: token, subcomando, opciones });
      }
    }
  }
  return salida;
}

// ───────────────────────────── manifiestos ─────────────────────────────

test('marketplace.json y cada plugin.json son JSON válidos, con el mismo nombre y la misma versión', () => {
  const mk = leerJson(MARKETPLACE);
  assert.equal(typeof mk.name, 'string', 'marketplace.json sin name');
  assert.ok(Array.isArray(mk.plugins) && mk.plugins.length, 'marketplace.json sin plugins');

  const enMarketplace = new Map();
  for (const p of mk.plugins) {
    assert.equal(typeof p.name, 'string', `entrada sin name en marketplace.json: ${JSON.stringify(p)}`);
    assert.ok(!enMarketplace.has(p.name), `plugin repetido en marketplace.json: ${p.name}`);
    enMarketplace.set(p.name, p);
    assert.equal(typeof p.source, 'string', `${p.name}: falta source en marketplace.json`);
    const dir = resolve(RAIZ, p.source);
    assert.ok(esDir(dir), `${p.name}: source ${p.source} no es una carpeta`);
    const manifiesto = join(dir, 'plugin.json');
    assert.ok(existsSync(manifiesto), `${p.name}: falta ${rel(manifiesto)}`);
    const pj = leerJson(manifiesto);
    assert.equal(pj.name, p.name, `${rel(manifiesto)} se llama "${pj.name}" y marketplace.json lo lista como "${p.name}"`);
    assert.equal(pj.name, basename(dir), `${rel(manifiesto)} se llama "${pj.name}" pero su carpeta es ${basename(dir)}`);
    assert.match(String(pj.version ?? ''), /^\d+\.\d+\.\d+(-[\w.]+)?$/, `${rel(manifiesto)}: version no es semver (${pj.version})`);
    assert.equal(p.version, pj.version, `${p.name}: versión ${p.version} en marketplace.json y ${pj.version} en plugin.json`);
  }

  // Cada carpeta de plugins/ está publicada en el marketplace.
  for (const dir of directoriosPlugin()) {
    const pj = leerJson(join(dir, 'plugin.json'));
    assert.ok(enMarketplace.has(pj.name), `${rel(dir)} no está en marketplace.json`);
  }
  assert.ok(enMarketplace.has('hu'), 'marketplace.json no lista el plugin hu');
  assert.equal(enMarketplace.get('hu').version, leerJson(join(HU, 'plugin.json')).version, 'la versión del plugin hu no coincide');
});

// ───────────────────────────── skills ─────────────────────────────

test('cada SKILL.md tiene frontmatter válido con name igual a su carpeta y description', () => {
  const skills = todasLasSkills();
  assert.ok(skills.length > 0, 'no hay skills');
  const fallas = [];
  for (const dir of skills) {
    const archivo = join(dir, 'SKILL.md');
    if (!existsSync(archivo)) { fallas.push(`${rel(dir)}: falta SKILL.md`); continue; }
    const { datos, errores } = frontmatter(leer(archivo));
    for (const e of errores) fallas.push(`${rel(archivo)}: ${e}`);
    if (!datos) continue;
    if (datos.name !== basename(dir)) fallas.push(`${rel(archivo)}: name "${datos.name}" y la carpeta es ${basename(dir)}`);
    if (typeof datos.name === 'string' && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(datos.name)) fallas.push(`${rel(archivo)}: name "${datos.name}" no es minúsculas con guiones`);
    if (typeof datos.name === 'string' && datos.name.length > 64) fallas.push(`${rel(archivo)}: name de más de 64 caracteres`);
    if (typeof datos.description !== 'string' || !datos.description.trim()) fallas.push(`${rel(archivo)}: falta description`);
    else if (datos.description.length > 1024) fallas.push(`${rel(archivo)}: description de ${datos.description.length} caracteres (máximo 1024)`);
    if ('argument-hint' in datos && (typeof datos['argument-hint'] !== 'string' || !datos['argument-hint'].trim())) fallas.push(`${rel(archivo)}: argument-hint vacío o no es texto`);
  }
  assert.deepEqual(fallas, []);
});

test('cada ruta <skill>/... que cita una SKILL.md existe', () => {
  const fallas = [];
  let vistas = 0;
  for (const dir of todasLasSkills()) {
    const archivo = join(dir, 'SKILL.md');
    if (!existsSync(archivo)) continue;
    leer(archivo).split(/\r?\n/).forEach((l, k) => {
      for (const m of l.matchAll(/<skill>(\/[^\s"'`)|*\]]*)/g)) {
        // Hasta el primer marcador <...> (por ejemplo <skill>/../../templates/hu/<x>) y sin puntuación final.
        let ruta = m[1].split('<')[0].replace(/[.,;:]+$/, '');
        if (!ruta || ruta === '/') continue;
        vistas++;
        if (!existsSync(join(dir, ruta))) fallas.push(`${rel(archivo)}:${k + 1}: no existe <skill>${ruta} (${rel(join(dir, ruta))})`);
      }
    });
  }
  assert.ok(vistas > 0, 'ninguna SKILL.md cita <skill>/...: cambió el formato de las rutas');
  assert.deepEqual(fallas, []);
});

test('las plantillas que nombran skills y agentes (templates/..., comentario-*.md, task-*.md) existen', () => {
  const fallas = [];
  const archivos = [...todasLasSkills().map((d) => join(d, 'SKILL.md')).filter(existsSync), ...todosLosAgentes()];
  const ado = join(HU, 'templates/ado');
  for (const archivo of archivos) {
    leer(archivo).split(/\r?\n/).forEach((l, k) => {
      for (const m of l.matchAll(/(?<![\w/.<-])templates\/([\w./-]*)/g)) {
        const ruta = join(HU, 'templates', m[1].replace(/[.,;:]+$/, ''));
        if (!existsSync(ruta)) fallas.push(`${rel(archivo)}:${k + 1}: no existe ${rel(ruta)}`);
      }
      for (const m of l.matchAll(/(?<![\w/.<>-])((?:comentario|task)-[a-z-]+\.md)/g)) {
        if (!existsSync(join(ado, m[1]))) fallas.push(`${rel(archivo)}:${k + 1}: ${m[1]} no está en ${rel(ado)}`);
      }
    });
  }
  assert.deepEqual(fallas, []);
});

test('el extractor encuentra los subcomandos de cada script', () => {
  const esperados = {
    ado: ['actualizar', 'backlog', 'check', 'comentar', 'hu', 'task-crear', 'testcase-crear'],
    pr: ['crear', 'estado', 'hilos', 'responder'],
    rama: ['crear', 'nombre'],
    estado: ['marcar'],
    locks: ['congelar', 'verificar'],
    bruno: ['correr', 'testcase'],
    repo: ['detect', 'emit-rules', 'hu-dir', 'routes', 'zone-of'],
  };
  for (const script of CON_SUBCOMANDOS) {
    const subs = subcomandosDe(leer(join(SCRIPTS, `${script}.mjs`)));
    for (const s of esperados[script]) assert.ok(subs.includes(s), `${script}.mjs: el extractor no ve "${s}" (ve ${subs.join(', ') || 'nada'})`);
  }
});

test('cada subcomando de un script que citan las skills, los agentes y la documentación existe en el script', () => {
  const subcomandos = Object.fromEntries(CON_SUBCOMANDOS.map((s) => [s, subcomandosDe(leer(join(SCRIPTS, `${s}.mjs`)))]));
  const usos = invocaciones();
  const conSub = usos.filter((u) => u.subcomando);
  assert.ok(conSub.length > 20, `muy pocas invocaciones con subcomando (${conSub.length}): cambió el formato de las skills`);
  const fallas = [];
  for (const u of usos) {
    if (u.subcomando) {
      if (!subcomandos[u.script].includes(u.subcomando)) {
        fallas.push(`${u.archivo}:${u.linea}: ${u.script}.mjs ${u.subcomando} no existe (subcomandos: ${subcomandos[u.script].join(', ')})`);
      }
    } else if (u.primero.startsWith('-') && !SIN_SUBCOMANDO_VALIDO.has(u.script)) {
      fallas.push(`${u.archivo}:${u.linea}: ${u.script}.mjs ${u.primero} sin subcomando (subcomandos: ${subcomandos[u.script].join(', ')})`);
    }
  }
  assert.deepEqual(fallas, []);
});

test('cada opción --x que citan las skills para esos scripts la lee el script', () => {
  const fuentes = Object.fromEntries(CON_SUBCOMANDOS.map((s) => [s, fuenteConImports(s)]));
  const fallas = [];
  for (const u of invocaciones()) {
    for (const o of u.opciones) {
      if (!leeOpcion(fuentes[u.script], o)) fallas.push(`${u.archivo}:${u.linea}: ${u.script}.mjs no lee --${o}`);
    }
  }
  assert.deepEqual(fallas, []);
});

test('estado.mjs marcar se cita solo con fases válidas', async () => {
  const { FASES } = await import('../plugins/hu/scripts/estado.mjs');
  assert.ok(Array.isArray(FASES) && FASES.length, 'estado.mjs no exporta FASES');
  const fallas = [];
  for (const u of invocaciones().filter((x) => x.script === 'estado' && x.subcomando === 'marcar')) {
    const archivo = join(RAIZ, u.archivo);
    const linea = leer(archivo).split(/\r?\n/)[u.linea - 1];
    const m = linea.match(/estado\.mjs["']?\s+marcar\s+([^\s`"']+)/);
    if (!m || m[1].startsWith('<') || m[1].startsWith('-')) continue;
    if (!FASES.includes(m[1])) fallas.push(`${u.archivo}:${u.linea}: marcar ${m[1]} (fases: ${FASES.join(', ')})`);
  }
  assert.deepEqual(fallas, []);
});

test('los git que listan rutas en las skills, los agentes y la documentación (--name-only, --name-status) no escapan las tildes (core.quotepath=false)', () => {
  const fallas = [];
  let vistos = 0;
  for (const archivo of markdownDelKit()) {
    for (const { linea, codigo } of segmentos(leer(archivo))) {
      if (!/\bgit\b/.test(codigo) || !/--name-(?:only|status)\b/.test(codigo)) continue;
      vistos++;
      // Sin core.quotepath=false, "Pólizas/Creación.bru" sale como "P\303\263lizas/Creaci\303\263n.bru" y los
      // scripts no encuentran el archivo.
      if (!/\bgit\s+-c\s+core\.quotepath=false\b/.test(codigo)) fallas.push(`${rel(archivo)}:${linea}: ${codigo.trim()}`);
    }
  }
  assert.ok(vistos > 0, 'ninguna skill lista rutas con git: cambió el formato');
  assert.deepEqual(fallas, []);
});

// Una skill que comenta un work item y después le cambia el estado: si el cambio de estado falla (por ejemplo,
// un estado que no existe para ese tipo de work item), el comentario ya salió. Para no duplicarlo al repetir,
// la skill busca el comentario publicado (`ado.mjs comentarios <x>`), simula el cambio de estado
// (`ado.mjs actualizar <x> --estado … --dry-run`) antes de publicar el comentario y comprueba con
// `ado.mjs check` que el estado de destino exista (la simulación no lo garantiza). Devuelve las fallas.
function comentaYCambiaEstado(texto) {
  const comentar = new Map(); // objetivo → línea del primer comentar real (sin --dry-run), o Infinity
  const actualizar = new Set();
  const consultados = new Set();
  const simulados = new Map(); // objetivo → línea del primer actualizar --estado --dry-run
  let verificaEstados = false;
  for (const { linea, codigo } of segmentos(texto)) {
    if (/ado\.mjs["']?\s+check\b/.test(codigo)) verificaEstados = true;
    for (const m of codigo.matchAll(/ado\.mjs["']?\s+(comentarios|comentar|actualizar)\s+(<[^>\s]+>|\d+)([^|;&`]*)/g)) {
      const [, sub, objetivo, resto] = m;
      const simulado = /--dry-run\b/.test(resto);
      if (sub === 'comentarios') consultados.add(objetivo);
      else if (sub === 'comentar') comentar.set(objetivo, Math.min(comentar.get(objetivo) ?? Infinity, simulado ? Infinity : linea));
      else if (/--estado\b/.test(resto)) {
        actualizar.add(objetivo);
        if (simulado && !simulados.has(objetivo)) simulados.set(objetivo, linea);
      }
    }
  }
  const fallas = [];
  for (const [objetivo, primerComentario] of comentar) {
    if (!actualizar.has(objetivo)) continue;
    if (!consultados.has(objetivo)) fallas.push(`comenta ${objetivo} y le cambia el estado, pero no busca antes el comentario ya publicado (ado.mjs comentarios ${objetivo})`);
    if (!simulados.has(objetivo)) fallas.push(`comenta ${objetivo} y le cambia el estado, pero no simula el cambio de estado (ado.mjs actualizar ${objetivo} --estado … --dry-run)`);
    else if (simulados.get(objetivo) > primerComentario) fallas.push(`publica el comentario de ${objetivo} (línea ${primerComentario}) antes de simular el cambio de estado (línea ${simulados.get(objetivo)})`);
    if (!verificaEstados) fallas.push(`comenta ${objetivo} y le cambia el estado, pero no comprueba con ado.mjs check que el estado de destino exista`);
  }
  return fallas;
}

test('las skills que comentan un work item y después le cambian el estado no duplican el comentario al repetirse', () => {
  const bloque = (...lineas) => ['```', ...lineas.map((l) => `node "<skill>/../../scripts/ado.mjs" ${l}`), '```'].join('\n');
  // El patrón del hallazgo: comentario real y después el cambio de estado, sin buscar, simular ni verificar.
  assert.equal(comentaYCambiaEstado(bloque('comentar <id> --archivo "c.md"', 'actualizar <id> --estado cerrada')).length, 3);
  // Simulación después del comentario real: tampoco.
  const verifica = 'Corre `node "x/ado.mjs" check`.';
  assert.match(comentaYCambiaEstado(`${verifica} Mira \`node "x/ado.mjs" comentarios <id>\`.\n${bloque('comentar <id> --archivo "c.md"', 'actualizar <id> --estado cerrada --dry-run')}`).join(' '), /antes de simular/);
  // Con la búsqueda, la verificación y la simulación antes de publicar, pasa; un comentario sin cambio de estado no cuenta.
  const bien = `Mira \`node "x/ado.mjs" comentarios <id>\`.\n${bloque('comentar <id> --archivo "c.md" --dry-run', 'actualizar <id> --estado cerrada --dry-run')}\n${bloque('comentar <id> --archivo "c.md"', 'actualizar <id> --estado cerrada')}`;
  assert.match(comentaYCambiaEstado(bien).join(' '), /no comprueba con ado\.mjs check/);
  assert.deepEqual(comentaYCambiaEstado(`${verifica}\n${bien}`), []);
  assert.deepEqual(comentaYCambiaEstado(bloque('comentar <id> --archivo "c.md"', 'actualizar <otro> --estado activa')), []);

  const fallas = [];
  let vistas = 0;
  for (const archivo of todasLasSkills().map((d) => join(d, 'SKILL.md')).filter(existsSync)) {
    const texto = leer(archivo);
    if (/ado\.mjs["']?\s+comentar\s/.test(texto) && /ado\.mjs["']?\s+actualizar\s[^\n]*--estado/.test(texto)) vistas++;
    for (const f of comentaYCambiaEstado(texto)) fallas.push(`${rel(archivo)}: ${f}`);
  }
  assert.ok(vistas >= 3, `se esperaban al menos 3 skills que comentan y cambian el estado (plan, qa, cerrar); hay ${vistas}`);
  assert.deepEqual(fallas, []);
});

test('las skills que nombran el componente en ADO lo toman de componente.nombre (el remoto), no de la carpeta del repo', () => {
  const fallas = [];
  let vistas = 0;
  for (const archivo of todasLasSkills().map((d) => join(d, 'SKILL.md')).filter(existsSync)) {
    const texto = leer(archivo);
    if (!/<componente>|`componente`/.test(texto)) continue;
    vistas++;
    // La carpeta local (`repo`, la de git rev-parse --show-toplevel) cambia en otro clon o en un worktree.
    if (!/componente\.nombre/.test(texto)) fallas.push(`${rel(archivo)}: usa el componente y no dice que sale de componente.nombre de estado.mjs`);
  }
  assert.ok(vistas >= 3, `muy pocas skills usan el componente (${vistas}): cambió el formato`);
  assert.deepEqual(fallas, []);
  assert.match(leer(join(SCRIPTS, 'estado.mjs')), /componente \{nombre, origen\}/, 'estado.mjs documenta componente en su cabecera');
});

// ───────────────────────────── agentes ─────────────────────────────

test('cada agente .agent.md tiene frontmatter válido', () => {
  const agentes = todosLosAgentes();
  assert.ok(agentes.length > 0, 'no hay agentes');
  const fallas = [];
  for (const archivo of agentes) {
    const { datos, errores } = frontmatter(leer(archivo));
    for (const e of errores) fallas.push(`${rel(archivo)}: ${e}`);
    if (!datos) continue;
    const nombre = basename(archivo, '.agent.md');
    if (datos.name !== undefined && datos.name !== nombre) fallas.push(`${rel(archivo)}: name "${datos.name}" y el archivo es ${nombre}.agent.md`);
    if (typeof datos.description !== 'string' || !datos.description.trim()) fallas.push(`${rel(archivo)}: falta description`);
    if ('tools' in datos && !(Array.isArray(datos.tools) && datos.tools.every((t) => typeof t === 'string' && t.trim()))) fallas.push(`${rel(archivo)}: tools debe ser una lista de nombres`);
    if ('user-invocable' in datos && typeof datos['user-invocable'] !== 'boolean') fallas.push(`${rel(archivo)}: user-invocable debe ser true o false`);
    if ('model' in datos && !(typeof datos.model === 'string' || (Array.isArray(datos.model) && datos.model.every((x) => typeof x === 'string')))) fallas.push(`${rel(archivo)}: model debe ser un texto o una lista`);
    if (!leer(archivo).split(/^---\s*$/m)[2]?.trim()) fallas.push(`${rel(archivo)}: el agente no tiene instrucciones después del frontmatter`);
  }
  assert.deepEqual(fallas, []);
});

test('los subagentes que nombran las skills y los agentes existen', () => {
  const nombres = new Set(todosLosAgentes().map((a) => basename(a, '.agent.md')));
  for (const n of ['hu-dev', 'hu-explorador', 'hu-analista-bd', 'hu-redactor', 'hu-verificador']) assert.ok(nombres.has(n), `falta el agente ${n}`);
  const fallas = [];
  const archivos = [...todasLasSkills().map((d) => join(d, 'SKILL.md')).filter(existsSync), ...todosLosAgentes()];
  for (const archivo of archivos) {
    leer(archivo).split(/\r?\n/).forEach((l, k) => {
      if (!/agente/i.test(l)) return;
      for (const m of l.matchAll(/(?<![\w-])`?(hu-[a-z][a-z-]*[a-z])`?/g)) {
        const n = m[1];
        if (nombres.has(n) || ['hu-dir', 'hu-json', 'hu-oracle', 'hu-kit'].includes(n)) continue;
        fallas.push(`${rel(archivo)}:${k + 1}: nombra "${n}" y no hay un ${n}.agent.md`);
      }
    });
  }
  assert.deepEqual(fallas, []);
});

// ───────────────────────────── hooks ─────────────────────────────

test('hooks.json solo registra eventos conocidos y apunta a scripts que existen', () => {
  const hooksJson = directoriosPlugin().map((d) => [d, join(d, 'com.github.copilot/hooks/hooks.json')]).filter(([, h]) => existsSync(h));
  assert.ok(hooksJson.some(([d]) => d === HU), 'el plugin hu no tiene com.github.copilot/hooks/hooks.json');
  const fallas = [];
  for (const [plugin, archivo] of hooksJson) {
    const h = leerJson(archivo);
    if (h.version !== 1) fallas.push(`${rel(archivo)}: version ${h.version} (se espera 1)`);
    if (!h.hooks || typeof h.hooks !== 'object' || Array.isArray(h.hooks)) { fallas.push(`${rel(archivo)}: falta el objeto hooks`); continue; }
    for (const [evento, entradas] of Object.entries(h.hooks)) {
      if (!EVENTOS_HOOKS.has(evento)) fallas.push(`${rel(archivo)}: evento desconocido "${evento}" (conocidos: ${[...EVENTOS_HOOKS].join(', ')})`);
      if (!Array.isArray(entradas) || !entradas.length) { fallas.push(`${rel(archivo)}: ${evento} debe ser una lista no vacía`); continue; }
      entradas.forEach((e, k) => {
        const donde = `${rel(archivo)}: ${evento}[${k}]`;
        if (e.type !== 'command') fallas.push(`${donde}: type "${e.type}" (se espera command)`);
        const comandos = ['bash', 'powershell'].filter((c) => typeof e[c] === 'string' && e[c].trim());
        if (!comandos.length) fallas.push(`${donde}: sin bash ni powershell`);
        if ('timeoutSec' in e && !(Number.isFinite(e.timeoutSec) && e.timeoutSec > 0)) fallas.push(`${donde}: timeoutSec inválido (${e.timeoutSec})`);
        for (const c of comandos) {
          const scripts = [...e[c].matchAll(/scripts\/[\w./-]+\.m?js/g)].map((m) => m[0]);
          if (!scripts.length) fallas.push(`${donde}.${c}: no apunta a ningún script del plugin`);
          for (const s of scripts) {
            const ruta = join(plugin, s);
            if (!existsSync(ruta)) { fallas.push(`${donde}.${c}: no existe ${rel(ruta)}`); continue; }
            // El script recibe el nombre del evento y tiene que atenderlo.
            if (!leer(ruta).includes(`'${evento}'`)) fallas.push(`${donde}.${c}: ${rel(ruta)} no atiende el evento ${evento}`);
          }
        }
      });
    }
  }
  assert.deepEqual(fallas, []);
});

// ─────────────────── datos privados y de la máquina ───────────────────

// Coincidencias de una regex en plugins/, docs/, tests/ y README.md de `raiz`, como "archivo:línea (fragmento)".
// ignorar(texto, m) descarta una coincidencia; excluir es un Set de rutas relativas que no se miran.
function coincidencias(regex, { raiz = RAIZ, ignorar = () => false, excluir = new Set() } = {}) {
  const relA = (p) => relative(raiz, p).split('\\').join('/');
  const archivos = [
    ...archivosBajo(join(raiz, 'plugins')),
    ...archivosBajo(join(raiz, 'docs')),
    ...archivosBajo(join(raiz, 'tests')),
    join(raiz, 'README.md'),
  ].filter((p) => existsSync(p) && !excluir.has(relA(p)));
  const global = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  const salida = [];
  for (const archivo of archivos) {
    const buf = readFileSync(archivo);
    if (buf.includes(0)) continue; // binario
    buf.toString('utf8').split(/\r?\n/).forEach((l, k) => {
      for (const m of l.matchAll(global)) {
        if (!ignorar(l, m)) salida.push(`${relA(archivo)}:${k + 1} (${l.slice(m.index, m.index + 40).trim()})`);
      }
    });
    for (const m of relA(archivo).matchAll(global)) salida.push(`${relA(archivo)} (en el nombre: ${m[0]})`);
  }
  return salida;
}

test('el escaneo de palabras privadas lee HU_KIT_PALABRAS_PRIVADAS y no mira config/equipo.json', () => {
  assert.deepEqual(palabrasPrivadas(' Uno, dos  ,,tres '), ['Uno', 'dos', 'tres']);
  assert.deepEqual(palabrasPrivadas(''), []);
  assert.deepEqual(palabrasPrivadas(undefined), []);
  const re = regexPrivada(['org-ficticia', 'a.b']);
  assert.ok(re.test('la ORG-FICTICIA de prueba'), 'sin distinguir mayúsculas');
  assert.ok(!regexPrivada(['a.b']).test('axb'), 'las palabras son literales, no regex');

  const raiz = mkdtempSync(join(tmpdir(), 'plugin-privado-'));
  try {
    for (const [ruta, texto] of Object.entries({
      'plugins/hu/config/equipo.json': '{"ado": {"organization": "org-ficticia"}}',
      'plugins/hu/skills/x/SKILL.md': 'Texto con org-ficticia.',
      'docs/a.md': 'nada',
      'tests/b.mjs': '// org-ficticia',
      'README.md': 'nada',
      'CHANGELOG.md': 'fuera del escaneo: org-ficticia',
    })) {
      mkdirSync(dirname(join(raiz, ruta)), { recursive: true });
      writeFileSync(join(raiz, ruta), texto);
    }
    const halladas = coincidencias(regexPrivada(['org-ficticia']), { raiz, excluir: EXCLUIDOS_DE_PRIVADOS });
    assert.deepEqual(halladas.map((h) => h.split(' ')[0]), ['plugins/hu/skills/x/SKILL.md:1', 'tests/b.mjs:1']);
  } finally { rmSync(raiz, { recursive: true, force: true }); }
});

const PALABRAS = palabrasPrivadas(process.env.HU_KIT_PALABRAS_PRIVADAS);
test('ningún archivo del plugin, README, docs ni tests tiene las palabras de HU_KIT_PALABRAS_PRIVADAS', {
  skip: !PALABRAS.length && 'sin HU_KIT_PALABRAS_PRIVADAS (lista separada por comas): no hay palabras privadas que buscar',
}, () => {
  assert.deepEqual(coincidencias(regexPrivada(PALABRAS), { excluir: EXCLUIDOS_DE_PRIVADOS }), []);
});

// user@host dentro de una URL (https://user@host/...) no es un correo; un dominio reservado, tampoco.
function correoDeEjemplo(linea, m) {
  if (/:\/\/[^\s/]*$/.test(linea.slice(0, m.index))) return true;
  return DOMINIO_DE_EJEMPLO.test(m[0].split('@')[1].toLowerCase());
}

// C:\Users\<usuario> con un usuario de la lista de ejemplos.
function rutaDeEjemplo(linea, m) {
  const usuario = linea.slice(m.index + m[0].length).match(/^[^\\/\s"'`]*/)[0];
  return USUARIOS_DE_EJEMPLO.has(usuario.toLowerCase());
}

test('los escaneos de correos y de rutas de usuario detectan datos reales y dejan pasar los de ejemplo', () => {
  const hallados = (regex, ignorar, linea) => [...linea.matchAll(regex)].filter((m) => !ignorar(linea, m)).map((m) => m[0]);
  // Los correos y las rutas reales se arman aquí para que el escaneo del repo no encuentre este archivo.
  const correo = (usuario, dominio) => [usuario, dominio].join('@');
  const reales = [correo('nombre.apellido', 'empresa-ficticia.com.ar'), correo('otra', 'correo.net')];
  assert.deepEqual(hallados(CORREO, correoDeEjemplo, `Escribir a ${reales[0]} o a ${reales[1]}`), reales);
  assert.deepEqual(hallados(CORREO, correoDeEjemplo, 'ana@ejemplo.com, qa@api.qa.example.com, ci@example.invalid, https://secreto@dev.azure.com/org'), []);
  const ruta = (usuario, sep = '\\') => ['C:', 'Users', usuario, 'repos'].join(sep);
  assert.deepEqual(hallados(RUTA_DE_USUARIO, rutaDeEjemplo, `${ruta('fulano')} y ${ruta('mengana', '\\\\')}`), [['C:', 'Users', ''].join('\\'), ['C:', 'Users', ''].join('\\\\')]);
  assert.deepEqual(hallados(RUTA_DE_USUARIO, rutaDeEjemplo, `${ruta('dev')} y ${ruta('<usuario>')}`), []);
});

test('ningún archivo del plugin, README, docs ni tests tiene correos personales', () => {
  assert.deepEqual(coincidencias(CORREO, { ignorar: correoDeEjemplo }), []);
});

test('ningún archivo del plugin, README, docs ni tests tiene rutas de usuario de Windows', () => {
  assert.deepEqual(coincidencias(RUTA_DE_USUARIO, { ignorar: rutaDeEjemplo }), []);
});
