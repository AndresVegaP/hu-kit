#!/usr/bin/env node
// Contexto determinista del repositorio para los agentes: sin LLM y sin dependencias (Node >= 20).
// Vive en el plugin `hu` del kit HU (<plugin>/scripts/repo.mjs) y trabaja sobre el repo abierto.
// Viene de la fábrica Clean-Architecture_Agent (kit/.ai/scripts/repo.mjs).
//
//   node <plugin>/scripts/repo.mjs detect  [--root .] [--out .ai/repo-profile.proposed.json] [--now <ISO>]
//        → el resumen trae docsRoot y docsWarnings (las advertencias de la carpeta de docs).
//   node <plugin>/scripts/repo.mjs zone-of <archivo | /ruta/http>... [--route] [--root .] [--profile <p>] [--allow-unconfirmed]
//   node <plugin>/scripts/repo.mjs routes  [--zone <id>] [--root .] [--profile <p>] [--allow-unconfirmed]
//   node <plugin>/scripts/repo.mjs hu-dir  <id> [--iteration "Proyecto\Sprint 26.3.4"] [--title "..."] [--create] [--root .]
//        → con --create (también si la carpeta ya existe), la deja fuera de git con .git/info/exclude y lo dice en
//          gitExclude: bajo docs/local, toda esa carpeta; en una carpeta de docs del repo (versionada), solo los
//          documentos de trabajo del kit de esa HU (0X-*.md) y su subcarpeta _ai.
//   node <plugin>/scripts/repo.mjs emit-rules [--root .] [--profile <p>] [--claude]
//        → reglas por zona que Copilot (.github/instructions, applyTo) carga solo al tocar un archivo de
//          esa zona. Con --claude, también las de Claude Code (.claude/rules, paths).
//
// Carpeta de la HU: si el repo no tiene carpetas de sprint, detect propone la convención del kit,
// docs/local/sprint-{n1}_{n2}_{n3}/HU-{id}, que no se versiona. Si el repo ya tiene docs/<sprint>, adopta esa
// convención y lo advierte en docs.warnings (y en docsWarnings del resumen).
//
// Cobertura (paso coverage del gate): en Node, detect propone commands.coverage si hay un script coverage o
// test:coverage, y coverageReport coverage/coverage-summary.json o coverage/lcov.info. En .NET los deja en null
// y agrega una nota con el comando sugerido según el runner (MTP o VSTest).
// Los nombres de proyecto salen únicos: si dos se llaman igual, detect los distingue y lo anota.
//
// Salida: JSON compacto en stdout. Códigos de salida: 0 ok · 1 error de uso · 2 requiere decisión humana.
// Se puede importar sin ejecutar la CLI.
//
// Se puede ejecutar desde cualquier carpeta del workspace (p. ej. la terminal parada en API_repo/):
// sin --root, la raíz es la primera carpeta hacia arriba que contiene .ai/repo-profile*.json o
// .ai/scripts/repo.mjs. Las rutas de archivo se resuelven contra el cwd y, si ahí no existen, contra
// la raíz del workspace. Toda ruta de salida es relativa a la raíz del workspace.

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, mkdirSync, appendFileSync, rmSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep, posix, dirname, isAbsolute } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TEMPLATES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../templates');

const IGNORED_DIRS = new Set([
  'node_modules', 'bin', 'obj', '.git', 'dist', 'build', 'out', 'coverage', '.vs', '.idea', '.vscode',
  'TestResults', 'packages', '.ai', '.claude', '.github', '.next', '.nuxt', 'target', 'artifacts',
]);
const MAX_DEPTH = 12;
const MAX_FILES = 200_000;
const MAX_SOURCE_BYTES = 400_000;

const SOURCE_EXT = { dotnet: /\.cs$/i, node: /\.(ts|tsx|js|mjs|cjs|mts|cts)$/i };
const VERSION_SEGMENT = /^v(\d+)$/i;
const VERSION_TOKEN = /(^|[.\-_])v(\d+)([.\-_]|$)/i;
const TEST_SEGMENT = /^(tests?|__tests__|specs?|e2e)$|[.\-_](tests?|unittests|integrationtests|archtests|e2etests|specs?)$/i;
const SHARED_NAME = /^(shared|common|sharedkernel|shared-kernel|shared_kernel|buildingblocks|building-blocks|crosscutting|cross-cutting)$/i;
const LAYER_NAMES = {
  domain: /^(domain|entities)$/i,
  application: /^(application|usecases|use-cases|use_cases)$/i,
  infrastructure: /^(infrastructure|infra|persistence)$/i,
  presentation: /^(presentation|api|webapi|web|controllers|endpoints|http|rest)$/i,
};
const ROUTE_CONTEXT = new RegExp([
  String.raw`\[(Route|Http(Get|Post|Put|Delete|Patch))\b`,
  String.raw`\.Map(Get|Post|Put|Delete|Patch|Group|Methods)?\s*\(`,
  String.raw`\b(router|app|server|fastify|api)\s*\.\s*(get|post|put|delete|patch|use|route|register)\s*\(`,
  String.raw`@(Controller|Get|Post|Put|Delete|Patch|Route)\s*\(`,
  String.raw`\bprefix\s*:`,
].join('|'));
// Cada segmento previo termina en "/" obligatorio: sin ambigüedad, sin backtracking exponencial.
const ROUTE_VERSION_LITERAL = /["'`](\/?(?:[\w{}:.-]+\/)*?v(\d+))(?=[\/"'`])/gi;

// ───────────────────────────── utilidades ─────────────────────────────

const toPosix = (p) => p.split(sep).join('/');
const dirOf = (p) => posix.dirname(p);
const isUnder = (file, dir) => dir === '.' || file === dir || file.startsWith(`${dir}/`);
const joinRel = (a, b) => (a === '.' || a === '' ? b : b === '.' ? a : `${a}/${b}`);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sortUnique = (xs) => [...new Set(xs)].sort();

function readText(abs) {
  try { return readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''); } catch { return null; }
}

function readJson(abs) {
  const text = readText(abs);
  if (text == null) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += escapeRe(c);
  }
  return new RegExp(`^${re}$`);
}

const matchesAny = (file, globs) => globs.some((g) => globToRegex(g).test(file));

function commonAncestor(dirs) {
  if (!dirs.length) return '.';
  const split = dirs.map((d) => (d === '.' ? [] : d.split('/')));
  const out = [];
  for (let i = 0; ; i++) {
    const seg = split[0][i];
    if (seg === undefined || split.some((s) => s[i] !== seg)) break;
    out.push(seg);
  }
  return out.length ? out.join('/') : '.';
}

function walk(root) {
  const files = [];
  const dirs = [];
  const stack = [['', 0]];
  while (stack.length) {
    const [rel, depth] = stack.pop();
    let entries;
    try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name) || depth >= MAX_DEPTH) continue;
        dirs.push(r);
        stack.push([r, depth + 1]);
      } else if (e.isFile()) {
        files.push(r);
        if (files.length > MAX_FILES) throw new Error(`Más de ${MAX_FILES} archivos: usa --root sobre una carpeta más acotada.`);
      }
    }
  }
  return { files: files.sort(), dirs: dirs.sort() };
}

// Flags sin valor: nunca consumen el argumento siguiente.
const BOOLEAN_FLAGS = new Set(['allow-unconfirmed', 'create', 'claude']);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(key) || next === undefined || next.startsWith('--')) flags[key] = true;
      else { flags[key] = next; i++; }
    } else positional.push(a);
  }
  return { positional, flags };
}

function print(obj, code = 0) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exitCode = code;
  return obj;
}

// ───────────────────────────── detección de proyectos ─────────────────────────────

function findUp(filesSet, fromDir, name) {
  let d = fromDir;
  for (;;) {
    const candidate = joinRel(d, name);
    if (filesSet.has(candidate)) return candidate;
    if (d === '.' || d === '') return null;
    d = dirOf(d);
  }
}

function csprojInfo(root, path) {
  const xml = readText(join(root, path)) ?? '';
  const test = /<IsTestProject>\s*true/i.test(xml)
    || /Include\s*=\s*"(Microsoft\.NET\.Test\.Sdk|xunit(\.v3)?|NUnit|MSTest(\.TestFramework|\.Sdk)?|TUnit)"/i.test(xml)
    || /Sdk\s*=\s*"MSTest\.Sdk/i.test(xml);
  const web = /Sdk\s*=\s*"Microsoft\.NET\.Sdk\.Web"/i.test(xml);
  const tf = (xml.match(/<TargetFrameworks?>\s*([^<]+?)\s*</i) || [])[1] ?? null;
  return { path, kind: test ? 'test' : web ? 'web' : 'library', targetFramework: tf };
}

function detectDotnet(root, files, filesSet) {
  const csprojs = files.filter((f) => /\.csproj$/i.test(f));
  if (!csprojs.length) return [];
  const slns = files.filter((f) => /\.(sln|slnx)$/i.test(f));
  const roots = new Map();
  for (const s of slns) {
    const d = dirOf(s);
    if (!roots.has(d)) roots.set(d, s);
  }
  const assigned = new Map();
  for (const c of csprojs) {
    const owner = [...roots.keys()].filter((d) => isUnder(c, d)).sort((a, b) => b.length - a.length)[0];
    const key = owner ?? null;
    if (!assigned.has(key)) assigned.set(key, []);
    assigned.get(key).push(c);
  }
  const projects = [];
  for (const [owner, list] of [...assigned.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
    const projRoot = owner ?? commonAncestor(list.map(dirOf));
    const entry = owner ? roots.get(owner) : null;
    const infos = list.map((p) => csprojInfo(root, p));
    const globalJson = findUp(filesSet, projRoot, 'global.json');
    const runner = globalJson ? readJson(join(root, globalJson))?.test?.runner ?? null : null;
    const mtp = typeof runner === 'string' && /Microsoft\.Testing\.Platform/i.test(runner);
    const entryName = entry ? posix.basename(entry) : '';
    const target = entryName ? ` ${entryName}` : '';
    projects.push({
      name: projRoot === '.' ? posix.basename(toPosix(resolve(root))) : posix.basename(projRoot),
      root: projRoot,
      kind: infos.some((i) => i.kind === 'web') ? 'api' : 'library',
      stack: 'dotnet',
      entry,
      testRunner: mtp ? 'mtp' : 'vstest',
      packageManager: null,
      csprojs: infos,
      commands: {
        build: `dotnet build${target} -c Release`,
        // Sin ningún .csproj de tests no hay nada que correr: null, para que /hu:repo-preparar lo pregunte.
        test: !infos.some((i) => i.kind === 'test') ? null
          : mtp && entryName ? `dotnet test --solution ${entryName} -c Release` : `dotnet test${target} -c Release`,
        format: `dotnet format${target} --verify-no-changes`,
        e2e: null,
        lint: null,
        // La cobertura en .NET necesita un paquete en los proyectos de test: detect solo la sugiere (nota).
        coverage: null,
      },
      coverageReport: null,
    });
  }
  return projects;
}

// Comando y reporte de cobertura sugeridos para .NET, según el runner de tests.
function coberturaDotnet(project) {
  if (project.testRunner === 'mtp') {
    return {
      comando: `${project.commands.test} --coverage --coverage-output-format cobertura --coverage-output coverage.cobertura.xml`,
      reporte: '**/TestResults/coverage.cobertura.xml',
      paquete: 'Microsoft.Testing.Extensions.CodeCoverage',
    };
  }
  return {
    comando: `${project.commands.test} --collect "XPlat Code Coverage"`,
    reporte: '**/TestResults/*/coverage.cobertura.xml',
    paquete: 'coverlet.collector',
  };
}

const COVERAGE_CONFIGS = ['vitest.config', 'vite.config', 'jest.config'].flatMap((b) => ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs', 'json'].map((e) => `${b}.${e}`))
  .concat(['.c8rc', '.c8rc.json', '.nycrc', '.nycrc.json', '.nycrc.yml', '.nycrc.yaml']);

// Reporte de cobertura de un proyecto Node: el que ya dejó una corrida anterior, el que pide la configuración
// (reporter json-summary o lcov) o, si no se sabe, lcov.info (lo deja Jest por defecto). `seguro`: no es una suposición.
function reporteCoberturaNode(root, dir, json, scriptsCobertura) {
  const abs = (rel) => join(root, dir === '.' ? '' : dir, rel);
  for (const rel of ['coverage/coverage-summary.json', 'coverage/lcov.info']) if (existsSync(abs(rel))) return { ruta: rel, seguro: true };
  const textos = [...scriptsCobertura, JSON.stringify(json.jest ?? ''), JSON.stringify(json.c8 ?? ''), JSON.stringify(json.nyc ?? '')];
  for (const c of COVERAGE_CONFIGS) textos.push(readText(abs(c)) ?? '');
  const texto = textos.join('\n');
  if (/json-summary/.test(texto)) return { ruta: 'coverage/coverage-summary.json', seguro: true };
  if (/\blcov(only)?\b/.test(texto)) return { ruta: 'coverage/lcov.info', seguro: true };
  return { ruta: 'coverage/lcov.info', seguro: false };
}

const WEB_DEPS = ['express', '@nestjs/core', 'fastify', 'koa', '@hapi/hapi', 'hono', 'restify'];

function detectNode(root, files, filesSet) {
  const pkgPaths = files.filter((f) => posix.basename(f) === 'package.json');
  const pkgs = pkgPaths.map((p) => ({ path: p, dir: dirOf(p), json: readJson(join(root, p)) ?? {} }));
  const workspaceRoots = pkgs.filter((p) => p.json.workspaces).map((p) => p.dir);
  const projects = [];
  for (const p of pkgs) {
    if (workspaceRoots.some((w) => w !== p.dir && isUnder(p.dir, w))) continue;
    const deps = { ...p.json.dependencies, ...p.json.devDependencies };
    const scripts = p.json.scripts ?? {};
    const isWeb = WEB_DEPS.some((d) => d in deps);
    const lock = (name) => findUp(filesSet, p.dir, name);
    const pm = lock('pnpm-lock.yaml') ? 'pnpm' : lock('yarn.lock') ? 'yarn' : (lock('bun.lockb') || lock('bun.lock')) ? 'bun' : 'npm';
    // El placeholder de `npm init` ("Error: no test specified") no es un script de tests.
    const placeholder = (s) => s === 'test' && /no test specified/i.test(String(scripts.test));
    const run = (s) => (s in scripts && !placeholder(s) ? (s === 'test' ? `${pm} test` : `${pm} run ${s}`) : null);
    const testRunner = 'vitest' in deps ? 'vitest' : 'jest' in deps ? 'jest' : 'mocha' in deps ? 'mocha'
      : /node\s+--test/.test(scripts.test ?? '') ? 'node:test' : null;
    const coverage = run('coverage') ?? run('test:coverage');
    const reporte = coverage ? reporteCoberturaNode(root, p.dir, p.json, [scripts.coverage, scripts['test:coverage']].filter(Boolean)) : null;
    projects.push({
      name: p.json.name ?? (p.dir === '.' ? posix.basename(toPosix(resolve(root))) : posix.basename(p.dir)),
      root: p.dir,
      kind: isWeb ? 'api' : (p.json.main || p.json.exports) ? 'library' : 'tooling',
      stack: 'node',
      entry: p.path,
      testRunner,
      packageManager: pm,
      commands: {
        build: run('build'),
        test: run('test'),
        e2e: run('test:e2e') ?? run('e2e'),
        lint: run('lint'),
        format: run('format:check') ?? null,
        coverage,
      },
      coverageReport: reporte?.ruta ?? null,
      // Solo para las notas de detect; no va al perfil.
      ...(reporte && !reporte.seguro ? { reporteSupuesto: true } : {}),
    });
  }
  return projects;
}

// Dos proyectos con el mismo nombre no se distinguen en --project ni en el reporte del gate. Al repetido se
// le agrega su carpeta (o el stack, si está en la raíz); si aún así se repite, un número.
export function nombresUnicos(projects, notes = []) {
  const contar = () => projects.reduce((m, p) => m.set(p.name, (m.get(p.name) ?? 0) + 1), new Map());
  const original = new Map(projects.map((p) => [p, p.name]));
  let veces = contar();
  for (const p of projects) if (veces.get(p.name) > 1) p.name = p.root === '.' ? `${p.name}-${p.stack}` : `${p.name}@${p.root}`;
  veces = contar();
  for (const p of projects) if (veces.get(p.name) > 1) p.name = `${p.name}-${p.stack}`;
  const usados = new Set();
  for (const p of projects) {
    let nombre = p.name;
    for (let i = 2; usados.has(nombre); i++) nombre = `${p.name}-${i}`;
    p.name = nombre;
    usados.add(nombre);
  }
  for (const p of projects) {
    if (p.name !== original.get(p)) notes.push(`Nombre de proyecto repetido: "${original.get(p)}" (${p.root}) se propone como "${p.name}" para que --project y el reporte del gate lo distingan. Puedes cambiarlo al confirmar el perfil, sin repetir nombres.`);
  }
  return projects;
}

// ───────────────────────────── zonas (v1 legacy, v2 clean, ...) ─────────────────────────────

function versionMarker(segments) {
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const whole = seg.match(VERSION_SEGMENT);
    if (whole) return { index: i, version: Number(whole[1]), kind: 'folder' };
    const token = seg.match(VERSION_TOKEN);
    if (token) {
      const end = token.index + token[0].length;
      return { index: i, version: Number(token[2]), kind: 'token', prefix: seg.slice(0, end), open: Boolean(token[3]) };
    }
  }
  return null;
}

function layerOf(name) {
  for (const [layer, re] of Object.entries(LAYER_NAMES)) if (re.test(name)) return layer;
  return null;
}

// "Domain" o "CleanArchitecture.Domain" / "MyApi.Infrastructure" (último token del nombre del proyecto).
const layerOfSegment = (s) => layerOf(s) ?? layerOf(s.split(/[.\-_]/).pop());

function routeVersionsInFile(abs) {
  let size = 0;
  try { size = statSync(abs).size; } catch { return []; }
  if (size > MAX_SOURCE_BYTES) return [];
  const text = readText(abs) ?? '';
  const found = [];
  for (const line of text.split(/\r?\n/)) {
    if (!ROUTE_CONTEXT.test(line)) continue;
    for (const m of line.matchAll(ROUTE_VERSION_LITERAL)) {
      const prefix = `/${m[1].replace(/^\/+/, '')}`;
      found.push({ version: Number(m[2]), prefix });
    }
  }
  return found;
}

function detectZones(root, project, allFiles) {
  const ext = SOURCE_EXT[project.stack];
  const files = allFiles.filter((f) => isUnder(f, project.root) && ext.test(f) && !/\.d\.ts$/i.test(f));
  const rel = (f) => (project.root === '.' ? f : f.slice(project.root.length + 1));
  const abs = (r) => joinRel(project.root, r);
  const versionZones = new Map();
  const sharedGlobs = new Set();
  const rest = [];
  const notes = [];

  const zoneFor = (v) => {
    if (!versionZones.has(v)) {
      versionZones.set(v, {
        paths: new Set(), layers: { domain: new Set(), application: new Set(), infrastructure: new Set(), presentation: new Set() },
        prefixes: new Set(), files: 0,
      });
    }
    return versionZones.get(v);
  };

  // "shared" solo tiene sentido entre zonas versionadas (código que usan v1 y v2). En un repo de una sola
  // zona, Domain/SharedKernel o Api/Common son parte de su capa, no una zona aparte.
  const hasVersionZones = files.some((f) => versionMarker(rel(f).split('/').slice(0, -1)));

  for (const f of files) {
    const segments = rel(f).split('/').slice(0, -1);
    const isTest = segments.some((s) => TEST_SEGMENT.test(s));
    const marker = versionMarker(segments);
    const routes = routeVersionsInFile(join(root, f));
    if (marker) {
      const z = zoneFor(marker.version);
      z.files++;
      const parent = segments.slice(0, marker.index).join('/') || '.';
      if (marker.kind === 'folder') {
        z.paths.add(abs(joinRel(parent, `${segments[marker.index]}/**`)));
      } else {
        const glob = marker.open ? `${marker.prefix}*` : segments[marker.index];
        z.paths.add(abs(joinRel(parent, `${glob}/**`)));
      }
      for (const r of routes) if (r.version === marker.version) z.prefixes.add(r.prefix.replace(/(\/v\d+).*$/i, '$1'));
      if (!isTest) {
        let layer = null;
        let upTo = -1;
        if (marker.kind === 'token') {
          const tail = segments[marker.index].slice(marker.prefix.length).split(/[.\-_]/).filter(Boolean);
          layer = tail.length ? layerOf(tail[tail.length - 1]) : null;
          upTo = marker.index;
        }
        for (let i = marker.index + 1; !layer && i < segments.length; i++) {
          layer = layerOf(segments[i]);
          upTo = i;
        }
        if (layer) z.layers[layer].add(abs(`${segments.slice(0, upTo + 1).join('/')}/**`));
      }
      continue;
    }
    const sharedIdx = segments.findIndex((s) => SHARED_NAME.test(s) || SHARED_NAME.test(s.split(/[.\-_]/).pop()));
    if (hasVersionZones && sharedIdx >= 0 && sharedIdx <= 1 && !isTest) {
      sharedGlobs.add(abs(`${segments.slice(0, sharedIdx + 1).join('/')}/**`));
      continue;
    }
    rest.push({ file: f, segments, isTest, routes });
  }

  const zones = [];
  for (const [v, z] of [...versionZones.entries()].sort((a, b) => b[0] - a[0])) {
    const layerCount = Object.values(z.layers).filter((s) => s.size).length;
    const architecture = layerCount >= 2 ? 'clean' : 'legacy';
    const confidence = layerCount >= 3 ? 'high' : layerCount === 2 ? 'medium' : 'low';
    const prefixes = z.prefixes.size ? sortUnique(z.prefixes) : [`/v${v}`, `/api/v${v}`];
    const zone = {
      id: `v${v}`,
      architecture,
      paths: sortUnique(z.paths),
      routePrefixes: prefixes,
      confidence,
      evidence: [
        `${z.files} archivos bajo carpetas o proyectos marcados como v${v}`,
        `capas detectadas: ${Object.entries(z.layers).filter(([, s]) => s.size).map(([k]) => k).join(', ') || 'ninguna'}`,
      ],
    };
    if (architecture === 'clean') {
      zone.layers = Object.fromEntries(Object.entries(z.layers).map(([k, s]) => [k, sortUnique(s)]));
    }
    zones.push(zone);
  }

  if (sharedGlobs.size) {
    zones.push({
      id: 'shared', architecture: 'shared', paths: sortUnique(sharedGlobs), routePrefixes: [], confidence: 'medium',
      evidence: ['carpetas o proyectos con nombre Shared/Common/SharedKernel/BuildingBlocks'],
    });
  }

  if (rest.length) {
    const versionsSeen = new Map();
    for (const r of rest) for (const rv of r.routes) versionsSeen.set(rv.version, (versionsSeen.get(rv.version) ?? 0) + 1);
    const ownVersions = [...versionsSeen.keys()].filter((v) => !versionZones.has(v)).sort((a, b) => a - b);
    for (const r of rest) {
      const foreign = [...new Set(r.routes.map((x) => x.version))].filter((v) => versionZones.has(v));
      if (foreign.length) notes.push(`${r.file} declara rutas v${foreign.join(', v')} fuera de su zona (probable composition root compartido: revisar).`);
    }
    const layerGlobs = { domain: new Set(), application: new Set(), infrastructure: new Set(), presentation: new Set() };
    for (const r of rest) {
      if (r.isTest) continue;
      const idx = r.segments.findIndex((s) => layerOfSegment(s));
      if (idx >= 0) layerGlobs[layerOfSegment(r.segments[idx])].add(abs(`${r.segments.slice(0, idx + 1).join('/')}/**`));
    }
    const layerHits = new Set(Object.entries(layerGlobs).filter(([, s]) => s.size).map(([k]) => k));
    const clean = layerHits.size >= 3 && layerHits.has('domain') && layerHits.has('application');
    const id = ownVersions.length === 1 ? `v${ownVersions[0]}` : ownVersions.length > 1 ? 'legacy' : 'main';
    const prefixes = [];
    for (const r of rest) for (const rv of r.routes) if (ownVersions.includes(rv.version)) prefixes.push(rv.prefix.replace(/(\/v\d+).*$/i, '$1'));
    const zone = {
      id,
      architecture: clean ? 'clean' : 'legacy',
      catchAll: true,
      paths: [abs('**')],
      routePrefixes: sortUnique(prefixes),
      confidence: clean && layerHits.size === 4 ? 'high' : ownVersions.length || clean ? 'medium' : 'low',
      evidence: [
        `${rest.length} archivos fuera de zonas versionadas`,
        ownVersions.length ? `rutas encontradas con versión: v${ownVersions.join(', v')}` : 'sin rutas versionadas',
        `capas detectadas: ${[...layerHits].sort().join(', ') || 'ninguna'}`,
      ],
    };
    if (clean) zone.layers = Object.fromEntries(Object.entries(layerGlobs).map(([k, s]) => [k, sortUnique(s)]));
    zones.push(zone);
  }

  const cleanZones = zones.filter((z) => z.architecture === 'clean');
  const best = cleanZones.filter((z) => /^v\d+$/.test(z.id)).sort((a, b) => Number(b.id.slice(1)) - Number(a.id.slice(1)))[0] ?? cleanZones[0];
  if (best) best.defaultForNew = true;
  else notes.push(`${project.name}: no hay zona clean; decidir a mano dónde van los endpoints nuevos.`);

  const crossZoneRules = [];
  for (const from of zones) {
    for (const to of zones) {
      if (from === to || to.architecture === 'shared' || from.architecture === 'shared') continue;
      if (from.architecture === 'clean') {
        crossZoneRules.push({ from: from.id, to: to.id, allowed: false, reason: 'Una zona clean no depende de otra zona; si necesita algo, se crea un puerto y un adaptador (anti-corruption layer).' });
      } else if (to.architecture === 'clean') {
        crossZoneRules.push({ from: from.id, to: to.id, allowed: 'with-review', reason: `Strangler: ${from.id} solo puede delegar en los casos de uso de ${to.id} (capa application), nunca en su dominio o infraestructura.` });
      }
    }
  }
  return { zones, crossZoneRules, notes };
}

// ───────────────────────────── documentación y sprints ─────────────────────────────

function inferSprintPattern(names) {
  if (!names.length) return { template: null, regex: null, examples: [] };
  const counts = new Map();
  for (const n of names) {
    let i = 0;
    const t = n.replace(/\d+/g, () => `{n${++i}}`);
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  const [template] = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  const regex = `^${template.split(/\{n\d+\}/).map(escapeRe).join('(\\d+)')}$`;
  return { template, regex, examples: names.slice(0, 5), variants: counts.size };
}

function inferHuPattern(names) {
  const parsed = names.map((n) => n.match(/^([A-Za-z]+[-_ ]?)(\d+)([-_ ].*)?$/)).filter(Boolean);
  if (!parsed.length) return { template: 'HU-{id}-{slug}', regex: '^HU-(\\d+)(?:[-_ ].*)?$', examples: [] };
  const counts = new Map();
  for (const m of parsed) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
  const [prefix] = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  const withSlug = parsed.filter((m) => m[1] === prefix && m[3]);
  const sepChar = withSlug.length ? withSlug[0][3][0] : '-';
  return {
    template: withSlug.length ? `${prefix}{id}${sepChar}{slug}` : `${prefix}{id}`,
    regex: `^${escapeRe(prefix)}(\\d+)(?:[-_ ].*)?$`,
    examples: parsed.map((m) => m[0]).slice(0, 5),
  };
}

// Convención del kit HU para los documentos de trabajo de cada HU: fuera de git y por sprint.
const KIT_DOCS_ROOT = 'docs/local';
const KIT_DOCS = {
  sprintDir: { template: 'sprint-{n1}_{n2}_{n3}', regex: '^sprint-(\\d+)_(\\d+)_(\\d+)$', examples: [] },
  huDir: { template: 'HU-{id}', regex: '^HU-(\\d+)(?:[-_ ].*)?$', examples: [] },
};

function sprintsUnder(dirs, docsRoot) {
  return dirs.filter((d) => dirOf(d) === docsRoot).map((d) => posix.basename(d)).filter((n) => /sprint/i.test(n));
}

function inferDocs(dirs, docsRoot, sprintNames, warnings) {
  const sprintDir = inferSprintPattern(sprintNames);
  if (sprintDir.variants > 1) warnings.push('Los nombres de sprint no siguen un único formato; se tomó el más frecuente.');
  delete sprintDir.variants;
  const huNames = dirs
    .filter((d) => sprintNames.some((s) => dirOf(d) === `${docsRoot}/${s}`))
    .map((d) => posix.basename(d));
  return { root: docsRoot, sprintDir, huDir: inferHuPattern(huNames), aiSubdir: '_ai', warnings };
}

function kitDocs(warnings, motivo) {
  warnings.push(`${motivo} Se propone la convención del kit HU: ${KIT_DOCS_ROOT}/sprint-{n1}_{n2}_{n3}/HU-{id}, fuera de git (hu-dir --create la agrega a .git/info/exclude).`);
  return { root: KIT_DOCS_ROOT, sprintDir: { ...KIT_DOCS.sprintDir, examples: [] }, huDir: { ...KIT_DOCS.huDir, examples: [] }, aiSubdir: '_ai', warnings };
}

function detectDocs(root, dirs) {
  const warnings = [];
  // Si el kit ya se usó en este repo, docs/local tiene carpetas de sprint: se respeta lo que hay.
  const localSprints = sprintsUnder(dirs, KIT_DOCS_ROOT);
  if (localSprints.length) return inferDocs(dirs, KIT_DOCS_ROOT, localSprints, warnings);
  const candidates = dirs.filter((d) => /^(docs?|documentation|documentacion)$/i.test(posix.basename(d)))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  const docsRoot = candidates[0] ?? null;
  if (!docsRoot) return kitDocs(warnings, 'No se encontró carpeta docs/.');
  if (candidates.length > 1) warnings.push(`Hay varias carpetas de docs (${candidates.join(', ')}); se eligió ${docsRoot}.`);
  const sprintNames = sprintsUnder(dirs, docsRoot);
  if (!sprintNames.length) return kitDocs(warnings, `No hay carpetas de sprint en ${docsRoot}/.`);
  // Se adopta la convención del repo: los documentos del kit van a quedar junto a los que el equipo versiona.
  let versionada = false;
  try {
    versionada = execFileSync('git', ['ls-files', '--', docsRoot], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() !== '';
  } catch { /* sin git */ }
  warnings.push(`La carpeta ${docsRoot}/ tiene carpetas de sprint${versionada ? ' versionadas en git' : ''}: se adopta esa convención para la carpeta de cada HU. hu-dir --create deja fuera de git (en .git/info/exclude) los documentos de trabajo del kit (0X-*.md) y la carpeta _ai de cada HU, para que no entren en un commit ni en el PR. Si prefieres no mezclarlos con los docs del repo, usa docs.root "${KIT_DOCS_ROOT}" (fuera de git).`);
  return inferDocs(dirs, docsRoot, sprintNames, warnings);
}

// Excluye de git una carpeta de trabajo local sin tocar el .gitignore del repo. Devuelve qué hizo, o null
// si no hay git. Se comprueba con un archivo sonda porque, con carpetas, git check-ignore puede engañar.
function ensureGitExcluded(root, relDir) {
  const opts = { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] };
  let exclude; let prefix;
  try {
    // --git-path resuelve el exclude común también desde un worktree (git no lee el del worktree).
    exclude = resolve(root, execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], opts).toString().trim());
    prefix = execFileSync('git', ['rev-parse', '--show-prefix'], opts).toString().trim();
  } catch { return null; }
  const probe = `${relDir}/.hu-kit-sonda`;
  const probeAbs = resolve(root, probe);
  try {
    mkdirSync(dirname(probeAbs), { recursive: true });
    writeFileSync(probeAbs, '');
    try { execFileSync('git', ['check-ignore', '-q', probe], opts); return 'ya ignorada por git'; } catch { /* no ignorada */ }
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(exclude, `\n# Kit HU: documentos de trabajo locales (no se versionan)\n/${prefix}${relDir}/\n`);
    return 'agregada a .git/info/exclude';
  } catch { return null; } finally { rmSync(probeAbs, { force: true }); }
}

// Patrón de .gitignore que nombra una ruta literal (sin comodines).
const literalGitignore = (p) => p.replace(/[\\*?[\]]/g, '\\$&');

// Excluye de git los documentos de trabajo del kit dentro de la carpeta de una HU que vive en una carpeta de
// docs versionada: 0X-*.md (preanálisis, análisis, plan y cierre) y la subcarpeta _ai. El resto de la carpeta
// de la HU sigue versionable. Devuelve qué hizo, o null si no hay git. Se comprueba con dos archivos sonda.
function ensureHuDocsExcluded(root, relDir, aiSubdir) {
  const opts = { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] };
  let exclude; let prefix;
  try {
    exclude = resolve(root, execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], opts).toString().trim());
    prefix = execFileSync('git', ['rev-parse', '--show-prefix'], opts).toString().trim();
  } catch { return null; }
  const sondas = [`${relDir}/00-hu-kit-sonda.md`, `${relDir}/${aiSubdir}/.hu-kit-sonda`];
  const creadas = [];
  try {
    for (const s of sondas) {
      const abs = resolve(root, s);
      mkdirSync(dirname(abs), { recursive: true });
      if (!existsSync(abs)) { writeFileSync(abs, ''); creadas.push(abs); }
    }
    const ignorada = (s) => { try { execFileSync('git', ['check-ignore', '-q', s], opts); return true; } catch { return false; } };
    if (sondas.every(ignorada)) return 'ya ignorada por git';
    const base = `/${literalGitignore(`${prefix}${relDir}`)}`;
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(exclude, `\n# Kit HU: documentos de trabajo de la HU (no se versionan)\n${base}/0[0-9]-*.md\n${base}/${literalGitignore(aiSubdir)}/\n`);
    return 'agregada a .git/info/exclude';
  } catch { return null; } finally { for (const abs of creadas) rmSync(abs, { force: true }); }
}

// Con --create: la carpeta de la HU queda fuera de git. Bajo docs/local, toda esa carpeta; en una carpeta de
// docs versionada del repo, solo los documentos de trabajo del kit y _ai.
function excluirDeGit(root, docs, path) {
  const local = docs.root === KIT_DOCS_ROOT || docs.root.startsWith(`${KIT_DOCS_ROOT}/`);
  return (local ? ensureGitExcluded(root, KIT_DOCS_ROOT) : ensureHuDocsExcluded(root, path, docs.aiSubdir || '_ai')) ?? 'sin git';
}

// ───────────────────────────── comandos ─────────────────────────────

function cmdDetect(root, flags) {
  const { files, dirs } = walk(root);
  const filesSet = new Set(files);
  let gitRoot = null;
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    gitRoot = toPosix(relative(resolve(root), resolve(top))) || '.';
  } catch { /* sin git */ }

  const projects = [...detectDotnet(root, files, filesSet), ...detectNode(root, files, filesSet)]
    .filter((p) => !(p.stack === 'node' && p.kind === 'tooling' && files.some((f) => /\.csproj$/i.test(f) && isUnder(f, p.root))));
  const notes = [];
  nombresUnicos(projects, notes);
  for (const p of projects) {
    if (!p.commands.test) { delete p.reporteSupuesto; continue; }
    if (p.stack === 'dotnet') {
      const c = coberturaDotnet(p);
      notes.push(`${p.name}: para el paso coverage del gate (cobertura mínima del equipo), agrega commands.coverage, por ejemplo "${c.comando}" (necesita el paquete ${c.paquete} en los proyectos de test), y coverageReport "${c.reporte}".`);
    } else if (!p.commands.coverage) {
      notes.push(`${p.name}: sin script coverage ni test:coverage; para el paso coverage del gate agrega uno (por ejemplo "vitest run --coverage" con el reporter json-summary o lcov) y coverageReport.`);
    } else if (p.reporteSupuesto) {
      notes.push(`${p.name}: confirma que ${p.commands.coverage} deja ${p.coverageReport} (reporter lcov) o corrige coverageReport (coverage/coverage-summary.json con el reporter json-summary).`);
    }
    delete p.reporteSupuesto;
  }
  for (const p of projects) {
    const { zones, crossZoneRules, notes: n } = detectZones(root, p, files);
    p.zones = zones;
    p.crossZoneRules = crossZoneRules;
    p.openapiSpecs = files.filter((f) => isUnder(f, p.root) && /(^|\/)(openapi|swagger)[^/]*\.(ya?ml|json)$/i.test(f));
    if (p.kind === 'api' && !p.openapiSpecs.length) {
      notes.push(`${p.name}: no hay contrato OpenAPI versionado; generarlo en build (ver skill api-practices, references/openapi-generation.md).`);
    }
    const versioned = zones.filter((z) => z.architecture !== 'shared');
    if (p.openapiSpecs.length === 1 && versioned.some((z) => z.architecture === 'clean') && versioned.some((z) => z.architecture === 'legacy')) {
      notes.push(`${p.name}: un solo contrato (${p.openapiSpecs[0]}) para zonas clean y legacy; soportado: el lint separa por ruta y por uso de components.`);
    }
    notes.push(...n);
  }
  const apiProjects = projects.filter((p) => p.kind === 'api');
  if (!projects.length) notes.push('No se detectó ningún proyecto .NET ni Node.');
  if (apiProjects.length > 1) notes.push(`Hay ${apiProjects.length} proyectos API: confirmar cuál corresponde a cada HU.`);

  // El esquema vive en el plugin; solo se referencia si el repo tiene una copia local en .ai/schemas.
  const schemaLocal = existsSync(resolve(root, '.ai/schemas/repo-profile.schema.json'));
  const profile = {
    ...(schemaLocal ? { $schema: './schemas/repo-profile.schema.json' } : {}),
    version: 1,
    confirmed: false,
    generatedAt: typeof flags.now === 'string' ? flags.now : new Date().toISOString(),
    workspaceRoot: '.',
    gitRoot,
    docs: detectDocs(root, dirs),
    projects,
    notes,
  };
  const out = typeof flags.out === 'string' ? flags.out : '.ai/repo-profile.proposed.json';
  const outAbs = resolve(root, out);
  mkdirSync(dirOf(toPosix(outAbs)), { recursive: true });
  writeFileSync(outAbs, `${JSON.stringify(profile, null, 2)}\n`);
  return print({
    written: toPosix(relative(resolve(root), outAbs)),
    workspaceRoot: toPosix(resolve(root)),
    gitRoot,
    docsRoot: profile.docs.root,
    docsWarnings: profile.docs.warnings,
    projects: projects.map((p) => ({ name: p.name, root: p.root, stack: p.stack, kind: p.kind, zones: p.zones.map((z) => `${z.id}:${z.architecture}${z.defaultForNew ? '*' : ''}`) })),
    notes,
    next: 'Revisar el perfil propuesto y guardarlo como .ai/repo-profile.json con "confirmed": true.',
  });
}

function loadProfile(root, flags) {
  const path = typeof flags.profile === 'string' ? flags.profile : '.ai/repo-profile.json';
  let abs = resolve(root, path);
  const proposed = resolve(root, '.ai/repo-profile.proposed.json');
  if (!existsSync(abs) && existsSync(proposed)) {
    if (!flags['allow-unconfirmed']) {
      print({ error: 'Solo hay un perfil propuesto (.ai/repo-profile.proposed.json). Un humano debe revisarlo y guardarlo como .ai/repo-profile.json con "confirmed": true.' }, 2);
      return null;
    }
    abs = proposed;
  }
  const profile = readJson(abs);
  if (!profile) { print({ error: `No existe o no es JSON válido: ${path}. Ejecutar 'repo.mjs detect' primero.` }, 1); return null; }
  if (!profile.confirmed && !flags['allow-unconfirmed']) {
    print({ error: 'El perfil no está confirmado por un humano (confirmed=false). No se infiere nada sin confirmación.' }, 2);
    return null;
  }
  return profile;
}

function projectOfFile(profile, file) {
  return [...profile.projects].filter((p) => isUnder(file, p.root)).sort((a, b) => b.root.length - a.root.length)[0] ?? null;
}

function zoneOfFile(profile, file) {
  const project = projectOfFile(profile, file);
  if (!project) return { project: null, zone: null };
  const zone = project.zones.find((z) => matchesAny(file, z.paths)) ?? null;
  let layer = null;
  if (zone?.layers) for (const [k, globs] of Object.entries(zone.layers)) if (matchesAny(file, globs)) { layer = k; break; }
  return { project, zone, layer };
}

function zoneOfRoute(profile, route) {
  const norm = `/${route.replace(/^\/+/, '').replace(/\/+$/, '')}`.toLowerCase();
  const hits = [];
  for (const p of profile.projects) {
    for (const z of p.zones) {
      for (const prefix of z.routePrefixes) {
        const pre = prefix.toLowerCase();
        if (norm === pre || norm.startsWith(`${pre}/`)) hits.push({ project: p, zone: z, prefix: pre });
      }
    }
  }
  hits.sort((a, b) => b.prefix.length - a.prefix.length);
  if (!hits.length) return { status: 'unknown-route' };
  const top = hits.filter((h) => h.prefix.length === hits[0].prefix.length);
  if (new Set(top.map((h) => `${h.project.name}:${h.zone.id}`)).size > 1) return { status: 'ambiguous', candidates: top.map((h) => `${h.project.name}:${h.zone.id}`) };
  return { status: 'ok', ...top[0] };
}

// Ruta relativa al workspace para un argumento del usuario, sin importar desde dónde se ejecute:
// 1) si existe relativa al cwd, se usa esa; 2) si existe relativa a la raíz, esa;
// 3) si no existe (archivo por crear): relativa a la raíz cuando su primer segmento es una carpeta de la
//    raíz (p. ej. "API_repo/..."), si no relativa al cwd.
function toWorkspacePath(root, input) {
  const rel = (abs) => toPosix(relative(root, abs)) || '.';
  if (isAbsolute(input)) return rel(input);
  const fromCwd = resolve(process.cwd(), input);
  const fromRoot = resolve(root, input);
  if (existsSync(fromCwd)) return rel(fromCwd);
  if (existsSync(fromRoot)) return rel(fromRoot);
  const first = input.split(/[\\/]/)[0];
  return rel(first && existsSync(join(root, first)) ? fromRoot : fromCwd);
}

const ROOT_MARKERS = ['.ai/repo-profile.json', '.ai/repo-profile.proposed.json', '.ai/scripts/repo.mjs'];

function discoverRoot(start) {
  let dir = resolve(start);
  for (;;) {
    if (ROOT_MARKERS.some((m) => existsSync(join(dir, m)))) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function cmdZoneOf(root, positional, flags) {
  const profile = loadProfile(root, flags);
  if (!profile) return null;
  // En Git Bash, un argumento que empieza con "/" se convierte en ruta de Windows: usar --route v2/orders.
  const inputs = [...positional.map((p) => ({ p, route: false })), ...(typeof flags.route === 'string' ? [{ p: flags.route, route: true }] : [])];
  if (!inputs.length) return print({ error: 'Uso: zone-of <archivo | /ruta/http>... | --route v2/orders' }, 1);
  const results = [];
  let needsHuman = false;
  let inventory = null;
  const versioned = profile.projects.flatMap((p) => p.zones.filter((z) => z.architecture !== 'shared').map((z) => ({ project: p, zone: z })));
  for (const { p, route } of inputs) {
    const input = p.replace(/^(GET|POST|PUT|DELETE|PATCH)\s+/i, '');
    const looksRoute = route || input !== p || (input.startsWith('/') && !existsSync(input));
    if (looksRoute) {
      // 1) prefijo de zona del perfil (/v2, /api/v1); 2) inventario de endpoints; 3) repo de una sola zona.
      const r = zoneOfRoute(profile, input);
      if (r.status === 'ok') {
        results.push({ input, kind: 'route', project: r.project.name, zone: r.zone.id, architecture: r.zone.architecture, matchedBy: 'prefix', matchedPrefix: r.prefix });
        continue;
      }
      inventory ??= routeInventory(root, profile);
      const hits = inventory.filter((e) => templateMatches(e.route, input) && e.zone);
      const zonesHit = sortUnique(hits.map((h) => h.zone));
      if (zonesHit.length === 1) {
        const { project, zone } = versioned.find((v) => v.zone.id === zonesHit[0]) ?? {};
        results.push({ input, kind: 'route', project: project?.name ?? null, zone: zonesHit[0], architecture: zone?.architecture ?? null, matchedBy: 'inventory', endpoints: hits.map((h) => `${h.method} ${h.route} @ ${h.file}:${h.line}`) });
      } else if (zonesHit.length > 1) {
        needsHuman = true;
        results.push({ input, kind: 'route', status: 'ambiguous', candidates: zonesHit });
      } else if (versioned.length === 1) {
        results.push({ input, kind: 'route', project: versioned[0].project.name, zone: versioned[0].zone.id, architecture: versioned[0].zone.architecture, matchedBy: 'single-zone', exists: false });
      } else {
        needsHuman = true;
        results.push({ input, kind: 'route', status: r.status, candidates: r.candidates ?? [] });
      }
      continue;
    }
    const file = toWorkspacePath(root, input);
    if (file.startsWith('../')) {
      needsHuman = true;
      results.push({ input, kind: 'file', status: 'outside-workspace', resolved: file });
      continue;
    }
    const { project, zone, layer } = zoneOfFile(profile, file);
    if (!zone) needsHuman = true;
    results.push({ input: file, kind: 'file', project: project?.name ?? null, zone: zone?.id ?? null, architecture: zone?.architecture ?? null, layer });
  }
  return print({ results }, needsHuman ? 2 : 0);
}

const HTTP = 'Get|Post|Put|Delete|Patch';

// En attribute routing de ASP.NET, una plantilla que empieza con "/" o "~/" ignora la ruta del controlador.
// En minimal APIs y Express, "/{id}" dentro de un grupo sigue siendo relativo al grupo.
function combineRoute(prefix, template, attributeRouting = false) {
  if (attributeRouting && /^~?\//.test(template ?? '')) prefix = '';
  const joined = [prefix ?? '', (template ?? '').replace(/^~/, '')].join('/');
  const clean = joined.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return clean.startsWith('/') ? clean || '/' : `/${clean}`;
}

function extractDotnetRoutes(text) {
  const routes = [];
  const groups = {};
  let pendingRoute = null;
  let classRoute = null;
  let className = null;
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    const route = line.match(/\[Route\(\s*"([^"]*)"/);
    const cls = line.match(/\bclass\s+(\w+)/);
    const http = line.match(new RegExp(`\\[Http(${HTTP})(?:\\(\\s*"([^"]*)")?`));
    if (cls) {
      className = cls[1];
      classRoute = pendingRoute != null ? pendingRoute.replace(/\[controller\]/gi, className.replace(/Controller$/, '')) : null;
      pendingRoute = null;
    } else if (route && !http) {
      pendingRoute = route[1];
    }
    if (http) {
      const template = http[2] ?? pendingRoute ?? '';
      pendingRoute = null;
      routes.push({ method: http[1].toUpperCase(), route: combineRoute(classRoute ?? '', template.replace(/\[controller\]/gi, (className ?? '').replace(/Controller$/, '')), true), line: i + 1 });
    }
    for (const g of line.matchAll(/(?:var|const|RouteGroupBuilder)\s+(\w+)\s*=\s*([\w.]+?)\s*\.\s*MapGroup\(\s*"([^"]*)"/g)) {
      const base = g[2].split('.').pop();
      groups[g[1]] = combineRoute(groups[base] ?? '', g[3]);
    }
    for (const m of line.matchAll(new RegExp(`(\\w+)\\s*\\.\\s*Map(${HTTP})\\(\\s*"([^"]*)"`, 'g'))) {
      routes.push({ method: m[2].toUpperCase(), route: combineRoute(groups[m[1]] ?? '', m[3]), line: i + 1 });
    }
  });
  return routes;
}

function extractNodeRoutes(text) {
  const routes = [];
  let classRoute = null;
  text.split(/\r?\n/).forEach((line, i) => {
    const ctrl = line.match(/@Controller\(\s*(?:['"`]([^'"`]*)['"`])?/);
    if (ctrl) classRoute = ctrl[1] ?? '';
    const deco = line.match(new RegExp(`@(${HTTP})\\(\\s*(?:['"\`]([^'"\`]*)['"\`])?`));
    if (deco) routes.push({ method: deco[1].toUpperCase(), route: combineRoute(classRoute ?? '', deco[2] ?? ''), line: i + 1 });
    for (const m of line.matchAll(/\b(app|server|api|fastify|routes|\w*[Rr]outer)\s*\.\s*(get|post|put|delete|patch)\s*\(\s*(['"`])(\/[^'"`]*)\3/g)) {
      routes.push({ method: m[2].toUpperCase(), route: combineRoute('', m[4]), line: i + 1 });
    }
  });
  return routes;
}

// "/api/orders/{id:guid}" coincide con "/api/orders/123" o con "api/orders/{id}". "{*rest}" acepta el resto.
function templateMatches(template, route) {
  const t = template.toLowerCase().split('/').filter(Boolean);
  const r = route.toLowerCase().replace(/[?#].*$/, '').split('/').filter(Boolean);
  for (let i = 0; i < t.length; i++) {
    if (/^\{\*/.test(t[i])) return true;
    if (i >= r.length) return false;
    const param = (s) => /^\{.*\}$/.test(s) || s.startsWith(':');
    if (param(t[i]) || param(r[i])) continue;
    if (t[i] !== r[i]) return false;
  }
  return t.length === r.length;
}

function cmdRoutes(root, flags) {
  const profile = loadProfile(root, flags);
  if (!profile) return null;
  const out = routeInventory(root, profile).filter((e) => !flags.zone || flags.zone === e.zone || flags.zone === e.routeZone);
  return print({
    source: 'static',
    warning: 'Inventario estático: puede omitir rutas armadas dinámicamente. La referencia final es el OpenAPI generado o el inventario en runtime.',
    count: out.length,
    routes: out.map(({ routeZone, ...e }) => e),
  });
}

function routeInventory(root, profile) {
  const { files } = walk(root);
  const out = [];
  for (const project of profile.projects) {
    const ext = SOURCE_EXT[project.stack];
    for (const f of files.filter((x) => isUnder(x, project.root) && ext.test(x) && !/\.d\.ts$/i.test(x))) {
      if (f.split('/').some((s) => TEST_SEGMENT.test(s))) continue;
      const abs = join(root, f);
      if (statSync(abs).size > MAX_SOURCE_BYTES) continue;
      const text = readText(abs) ?? '';
      const found = project.stack === 'dotnet' ? extractDotnetRoutes(text) : extractNodeRoutes(text);
      if (!found.length) continue;
      const { zone } = zoneOfFile(profile, f);
      for (const r of found) {
        const byRoute = zoneOfRoute(profile, r.route);
        const routeZone = byRoute.status === 'ok' ? byRoute.zone.id : null;
        const entry = { method: r.method, route: r.route, file: f, line: r.line, zone: zone?.id ?? null, routeZone };
        if (routeZone && zone && routeZone !== zone.id) entry.mismatch = `la ruta pertenece a ${routeZone} pero el archivo está en ${zone.id}`;
        out.push(entry);
      }
    }
  }
  return out;
}

function slugify(s) {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

function cmdHuDir(root, positional, flags) {
  const profile = loadProfile(root, flags);
  if (!profile) return null;
  const id = positional[0];
  if (!id || !/^\d+$/.test(id)) return print({ error: 'Uso: hu-dir <id-numérico> [--iteration "..."] [--title "..."] [--create]' }, 1);
  const docs = profile.docs;
  if (!docs.root) return print({ status: 'needs-input', reason: 'docs.root no está definido en el perfil.' }, 2);

  const { dirs } = walk(resolve(root, docs.root));
  const huRe = docs.huDir.regex ? new RegExp(docs.huDir.regex) : null;
  const existing = huRe ? dirs.filter((d) => d.split('/').length <= 3 && (posix.basename(d).match(huRe)?.[1] === id)) : [];
  if (existing.length > 1) return print({ status: 'ambiguous', candidates: existing.map((d) => `${docs.root}/${d}`) }, 2);
  if (existing.length === 1) {
    const path = `${docs.root}/${existing[0]}`;
    const gitExclude = flags.create ? excluirDeGit(root, docs, path) : null;
    return print({ status: 'existing', path, aiDir: `${path}/${docs.aiSubdir}`, absPath: toPosix(resolve(root, path)), ...(gitExclude ? { gitExclude } : {}) });
  }

  if (typeof flags.iteration !== 'string') return print({ status: 'needs-input', reason: 'La HU no tiene carpeta y falta --iteration (System.IterationPath de Azure DevOps) para ubicar el sprint.' }, 2);
  if (!docs.sprintDir.template) return print({ status: 'needs-input', reason: 'docs.sprintDir.template no está definido en el perfil.' }, 2);
  const leaf = flags.iteration.split(/[\\/]/).filter(Boolean).pop() ?? '';
  const nums = leaf.match(/\d+/g) ?? [];
  const slots = docs.sprintDir.template.match(/\{n\d+\}/g) ?? [];
  if (nums.length !== slots.length) {
    return print({ status: 'needs-input', reason: `El sprint "${leaf}" tiene ${nums.length} números y la plantilla ${docs.sprintDir.template} espera ${slots.length}.` }, 2);
  }
  const sprint = docs.sprintDir.template.replace(/\{n(\d+)\}/g, (_, k) => nums[Number(k) - 1]);
  const slug = typeof flags.title === 'string' ? slugify(flags.title) : '';
  let huName = docs.huDir.template.replace('{id}', id);
  huName = slug ? huName.replace('{slug}', slug) : huName.replace(/[-_ ]?\{slug\}/, '');
  const path = `${docs.root}/${sprint}/${huName}`;
  let gitExclude;
  if (flags.create) {
    mkdirSync(resolve(root, path, docs.aiSubdir), { recursive: true });
    gitExclude = excluirDeGit(root, docs, path);
  }
  return print({ status: flags.create ? 'created' : 'new', path, aiDir: `${path}/${docs.aiSubdir}`, absPath: toPosix(resolve(root, path)), sprint, ...(gitExclude ? { gitExclude } : {}) });
}

// Globs que cubren todo lo que hay bajo `dir` salvo lo que capturan otras zonas.
// Necesario porque ni applyTo (Copilot) ni paths (Claude Code) admiten exclusiones.
function coverGlobs(files, dir, excludeGlobs) {
  const inside = files.filter((f) => isUnder(f, dir) && f !== dir);
  const excluded = inside.filter((f) => matchesAny(f, excludeGlobs));
  if (!excluded.length) return inside.length ? [dir === '.' ? '**' : `${dir}/**`] : [];
  if (excluded.length === inside.length) return [];
  const prefix = dir === '.' ? '' : `${dir}/`;
  const rels = inside.map((f) => f.slice(prefix.length));
  const childDirs = sortUnique(rels.filter((r) => r.includes('/')).map((r) => prefix + r.split('/')[0]));
  const directFiles = inside.filter((f) => !f.slice(prefix.length).includes('/') && !matchesAny(f, excludeGlobs));
  return [...childDirs.flatMap((d) => coverGlobs(files, d, excludeGlobs)), ...directFiles];
}

function cmdEmitRules(root, flags) {
  const profile = loadProfile(root, flags);
  if (!profile) return null;
  const { files } = walk(root);
  const written = [];
  const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  for (const project of profile.projects) {
    const cleanIds = project.zones.filter((z) => z.architecture === 'clean').map((z) => z.id);
    const sources = files.filter((f) => SOURCE_EXT[project.stack].test(f));
    for (const zone of project.zones) {
      const others = project.zones.filter((z) => z !== zone && !z.catchAll).flatMap((z) => z.paths);
      const globs = zone.catchAll ? coverGlobs(sources, project.root, others) : zone.paths;
      if (!globs.length) continue;
      const template = readText(join(TEMPLATES_DIR, `zone-${zone.architecture}.md`));
      if (template == null) return print({ error: `Falta la plantilla zone-${zone.architecture}.md en ${toPosix(TEMPLATES_DIR)}` }, 1);
      const forbidden = (project.crossZoneRules ?? []).filter((r) => r.from === zone.id && r.allowed === false).map((r) => r.to);
      const layers = zone.layers ? Object.entries(zone.layers).map(([k, v]) => `${k} = ${v.join(', ') || '—'}`).join('; ') : '—';
      const body = template
        .replaceAll('{{id}}', zone.id)
        .replaceAll('{{project}}', project.name)
        .replaceAll('{{paths}}', globs.join(', '))
        .replaceAll('{{routePrefixes}}', zone.routePrefixes.join(', ') || '—')
        .replaceAll('{{forbidden}}', forbidden.join(', ') || 'ninguna')
        .replaceAll('{{cleanZones}}', cleanIds.filter((c) => c !== zone.id).join(', ') || 'la zona clean')
        .replaceAll('{{layers}}', layers);
      const name = `zone-${slug(project.name)}-${slug(zone.id)}`;
      const header = 'Generado por repo.mjs emit-rules (kit HU) desde .ai/repo-profile.json. No editar a mano.';
      const copilot = [
        '---',
        `name: ${name}`,
        `description: "Reglas de la zona ${zone.id} (${zone.architecture}) de ${project.name}. ${header}"`,
        `applyTo: "${globs.join(',')}"`,
        '---',
        '',
        body,
      ].join('\n');
      const claude = ['---', 'paths:', ...globs.map((g) => `  - "${g}"`), '---', '', `<!-- ${header} -->`, '', body].join('\n');
      const outputs = [[`.github/instructions/${name}.instructions.md`, copilot]];
      if (flags.claude) outputs.push([`.claude/rules/${name}.md`, claude]);
      for (const [rel, content] of outputs) {
        mkdirSync(dirOf(toPosix(resolve(root, rel))), { recursive: true });
        writeFileSync(resolve(root, rel), content);
        written.push(rel);
      }
    }
  }
  return print({ written });
}

// ───────────────────────────── main ─────────────────────────────

export function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  const { positional, flags } = parseArgs(rest);
  const root = typeof flags.root === 'string' ? resolve(flags.root) : (discoverRoot(process.cwd()) ?? process.cwd());

  switch (command) {
    case 'detect': return cmdDetect(root, flags);
    case 'zone-of': return cmdZoneOf(root, positional, flags);
    case 'routes': return cmdRoutes(root, flags);
    case 'hu-dir': return cmdHuDir(root, positional, flags);
    case 'emit-rules': return cmdEmitRules(root, flags);
    default:
      return print({ error: 'Comandos: detect | zone-of | routes | hu-dir | emit-rules' }, 1);
  }
}

function esPrincipal() {
  try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (esPrincipal()) main();
