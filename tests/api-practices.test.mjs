import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawnSync, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL = resolve(HERE, '../plugins/hu/skills/api-practices');
const LINT = join(SKILL, 'scripts/lint-openapi.mjs');
const TEMPLATE = join(SKILL, 'assets/openapi-3.0-template.yaml');
const BAD = join(HERE, 'fixtures/openapi/bad.yaml');
const MIXED = join(HERE, 'fixtures/openapi/mixed-v1-v2.yaml');
const SINGLE = join(HERE, 'fixtures/openapi/single-doc.yaml');

const PROFILE = {
  version: 1, confirmed: true, workspaceRoot: '.',
  docs: { root: null, sprintDir: { template: null, regex: null, examples: [] }, huDir: { template: null, regex: null, examples: [] }, aiSubdir: '_ai' },
  projects: [{ name: 'api', root: 'API_repo', stack: 'dotnet', commands: {}, zones: [
    { id: 'v2', architecture: 'clean', paths: [], routePrefixes: ['/v2'], confidence: 'high', evidence: [] },
    { id: 'v1', architecture: 'legacy', paths: [], routePrefixes: ['/api/v1'], confidence: 'medium', evidence: [] },
  ] }],
};

function lint(cwd, ...args) {
  const r = spawnSync(process.execPath, [LINT, ...args], { cwd, encoding: 'utf8' });
  return { code: r.status, json: JSON.parse(r.stdout), stderr: r.stderr };
}

function withTmp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'lint-fx-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('la plantilla OpenAPI 3.0 cumple todo el ruleset', () => withTmp((cwd) => {
  const r = lint(cwd, '--spec', TEMPLATE);
  assert.equal(r.code, 0, JSON.stringify(r.json.violations));
  assert.equal(r.json.counts.blocking, 0);
}));

test('el spec malo dispara cada regla API-### bloqueante', () => withTmp((cwd) => {
  const r = lint(cwd, '--spec', BAD, '--max', '200');
  assert.equal(r.code, 1);
  const fired = new Set(r.json.violations.map((v) => v.rule));
  const expected = [
    'API-001-openapi-3-0', 'API-002-info-completa', 'API-003-servers-https', 'API-010-version-en-ruta',
    'API-011-rutas-kebab-case', 'API-012-sin-verbos-en-ruta', 'API-013-parametros-camelcase',
    'API-020-operationid-camelcase', 'API-021-summary-obligatorio', 'API-022-seguridad-efectiva',
    'API-023-respuestas-de-error', 'API-024-correlation-id', 'API-030-errores-problem-json',
    'API-031-exito-con-contenido', 'API-032-respuesta-objeto', 'API-033-media-types-json', 'API-034-ejemplos',
    'API-040-propiedades-camelcase', 'API-041-strings-acotados', 'API-042-arrays-acotados',
    'API-043-enteros-con-formato', 'API-044-enums-upper-snake', 'API-045-request-sin-propiedades-extra',
    'API-050-sin-api-key-en-query', 'API-051-esquemas-de-seguridad',
  ];
  const missing = expected.filter((rule) => !fired.has(rule));
  assert.deepEqual(missing, [], `reglas que no dispararon: ${missing.join(', ')}`);
}));

test('v1 legacy: la deuda existente bloquea hasta que un humano la acepta en el baseline; luego solo bloquea lo nuevo', () => withTmp((cwd) => {
  const zones = ['--strict-prefix', '/v2', '--legacy-prefix', '/api/v1'];
  const before = lint(cwd, '--spec', MIXED, ...zones);
  assert.equal(before.code, 1);
  assert.ok(before.json.violations.every((v) => v.zone === 'legacy'), 'la v2 del fixture está limpia');

  assert.equal(lint(cwd, '--spec', MIXED, ...zones, '--update-baseline').code, 0);
  const after = lint(cwd, '--spec', MIXED, ...zones);
  assert.equal(after.code, 0);
  assert.equal(after.json.counts.baselined, before.json.counts.blocking);

  const spec = readFileSync(MIXED, 'utf8');
  const worseV1 = join(cwd, 'mixed-v1-v2.yaml');
  writeFileSync(worseV1, spec.replace('policy_number: { type: string }', 'policy_number: { type: string }\n                  holder_name: { type: string }'));
  const v1New = lint(cwd, '--spec', worseV1, ...zones, '--baseline', '.ai/baselines/openapi-mixed-v1-v2.json');
  assert.equal(v1New.code, 1);
  assert.ok(v1New.json.violations.some((v) => v.zone === 'legacy' && v.path.endsWith('holder_name')));

  const worseV2 = join(cwd, 'mixed-v2.yaml');
  writeFileSync(worseV2, spec.replace('policyId: { type: string, format: uuid }\n', 'policyId: { type: string, format: uuid }\n        created_at: { type: string, format: date-time }\n'));
  const v2New = lint(cwd, '--spec', worseV2, ...zones, '--baseline', '.ai/baselines/openapi-mixed-v1-v2.json');
  assert.equal(v2New.code, 1);
  assert.ok(v2New.json.violations.some((v) => v.rule === 'API-040-propiedades-camelcase' && v.path.includes('created_at')));
}));

test('las zonas salen del perfil confirmado; un perfil sin confirmar es error de configuración', () => withTmp((cwd) => {
  mkdirSync(join(cwd, '.ai'), { recursive: true });
  writeFileSync(join(cwd, '.ai/repo-profile.json'), JSON.stringify(PROFILE));
  const r = lint(cwd, '--spec', MIXED);
  assert.deepEqual(r.json.zones, { strict: ['/v2'], legacy: ['/api/v1'] });
  assert.ok(r.json.violations.every((v) => v.zone === 'legacy'));

  writeFileSync(join(cwd, '.ai/repo-profile.json'), JSON.stringify({ ...PROFILE, confirmed: false }));
  assert.equal(lint(cwd, '--spec', MIXED).code, 2);
}));

test('un solo documento v1+v2: los components toman la zona de las rutas que los usan', () => withTmp((cwd) => {
  const zones = ['--strict-prefix', 'v2', '--legacy-prefix', 'api/v1'];
  const before = lint(cwd, '--spec', SINGLE, ...zones);
  assert.equal(before.code, 1);
  assert.ok(before.json.violations.every((v) => v.zone === 'legacy'));
  const holder = before.json.violations.find((v) => v.path.endsWith('LegacyHolder.properties.full_name'));
  assert.deepEqual(holder.usedBy, ['/api/v1/policies/{id}'], 'sigue los $ref de forma transitiva');
  assert.ok(before.json.violations.some((v) => v.rule === 'API-023-respuestas-de-error' && /faltan respuestas 401, 403, 404, 400/.test(v.message)));
  assert.ok(!before.json.violations.some((v) => v.rule === 'API-000-mapa-de-uso'), 'el mapa interno no es una violación');

  lint(cwd, '--spec', SINGLE, ...zones, '--update-baseline');
  assert.equal(lint(cwd, '--spec', SINGLE, ...zones).code, 0);

  const reuse = join(cwd, 'reuse.yaml');
  writeFileSync(reuse, readFileSync(SINGLE, 'utf8').replace("schema: { $ref: '#/components/schemas/Policy' }", "schema: { $ref: '#/components/schemas/LegacyPolicy' }"));
  const r = lint(cwd, '--spec', reuse, ...zones, '--baseline', '.ai/baselines/openapi-single-doc.json');
  assert.equal(r.code, 1, 'v2 no puede heredar la deuda aceptada de v1');
  const inherited = r.json.violations.filter((v) => v.zone === 'strict' && v.path.startsWith('components.schemas.Legacy'));
  assert.equal(inherited.length, 4);
  assert.ok(inherited.every((v) => v.hint && v.usedBy.includes('/v2/policies/{policyId}')));
  assert.ok(inherited.every((v) => /No lo modifiques/.test(v.hint) && !/corregirlo/i.test(v.hint)), 'el hint nunca sugiere tocar el component que usan endpoints existentes');
}));

test('terminal parada en API_repo: encuentra el perfil de repo_x y deja el baseline en repo_x/.ai', () => withTmp((ws) => {
  mkdirSync(join(ws, '.ai'), { recursive: true });
  mkdirSync(join(ws, 'API_repo/openapi'), { recursive: true });
  writeFileSync(join(ws, '.ai/repo-profile.json'), JSON.stringify(PROFILE));
  writeFileSync(join(ws, 'API_repo/openapi/api.yaml'), readFileSync(SINGLE, 'utf8'));
  const api = join(ws, 'API_repo');

  const up = lint(api, '--spec', 'openapi/api.yaml', '--update-baseline');
  assert.equal(up.json.profile, '.ai/repo-profile.json');
  assert.deepEqual(up.json.specs.map((s) => s.baseline), ['.ai/baselines/openapi-api.json']);
  assert.ok(existsSync(join(ws, '.ai/baselines/openapi-api.json')));
  assert.ok(!existsSync(join(api, '.ai')));

  const fromRoot = lint(ws, '--spec', 'API_repo/openapi/api.yaml');
  assert.equal(fromRoot.code, 0);
  assert.equal(fromRoot.json.counts.baselined, 7);
}));

// Spectral no resuelve los $ref de un documento cuya ruta tiene «~» (lo lee como escape de JSON Pointer):
// marcaría todos los components como sin usar. Pasó en el CI de Windows: la carpeta temporal del runner tiene un nombre corto 8.3 (RUNNER~1).
test('una ruta con «~» real en el nombre da config-error claro, no resultados falsos', () => withTmp((cwd) => {
  const dir = join(cwd, 'repo~1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'api.yaml'), readFileSync(TEMPLATE, 'utf8'));
  const r = lint(dir, '--spec', 'api.yaml');
  assert.equal(r.code, 2);
  assert.equal(r.json.status, 'config-error');
  assert.match(r.json.error, /tiene «~»/);
}));

test('Windows: desde una carpeta con nombre corto 8.3 (RUNNER~1) el lint da lo mismo que con la ruta larga', { skip: process.platform !== 'win32' && 'solo Windows' }, (t) => withTmp((cwd) => {
  const largo = join(cwd, 'carpeta con espacio');
  mkdirSync(largo, { recursive: true });
  writeFileSync(join(largo, 'api.yaml'), readFileSync(TEMPLATE, 'utf8'));
  const corto = execSync(`cmd /c for %I in ("${largo}") do @echo %~sI`, { encoding: 'utf8' }).trim();
  if (!corto.includes('~')) { t.skip('el volumen no tiene nombres cortos 8.3'); return; }
  const r = lint(corto, '--spec', 'api.yaml');
  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.status, 'pass');
  // Un contrato que no existe dice "No existe" (con la ruta larga), no que la ruta tiene «~».
  const falta = lint(corto, '--spec', 'no-existe.yaml');
  assert.equal(falta.code, 2);
  assert.match(falta.json.error, /No existe/);
  assert.doesNotMatch(falta.json.error, /~/);
}));
