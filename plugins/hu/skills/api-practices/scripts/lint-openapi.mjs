#!/usr/bin/env node
// Lint de contratos OpenAPI con política por zona (sin LLM):
//   - rutas de zonas clean (v2): estricto, toda violación >= --fail-on bloquea;
//   - rutas de zonas legacy (v1): "no empeorar", solo bloquea lo que no está en el baseline;
//   - components: toman la zona de las rutas que los usan (API-000). Si una ruta v2 usa un component,
//     ese component es estricto aunque también lo use v1: v2 no hereda deuda.
// Sirve igual con un documento por zona o con un solo documento que mezcla v1 y v2.
// Funciona desde cualquier carpeta del workspace: busca .ai/repo-profile.json hacia arriba.
// Vive en la skill api-practices del plugin `hu` del kit HU; viene de la fábrica Clean-Architecture_Agent.
// Spectral: usa el instalado (SPECTRAL_CLI o node_modules); si no hay, npx con la versión fijada (la primera
// vez necesita red).
//
//   node <skill>/scripts/lint-openapi.mjs --spec <archivo> [--spec ...] [--profile <p>]
//        [--strict-prefix v2]... [--legacy-prefix api/v1]... [--baseline <archivo>] [--update-baseline]
//        [--fail-on warn|error] [--ruleset <archivo>] [--max 40]
//
// Salida: JSON compacto en stdout. Exit 0 pasa · 1 hay violaciones que bloquean · 2 error de configuración.

import { readFileSync, writeFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, basename, extname, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_RULESET = resolve(SCRIPT_DIR, '../rulesets/api-practices.spectral.yaml');
const PINNED_SPECTRAL = '6.16.3';
const USAGE_RULE = 'API-000-mapa-de-uso';
const SEVERITY = ['error', 'warn', 'info', 'hint'];

// Flags sin valor: nunca consumen el argumento siguiente.
const BOOLEAN_FLAGS = new Set(['update-baseline']);

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    const value = BOOLEAN_FLAGS.has(key) || next === undefined || next.startsWith('--') ? true : (i++, next);
    flags[key] = key in flags ? [].concat(flags[key], value) : value;
  }
  return flags;
}

// Ruta real y larga. En Windows expande los nombres cortos 8.3 (por ejemplo RUNNER~1): Spectral no resuelve
// los $ref de un documento cuya ruta tiene «~», porque lo lee como escape de JSON Pointer (~1 = /, ~0 = ~),
// y entonces marca todos los components como sin usar y las zonas salen mal.
// Si el archivo no existe, se normaliza la carpeta que lo contiene (el error "No existe" sale después, con la ruta larga).
const canonica = (p) => {
  const abs = resolve(p);
  try { return realpathSync.native(abs); } catch { /* no existe */ }
  try { return join(realpathSync.native(dirname(abs)), basename(abs)); } catch { return abs; }
};

const list = (v) => (v === undefined || v === true ? [] : [].concat(v));
const toPosix = (p) => p.split(sep).join('/');

// Git Bash convierte "/v2" en "C:/Program Files/Git/v2". Se revierte, y se aceptan prefijos sin "/" ("v2", "api/v1").
const unMsys = (p) => String(p).replace(/^[A-Za-z]:[\\/].*?[\\/]Git(?=[\\/])/i, '').replace(/\\/g, '/');

function done(obj, code) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exit(code);
}

function findUp(start, rel) {
  let dir = canonica(start);
  for (;;) {
    const candidate = join(dir, rel);
    if (existsSync(candidate)) return candidate;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function spectralCommand() {
  const env = process.env.SPECTRAL_CLI;
  if (env) return /\.(c|m)?js$/.test(env) ? { cmd: process.execPath, pre: [env] } : { cmd: env, pre: [] };
  for (const base of [process.cwd(), SCRIPT_DIR]) {
    try {
      const req = createRequire(join(base, 'noop.js'));
      const pkgPath = req.resolve('@stoplight/spectral-cli/package.json');
      const bin = JSON.parse(readFileSync(pkgPath, 'utf8')).bin.spectral;
      return { cmd: process.execPath, pre: [join(dirname(pkgPath), bin)] };
    } catch { /* probar la siguiente */ }
  }
  return { cmd: 'npx', pre: ['--yes', `@stoplight/spectral-cli@${PINNED_SPECTRAL}`], shell: true };
}

function runSpectral(spec, ruleset) {
  const { cmd, pre, shell } = spectralCommand();
  const args = [...pre, 'lint', spec, '-r', ruleset, '-f', 'json', '--quiet'];
  const quoted = shell ? args.map((a) => `"${String(a).replace(/"/g, '\\"')}"`) : args;
  const r = spawnSync(cmd, quoted, { encoding: 'utf8', shell: Boolean(shell), maxBuffer: 64 * 1024 * 1024 });
  const out = (r.stdout ?? '').trim();
  // Spectral sale con 0 (limpio) o 1 (con resultados, y entonces el JSON no viene vacío). Cualquier otra
  // cosa, incluido un exit 1 sin salida (p. ej. npx sin red), es que Spectral no llegó a correr.
  if (r.error || (r.status !== 0 && r.status !== 1) || (r.status === 1 && !out)) {
    return { error: `Spectral falló (exit ${r.status}): ${(r.stderr || String(r.error ?? '')).trim().split('\n').slice(-8).join(' | ')}` };
  }
  if (!out) return { results: [] };
  try { return { results: JSON.parse(out) }; } catch {
    return { error: `Salida de Spectral no es JSON: ${out.slice(0, 300)}` };
  }
}

// Perfil: --profile explícito, o el primero hacia arriba desde el cwd o desde el spec.
function loadZones(flags, specs) {
  if (typeof flags.profile === 'string') {
    const abs = canonica(flags.profile);
    if (!existsSync(abs)) done({ status: 'config-error', error: `No existe el perfil ${flags.profile}` }, 2);
    return readZones(abs);
  }
  const starts = [process.cwd(), ...specs.map((s) => dirname(resolve(s)))];
  for (const start of starts) {
    const confirmed = findUp(start, '.ai/repo-profile.json');
    if (confirmed) return readZones(confirmed);
    const proposed = findUp(start, '.ai/repo-profile.proposed.json');
    if (proposed) done({ status: 'config-error', error: `Solo hay un perfil propuesto (${toPosix(proposed)}); un humano debe confirmarlo antes de lintear por zonas.` }, 2);
  }
  return { strict: [], legacy: [], workspace: canonica(process.cwd()), profile: null };
}

function readZones(abs) {
  const profile = JSON.parse(readFileSync(abs, 'utf8'));
  if (!profile.confirmed) done({ status: 'config-error', error: 'El perfil no está confirmado por un humano (confirmed=false).' }, 2);
  const strict = [];
  const legacy = [];
  for (const p of profile.projects ?? []) {
    for (const z of p.zones ?? []) {
      if (z.architecture === 'clean') strict.push(...z.routePrefixes);
      else if (z.architecture === 'legacy') legacy.push(...z.routePrefixes);
    }
  }
  return { strict, legacy, workspace: dirname(dirname(abs)), profile: abs };
}

// "/api/v2/x" y "/v2/x" se tratan igual: el prefijo /api suele vivir en servers[].url.
const normRoute = (r) => `/${String(r).replace(/^\/+/, '').replace(/\/+$/, '')}`.toLowerCase().replace(/^\/api(?=\/)/, '');

function routeZone(route, strict, legacy) {
  const r = normRoute(route);
  const hit = (prefixes) => prefixes.some((p) => { const q = normRoute(p); return r === q || r.startsWith(`${q}/`); });
  if (hit(strict)) return 'strict';
  if (hit(legacy)) return 'legacy';
  return 'strict';
}

function classify(path, usage, strict, legacy) {
  if (path[0] === 'paths' && typeof path[1] === 'string') return { zone: routeZone(path[1], strict, legacy) };
  if (path[0] === 'components' && path.length >= 3) {
    const usedBy = usage.get(`${path[1]}/${path[2]}`) ?? [];
    const zones = new Set(usedBy.map((r) => routeZone(r, strict, legacy)));
    if (zones.has('strict')) return { zone: 'strict', usedBy };
    if (zones.has('legacy')) return { zone: 'legacy', usedBy };
  }
  return { zone: legacy.length ? 'global' : 'strict' };
}

const fingerprint = (r) => `${r.code}|${r.path.join('/')}`;

const flags = parseArgs(process.argv.slice(2));
const zones = loadZones(flags, list(flags.spec));
const inWorkspace = (p) => {
  const fromCwd = resolve(p);
  return canonica(existsSync(fromCwd) ? fromCwd : resolve(zones.workspace, p));
};
const specs = list(flags.spec).map(inWorkspace);
if (!specs.length) done({ status: 'config-error', error: 'Falta --spec <archivo OpenAPI>' }, 2);
const failOn = flags['fail-on'] === 'error' ? 0 : 1;
const ruleset = canonica(typeof flags.ruleset === 'string' ? resolve(flags.ruleset) : DEFAULT_RULESET);
// Con un «~» que sigue ahí después de canonica (es parte real del nombre), Spectral daría resultados falsos.
for (const p of [...specs, ruleset]) {
  if (p.includes('~') && existsSync(p)) {
    done({ status: 'config-error', error: `La ruta ${p} tiene «~». Spectral no resuelve los $ref en esas rutas (los lee como escapes de JSON Pointer), así que el lint daría resultados falsos. Mueve el repo o el plugin a una carpeta sin «~».` }, 2);
  }
}
const strict = [...zones.strict, ...list(flags['strict-prefix']).map(unMsys)];
const legacy = [...zones.legacy, ...list(flags['legacy-prefix']).map(unMsys)];
const max = Number(flags.max ?? 40);
const wsRel = (abs) => toPosix(relative(zones.workspace, abs)) || '.';

const report = {
  status: 'pass', failOn: SEVERITY[failOn], workspace: toPosix(zones.workspace),
  profile: zones.profile ? wsRel(zones.profile) : null, zones: { strict, legacy },
  specs: [], counts: { blocking: 0, baselined: 0, nonBlocking: 0 }, violations: [],
};
const blocking = [];

for (const spec of specs) {
  if (!existsSync(spec)) done({ status: 'config-error', error: `No existe ${spec}` }, 2);
  const run = runSpectral(spec, ruleset);
  if (run.error) done({ status: 'config-error', error: run.error }, 2);
  const baselinePath = typeof flags.baseline === 'string' && specs.length === 1
    ? resolve(flags.baseline)
    : join(zones.workspace, '.ai', 'baselines', `openapi-${basename(spec, extname(spec))}.json`);

  const usage = new Map();
  for (const r of run.results.filter((x) => x.code === USAGE_RULE)) {
    usage.set(`${r.path[1]}/${r.path[2]}`, JSON.parse(r.message.replace(/^USAGE /, '')));
  }
  const classified = run.results
    .filter((r) => r.code !== USAGE_RULE)
    .map((r) => ({ ...r, ...classify(r.path, usage, strict, legacy) }));
  const componentsShared = [...usage.entries()].filter(([, routes]) => {
    const z = new Set(routes.map((x) => routeZone(x, strict, legacy)));
    return z.has('strict') && z.has('legacy');
  }).map(([k]) => k);

  if (flags['update-baseline']) {
    const fingerprints = [...new Set(classified.filter((r) => r.zone !== 'strict' && r.severity <= failOn).map(fingerprint))].sort();
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, `${JSON.stringify({ spec: basename(spec), ruleset: basename(ruleset), fingerprints }, null, 2)}\n`);
    report.specs.push({ spec: wsRel(spec), baseline: wsRel(baselinePath), baselineUpdated: fingerprints.length });
    continue;
  }

  const baseline = existsSync(baselinePath) ? new Set(JSON.parse(readFileSync(baselinePath, 'utf8')).fingerprints ?? []) : new Set();
  let specBlocking = 0;
  for (const r of classified) {
    if (r.severity > failOn) { report.counts.nonBlocking++; continue; }
    if (r.zone !== 'strict' && baseline.has(fingerprint(r))) { report.counts.baselined++; continue; }
    specBlocking++;
    const v = {
      rule: r.code,
      severity: SEVERITY[r.severity] ?? String(r.severity),
      zone: r.zone,
      spec: basename(spec),
      path: r.path.join('.'),
      line: (r.range?.start?.line ?? -1) + 1,
      message: r.message,
    };
    if (r.usedBy) {
      v.usedBy = r.usedBy.slice(0, 5);
      if (r.zone === 'strict' && r.usedBy.some((x) => routeZone(x, strict, legacy) === 'legacy')) {
        v.hint = 'Component compartido con v1: v2 no hereda deuda. No lo modifiques: lo usan endpoints existentes y su contrato está congelado. Crea un schema propio para la ruta nueva (p. ej. PolicyV2).';
      }
    }
    blocking.push(v);
  }
  report.specs.push({
    spec: wsRel(spec),
    baseline: existsSync(baselinePath) ? wsRel(baselinePath) : null,
    blocking: specBlocking,
    sharedComponents: componentsShared,
  });
}

if (flags['update-baseline']) {
  report.status = 'baseline-updated';
  report.warning = 'El baseline solo lo actualiza un humano y se revisa en un PR: acepta la deuda existente de v1, nunca la de v2.';
  done(report, 0);
}

blocking.sort((a, b) => a.severity.localeCompare(b.severity) || a.path.localeCompare(b.path));
report.counts.blocking = blocking.length;
report.violations = blocking.slice(0, max);
if (blocking.length > max) report.truncated = blocking.length - max;
report.status = blocking.length ? 'fail' : 'pass';
done(report, blocking.length ? 1 : 0);
