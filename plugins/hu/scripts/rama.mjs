#!/usr/bin/env node
// Ramas de la HU para el kit HU (/hu:activar): nombre y creación, sin LLM y sin dependencias (Node >= 20).
//
//   node <plugin>/scripts/rama.mjs nombre <id> --titulo "<título>" [--tipo feature|dummy] [--config <archivo>]
//        → {rama, base, tipo, recortada}. rama = prefijo + id + "_" + el título sin tildes ni símbolos, en
//          palabras Capitalizadas unidas por "_" (solo se pone en mayúscula la primera letra: las siglas
//          quedan como están), cortado a ramas.largoMaximo en una palabra entera. base = la rama de la que
//          sale: ramas.feature.base (develop) o ramas.dummy.base (main). No toca git.
//   node <plugin>/scripts/rama.mjs crear <id> --titulo "<título>" [--tipo feature|dummy] [--base <ref>]
//        [--sin-fetch] [--root <dir>] [--config <archivo>]
//        → {rama, base, creada, desde, commit, fetch, avisos}. Si hay remoto origin (y no va --sin-fetch),
//          primero trae la base con fetch. Crea la rama, sin upstream, desde origin/<base> o, si no existe,
//          desde <base>, y se cambia a ella. Se niega si el árbol de trabajo está sucio o si la rama ya existe
//          (local o en origin). No empuja: el primer push lo hace el dev cuando el gate está en verde.
//
// Configuración: config/equipo.json del plugin (o HU_EQUIPO_CONFIG o --config): ramas.feature,
// ramas.dummy y ramas.largoMaximo. Si falta el archivo por defecto o una clave, se usan los valores del kit
// (feature/ desde develop, dummy/ desde main, 60 caracteres).
//
// Salida: JSON en stdout. Exit 0 ok · 1 uso o algo que no existe (la base) · 2 configuración, entorno o
// estado del repo (árbol sucio, rama que ya existe, sin red): lo resuelve el dev. Los errores son
// {"error": "...", "causa": "uso|no-existe|configuracion|entorno|arbol-sucio|rama-existe|red|interno"}.
//
// Este módulo también exporta la lectura de config/equipo.json con los valores por defecto que usan
// estado.mjs, estimar.mjs y contexto.mjs.

import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const CONFIG_POR_DEFECTO = resolve(SCRIPT_DIR, '../config/equipo.json');
const TIMEOUT_GIT_MS = 20_000;
const TIMEOUT_RED_MS = 90_000;
const MAX_ARCHIVOS = 10;
const MAX_TEXTO = 300;

// Valores que usan los scripts del flujo cuando config/equipo.json no trae la clave.
export const EQUIPO_POR_DEFECTO = Object.freeze({
  ramas: { feature: { prefijo: 'feature/', base: 'develop' }, dummy: { prefijo: 'dummy/', base: 'main' }, largoMaximo: 60 },
  pr: { base: 'develop' },
  gate: { coberturaMinima: 90 },
  estimacion: { diasPorStoryPoint: 1 },
  horario: {
    dias: {
      lunes: { inicio: '09:00', fin: '18:30' },
      martes: { inicio: '09:00', fin: '18:30' },
      miercoles: { inicio: '09:00', fin: '18:30' },
      jueves: { inicio: '09:00', fin: '18:30' },
      viernes: { inicio: '09:00', fin: '14:00' },
      sabado: null,
      domingo: null,
    },
    almuerzo: null,
  },
});

export const TIPOS_RAMA = ['feature', 'dummy'];
const SALIDA_POR_CAUSA = { uso: 1, 'no-existe': 1, configuracion: 2, entorno: 2, 'arbol-sucio': 2, 'rama-existe': 2, red: 2, interno: 2 };

// Error con causa: decide el código de salida y lo que la skill le explica al dev.
export class ErrorFlujo extends Error {
  constructor(causa, mensaje, extra = {}) {
    super(mensaje);
    this.causa = causa;
    this.extra = extra;
  }
}

export const salidaDe = (causa) => SALIDA_POR_CAUSA[causa] ?? 2;
const recortar = (s) => { const t = String(s ?? '').trim(); return t.length > MAX_TEXTO ? `${t.slice(0, MAX_TEXTO)}…` : t; };

// ───────────────────────────── configuración del equipo ─────────────────────────────

const esObjeto = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clonar = (v) => JSON.parse(JSON.stringify(v));

// Mezcla la configuración sobre los valores por defecto: los objetos se mezclan clave por clave y cualquier
// otro valor del archivo (incluido null) gana. Las claves que empiezan con "$" son comentarios.
function sobre(defecto, valor) {
  if (valor === undefined) return clonar(defecto);
  if (!esObjeto(defecto) || !esObjeto(valor)) return clonar(valor);
  const out = clonar(defecto);
  for (const [k, v] of Object.entries(valor)) if (!k.startsWith('$')) out[k] = k in defecto ? sobre(defecto[k], v) : clonar(v);
  return out;
}

// Lee config/equipo.json (o HU_EQUIPO_CONFIG, o --config) y completa lo que falte con EQUIPO_POR_DEFECTO.
// Si no existe el archivo por defecto, devuelve los valores del kit (origen "por-defecto"). Un archivo pedido
// a propósito que no existe, o cualquier archivo que no es JSON, es un error de configuración.
export function leerConfigEquipo(flags = {}) {
  const variable = (process.env.HU_EQUIPO_CONFIG ?? '').trim();
  const pedida = typeof flags.config === 'string' ? resolve(flags.config) : variable ? resolve(variable) : null;
  const ruta = pedida ?? CONFIG_POR_DEFECTO;
  let texto;
  try { texto = readFileSync(ruta, 'utf8'); } catch {
    if (pedida) throw new ErrorFlujo('configuracion', `No existe la configuración del equipo ${ruta} (${typeof flags.config === 'string' ? '--config' : 'HU_EQUIPO_CONFIG'}).`, { config: ruta });
    return { ruta: null, origen: 'por-defecto', ...clonar(EQUIPO_POR_DEFECTO) };
  }
  if (texto.charCodeAt(0) === 0xfeff) texto = texto.slice(1);
  let json;
  try { json = JSON.parse(texto); } catch (e) {
    throw new ErrorFlujo('configuracion', `La configuración del equipo (${ruta}) no es JSON válido: ${e.message}`, { config: ruta });
  }
  if (!esObjeto(json)) throw new ErrorFlujo('configuracion', `La configuración del equipo (${ruta}) debe ser un objeto JSON.`, { config: ruta });
  const out = { ruta, origen: 'archivo' };
  for (const [k, v] of Object.entries(EQUIPO_POR_DEFECTO)) out[k] = sobre(v, json[k]);
  return out;
}

// La misma lectura, pero sin fallar: ante un error devuelve los valores del kit y el motivo en `aviso`.
export function configEquipoOPorDefecto(flags = {}) {
  try { return leerConfigEquipo(flags); } catch (e) {
    return { ruta: e.extra?.config ?? null, origen: 'por-defecto', ...clonar(EQUIPO_POR_DEFECTO), aviso: `${e.message} Uso los valores por defecto del kit.` };
  }
}

// ───────────────────────────── convención de ramas ─────────────────────────────

const PREFIJO_VALIDO = /^(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9][A-Za-z0-9._/-]*\/$/;
const REF_VALIDA = /^(?!-)(?!.*\.\.)(?!.*@\{)[^\s~^:?*[\\\u0000-\u001F\u007F]{1,255}$/;

// Prefijo y base de un tipo de rama, validados.
export function convencion(config, tipo = 'feature') {
  if (!TIPOS_RAMA.includes(tipo)) throw new ErrorFlujo('uso', `--tipo debe ser ${TIPOS_RAMA.join(' o ')} (llegó ${JSON.stringify(tipo)}).`);
  const r = config?.ramas?.[tipo] ?? {};
  const prefijo = r.prefijo ?? EQUIPO_POR_DEFECTO.ramas[tipo].prefijo;
  const base = r.base ?? EQUIPO_POR_DEFECTO.ramas[tipo].base;
  if (typeof prefijo !== 'string' || !PREFIJO_VALIDO.test(prefijo)) {
    throw new ErrorFlujo('configuracion', `ramas.${tipo}.prefijo no es válido (${JSON.stringify(prefijo)}): debe ser como "${EQUIPO_POR_DEFECTO.ramas[tipo].prefijo}", terminado en "/".`);
  }
  if (typeof base !== 'string' || !REF_VALIDA.test(base)) throw new ErrorFlujo('configuracion', `ramas.${tipo}.base no es una rama válida (${JSON.stringify(base)}).`);
  return { prefijo, base };
}

function largoMaximo(config) {
  const n = config?.ramas?.largoMaximo ?? EQUIPO_POR_DEFECTO.ramas.largoMaximo;
  if (!Number.isInteger(n) || n < 20 || n > 250) throw new ErrorFlujo('configuracion', `ramas.largoMaximo debe ser un entero entre 20 y 250 (llegó ${JSON.stringify(n)}).`);
  return n;
}

const SUSTITUTOS = { ß: 'ss', æ: 'ae', Æ: 'Ae', ø: 'o', Ø: 'O', œ: 'oe', Œ: 'Oe', ł: 'l', Ł: 'L', đ: 'd', Đ: 'D', þ: 'th', Þ: 'Th', ð: 'd', Ð: 'D' };

// Palabras del título sin tildes ni símbolos, con la primera letra en mayúscula.
export function palabrasDe(titulo) {
  return String(titulo ?? '')
    .normalize('NFD').replace(/\p{M}+/gu, '')
    .replace(/[ßæÆøØœŒłŁđĐþÞðÐ]/g, (c) => SUSTITUTOS[c])
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((p) => p[0].toUpperCase() + p.slice(1));
}

const ID_VALIDO = /^[1-9]\d{0,9}$/;

export function validarId(id) {
  const t = String(id ?? '').trim();
  if (!ID_VALIDO.test(t)) throw new ErrorFlujo('uso', `El id de la HU debe ser un número (llegó ${JSON.stringify(id ?? null)}).`);
  return t;
}

// Nombre de la rama de una HU. Pura: no toca git.
export function nombreRama(id, titulo, { tipo = 'feature', config = EQUIPO_POR_DEFECTO } = {}) {
  const hu = validarId(id);
  const { prefijo, base } = convencion(config, tipo);
  const maximo = largoMaximo(config);
  const palabras = palabrasDe(titulo);
  if (!palabras.length) throw new ErrorFlujo('uso', 'El título de la HU no tiene letras ni números para armar el nombre de la rama: pasa --titulo "<título>".');
  const inicio = `${prefijo}${hu}_`;
  const espacio = maximo - inicio.length;
  if (espacio < 1) throw new ErrorFlujo('configuracion', `ramas.largoMaximo (${maximo}) no alcanza para ${inicio} y el título.`);
  let nombre = '';
  for (const p of palabras) {
    const siguiente = nombre ? `${nombre}_${p}` : p;
    if (siguiente.length > espacio) {
      if (!nombre) nombre = p.slice(0, espacio);
      break;
    }
    nombre = siguiente;
  }
  return { rama: `${inicio}${nombre}`, base, tipo, recortada: nombre !== palabras.join('_') };
}

const escaparRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Id y tipo de la HU de una rama que sigue la convención (prefijo<id>_…), o null.
export function huDeRama(rama, config = EQUIPO_POR_DEFECTO) {
  if (typeof rama !== 'string' || !rama) return null;
  for (const tipo of TIPOS_RAMA) {
    const prefijos = new Set([EQUIPO_POR_DEFECTO.ramas[tipo].prefijo]);
    const p = config?.ramas?.[tipo]?.prefijo;
    if (typeof p === 'string' && PREFIJO_VALIDO.test(p)) prefijos.add(p);
    for (const prefijo of prefijos) {
      const m = rama.match(new RegExp(`^${escaparRe(prefijo)}(\\d+)_`, 'i'));
      if (m) return { id: m[1], tipo };
    }
  }
  return null;
}

// ───────────────────────────── git ─────────────────────────────

function git(dir, args, timeout = TIMEOUT_GIT_MS) {
  const r = spawnSync('git', ['-C', dir, '-c', 'core.quotepath=false', ...args], {
    encoding: 'utf8', windowsHide: true, timeout,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', LANG: 'C' },
  });
  const err = r.error
    ? (r.error.code === 'ETIMEDOUT' ? `git ${args[0]} tardó más de ${Math.round(timeout / 1000)} s` : r.error.message)
    : recortar(String(r.stderr ?? ''));
  return { ok: !r.error && r.status === 0, out: String(r.stdout ?? '').trimEnd(), err };
}

// Archivos del kit que no son del producto: no ensucian el árbol (la huella del gate tampoco los cuenta).
const EXCLUIDOS = ['**/.ai/repo-profile.json', '**/.ai/repo-profile.proposed.json', '**/gate-report.json', '**/_ai/**']
  .map((g) => `:(exclude,glob)${g}`);

export function crearRama(id, titulo, { tipo = 'feature', base = null, sinFetch = false, root = process.cwd(), config = EQUIPO_POR_DEFECTO } = {}) {
  const { rama, base: basePorTipo } = nombreRama(id, titulo, { tipo, config });
  const baseRef = base ?? basePorTipo;
  if (typeof baseRef !== 'string' || !REF_VALIDA.test(baseRef)) throw new ErrorFlujo('uso', `--base no es una referencia válida: ${JSON.stringify(baseRef)}.`);

  const top = git(resolve(root), ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.out) {
    throw new ErrorFlujo('entorno', /not a git repository/i.test(top.err) ? `La carpeta ${resolve(root)} no está en un repositorio git.` : `git falló: ${top.err || 'sin respuesta'}.`);
  }
  const repo = top.out;

  const st = git(repo, ['status', '--porcelain=v1', '--untracked-files=normal', '--', '.', ...EXCLUIDOS]);
  if (!st.ok) throw new ErrorFlujo('entorno', `git status falló: ${st.err}`);
  const sucios = st.out.split('\n').filter((l) => l.trim()).map((l) => l.trim());
  if (sucios.length) {
    const lista = `${sucios.slice(0, MAX_ARCHIVOS).join(', ')}${sucios.length > MAX_ARCHIVOS ? ` y ${sucios.length - MAX_ARCHIVOS} más` : ''}`;
    throw new ErrorFlujo('arbol-sucio', `El árbol de trabajo tiene cambios sin commitear (${lista}). Commitéalos, guárdalos con git stash o descártalos antes de crear la rama ${rama}: la rama nueva tiene que salir limpia de ${baseRef}.`, { rama, archivos: sucios.slice(0, MAX_ARCHIVOS) });
  }

  if (git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${rama}`]).ok) {
    throw new ErrorFlujo('rama-existe', `La rama ${rama} ya existe en este repo: cámbiate a ella con git switch ${rama}.`, { rama });
  }

  const remotos = git(repo, ['remote']);
  const hayOrigin = remotos.ok && remotos.out.split('\n').map((s) => s.trim()).includes('origin');
  const avisos = [];
  let fetch = hayOrigin ? 'omitido' : 'sin-remoto';
  const enOrigin = baseRef.startsWith('origin/') ? baseRef.slice('origin/'.length) : baseRef;
  if (hayOrigin && !sinFetch) {
    const f = git(repo, ['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${enOrigin}:refs/remotes/origin/${enOrigin}`], TIMEOUT_RED_MS);
    if (f.ok) fetch = 'ok';
    else if (/couldn't find remote ref|invalid refspec/i.test(f.err)) {
      fetch = 'sin-rama-remota';
      avisos.push(`origin no tiene la rama ${enOrigin}: la rama sale de la referencia local.`);
    } else {
      throw new ErrorFlujo('red', `No pude traer ${enOrigin} de origin (${f.err || 'sin detalle'}). Revisa la red o la VPN, o repite con --sin-fetch para crear la rama desde las referencias locales.`, { rama });
    }
    const remota = git(repo, ['ls-remote', '--heads', 'origin', `refs/heads/${rama}`], TIMEOUT_RED_MS);
    if (remota.ok && remota.out.trim()) {
      throw new ErrorFlujo('rama-existe', `La rama ${rama} ya existe en origin: tráela con git switch ${rama} en lugar de crearla de nuevo.`, { rama });
    }
  }
  if (hayOrigin && git(repo, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${rama}`]).ok) {
    throw new ErrorFlujo('rama-existe', `La rama ${rama} ya existe en origin (origin/${rama}): tráela con git switch ${rama} en lugar de crearla de nuevo.`, { rama });
  }

  const candidatas = baseRef.startsWith('origin/') ? [baseRef] : [...(hayOrigin ? [`origin/${baseRef}`] : []), baseRef];
  let desde = null;
  let commit = null;
  for (const c of candidatas) {
    const r = git(repo, ['rev-parse', '--verify', '--quiet', `${c}^{commit}`]);
    if (r.ok && r.out) { desde = c; commit = r.out.trim(); break; }
  }
  if (!desde) throw new ErrorFlujo('no-existe', `No existe la base ${candidatas.join(' ni ')} en este repo. Revisa ramas.${tipo}.base en config/equipo.json o pasa --base <rama>.`, { rama });
  if (hayOrigin && desde === baseRef && !baseRef.startsWith('origin/')) avisos.push(`La rama sale de ${baseRef} local: origin/${baseRef} no existe.`);

  const sw = git(repo, ['switch', '--no-track', '-c', rama, desde]);
  if (!sw.ok) throw new ErrorFlujo('entorno', `git switch -c ${rama} falló: ${sw.err}`, { rama });
  return { rama, base: baseRef, creada: true, desde, commit, fetch, avisos };
}

// ───────────────────────────── main ─────────────────────────────

const FLAGS_CON_VALOR = new Set(['titulo', 'tipo', 'base', 'root', 'config']);
const FLAGS_BOOLEANAS = new Set(['sin-fetch']);
const USO = 'Uso: rama.mjs nombre <id> --titulo "<título>" [--tipo feature|dummy] | rama.mjs crear <id> --titulo "<título>" [--tipo feature|dummy] [--base <ref>] [--sin-fetch] [--root <dir>]';

function parsear(argv) {
  const posicionales = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { posicionales.push(a); continue; }
    const clave = a.slice(2);
    if (FLAGS_BOOLEANAS.has(clave)) { flags[clave] = true; continue; }
    if (!FLAGS_CON_VALOR.has(clave)) throw new ErrorFlujo('uso', `Argumento desconocido: ${a}. ${USO}`);
    const valor = argv[i + 1];
    if (valor === undefined || valor.startsWith('--')) throw new ErrorFlujo('uso', `Falta el valor de ${a}. ${USO}`);
    flags[clave] = valor;
    i++;
  }
  return { posicionales, flags };
}

function emitir(obj, codigo = 0) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exitCode = codigo;
  return obj;
}

export function main(argv) {
  try {
    const [comando, ...resto] = argv;
    const { posicionales, flags } = parsear(resto);
    if (!['nombre', 'crear'].includes(comando)) throw new ErrorFlujo('uso', USO);
    if (posicionales.length !== 1) throw new ErrorFlujo('uso', USO);
    if (typeof flags.titulo !== 'string') throw new ErrorFlujo('uso', `Falta --titulo "<título de la HU>". ${USO}`);
    const config = leerConfigEquipo(flags);
    const tipo = flags.tipo ?? 'feature';
    if (comando === 'nombre') {
      if (flags.base || flags['sin-fetch'] || flags.root) throw new ErrorFlujo('uso', `--base, --sin-fetch y --root son de "crear". ${USO}`);
      return emitir(nombreRama(posicionales[0], flags.titulo, { tipo, config }));
    }
    return emitir(crearRama(posicionales[0], flags.titulo, {
      tipo, config, base: flags.base ?? null, sinFetch: Boolean(flags['sin-fetch']), root: flags.root ?? process.cwd(),
    }));
  } catch (e) {
    if (e instanceof ErrorFlujo) return emitir({ error: e.message, causa: e.causa, ...e.extra }, salidaDe(e.causa));
    return emitir({ error: `Error inesperado de rama.mjs: ${e?.message ?? e}`, causa: 'interno' }, 2);
  }
}

function esPrincipal() {
  try {
    const a = realpathSync(process.argv[1] ?? '');
    const b = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (esPrincipal()) main(process.argv.slice(2));
