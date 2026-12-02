import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, cpSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nombresUnicos } from '../plugins/hu/scripts/repo.mjs';

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../plugins/hu/scripts/repo.mjs');

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'repo-fx-'));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

function run(cwd, ...args) {
  return runScript(SCRIPT, cwd, ...args);
}

function runScript(script, cwd, ...args) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* sin JSON */ }
  return { code: r.status, json, stderr: r.stderr };
}

function confirm(root) {
  const p = JSON.parse(readFileSync(join(root, '.ai/repo-profile.proposed.json'), 'utf8'));
  p.confirmed = true;
  writeFileSync(join(root, '.ai/repo-profile.json'), JSON.stringify(p));
  return p;
}

const CSPROJ = (sdk = 'Microsoft.NET.Sdk', extra = '') =>
  `<Project Sdk="${sdk}"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>${extra}</Project>`;

// repo_x/ con docs por sprint y el código real dentro de API_repo/ (v1 legacy + v2 clean en proyectos separados)
const DOTNET_NESTED = {
  'README.md': '# repo_x',
  'docs/sprint-26_3_4/HU-12345-crear-poliza/hu.md': '# HU 12345',
  'docs/sprint-26_3_5/HU-12400-anular-poliza/hu.md': '# HU 12400',
  'API_repo/MyApi.sln': '',
  'API_repo/global.json': { test: { runner: 'Microsoft.Testing.Platform' } },
  'API_repo/src/MyApi/MyApi.csproj': CSPROJ('Microsoft.NET.Sdk.Web'),
  'API_repo/src/MyApi/Program.cs': [
    'var app = builder.Build();',
    'app.MapControllers();',
    'app.MapGroup("/api/v2").RequireAuthorization();',
    'app.MapPolicyEndpoints();',
    'app.MapGet("/health", () => "ok");',
  ].join('\n'),
  'API_repo/src/MyApi/Controllers/PoliciesController.cs': [
    '[ApiController]',
    '[Route("api/v1/[controller]")]',
    'public class PoliciesController : ControllerBase',
    '{',
    '    [HttpGet("{id}")]',
    '    public IActionResult Get(int id) => Ok();',
    '    [HttpPost]',
    '    public IActionResult Create() => Ok();',
    '}',
  ].join('\n'),
  'API_repo/src/MyApi/Services/PolicyService.cs': 'public class PolicyService {}',
  'API_repo/src/MyApi.V2.Domain/MyApi.V2.Domain.csproj': CSPROJ(),
  'API_repo/src/MyApi.V2.Domain/Policies/Policy.cs': 'public sealed class Policy {}',
  'API_repo/src/MyApi.V2.Application/MyApi.V2.Application.csproj': CSPROJ(),
  'API_repo/src/MyApi.V2.Application/UseCases/CreatePolicy.cs': 'public sealed class CreatePolicy {}',
  'API_repo/src/MyApi.V2.Infrastructure/MyApi.V2.Infrastructure.csproj': CSPROJ(),
  'API_repo/src/MyApi.V2.Infrastructure/Persistence/PolicyRepository.cs': 'public sealed class PolicyRepository {}',
  'API_repo/src/MyApi.V2.Api/MyApi.V2.Api.csproj': CSPROJ(),
  'API_repo/src/MyApi.V2.Api/Endpoints/PolicyEndpoints.cs': [
    'public static class PolicyEndpoints',
    '{',
    '    public static IEndpointRouteBuilder MapPolicyEndpoints(this IEndpointRouteBuilder app)',
    '    {',
    '        var group = app.MapGroup("/api/v2/policies");',
    '        group.MapGet("/{id}", GetPolicy);',
    '        group.MapPost("/", CreatePolicy);',
    '        return app;',
    '    }',
    '}',
  ].join('\n'),
  'API_repo/tests/MyApi.V2.Tests/MyApi.V2.Tests.csproj': CSPROJ('Microsoft.NET.Sdk', '<ItemGroup><PackageReference Include="xunit.v3" Version="3.0.0" /></ItemGroup>'),
  'API_repo/tests/MyApi.V2.Tests/CreatePolicyTests.cs': 'public class CreatePolicyTests {}',
  'API_repo/tests/MyApi.Tests/MyApi.Tests.csproj': CSPROJ('Microsoft.NET.Sdk', '<ItemGroup><PackageReference Include="xunit.v3" Version="3.0.0" /></ItemGroup>'),
  'API_repo/tests/MyApi.Tests/PoliciesControllerTests.cs': 'public class PoliciesControllerTests {}',
};

// Node con v1 y v2 como carpetas del mismo paquete
const NODE_FOLDERS = {
  'package.json': {
    name: 'orders-api',
    scripts: { test: 'vitest run', 'test:e2e': 'vitest run -c vitest.e2e.config.ts', build: 'tsc' },
    dependencies: { express: '^5.0.0' },
    devDependencies: { vitest: '^4.0.0' },
  },
  'package-lock.json': '{}',
  'docs/sprint-26_3_4/HU-777-listar-ordenes/hu.md': '# HU 777',
  'src/app.ts': "app.use('/v1', v1Router);\napp.use('/v2', v2Router);",
  'src/v1/routes/orders.js': "v1Router.get('/orders/:id', handler);",
  'src/v2/domain/order.ts': 'export class Order {}',
  'src/v2/application/get-order.ts': 'export class GetOrder {}',
  'src/v2/infrastructure/order-repository.ts': 'export class OrderRepository {}',
  'src/v2/presentation/orders.controller.ts': "v2Router.get('/orders/:id', controller.get);",
  'src/shared/logger.ts': 'export const logger = console;',
  'src/v1/slow.ts': `app.get("${'a'.repeat(5000)}", h);`,
};

// Réplica de la forma de un repo Clean Architecture de una sola zona (sin v1/v2): minimal APIs por feature,
// Domain/SharedKernel, rutas sin versión. Es la forma del repo de ejemplo clean-architecture.
const DOTNET_SINGLE_ZONE = {
  'CleanArchitecture.slnx': '',
  'global.json': { test: { runner: 'Microsoft.Testing.Platform' } },
  'src/CleanArchitecture.Domain/CleanArchitecture.Domain.csproj': CSPROJ(),
  'src/CleanArchitecture.Domain/Orders/Order.cs': 'public sealed class Order {}',
  'src/CleanArchitecture.Domain/SharedKernel/Entity.cs': 'public abstract class Entity {}',
  'src/CleanArchitecture.Domain/Common/Result.cs': 'public sealed class Result {}',
  'src/CleanArchitecture.Application/CleanArchitecture.Application.csproj': CSPROJ(),
  'src/CleanArchitecture.Application/Orders/PlaceOrder/PlaceOrderHandler.cs': 'public sealed class PlaceOrderHandler {}',
  'src/CleanArchitecture.Infrastructure/CleanArchitecture.Infrastructure.csproj': CSPROJ(),
  'src/CleanArchitecture.Infrastructure/Persistence/Orders/OrderRepository.cs': 'public sealed class OrderRepository {}',
  'src/CleanArchitecture.Api/CleanArchitecture.Api.csproj': CSPROJ('Microsoft.NET.Sdk.Web'),
  'src/CleanArchitecture.Api/Common/ResultExtensions.cs': 'public static class ResultExtensions {}',
  'src/CleanArchitecture.Api/Program.cs': 'app.MapGet("/", () => Results.Redirect("/swagger"));',
  'src/CleanArchitecture.Api/Orders/OrderEndpoints.cs': [
    'public static class OrderEndpoints',
    '{',
    '    public static IEndpointRouteBuilder MapOrderEndpoints(this IEndpointRouteBuilder app)',
    '    {',
    '        var group = app.MapGroup("/api/orders").WithTags("Pedidos");',
    '        group.MapPost("/", PlaceOrder);',
    '        group.MapGet("/{id:guid}", GetOrderById);',
    '        return app;',
    '    }',
    '}',
  ].join('\n'),
  'tests/CleanArchitecture.UnitTests/CleanArchitecture.UnitTests.csproj': CSPROJ('Microsoft.NET.Sdk', '<ItemGroup><PackageReference Include="xunit.v3" Version="3.0.0" /></ItemGroup>'),
  'tests/CleanArchitecture.UnitTests/Domain/OrderTests.cs': 'public class OrderTests {}',
};

test('repo de una sola zona: capas por proyecto, SharedKernel dentro de Domain y rutas sin versión', () => {
  const root = fixture(DOTNET_SINGLE_ZONE);
  try {
    run(root, 'detect');
    const p = confirm(root);
    const [proj] = p.projects;
    assert.equal(proj.commands.test, 'dotnet test --solution CleanArchitecture.slnx -c Release');
    assert.deepEqual(proj.zones.map((z) => z.id), ['main'], 'sin v1/v2 no hay zona shared');
    const [main] = proj.zones;
    assert.equal(main.architecture, 'clean');
    assert.equal(main.confidence, 'high');
    assert.equal(main.defaultForNew, true);
    assert.deepEqual(main.layers, {
      domain: ['src/CleanArchitecture.Domain/**'],
      application: ['src/CleanArchitecture.Application/**'],
      infrastructure: ['src/CleanArchitecture.Infrastructure/**'],
      presentation: ['src/CleanArchitecture.Api/**'],
    });

    // --allow-unconfirmed no debe tragarse el primer archivo
    const files = run(root, 'zone-of', '--allow-unconfirmed',
      'src/CleanArchitecture.Domain/SharedKernel/Entity.cs',
      'src/CleanArchitecture.Application/Orders/PlaceOrder/PlaceOrderHandler.cs',
      'src/CleanArchitecture.Api/Common/ResultExtensions.cs');
    assert.deepEqual(files.json.results.map((x) => [x.zone, x.layer]), [['main', 'domain'], ['main', 'application'], ['main', 'presentation']]);

    const existing = run(root, 'zone-of', '--route', 'api/orders/3fa85f64-5717-4562-b3fc-2c963f66afa6');
    assert.equal(existing.code, 0);
    assert.equal(existing.json.results[0].matchedBy, 'inventory');
    assert.match(existing.json.results[0].endpoints[0], /GET \/api\/orders\/\{id:guid\} @ src\/CleanArchitecture\.Api\/Orders\/OrderEndpoints\.cs:7/);

    const brandNew = run(root, 'zone-of', '--route', 'api/customers');
    assert.equal(brandNew.code, 0);
    assert.deepEqual([brandNew.json.results[0].zone, brandNew.json.results[0].matchedBy, brandNew.json.results[0].exists], ['main', 'single-zone', false]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('detect: raíz anidada, zonas v1 legacy / v2 clean y docs por sprint (.NET)', () => {
  const root = fixture(DOTNET_NESTED);
  try {
    const r = run(root, 'detect', '--now', '2026-09-24T00:00:00Z');
    assert.equal(r.code, 0, r.stderr);
    const p = confirm(root);
    assert.equal(p.docs.root, 'docs');
    assert.equal(p.docs.sprintDir.template, 'sprint-{n1}_{n2}_{n3}');
    assert.equal(p.docs.huDir.template, 'HU-{id}-{slug}');
    assert.equal(p.projects.length, 1);
    const [proj] = p.projects;
    assert.equal(proj.root, 'API_repo');
    assert.equal(proj.stack, 'dotnet');
    assert.equal(proj.kind, 'api');
    assert.equal(proj.testRunner, 'mtp');
    assert.equal(proj.commands.test, 'dotnet test --solution MyApi.sln -c Release');

    const [v2, v1] = proj.zones;
    assert.equal(v2.id, 'v2');
    assert.equal(v2.architecture, 'clean');
    assert.equal(v2.confidence, 'high');
    assert.equal(v2.defaultForNew, true);
    assert.deepEqual(v2.paths, ['API_repo/src/MyApi.V2.*/**', 'API_repo/tests/MyApi.V2.*/**']);
    assert.deepEqual(v2.layers.domain, ['API_repo/src/MyApi.V2.Domain/**']);
    assert.deepEqual(v2.layers.presentation, ['API_repo/src/MyApi.V2.Api/**']);
    assert.deepEqual(v2.routePrefixes, ['/api/v2']);

    assert.equal(v1.id, 'v1');
    assert.equal(v1.architecture, 'legacy');
    assert.equal(v1.catchAll, true);
    assert.deepEqual(v1.paths, ['API_repo/**']);
    assert.deepEqual(v1.routePrefixes, ['/api/v1']);

    assert.deepEqual(proj.crossZoneRules.map((c) => `${c.from}->${c.to}:${c.allowed}`), ['v2->v1:false', 'v1->v2:with-review']);
    assert.ok(p.notes.some((n) => n.includes('Program.cs') && n.includes('composition root')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('zone-of: archivos y rutas HTTP se resuelven contra el perfil, sin adivinar', () => {
  const root = fixture(DOTNET_NESTED);
  try {
    run(root, 'detect');
    const unconfirmed = run(root, 'zone-of', 'API_repo/src/MyApi/Program.cs');
    assert.equal(unconfirmed.code, 2, 'sin confirmación humana no responde');
    confirm(root);

    const files = run(root, 'zone-of',
      'API_repo/src/MyApi.V2.Application/UseCases/CreatePolicy.cs',
      'API_repo/src/MyApi/Controllers/PoliciesController.cs',
      'API_repo/tests/MyApi.V2.Tests/CreatePolicyTests.cs');
    assert.equal(files.code, 0);
    assert.deepEqual(files.json.results.map((x) => [x.zone, x.architecture, x.layer]), [
      ['v2', 'clean', 'application'],
      ['v1', 'legacy', null],
      ['v2', 'clean', null],
    ]);

    const v2 = run(root, 'zone-of', '--route', 'api/v2/policies/10');
    assert.equal(v2.json.results[0].zone, 'v2');
    const v1 = run(root, 'zone-of', '--route', 'API/V1/Policies');
    assert.equal(v1.json.results[0].zone, 'v1');
    const unknown = run(root, 'zone-of', '--route', 'api/v3/policies');
    assert.equal(unknown.code, 2);
    assert.equal(unknown.json.results[0].status, 'unknown-route');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('routes: inventario estático con zona por archivo', () => {
  const root = fixture(DOTNET_NESTED);
  try {
    run(root, 'detect');
    confirm(root);
    const r = run(root, 'routes');
    assert.equal(r.code, 0);
    const pairs = r.json.routes.map((x) => `${x.method} ${x.route} @${x.zone}`);
    assert.ok(pairs.includes('GET /api/v1/Policies/{id} @v1'));
    assert.ok(pairs.includes('POST /api/v1/Policies @v1'));
    assert.ok(pairs.includes('GET /api/v2/policies/{id} @v2'));
    assert.ok(pairs.includes('POST /api/v2/policies @v2'));
    assert.ok(pairs.includes('GET /health @v1'));
    const onlyV2 = run(root, 'routes', '--zone', 'v2');
    assert.ok(onlyV2.json.routes.every((x) => x.zone === 'v2'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('hu-dir: encuentra la carpeta existente o calcula la nueva desde el IterationPath', () => {
  const root = fixture(DOTNET_NESTED);
  try {
    run(root, 'detect');
    confirm(root);
    const existing = run(root, 'hu-dir', '12345');
    assert.equal(existing.json.status, 'existing');
    assert.equal(existing.json.path, 'docs/sprint-26_3_4/HU-12345-crear-poliza');
    assert.equal(existing.json.aiDir, 'docs/sprint-26_3_4/HU-12345-crear-poliza/_ai');
    assert.ok(existing.json.absPath.endsWith('/docs/sprint-26_3_4/HU-12345-crear-poliza'));

    const missing = run(root, 'hu-dir', '12999');
    assert.equal(missing.code, 2);
    assert.equal(missing.json.status, 'needs-input');

    const created = run(root, 'hu-dir', '12999', '--iteration', 'Empresa\\Release 26\\Sprint 26.3.6', '--title', 'Cotizar póliza de vida', '--create');
    assert.equal(created.code, 0);
    assert.equal(created.json.path, 'docs/sprint-26_3_6/HU-12999-cotizar-poliza-de-vida');
    assert.equal(run(root, 'hu-dir', '12999').json.status, 'existing');

    const badSprint = run(root, 'hu-dir', '13000', '--iteration', 'Empresa\\Sprint 7');
    assert.equal(badSprint.code, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('emit-rules: reglas por zona para Copilot (applyTo) y, con --claude, para Claude Code (paths) sin solaparse', () => {
  const root = fixture(DOTNET_NESTED);
  try {
    run(root, 'detect');
    confirm(root);
    const soloCopilot = run(root, 'emit-rules');
    assert.equal(soloCopilot.code, 0, soloCopilot.stderr);
    assert.deepEqual(soloCopilot.json.written.sort(), [
      '.github/instructions/zone-api-repo-v1.instructions.md',
      '.github/instructions/zone-api-repo-v2.instructions.md',
    ], 'sin --claude no escribe reglas de Claude Code');
    assert.ok(!existsSync(join(root, '.claude/rules')));
    const r = run(root, 'emit-rules', '--claude');
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.json.written.sort(), [
      '.claude/rules/zone-api-repo-v1.md',
      '.claude/rules/zone-api-repo-v2.md',
      '.github/instructions/zone-api-repo-v1.instructions.md',
      '.github/instructions/zone-api-repo-v2.instructions.md',
    ]);
    const v1 = readFileSync(join(root, '.github/instructions/zone-api-repo-v1.instructions.md'), 'utf8');
    assert.match(v1, /^applyTo: "API_repo\/src\/MyApi\/\*\*,API_repo\/tests\/MyApi\.Tests\/\*\*"$/m, 'el comodín v1 excluye las carpetas de v2');
    assert.match(v1, /No refactorizar a Clean Architecture/);
    const v2 = readFileSync(join(root, '.claude/rules/zone-api-repo-v2.md'), 'utf8');
    assert.match(v2, /^ {2}- "API_repo\/src\/MyApi\.V2\.\*\/\*\*"$/m);
    assert.match(v2, /Prohibido importar código de: v1/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('kit instalado en repo_x y terminal parada en API_repo: encuentra la raíz sola y acepta rutas relativas a ambos', () => {
  const root = fixture(DOTNET_NESTED);
  try {
    cpSync(resolve(dirname(SCRIPT), '..'), join(root, '.ai'), { recursive: true });
    const script = join(root, '.ai/scripts/repo.mjs');
    const api = join(root, 'API_repo');

    const d = runScript(script, api, 'detect');
    assert.equal(d.code, 0, d.stderr);
    assert.ok(existsSync(join(root, '.ai/repo-profile.proposed.json')), 'el perfil queda en repo_x/.ai');
    assert.ok(!existsSync(join(api, '.ai')), 'no crea .ai dentro de API_repo');
    assert.equal(d.json.projects[0].root, 'API_repo');
    confirm(root);

    const z = runScript(script, api, 'zone-of',
      'src/MyApi/Controllers/PoliciesController.cs',
      'API_repo/src/MyApi.V2.Domain/Policies/Policy.cs',
      'src/MyApi.V2.Application/UseCases/CancelPolicy.cs');
    assert.equal(z.code, 0);
    assert.deepEqual(z.json.results.map((x) => [x.input, x.zone, x.layer]), [
      ['API_repo/src/MyApi/Controllers/PoliciesController.cs', 'v1', null],
      ['API_repo/src/MyApi.V2.Domain/Policies/Policy.cs', 'v2', 'domain'],
      ['API_repo/src/MyApi.V2.Application/UseCases/CancelPolicy.cs', 'v2', 'application'],
    ]);

    const outside = runScript(script, api, 'zone-of', '../../fuera.cs');
    assert.equal(outside.code, 2);
    assert.equal(outside.json.results[0].status, 'outside-workspace');

    const hu = runScript(script, api, 'hu-dir', '12345');
    assert.equal(hu.json.path, 'docs/sprint-26_3_4/HU-12345-crear-poliza');

    const rules = runScript(script, api, 'emit-rules');
    assert.equal(rules.code, 0, rules.stderr);
    assert.ok(existsSync(join(root, '.github/instructions/zone-api-repo-v2.instructions.md')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('detect: sin tests reales propone commands.test null (para que repo-preparar lo pregunte)', () => {
  const root = fixture({
    'web/package.json': { name: 'web', scripts: { test: 'echo "Error: no test specified" && exit 1', build: 'tsc' } },
    'svc/App.slnx': '<Solution><Project Path="src/Lib/Lib.csproj" /></Solution>',
    'svc/src/Lib/Lib.csproj': CSPROJ(),
  });
  try {
    const r = run(root, 'detect');
    assert.equal(r.code, 0, r.stderr);
    const p = confirm(root);
    const by = Object.fromEntries(p.projects.map((x) => [x.stack, x]));
    assert.equal(by.node.commands.test, null, 'el placeholder de npm init no es un script de tests');
    assert.equal(by.node.commands.build, 'npm run build');
    assert.equal(by.dotnet.commands.test, null, 'una solución sin .csproj de tests no tiene nada que correr');
    assert.match(by.dotnet.commands.build, /^dotnet build/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('detect (Node): carpetas v1/v2, shared, comandos por scripts y sin backtracking catastrófico', () => {
  const root = fixture(NODE_FOLDERS);
  try {
    const started = Date.now();
    const r = run(root, 'detect');
    assert.equal(r.code, 0, r.stderr);
    assert.ok(Date.now() - started < 5000, 'detect debe ser rápido incluso con líneas largas');
    const p = confirm(root);
    const [proj] = p.projects;
    assert.equal(proj.stack, 'node');
    assert.equal(proj.kind, 'api');
    assert.equal(proj.testRunner, 'vitest');
    assert.equal(proj.commands.test, 'npm test');
    assert.equal(proj.commands.e2e, 'npm run test:e2e');

    const byId = Object.fromEntries(proj.zones.map((z) => [z.id, z]));
    assert.equal(byId.v2.architecture, 'clean');
    assert.equal(byId.v2.defaultForNew, true);
    assert.deepEqual(byId.v2.paths, ['src/v2/**']);
    assert.deepEqual(byId.v1.paths, ['src/v1/**']);
    assert.equal(byId.v1.architecture, 'legacy');
    assert.deepEqual(byId.shared.paths, ['src/shared/**']);
    assert.equal(proj.zones.at(-1).catchAll, true);

    const z = run(root, 'zone-of', 'src/v2/domain/order.ts', 'src/v1/routes/orders.js', 'src/shared/logger.ts');
    assert.deepEqual(z.json.results.map((x) => x.zone), ['v2', 'v1', 'shared']);
    assert.equal(z.json.results[0].layer, 'domain');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('kit HU: sin carpetas de sprint propone docs/local por sprint, y hu-dir --create la excluye de git', () => {
  const root = fixture({
    'MiApi.slnx': '<Solution />',
    'src/MiApi/MiApi.csproj': CSPROJ('Microsoft.NET.Sdk.Web'),
    'src/MiApi/Program.cs': 'var app = WebApplication.Create(); app.MapGet("/v1/ordenes", () => 1); app.Run();',
    'docs/arquitectura.md': '# Docs del repo (versionadas, sin sprints)',
  });
  try {
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    const d = run(root, 'detect');
    assert.equal(d.code, 0, d.stderr);
    const p = confirm(root);
    assert.equal(p.$schema, undefined, 'sin copia local del esquema no se referencia uno inexistente');
    assert.equal(p.docs.root, 'docs/local');
    assert.equal(p.docs.sprintDir.template, 'sprint-{n1}_{n2}_{n3}');
    assert.equal(p.docs.huDir.template, 'HU-{id}');
    assert.ok(p.docs.warnings.some((w) => /convención del kit HU/.test(w)));

    const nueva = run(root, 'hu-dir', '123', '--iteration', 'Proyecto\\Sprint 26.4.3', '--create');
    assert.equal(nueva.code, 0, nueva.stderr);
    assert.equal(nueva.json.path, 'docs/local/sprint-26_4_3/HU-123');
    assert.equal(nueva.json.gitExclude, 'agregada a .git/info/exclude');
    assert.ok(existsSync(join(root, 'docs/local/sprint-26_4_3/HU-123/_ai')));
    assert.match(readFileSync(join(root, '.git/info/exclude'), 'utf8'), /^\/docs\/local\/$/m);
    assert.ok(!existsSync(join(root, 'docs/local/.hu-kit-sonda')), 'el archivo sonda no queda');
    const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root, encoding: 'utf8' }).stdout;
    assert.ok(!/docs\/local/.test(status), `docs/local no aparece en git status:\n${status}`);

    const otra = run(root, 'hu-dir', '124', '--iteration', 'Proyecto\\Sprint 26.4.3', '--create');
    assert.equal(otra.json.gitExclude, 'ya ignorada por git', 'no duplica la línea en exclude');
    assert.equal(run(root, 'hu-dir', '123').json.status, 'existing');

    // Desde un worktree, la exclusión va al exclude común (git no lee uno propio del worktree).
    const raizWt = mkdtempSync(join(tmpdir(), 'repo-wt-'));
    const wt = join(raizWt, 'wt');
    try {
      const git = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' });
      git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base');
      assert.equal(git('worktree', 'add', '-q', wt).status, 0);
      cpSync(join(root, '.ai'), join(wt, '.ai'), { recursive: true });
      writeFileSync(join(root, '.git/info/exclude'), '');
      const enWt = run(wt, 'hu-dir', '200', '--iteration', 'Proyecto\\Sprint 26.4.3', '--create');
      assert.equal(enWt.json.gitExclude, 'agregada a .git/info/exclude', enWt.stderr);
      const statusWt = spawnSync('git', ['status', '--porcelain', '--untracked-files=all', '--', 'docs'], { cwd: wt, encoding: 'utf8' }).stdout;
      assert.equal(statusWt.trim(), '', `docs/local no aparece en el git status del worktree:\n${statusWt}`);
      git('worktree', 'remove', '--force', wt);
    } finally { rmSync(raizWt, { recursive: true, force: true }); }
    writeFileSync(join(root, '.git/info/exclude'), '/docs/local/\n');

    // Con el kit ya usado, detect respeta lo que hay en docs/local.
    const d2 = run(root, 'detect');
    assert.equal(d2.code, 0, d2.stderr);
    const p2 = JSON.parse(readFileSync(join(root, '.ai/repo-profile.proposed.json'), 'utf8'));
    assert.equal(p2.docs.root, 'docs/local');
    assert.deepEqual(p2.docs.huDir.examples, ['HU-123', 'HU-124']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('docs por sprint versionados: detect lo advierte y hu-dir --create deja fuera de git los documentos de trabajo y _ai', () => {
  const root = fixture({
    'MiApi.slnx': '<Solution />',
    'src/MiApi/MiApi.csproj': CSPROJ('Microsoft.NET.Sdk.Web'),
    'docs/sprint-26_4_2/HU-1000/notas.md': '# Notas del equipo, versionadas\n',
  });
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: root, encoding: 'utf8' });
  const sinTrackear = () => git('status', '--porcelain', '--untracked-files=all').stdout.split('\n').filter(Boolean).map((l) => l.slice(3)).sort();
  try {
    assert.equal(git('init', '-q').status, 0);
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const d = run(root, 'detect');
    assert.equal(d.code, 0, d.stderr);
    assert.equal(d.json.docsRoot, 'docs');
    const p = confirm(root);
    assert.equal(p.docs.root, 'docs');
    const aviso = /docs\/ tiene carpetas de sprint versionadas en git.*0X-\*\.md.*_ai/;
    assert.ok(p.docs.warnings.some((w) => aviso.test(w)), JSON.stringify(p.docs.warnings));
    assert.ok(d.json.docsWarnings.some((w) => aviso.test(w)), 'el resumen de detect también lo dice');
    git('add', '-A');
    git('commit', '-q', '-m', 'perfil');

    // HU nueva: sus documentos de trabajo y _ai no ensucian el árbol; otro archivo del equipo sí se puede versionar.
    const nueva = run(root, 'hu-dir', '1234', '--iteration', 'P\\Sprint 26.4.3', '--create');
    assert.equal(nueva.code, 0, nueva.stderr);
    assert.equal(nueva.json.path, 'docs/sprint-26_4_3/HU-1234');
    assert.equal(nueva.json.gitExclude, 'agregada a .git/info/exclude');
    const hu = join(root, 'docs/sprint-26_4_3/HU-1234');
    for (const f of ['00-preanalisis.md', '01-analisis.md', '02-todo.md', '03-cierre.md', '_ai/estado.json', '_ai/hu.json', 'otro.md']) writeFileSync(join(hu, f), 'x\n');
    assert.deepEqual(sinTrackear(), ['docs/sprint-26_4_3/HU-1234/otro.md']);
    const exclude = readFileSync(join(root, '.git/info/exclude'), 'utf8');
    assert.match(exclude, /^\/docs\/sprint-26_4_3\/HU-1234\/0\[0-9\]-\*\.md$/m);
    assert.match(exclude, /^\/docs\/sprint-26_4_3\/HU-1234\/_ai\/$/m);
    assert.ok(!existsSync(join(hu, '00-hu-kit-sonda.md')) && !existsSync(join(hu, '_ai/.hu-kit-sonda')), 'las sondas no quedan');
    const otra = run(root, 'hu-dir', '1234', '--iteration', 'P\\Sprint 26.4.3', '--create');
    assert.deepEqual([otra.json.status, otra.json.gitExclude], ['existing', 'ya ignorada por git']);
    assert.equal(readFileSync(join(root, '.git/info/exclude'), 'utf8'), exclude, 'no duplica las líneas');

    // Una carpeta de HU que ya estaba versionada: --create también excluye ahí los documentos del kit.
    const vieja = run(root, 'hu-dir', '1000', '--create');
    assert.deepEqual([vieja.json.status, vieja.json.gitExclude], ['existing', 'agregada a .git/info/exclude']);
    writeFileSync(join(root, 'docs/sprint-26_4_2/HU-1000/00-preanalisis.md'), 'x\n');
    mkdirSync(join(root, 'docs/sprint-26_4_2/HU-1000/_ai'), { recursive: true });
    writeFileSync(join(root, 'docs/sprint-26_4_2/HU-1000/_ai/estado.json'), '{}');
    assert.deepEqual(sinTrackear(), ['docs/sprint-26_4_3/HU-1234/otro.md']);
    assert.equal(git('ls-files', 'docs/sprint-26_4_2/HU-1000').stdout.trim(), 'docs/sprint-26_4_2/HU-1000/notas.md', 'lo versionado sigue versionado');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const XUNIT = '<ItemGroup><PackageReference Include="xunit.v3" Version="3.0.0" /></ItemGroup>';

test('detect: cobertura en Node (script coverage o test:coverage y su reporte) y, en .NET, null con el comando sugerido según el runner', () => {
  const root = fixture({
    // Reporter json-summary en la configuración de vitest.
    'resumen/package.json': { name: 'resumen', scripts: { test: 'vitest run', coverage: 'vitest run --coverage' }, devDependencies: { vitest: '^4.0.0' } },
    'resumen/vitest.config.ts': "export default { test: { coverage: { provider: 'v8', reporter: ['text', 'json-summary'] } } };",
    // test:coverage de Jest sin reporter declarado: lcov.info (el de Jest por defecto), con una nota para confirmarlo.
    'jest/package.json': { name: 'jest-app', scripts: { test: 'jest', 'test:coverage': 'jest --coverage' }, devDependencies: { jest: '^30.0.0' } },
    // Reporter lcov en el propio script.
    'c8/package.json': { name: 'c8-app', scripts: { test: 'node --test', coverage: 'c8 --reporter=lcov node --test' } },
    // Un reporte de una corrida anterior manda.
    'previo/package.json': { name: 'previo', scripts: { test: 'jest', coverage: 'jest --coverage' } },
    'previo/coverage/coverage-summary.json': '{"total":{"lines":{"total":1,"covered":1,"skipped":0,"pct":100}}}',
    'sin/package.json': { name: 'sin-cobertura', scripts: { test: 'node --test' } },
    'mtp/App.slnx': '<Solution />',
    'mtp/global.json': { test: { runner: 'Microsoft.Testing.Platform' } },
    'mtp/tests/App.Tests/App.Tests.csproj': CSPROJ('Microsoft.NET.Sdk', XUNIT),
    'vstest/Old.sln': '',
    'vstest/tests/Old.Tests/Old.Tests.csproj': CSPROJ('Microsoft.NET.Sdk', '<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.14.0" /></ItemGroup>'),
  });
  try {
    const r = run(root, 'detect');
    assert.equal(r.code, 0, r.stderr);
    const p = confirm(root);
    const by = Object.fromEntries(p.projects.map((x) => [x.name, x]));
    const cobertura = (n) => [by[n].commands.coverage, by[n].coverageReport];
    assert.deepEqual(cobertura('resumen'), ['npm run coverage', 'coverage/coverage-summary.json']);
    assert.deepEqual(cobertura('jest-app'), ['npm run test:coverage', 'coverage/lcov.info']);
    assert.deepEqual(cobertura('c8-app'), ['npm run coverage', 'coverage/lcov.info']);
    assert.deepEqual(cobertura('previo'), ['npm run coverage', 'coverage/coverage-summary.json']);
    assert.deepEqual(cobertura('sin-cobertura'), [null, null]);
    assert.deepEqual(cobertura('mtp'), [null, null]);
    assert.deepEqual(cobertura('vstest'), [null, null]);
    assert.ok(p.projects.every((x) => !('reporteSupuesto' in x)), 'el dato interno de detect no va al perfil');

    const notas = (n) => p.notes.filter((x) => x.startsWith(`${n}: `) && /coverage/.test(x));
    assert.deepEqual(notas('resumen'), [], 'reporte seguro: sin nota de cobertura');
    assert.deepEqual(notas('c8-app'), []);
    assert.match(notas('jest-app').join('\n'), /confirma que npm run test:coverage deja coverage\/lcov\.info/);
    assert.match(notas('sin-cobertura').join('\n'), /sin script coverage ni test:coverage/);
    const mtp = notas('mtp').join('\n');
    assert.ok(mtp.includes('"dotnet test --solution App.slnx -c Release --coverage --coverage-output-format cobertura --coverage-output coverage.cobertura.xml"'), mtp);
    assert.ok(mtp.includes('Microsoft.Testing.Extensions.CodeCoverage') && mtp.includes('coverageReport "**/TestResults/coverage.cobertura.xml"'), mtp);
    const vstest = notas('vstest').join('\n');
    assert.ok(vstest.includes('"dotnet test Old.sln -c Release --collect "XPlat Code Coverage""'), vstest);
    assert.ok(vstest.includes('coverlet.collector') && vstest.includes('coverageReport "**/TestResults/*/coverage.cobertura.xml"'), vstest);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('detect: nombres de proyecto únicos aunque se repitan (mismo name en dos carpetas, .NET y Node en la raíz)', () => {
  const root = fixture({
    'apps/web/package.json': { name: 'web', scripts: { test: 'vitest run' } },
    'libs/web/package.json': { name: 'web', main: 'index.js', scripts: { test: 'vitest run' } },
    'Api.slnx': '<Solution />',
    'tests/Api.Tests/Api.Tests.csproj': CSPROJ('Microsoft.NET.Sdk', XUNIT),
  });
  const base = root.split(/[\\/]/).pop();
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: base, main: 'index.js', scripts: { test: 'node --test' } }));
  try {
    const r = run(root, 'detect');
    assert.equal(r.code, 0, r.stderr);
    const p = confirm(root);
    const nombres = p.projects.map((x) => `${x.stack}:${x.root}:${x.name}`).sort();
    assert.deepEqual(nombres, [`dotnet:.:${base}-dotnet`, `node:.:${base}-node`, 'node:apps/web:web@apps/web', 'node:libs/web:web@libs/web'].sort());
    assert.equal(new Set(p.projects.map((x) => x.name)).size, p.projects.length);
    assert.ok(p.notes.some((n) => n.startsWith('Nombre de proyecto repetido: "web" (apps/web) se propone como "web@apps/web"')), p.notes.join('\n'));
    assert.deepEqual(r.json.projects.map((x) => x.name).sort(), p.projects.map((x) => x.name).sort());
  } finally { rmSync(root, { recursive: true, force: true }); }

  // Si la carpeta tampoco alcanza, el stack y después un número.
  const notas = [];
  const ps = nombresUnicos([
    { name: 'api', root: 'svc', stack: 'node' }, { name: 'api', root: 'svc', stack: 'dotnet' },
    { name: 'api', root: 'svc', stack: 'node' }, { name: 'otro', root: '.', stack: 'node' },
  ], notas);
  assert.deepEqual(ps.map((x) => x.name), ['api@svc-node', 'api@svc-dotnet', 'api@svc-node-2', 'otro']);
  assert.equal(notas.length, 3);
});
