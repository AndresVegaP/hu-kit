# Generar el contrato OpenAPI 3.0 desde el código (repos code-first)

Objetivo: un contrato regenerado en el build y versionado, para que el lint y `oasdiff` comparen siempre lo
mismo. Puede ser **un documento único con v1 y v2** (lo más común hoy) o uno por zona (`v1.json`,
`v2.json`). El lint soporta ambos: separa por prefijo de ruta y asigna cada component según las rutas que
lo usan. Tener uno por zona es opcional: evita que v1 y v2 compartan schemas por accidente, pero no es
requisito.

## .NET 10 (Microsoft.AspNetCore.OpenApi)

**Ojo: .NET 10 genera OpenAPI 3.1 por defecto.** Para el estándar 3.0 hay que pedirlo de forma
explícita:

```csharp
builder.Services.AddOpenApi("v1", o => o.OpenApiVersion = Microsoft.OpenApi.OpenApiSpecVersion.OpenApi3_0);
builder.Services.AddOpenApi("v2", o => o.OpenApiVersion = Microsoft.OpenApi.OpenApiSpecVersion.OpenApi3_0);
```

- Un endpoint **sin nombre de grupo aparece en todos los documentos**. Hay que asignarlo: en minimal APIs
  con `.WithGroupName("v2")` sobre el `MapGroup` de v2, y en controladores con
  `[EndpointGroupName("v1")]` o `ApiExplorerSettings(GroupName = "v1")`. Si no, los endpoints de v1 se
  cuelan en el documento de v2.
- Generación en build (sale en JSON, no YAML):
  ```xml
  <PackageReference Include="Microsoft.Extensions.ApiDescription.Server" Version="10.*" PrivateAssets="all" />
  <PropertyGroup>
    <OpenApiDocumentsDirectory>$(MSBuildProjectDirectory)/../../openapi</OpenApiDocumentsDirectory>
    <OpenApiGenerateDocumentsOptions>--openapi-version OpenApi3_0</OpenApiGenerateDocumentsOptions>
  </PropertyGroup>
  ```
  Los archivos salen como `{Proyecto}.json` para `v1` y `{Proyecto}_{doc}.json` para los demás.
- Para no levantar dependencias reales en build-time, proteger el arranque con
  `Assembly.GetEntryAssembly()?.GetName().Name != "GetDocument.Insider"`.
- Con Asp.Versioning 10 (`AddApiExplorer(o => o.GroupNameFormat = "'v'VVV")` +
  `MapOpenApi().WithDocumentPerVersion()`) cada versión tiene su documento; verificar en el repo que sale
  3.0.
- Swashbuckle 10 sigue mantenido y genera 3.0 por defecto, si el repo ya lo usa.

## Node

- **NestJS** (`@nestjs/swagger`) genera 3.0. Llamar a `app.enableVersioning()` antes de
  `SwaggerModule.createDocument`, o faltará `/vN` en las rutas. Separar los documentos filtrando
  `doc.paths` por prefijo y escribirlos con un script de build.
- **Express**: preferir contrato primero (YAML versionado) y validar requests contra el contrato
  (p. ej. `express-openapi-validator`).

## Contrato existente congelado (paso contrato del gate)

El contrato de un endpoint que ya existe en la rama base no se cambia nunca (paso 4 de la skill). Lo
comprueba el paso `contrato` de `/hu:gate` sobre cada `openapiSpecs` del perfil: toma la versión del spec
en el merge-base (`git show <merge-base>:<ruta>`) y la compara con la del árbol de trabajo. Con `oasdiff`
en el PATH usa su `changelog`; sin oasdiff, en specs JSON, usa un comparador propio que resuelve los `$ref`
locales (también los recursivos) y exige que cada operación que ya existía quede igual. Un spec YAML sin
oasdiff da `error`. Por eso conviene que el contrato que se regenera en el build quede versionado, y en JSON
si el equipo no tiene oasdiff.

Para mirarlo a mano antes del gate, con un documento único se puede filtrar por zona sobre el mismo archivo
(`--match-path` es una regex):

```
oasdiff changelog openapi/api.base.json openapi/api.json -f json                       # cambios que ven los clientes
oasdiff diff      openapi/api.base.json openapi/api.json --match-path '^/api/v1/'      # diff completo de una zona
```

En el `changelog`, lo único aceptable son entradas `endpoint-added` (endpoints nuevos). Cualquier otra
entrada es un cambio sobre una ruta existente y se deshace; si la HU no se puede cumplir sin él, se detiene
y se avisa. Ojo: `changelog` sin `--fail-on` siempre sale con 0, y `oasdiff breaking --fail-on ERR` no
alcanza, porque deja pasar cambios de nivel WARN o INFO (por ejemplo, quitar un parámetro de un GET).
Por eso el paso `contrato` revisa las entradas del JSON y no el código de salida. `diff` sirve para leer el
detalle: también lista cambios de descripciones y ejemplos que el changelog omite.

La versión base sale de la rama destino del PR: `git show origin/develop:openapi/v2.json > openapi/v2.base.json`.
