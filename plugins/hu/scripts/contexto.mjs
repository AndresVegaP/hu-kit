#!/usr/bin/env node
// Contexto determinista de una HU en el repo abierto: la parte del preanálisis y del análisis que no necesita
// un LLM. Sin dependencias (Node >= 26). Solo lectura: no hace fetch, no cambia de rama y no escribe nada.
//
//   node <plugin>/scripts/contexto.mjs <huId> [--hu-json <archivo>] [--base <ref>] [--root <dir>] [--config <archivo>]
//
// --hu-json es un archivo con la salida de `ado.mjs hu <id>`: de su título, descripción, criterios y pasos de
// reproducción salen las rutas mencionadas, y de sus enlacesGit, las ramas que ADO ya conoce. Puede estar en
// UTF-8, con o sin BOM, o en UTF-16 LE o BE con BOM, que es lo que deja `node ado.mjs hu <id> > hu.json` en
// Windows PowerShell 5.1.
//
// Salida: JSON en stdout:
//   hu                   el id
//   base                 {ref, commit, fecha, ultimoFetch}: --base; si no, la base de la HU activada (su
//                        estado.json: fases.activada.base, o ramas.dummy.base en una rama dummy), como
//                        origin/<base> o <base>, con un aviso; si no, origin/develop, develop, origin/main o main
//                        (según ramas.feature.base y ramas.dummy.base de config/equipo.json), o HEAD si no hay
//                        ninguna. Las referencias son las locales: avisa si el último fetch es viejo.
//   commitsHu            [{sha, fecha, autor, asunto, enBase}]: commits con "[<id>]" (formato del equipo) o
//                        "AB#<id>" en el mensaje, en todas las ramas; enBase dice si ya están en la base. Hasta 20.
//   ramasHu              [{nombre, local, remotas, enAdo}]: ramas <prefijo><id>_… locales y remotas, y las de ADO.
//   archivosTocados      [{archivo, proyecto, zona, commits}]: archivos que cambiaron esos commits, con su zona.
//   rutasMencionadas     [{ruta, tipo, metodo, mencion, zona, proyecto, existe}]: endpoints (GET /api/…) y
//                        archivos del repo que menciona la HU, con su zona (repo.mjs zone-of). zona null = por
//                        decidir: lo resuelve un humano.
//   contratos            [{proyecto, spec, existe, enBase}]: los openapiSpecs del perfil.
//   endpointsExistentes  [{metodo, ruta, archivo, linea, zona, mencion}]: endpoints del inventario estático
//                        (repo.mjs routes) que coinciden con una ruta mencionada. Su contrato está congelado.
//   avisos               lo que falta o puede estar desactualizado.
// Sin perfil confirmado, las zonas, los endpoints y los contratos quedan vacíos con un aviso; lo de git sale igual.
// Exit 0 ok · 1 uso (id inválido, --hu-json que no existe o no sirve) · 2 entorno (no es un repo git, --base
// que no existe).

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ErrorFlujo, configEquipoOPorDefecto, huDeRama, salidaDe, validarId } from './rama.mjs';
import { ARCHIVO_ESTADO, baseDeLaHu, carpetaDeLaHu, leerEstadoHu, raizKit } from './estado.mjs';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(SCRIPTS, 'repo.mjs');
const TIMEOUT_GIT_MS = 30_000;
const TIMEOUT_NODE_MS = 120_000;
const MAX_COMMITS = 20;
const MAX_CANDIDATOS = 500;
const MAX_ARCHIVOS = 100;
const MAX_MENCIONES = 30;
const MAX_COINCIDENCIAS = 5;
const MAX_TEXTO = 300;
const DIA_MS = 24 * 60 * 60 * 1000;
const REF_VALIDA = /^(?!-)[^\s\u0000-\u001F]{1,255}$/;

const USO = 'Uso: contexto.mjs <huId> [--hu-json <archivo>] [--base <ref>] [--root <dir>] [--config <archivo>]';

// ───────────────────────────── utilidades ─────────────────────────────

const aPosix = (p) => p.split(path.sep).join('/');
const recortar = (s) => { const t = String(s ?? '').trim(); return t.length > MAX_TEXTO ? `${t.slice(0, MAX_TEXTO)}…` : t; };
const escaparRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const esObjeto = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Texto de un archivo según su BOM: UTF-16 LE (FF FE) o BE (FE FF), que es lo que deja
// `node ado.mjs hu <id> > hu.json` en Windows PowerShell 5.1, o UTF-8 con o sin BOM. Pura.
export function decodificar(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // swap16 pide un largo par: un byte suelto al final es un archivo cortado y no cuenta.
    return Buffer.from(buf.subarray(2, buf.length - (buf.length % 2))).swap16().toString('utf16le');
  }
  return buf.toString('utf8').replace(/^﻿/, '');
}

// JSON de un archivo en UTF-8 (con o sin BOM) o UTF-16 con BOM; null si no se puede leer o no es JSON.
export function leerJson(abs) {
  try { return JSON.parse(decodificar(fs.readFileSync(abs))); } catch { return null; }
}

function git(dir, args) {
  const r = spawnSync('git', ['-C', dir, '-c', 'core.quotepath=false', '--no-optional-locks', ...args], {
    encoding: 'utf8', windowsHide: true, timeout: TIMEOUT_GIT_MS, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
  const err = r.error ? r.error.message : recortar(r.stderr);
  return { ok: !r.error && r.status === 0, out: String(r.stdout ?? '').trimEnd(), err };
}

function nodeJson(script, args, cwd) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: TIMEOUT_NODE_MS, maxBuffer: 64 * 1024 * 1024 });
  try { return JSON.parse(r.stdout); } catch {
    return { error: r.error?.message ?? (recortar(r.stderr) || `${path.basename(script)} no devolvió JSON (exit ${r.status})`) };
  }
}

// "/api/orders/{id:guid}" coincide con "/api/orders/123" o con "api/orders/{id}" (la misma regla que repo.mjs).
export function coincideRuta(plantilla, ruta) {
  const t = plantilla.toLowerCase().split('/').filter(Boolean);
  const r = ruta.toLowerCase().replace(/[?#].*$/, '').split('/').filter(Boolean);
  const param = (s) => /^\{.*\}$/.test(s) || s.startsWith(':');
  for (let i = 0; i < t.length; i++) {
    if (/^\{\*/.test(t[i])) return true;
    if (i >= r.length) return false;
    if (param(t[i]) || param(r[i])) continue;
    if (t[i] !== r[i]) return false;
  }
  return t.length === r.length;
}

// ───────────────────────────── menciones en el texto de la HU ─────────────────────────────

const FIN_RUTA = String.raw`[^\s"'\`<>)\],;]*`;
const METODO_RUTA = new RegExp(String.raw`\b(GET|POST|PUT|DELETE|PATCH)\s+((?:https?://[^\s/"'\`<>]+)?/${FIN_RUTA})`, 'gi');
const URL_RUTA = new RegExp(String.raw`https?://[^\s/"'\`<>]+(/${FIN_RUTA})`, 'gi');
// Sin método, solo las rutas que parecen de una API (/api/… o /v2/…): "y/o" o una fecha no son rutas.
const RUTA_SUELTA = new RegExp(String.raw`(?<![\w/.:\-])(/(?:api|v\d+)(?:/${FIN_RUTA})?)`, 'gi');
const PARECE_API = /^\/(?:api|v\d+)(?:\/|$)/i;
const ARCHIVO = /(?<![\w/.:\\-])((?:[\w.-]+[\\/])*[\w-][\w.-]*\.(?:cs|csproj|sln|ts|tsx|js|mjs|cjs|json|ya?ml|sql|bru|xml|razor|cshtml|config|props))(?!\w|\.\w)/gi;

function limpiarRuta(ruta) {
  let r = ruta.replace(/[?#].*$/, '').replace(/[.:;!]+$/, '');
  if (r.length > 1) r = r.replace(/\/+$/, '');
  return r || '/';
}

// Endpoints y archivos que menciona el texto de la HU. Pura.
export function mencionesDe(texto) {
  const t = String(texto ?? '');
  const rutas = [];
  const vistas = new Set();
  const agregar = (metodo, ruta, mencion) => {
    const r = limpiarRuta(ruta);
    const clave = `${metodo ?? ''} ${r.toLowerCase()}`;
    if (vistas.has(clave) || (!metodo && [...vistas].some((v) => v.endsWith(` ${r.toLowerCase()}`)))) return;
    vistas.add(clave);
    rutas.push({ metodo, ruta: r, mencion: mencion.trim().replace(/[.:;!]+$/, '') });
  };
  for (const m of t.matchAll(METODO_RUTA)) {
    let ruta = m[2];
    try { if (/^https?:/i.test(ruta)) ruta = new URL(ruta).pathname; } catch { continue; }
    agregar(m[1].toUpperCase(), ruta, m[0]);
  }
  for (const m of t.matchAll(URL_RUTA)) if (PARECE_API.test(m[1])) agregar(null, m[1], m[0]);
  for (const m of t.matchAll(RUTA_SUELTA)) agregar(null, m[1], m[1]);
  const archivos = [...new Set([...t.matchAll(ARCHIVO)].map((m) => m[1].replace(/\\/g, '/')))];
  return { rutas: rutas.slice(0, MAX_MENCIONES), archivos: archivos.slice(0, MAX_MENCIONES) };
}

function textoDeLaHu(hu) {
  return ['titulo', 'descripcion', 'criteriosAceptacion', 'pasosReproduccion'].map((k) => (typeof hu?.[k] === 'string' ? hu[k] : '')).join('\n');
}

// ───────────────────────────── partes del contexto ─────────────────────────────

// Base de la HU según su estado.json, si ya está activada: {rama, origen} (fases.activada.base o la base de su
// tipo), o null. Sin perfil confirmado o sin carpeta de la HU, null.
function baseDeLaHuActivada(id, raiz, perfilAbs, config) {
  const c = carpetaDeLaHu(id, raiz, perfilAbs, 'confirmado');
  if (!c.existe || !c.aiDir) return null;
  const { estado } = leerEstadoHu(path.resolve(raiz, c.aiDir, ARCHIVO_ESTADO));
  const activada = estado?.fases?.activada;
  if (!esObjeto(activada)) return null;
  const tipo = huDeRama(activada.rama, config)?.tipo ?? null;
  const b = baseDeLaHu(estado.fases, tipo, { ramas: config.ramas, prBase: config.pr?.base });
  return { rama: b.rama, origen: b.origen === 'activada' ? 'fases.activada.base' : `ramas.${tipo === 'dummy' ? 'dummy' : 'feature'}.base` };
}

function baseDe(top, flags, config, avisos) {
  let ref = null;
  let commit = null;
  const existe = (c) => {
    const r = git(top, ['rev-parse', '--verify', '--quiet', `${c}^{commit}`]);
    return r.ok && r.out ? r.out.trim() : null;
  };
  if (typeof flags.base === 'string') {
    if (!REF_VALIDA.test(flags.base)) throw new ErrorFlujo('uso', `--base no es una referencia válida: ${JSON.stringify(flags.base)}.`);
    const r = git(top, ['rev-parse', '--verify', '--quiet', `${flags.base}^{commit}`]);
    if (!r.ok || !r.out) throw new ErrorFlujo('entorno', `--base ${flags.base} no existe en el repositorio.`);
    ref = flags.base;
    commit = r.out.trim();
  } else {
    // La base de la HU activada va primero, salvo que sea la de las features: ahí todo sigue como antes.
    const deLaHu = flags.deLaHu && flags.deLaHu.rama !== config.ramas?.feature?.base ? flags.deLaHu : null;
    if (deLaHu && REF_VALIDA.test(deLaHu.rama)) {
      for (const c of [`origin/${deLaHu.rama}`, deLaHu.rama]) {
        commit = existe(c);
        if (commit) { ref = c; break; }
      }
      if (ref) avisos.push(`Comparo contra ${ref}, la base de la HU (${deLaHu.origen}).`);
      else avisos.push(`No existe origin/${deLaHu.rama} ni ${deLaHu.rama} (la base de la HU, ${deLaHu.origen}): uso la de la configuración. Pasa --base si sale de otra rama.`);
    }
    if (!ref) {
      const bases = [...new Set([config.ramas?.feature?.base, config.ramas?.dummy?.base].filter((b) => typeof b === 'string' && b))];
      const candidatas = bases.flatMap((b) => [`origin/${b}`, b]);
      for (const c of candidatas) {
        commit = existe(c);
        if (commit) { ref = c; break; }
      }
      if (!ref) {
        const h = git(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
        if (!h.ok || !h.out) throw new ErrorFlujo('entorno', 'El repo no tiene commits: no hay base con qué comparar.');
        ref = 'HEAD';
        commit = h.out.trim();
        avisos.push(`No existe ${candidatas.join(', ')}: uso HEAD como base.`);
      } else if (!candidatas.slice(0, 2).includes(ref)) {
        avisos.push(`No existe ${candidatas.slice(0, 2).join(' ni ')}: uso ${ref} como base.`);
      }
    }
  }
  const fecha = git(top, ['show', '-s', '--format=%cs', commit]);
  const fetchHead = git(top, ['rev-parse', '--git-path', 'FETCH_HEAD']);
  let ultimoFetch = null;
  if (fetchHead.ok && fetchHead.out) {
    try { ultimoFetch = fs.statSync(path.resolve(top, fetchHead.out)).mtime.toISOString(); } catch { /* nunca hubo fetch */ }
  }
  if (ref.startsWith('origin/')) {
    if (!ultimoFetch) avisos.push(`Este clon no registra ningún fetch: ${ref} puede estar desactualizada (contexto.mjs no hace fetch).`);
    else {
      const dias = Math.floor((Date.now() - Date.parse(ultimoFetch)) / DIA_MS);
      if (dias >= 1) avisos.push(`El último fetch fue hace ${dias} ${dias === 1 ? 'día' : 'días'}: puede faltar trabajo reciente en ${ref} (contexto.mjs no hace fetch).`);
    }
  }
  return { ref, commit, fecha: fecha.ok ? fecha.out.trim() : null, ultimoFetch };
}

const SEP_CAMPO = '\u001f';
const SEP_REGISTRO = '\u001e';

function commitsDe(top, id, base) {
  const patron = new RegExp(`\\[${id}\\]|AB#${id}(?!\\d)`, 'i');
  const formato = `--format=%H${'%x1f'}%h${'%x1f'}%cs${'%x1f'}%an${'%x1f'}%s${'%x1f'}%B${'%x1e'}`;
  const log = (refs) => {
    const r = git(top, ['log', ...refs, '-i', '-F', '--grep', `[${id}]`, '--grep', `AB#${id}`, formato, '-n', String(MAX_CANDIDATOS)]);
    if (!r.ok) return [];
    return r.out.split(SEP_REGISTRO).map((x) => x.replace(/^\s+/, '')).filter(Boolean).map((x) => {
      const [sha, corto, fecha, autor, asunto, cuerpo] = x.split(SEP_CAMPO);
      return { sha, corto, fecha, autor, asunto, cuerpo: cuerpo ?? '' };
    }).filter((c) => c.sha && patron.test(`${c.asunto}\n${c.cuerpo}`));
  };
  const enBase = new Set(log([base.commit]).map((c) => c.sha));
  return log(['--all']).slice(0, MAX_COMMITS).map((c) => ({ sha: c.corto, completo: c.sha, fecha: c.fecha, autor: c.autor, asunto: c.asunto, enBase: enBase.has(c.sha) }));
}

function ramasDe(top, id, hu) {
  const r = git(top, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
  const patron = new RegExp(`(?:^|/)${escaparRe(id)}_`);
  const mapa = new Map();
  const de = (nombre) => {
    if (!mapa.has(nombre)) mapa.set(nombre, { nombre, local: false, remotas: [], enAdo: false });
    return mapa.get(nombre);
  };
  for (const ref of r.ok ? r.out.split('\n').map((s) => s.trim()).filter(Boolean) : []) {
    if (ref.startsWith('refs/heads/')) {
      const nombre = ref.slice('refs/heads/'.length);
      if (patron.test(nombre)) de(nombre).local = true;
    } else if (ref.startsWith('refs/remotes/')) {
      const [remoto, ...resto] = ref.slice('refs/remotes/'.length).split('/');
      const nombre = resto.join('/');
      if (nombre && nombre !== 'HEAD' && patron.test(nombre)) de(nombre).remotas.push(remoto);
    }
  }
  for (const g of Array.isArray(hu?.enlacesGit) ? hu.enlacesGit : []) {
    if (g?.tipo === 'rama' && typeof g.nombre === 'string' && g.nombre) de(g.nombre).enAdo = true;
  }
  return [...mapa.values()].sort((a, b) => a.nombre.localeCompare(b.nombre));
}

function archivosDe(top, commits) {
  const cuenta = new Map();
  for (const c of commits) {
    const r = git(top, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', c.completo]);
    if (!r.ok) continue;
    for (const f of r.out.split('\n').map((s) => s.trim()).filter(Boolean)) cuenta.set(f, (cuenta.get(f) ?? 0) + 1);
  }
  return [...cuenta.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, MAX_ARCHIVOS).map(([archivo, commitsN]) => ({ archivo, commits: commitsN }));
}

// Archivos del repo que coinciden con una mención ("PagosController.cs" o "src/api/pagos.ts").
function resolverArchivos(top, menciones) {
  if (!menciones.length) return [];
  const r = git(top, ['ls-files']);
  const todos = r.ok ? r.out.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  return menciones.map((mencion) => {
    const m = mencion.toLowerCase().replace(/^\.\//, '');
    const hits = todos.filter((f) => {
      const l = f.toLowerCase();
      return m.includes('/') ? l === m || l.endsWith(`/${m}`) : l.split('/').pop() === m;
    });
    return { mencion, archivos: hits.slice(0, MAX_COINCIDENCIAS) };
  });
}

// ───────────────────────────── armado ─────────────────────────────

export function calcularContexto(idHu, { root = process.cwd(), huJson = null, base = null, config: rutaConfig } = {}) {
  const id = validarId(idHu);
  const avisos = [];
  let hu = null;
  if (huJson !== null) {
    const abs = path.resolve(huJson);
    if (!fs.existsSync(abs)) throw new ErrorFlujo('uso', `No existe --hu-json ${aPosix(abs)}.`);
    hu = leerJson(abs);
    if (!esObjeto(hu)) throw new ErrorFlujo('uso', `--hu-json ${aPosix(abs)} no es un objeto JSON (debe ser la salida de ado.mjs hu <id>).`);
    if (hu.error) throw new ErrorFlujo('uso', `--hu-json trae un error de ado.mjs en lugar de la HU: ${recortar(hu.error)}`);
    if (hu.id != null && String(hu.id) !== id) avisos.push(`--hu-json es de la HU ${hu.id}, no de la ${id}.`);
  } else {
    avisos.push('Sin --hu-json no hay texto de la HU: no busco rutas ni archivos mencionados.');
  }

  const config = configEquipoOPorDefecto({ config: rutaConfig });
  if (config.aviso) avisos.push(config.aviso);
  const inicio = path.resolve(root);
  const t = git(inicio, ['rev-parse', '--show-toplevel']);
  if (!t.ok || !t.out) throw new ErrorFlujo('entorno', /not a git repository/i.test(t.err) ? `La carpeta ${aPosix(inicio)} no está en un repositorio git.` : `git falló: ${t.err || 'sin respuesta'}.`);
  const top = t.out;
  const { raiz, perfil: perfilAbs, confirmable } = raizKit(inicio, top);
  const perfil = perfilAbs && confirmable ? leerJson(perfilAbs) : null;
  const conPerfil = perfil?.confirmed === true;
  if (!conPerfil) avisos.push('Sin perfil confirmado (.ai/repo-profile.json): las zonas, los endpoints y los contratos quedan sin datos (/hu:repo-preparar).');

  const deLaHu = base === null && conPerfil ? baseDeLaHuActivada(id, raiz, perfilAbs, config) : null;
  const baseInfo = baseDe(top, { base, deLaHu }, config, avisos);
  const commits = commitsDe(top, id, baseInfo);
  const ramasHu = ramasDe(top, id, hu);
  const tocados = archivosDe(top, commits);
  const { rutas, archivos: archivosMencionados } = mencionesDe(hu ? textoDeLaHu(hu) : '');
  const resueltos = resolverArchivos(top, archivosMencionados);

  // Una sola llamada a zone-of para todo: archivos tocados, archivos mencionados y rutas (en ese orden).
  const desdeRaiz = (f) => aPosix(path.relative(raiz, path.join(top, f))) || '.';
  const entradas = [
    ...tocados.map((x) => desdeRaiz(x.archivo)),
    ...resueltos.flatMap((r) => r.archivos.map(desdeRaiz)),
    ...rutas.map((r) => `${r.metodo ?? 'GET'} ${r.ruta}`),
  ];
  let zonas = [];
  let inventario = [];
  if (conPerfil && entradas.length) {
    const z = nodeJson(REPO, ['zone-of', ...entradas, '--root', raiz, '--profile', perfilAbs], raiz);
    if (Array.isArray(z.results)) zonas = z.results;
    else avisos.push(`repo.mjs zone-of falló: ${z.error ?? 'sin respuesta'}.`);
  }
  if (conPerfil && rutas.length) {
    const r = nodeJson(REPO, ['routes', '--root', raiz, '--profile', perfilAbs], raiz);
    if (Array.isArray(r.routes)) inventario = r.routes;
    else avisos.push(`repo.mjs routes falló: ${r.error ?? 'sin respuesta'}.`);
  }
  const zonaDe = (i) => {
    const z = zonas[i];
    return { proyecto: z?.project ?? null, zona: z?.zone ?? null, ...(z?.status ? { estadoZona: z.status } : {}), ...(z?.candidates?.length ? { candidatos: z.candidates } : {}) };
  };

  let i = 0;
  const archivosTocados = tocados.map((x) => ({ archivo: x.archivo, ...zonaDe(i++), commits: x.commits }));
  const rutasMencionadas = [];
  for (const r of resueltos) {
    if (!r.archivos.length) rutasMencionadas.push({ ruta: r.mencion, tipo: 'archivo', metodo: null, mencion: r.mencion, proyecto: null, zona: null, existe: false });
    for (const f of r.archivos) rutasMencionadas.push({ ruta: f, tipo: 'archivo', metodo: null, mencion: r.mencion, ...zonaDe(i++), existe: true });
  }
  const endpointsExistentes = [];
  const vistos = new Set();
  for (const r of rutas) {
    const hits = inventario.filter((e) => coincideRuta(e.route, r.ruta) && (!r.metodo || e.method === r.metodo));
    rutasMencionadas.push({ ruta: r.ruta, tipo: 'endpoint', metodo: r.metodo, mencion: r.mencion, ...zonaDe(i++), existe: conPerfil ? hits.length > 0 : null });
    for (const h of hits) {
      const clave = `${h.method} ${h.route} ${h.file}:${h.line}`;
      if (vistos.has(clave)) continue;
      vistos.add(clave);
      endpointsExistentes.push({ metodo: h.method, ruta: h.route, archivo: h.file, linea: h.line, zona: h.zone ?? null, mencion: r.mencion });
    }
  }
  if (endpointsExistentes.length) avisos.push(`La HU menciona ${endpointsExistentes.length === 1 ? 'un endpoint que ya existe' : `${endpointsExistentes.length} endpoints que ya existen`}: su contrato está congelado (solo se agregan endpoints nuevos).`);

  const contratos = [];
  if (conPerfil) {
    for (const p of Array.isArray(perfil.projects) ? perfil.projects : []) {
      for (const spec of Array.isArray(p.openapiSpecs) ? p.openapiSpecs : []) {
        const enTop = aPosix(path.relative(top, path.resolve(raiz, spec)));
        contratos.push({
          proyecto: p.name ?? null, spec,
          existe: fs.existsSync(path.resolve(raiz, spec)),
          enBase: !enTop.startsWith('../') && git(top, ['cat-file', '-e', `${baseInfo.commit}:${enTop}`]).ok,
        });
      }
    }
  }

  return {
    hu: Number(id),
    base: baseInfo,
    commitsHu: commits.map(({ completo, ...c }) => c),
    ramasHu,
    archivosTocados,
    rutasMencionadas,
    contratos,
    endpointsExistentes,
    avisos,
  };
}

// ───────────────────────────── main ─────────────────────────────

function parsear(argv) {
  const posicionales = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { posicionales.push(a); continue; }
    const clave = a.slice(2);
    const valor = argv[i + 1];
    if (!['hu-json', 'base', 'root', 'config'].includes(clave) || typeof valor !== 'string' || valor.startsWith('--')) {
      throw new ErrorFlujo('uso', `Argumento desconocido o incompleto: ${a}. ${USO}`);
    }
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
    const { posicionales, flags } = parsear(argv);
    if (posicionales.length !== 1) throw new ErrorFlujo('uso', USO);
    return emitir(calcularContexto(posicionales[0], {
      root: flags.root ?? process.cwd(), huJson: flags['hu-json'] ?? null, base: flags.base ?? null, config: flags.config,
    }));
  } catch (e) {
    if (e instanceof ErrorFlujo) return emitir({ error: e.message, causa: e.causa, ...e.extra }, salidaDe(e.causa));
    return emitir({ error: `Error inesperado de contexto.mjs: ${e?.message ?? e}`, causa: 'interno' }, 2);
  }
}

function esPrincipal() {
  try {
    const a = fs.realpathSync(process.argv[1] ?? '');
    const b = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (esPrincipal()) main(process.argv.slice(2));
