#!/usr/bin/env node
// Locks de tests del kit HU: congela los tests que aprobó el dev para que el agente no los cambie.
// Vive en el plugin `hu` del kit HU (<plugin>/scripts/locks.mjs). Lo usa /hu:dev cuando el dev aprueba los tests.
//
//   node <plugin>/scripts/locks.mjs congelar <archivo|carpeta>... [--hu <id>] [--root <dir>] [--dry-run]
//        → escribe .ai/locks/hu-<id>.sha256 con una línea "<sha256>  <ruta>" por archivo (formato de sha256sum,
//          el que valida el paso locks del gate). Las rutas quedan relativas a la raíz del workspace y con /.
//          Una carpeta congela todos sus archivos (sin .git, node_modules, bin, obj ni TestResults).
//          Sin --hu toma el id de la rama (feature/<id>_… o dummy/<id>_…).
//          Agrega a lo que ya tiene el lock. Un archivo ya congelado con el mismo contenido no cambia; con otro
//          contenido, se niega: descongelar (quitar la línea del lock) lo hace el dev, nunca este script.
//          → { lock, hu, agregados: [{ ruta, sha256 }], sinCambios: [ruta], total, escrito }
//   node <plugin>/scripts/locks.mjs verificar [--hu <id>] [--root <dir>]
//        → compara cada archivo congelado con su hash (en .ai/locks/*.sha256, o solo hu-<id>.sha256 con --hu),
//          con la misma tolerancia a LF y CRLF que el gate.
//          → { ok, locks: [{ lock, archivos, cambiaron, faltan, invalidas }], cambiaron, faltan }
//
// La raíz del workspace es --root o la carpeta con .ai/repo-profile.json (o el propuesto) más cercana, como en
// gate.mjs y repo.mjs. No se congelan los archivos de .ai/locks ni el perfil del repo.
//
// Salida: JSON en stdout. Exit 0 ok · 1 uso, archivo que no existe, conflicto o archivos que cambiaron o faltan
// · 2 configuración o entorno (sin workspace del kit, lock ilegible, no se pudo escribir).
// El hook test-lock niega al agente editar, mover o borrar los archivos congelados y los propios locks.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WIN = process.platform === 'win32';
const RAMA_HU = /^(?:feature|dummy)\/(\d+)_/i;
const MARCAS_RAIZ = ['.ai/repo-profile.json', '.ai/repo-profile.proposed.json'];
const OMITIR = new Set(['.git', 'node_modules', 'bin', 'obj', 'TestResults', '.vs', 'StrykerOutput']);
const MAX_ARCHIVOS = 5000;
const USO = 'Uso: locks.mjs congelar <archivo|carpeta>... [--hu <id>] [--root <dir>] [--dry-run] | locks.mjs verificar [--hu <id>] [--root <dir>]';

export class ErrorLocks extends Error {
  constructor(mensaje, codigo = 1, extra = {}) {
    super(mensaje);
    this.codigo = codigo;
    this.extra = extra;
  }
}

// ───────────────────────────── utilidades ─────────────────────────────

const aPosix = (p) => p.split(path.sep).join('/');
const esDir = (abs) => { try { return fs.statSync(abs).isDirectory(); } catch { return false; } };
const esArchivo = (abs) => { try { return fs.statSync(abs).isFile(); } catch { return false; } };
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const esBinario = (buf) => buf.subarray(0, 8000).includes(0);
// Sin la marca de orden de bytes (BOM) que deja el Bloc de notas o PowerShell 5.1.
const sinBom = (t) => (t.charCodeAt(0) === 0xfeff ? t.slice(1) : t);

export function descubrirRaiz(desde) {
  let dir = path.resolve(desde);
  for (;;) {
    if (MARCAS_RAIZ.some((m) => fs.existsSync(path.join(dir, m)))) return dir;
    const arriba = path.dirname(dir);
    if (arriba === dir) return null;
    dir = arriba;
  }
}

function ramaActual(dir) {
  const r = spawnSync('git', ['-C', dir, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  return !r.error && r.status === 0 ? String(r.stdout).trim() : null;
}

// Hash de un archivo y si coincide con el esperado, con la tolerancia del gate a core.autocrlf (LF o CRLF).
export function coincide(buf, esperado) {
  if (sha256(buf) === esperado) return true;
  if (esBinario(buf)) return false;
  const lf = buf.toString('latin1').replace(/\r\n/g, '\n');
  return sha256(Buffer.from(lf, 'latin1')) === esperado || sha256(Buffer.from(lf.replace(/\n/g, '\r\n'), 'latin1')) === esperado;
}

// ───────────────────────────── formato del lock ─────────────────────────────

// Lee un lock en el formato que acepta el paso locks del gate. Devuelve { entradas: [{ hash, ruta }], invalidas }.
export function leerLock(abs) {
  const buf = fs.readFileSync(abs);
  if (buf[0] === 0xff || buf[0] === 0xfe || esBinario(buf)) return { entradas: [], invalidas: ['no es texto UTF-8 (¿UTF-16 de PowerShell?)'] };
  const entradas = [];
  const invalidas = [];
  sinBom(buf.toString('utf8')).split(/\r?\n/).forEach((raw, i) => {
    if (!raw.trim() || raw.trimStart().startsWith('#')) return;
    const m = raw.match(/^(\\?)([0-9a-fA-F]{64}) [ *](.+)$/);
    if (!m) { invalidas.push(`línea ${i + 1}: inválida (formato de sha256sum: "<hash>  <ruta>")`); return; }
    let ruta = m[1] ? m[3].replace(/\\(\\|n)/g, (_, c) => (c === 'n' ? '\n' : '\\')) : m[3];
    ruta = ruta.replace(/\\/g, '/').replace(/^\.\//, '');
    if (WIN) ruta = ruta.replace(/^\/([a-zA-Z])\//, (_, d) => `${d.toUpperCase()}:/`);
    entradas.push({ hash: m[2].toLowerCase(), ruta });
  });
  return { entradas, invalidas };
}

// Una línea de sha256sum. Una ruta con \ o salto de línea va escapada, con "\" antes del hash.
export function lineaLock(hash, ruta) {
  if (/[\\\n]/.test(ruta)) return `\\${hash}  ${ruta.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')}`;
  return `${hash}  ${ruta}`;
}

const nombreLock = (hu) => `hu-${hu}.sha256`;

// ───────────────────────────── congelar ─────────────────────────────

function archivosDe(abs, raiz, out) {
  if (esArchivo(abs)) { out.push(abs); return; }
  if (!esDir(abs)) throw new ErrorLocks(`No existe ${aPosix(path.relative(raiz, abs)) || abs}.`, 1);
  const pila = [abs];
  while (pila.length) {
    const dir = pila.pop();
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (OMITIR.has(e.name)) continue;
      const hijo = path.join(dir, e.name);
      if (e.isDirectory()) pila.push(hijo);
      else if (e.isFile()) out.push(hijo);
      if (out.length > MAX_ARCHIVOS) throw new ErrorLocks(`Hay más de ${MAX_ARCHIVOS} archivos para congelar: elige carpetas más chicas.`, 1);
    }
  }
}

function rutaEnRaiz(abs, raiz) {
  const rel = path.relative(raiz, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new ErrorLocks(`${aPosix(abs)} está fuera del workspace del kit (${aPosix(raiz)}).`, 1);
  return aPosix(rel);
}

const NO_CONGELABLE = /^\.ai\/(?:locks\/|repo-profile(?:\.proposed)?\.json$)/i;

export function congelar({ archivos, hu, raiz, cwd = process.cwd(), dryRun = false }) {
  if (!archivos?.length) throw new ErrorLocks(`Falta qué congelar. ${USO}`, 1);
  if (!/^\d+$/.test(String(hu ?? ''))) throw new ErrorLocks('Falta el id de la HU: pasa --hu <id> o trabaja en una rama feature/<id>_… o dummy/<id>_….', 1);
  const absolutos = [];
  for (const a of archivos) archivosDe(path.resolve(cwd, a), raiz, absolutos);
  const nuevos = new Map();
  for (const abs of absolutos) {
    const ruta = rutaEnRaiz(abs, raiz);
    if (NO_CONGELABLE.test(ruta)) throw new ErrorLocks(`No se congela ${ruta}: los locks y el perfil del repo no son tests.`, 1);
    nuevos.set(WIN ? ruta.toLowerCase() : ruta, { ruta, hash: sha256(fs.readFileSync(abs)) });
  }

  // Conflictos con cualquier lock: un archivo congelado con otro contenido no se recongela.
  const dirLocks = path.join(raiz, '.ai', 'locks');
  const lockAbs = path.join(dirLocks, nombreLock(hu));
  const lockRel = `.ai/locks/${nombreLock(hu)}`;
  const existentes = esDir(dirLocks) ? fs.readdirSync(dirLocks).filter((f) => f.endsWith('.sha256')).sort() : [];
  const conflictos = [];
  let propias = [];
  for (const lf of existentes) {
    const { entradas, invalidas } = leerLock(path.join(dirLocks, lf));
    if (invalidas.length) throw new ErrorLocks(`El lock .ai/locks/${lf} tiene problemas (${invalidas.slice(0, 3).join('; ')}). Lo corrige un humano.`, 2);
    if (lf === nombreLock(hu)) propias = entradas;
    for (const e of entradas) {
      const n = nuevos.get(WIN ? e.ruta.toLowerCase() : e.ruta);
      if (!n) continue;
      const abs = path.isAbsolute(e.ruta) ? e.ruta : path.join(raiz, e.ruta);
      if (!coincide(fs.readFileSync(abs), e.hash)) conflictos.push({ ruta: n.ruta, lock: `.ai/locks/${lf}` });
    }
  }
  if (conflictos.length) {
    throw new ErrorLocks(`${conflictos.length === 1 ? 'Un archivo ya está congelado' : 'Hay archivos ya congelados'} con otro contenido: el agente no los recongela. Si el cambio es correcto, el dev quita su línea del lock y se vuelve a congelar.`, 1, { conflictos });
  }

  const agregados = [];
  const sinCambios = [];
  const lineas = new Map(propias.map((e) => [WIN ? e.ruta.toLowerCase() : e.ruta, e]));
  for (const [k, n] of nuevos) {
    if (lineas.has(k)) { sinCambios.push(n.ruta); continue; }
    lineas.set(k, { hash: n.hash, ruta: n.ruta });
    agregados.push({ ruta: n.ruta, sha256: n.hash });
  }
  const ordenadas = [...lineas.values()].sort((a, b) => (a.ruta < b.ruta ? -1 : a.ruta > b.ruta ? 1 : 0));
  const escribir = agregados.length > 0 && !dryRun;
  if (escribir) {
    try {
      fs.mkdirSync(dirLocks, { recursive: true });
      const tmp = `${lockAbs}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${ordenadas.map((e) => lineaLock(e.hash, e.ruta)).join('\n')}\n`);
      fs.renameSync(tmp, lockAbs);
    } catch (e) {
      throw new ErrorLocks(`No se pudo escribir ${lockRel}: ${e.code ?? e.message}.`, 2);
    }
  }
  return { lock: lockRel, hu: String(hu), agregados, sinCambios, total: ordenadas.length, escrito: escribir, ...(dryRun ? { dryRun: true } : {}) };
}

// ───────────────────────────── verificar ─────────────────────────────

export function verificar({ raiz, hu = null }) {
  const dirLocks = path.join(raiz, '.ai', 'locks');
  let nombres = esDir(dirLocks) ? fs.readdirSync(dirLocks).filter((f) => f.endsWith('.sha256')).sort() : [];
  if (hu !== null) {
    if (!/^\d+$/.test(String(hu))) throw new ErrorLocks('--hu necesita un id numérico.', 1);
    if (!nombres.includes(nombreLock(hu))) throw new ErrorLocks(`No existe .ai/locks/${nombreLock(hu)}: la HU ${hu} no tiene tests congelados.`, 1);
    nombres = [nombreLock(hu)];
  }
  const locks = [];
  const cambiaron = [];
  const faltan = [];
  let invalido = false;
  for (const lf of nombres) {
    const { entradas, invalidas } = leerLock(path.join(dirLocks, lf));
    const r = { lock: `.ai/locks/${lf}`, archivos: entradas.length, cambiaron: [], faltan: [], invalidas };
    if (invalidas.length) invalido = true;
    for (const e of entradas) {
      const abs = path.isAbsolute(e.ruta) ? e.ruta : path.join(raiz, e.ruta);
      let buf;
      try { buf = fs.readFileSync(abs); } catch { r.faltan.push(e.ruta); continue; }
      if (!coincide(buf, e.hash)) r.cambiaron.push(e.ruta);
    }
    cambiaron.push(...r.cambiaron);
    faltan.push(...r.faltan);
    locks.push(r);
  }
  const ok = !invalido && !cambiaron.length && !faltan.length;
  return { ok, locks, cambiaron, faltan, ...(nombres.length ? {} : { aviso: 'no hay .ai/locks/*.sha256' }), codigo: invalido ? 2 : ok ? 0 : 1 };
}

// ───────────────────────────── CLI ─────────────────────────────

function parsearArgs(argv) {
  const posicionales = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') { flags.dryRun = true; continue; }
    const m = a.match(/^--(hu|root)(?:=(.*))?$/);
    if (m) {
      const v = m[2] ?? argv[++i];
      if (v === undefined || v.startsWith('--')) throw new ErrorLocks(`--${m[1]} necesita un valor. ${USO}`, 1);
      flags[m[1]] = v;
      continue;
    }
    if (a.startsWith('--')) throw new ErrorLocks(`Opción desconocida: ${a}. ${USO}`, 1);
    posicionales.push(a);
  }
  return { posicionales, flags };
}

function imprimir(obj, codigo) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exitCode = codigo;
}

export function main(argv) {
  try {
    const [comando, ...resto] = argv;
    if (comando !== 'congelar' && comando !== 'verificar') throw new ErrorLocks(USO, 1);
    const { posicionales, flags } = parsearArgs(resto);
    const raiz = flags.root ? path.resolve(flags.root) : descubrirRaiz(process.cwd());
    if (!raiz) throw new ErrorLocks('No encontré el workspace del kit (.ai/repo-profile.json) desde esta carpeta. Pasa --root o corre /hu:repo-preparar.', 2);
    if (!esDir(raiz)) throw new ErrorLocks(`--root no es una carpeta: ${flags.root}.`, 2);
    if (comando === 'verificar') {
      if (posicionales.length) throw new ErrorLocks(`verificar no recibe archivos. ${USO}`, 1);
      const { codigo, ...r } = verificar({ raiz, hu: flags.hu ?? null });
      return imprimir(r, codigo);
    }
    let hu = flags.hu;
    if (hu === undefined) {
      const rama = ramaActual(raiz);
      hu = rama?.match(RAMA_HU)?.[1];
    }
    return imprimir(congelar({ archivos: posicionales, hu, raiz, dryRun: Boolean(flags.dryRun) }), 0);
  } catch (e) {
    if (e instanceof ErrorLocks) return imprimir({ error: e.message, ...e.extra }, e.codigo);
    return imprimir({ error: `Error interno de locks.mjs: ${e?.message ?? e}` }, 2);
  }
}

function esPrincipal() {
  try { return fs.realpathSync(process.argv[1] ?? '') === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (esPrincipal()) main(process.argv.slice(2));
