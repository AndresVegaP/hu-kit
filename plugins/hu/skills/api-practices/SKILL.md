---
name: api-practices
description: Estándar corporativo de diseño de APIs (API Practices) sobre OpenAPI 3.0. Usar SIEMPRE que se cree o modifique un endpoint, un contrato OpenAPI o Swagger, DTOs de request o response, códigos de estado o errores, y al revisar un PR que toque la API. Trae un ruleset determinista (Spectral) y un script que aplica la política por zona - v2 estricto, v1 legacy "no empeorar".
---

# API Practices

> **Estado: BASELINE provisional** sobre OpenAPI 3.0 y guías públicas (Zalando, Microsoft, OWASP API
> Top 10 2023, RFC 9457). Se reemplaza por el **estándar corporativo de API Practices** siguiendo
> [references/update-with-corporate-standard.md](references/update-with-corporate-standard.md). Cada regla tiene un id
> `API-###` estable.

## Qué decide un script y qué decides tú

- **Lo decide el script** (no se discute): todo lo que está en `rulesets/api-practices.spectral.yaml`.
  Si el lint falla, el contrato está mal.
- **Lo decides tú**, apoyándote en [references/standards.md](references/standards.md) §2: el modelado
  del recurso (nombres, sub-recursos, qué es colección), los códigos de estado semánticos y la
  paginación de los endpoints **nuevos**. El subagente `hu-verificador` lo revisa.
- **No lo decide nadie en la HU:** el contrato de un endpoint existente (paso 4).

## Rutas de los scripts

Esta skill vive en el plugin `hu`. Usa la ruta absoluta que aparece en tu contexto como "Base directory for
this skill" (en adelante `<skill>`) y `/` como separador:

- Lint: `<skill>/scripts/lint-openapi.mjs`
- Zonas del repo: `<skill>/../../scripts/repo.mjs`

Ejecútalos desde la raíz del repo abierto: buscan `.ai/repo-profile.json` hacia arriba. Si el repo no tiene
perfil confirmado, primero hay que correr `/hu:repo-preparar`.

## Flujo obligatorio: contrato primero

1. **Ubicar la zona** del endpoint. Nunca la adivines:
   `node "<skill>/../../scripts/repo.mjs" zone-of --route v2/policies/{policyId}`. Si responde `unknown-route` o
   `ambiguous`, detente y márcalo como `[NEEDS CLARIFICATION]` en el análisis.
2. **Editar el contrato de esa zona antes del código.** Si el repo es code-first, primero anotar los
   endpoints y regenerar el documento (ver [references/openapi-generation.md](references/openapi-generation.md)).
   Para un endpoint nuevo, partir de [assets/openapi-3.0-template.yaml](assets/openapi-3.0-template.yaml).
3. **Lint con política por zona:**
   ```
   node "<skill>/scripts/lint-openapi.mjs" --spec <contrato>
   ```
   Lee las zonas de `.ai/repo-profile.json`. Debe devolver `"status":"pass"`. Si falla en lo que agregó
   la HU, corregir eso y repetir. Si falla en un endpoint que ya existía (por ejemplo, al cargar reglas
   nuevas), **no lo corrijas**: sería cambiar su contrato. Te detienes y avisas al dev. La salida ya trae
   regla, zona, ruta JSON y línea.
4. **El contrato existente está congelado.** Un endpoint que ya existe en la rama base (develop) tiene
   clientes: su contrato (ruta, método, parámetros, headers, request, response, códigos de estado y
   seguridad) **no se cambia nunca**, en ninguna zona, aunque la HU lo pida y aunque sea para remediar
   una vulnerabilidad. Esta regla manda sobre cualquier otra, incluido el lint. Lo comprueba el paso
   `contrato` de `/hu:gate` (fast y full) sobre cada `openapiSpecs` del perfil, contra su versión en el
   merge-base de la rama base:
   - con `oasdiff` en el PATH, `oasdiff changelog <base> <nuevo> -f json`: solo pasa `endpoint-added`;
   - sin oasdiff, en specs JSON, el comparador propio del gate: cada operación (ruta + método) que ya
     existía, con sus `$ref` resueltos, tiene que quedar igual (no cuentan descripciones, ejemplos ni el
     orden de las claves);
   - un spec YAML sin oasdiff da `error`: hay que instalar oasdiff o versionar el contrato en JSON.

   Lo único permitido es agregar endpoints nuevos. No alcanza con `oasdiff breaking`: deja pasar cambios
   de nivel WARN o INFO. Cualquier otro cambio sobre una ruta que ya existía, incluso uno aditivo (un campo
   opcional nuevo, mientras el equipo no defina lo contrario), da `fail` y se deshace. Si la HU no se puede
   cumplir sin cambiarlo, te detienes y avisas al dev con el detalle del paso; la salida (por ejemplo, un
   endpoint o una versión nueva) la deciden humanos fuera de esta regla. Para mirarlo a mano antes del gate,
   ver [references/openapi-generation.md](references/openapi-generation.md).
5. Recién entonces los tests de contrato y el código.

## Política por zona

| Zona (según `repo-profile.json`) | Exigencia |
|---|---|
| `clean` (p. ej. v2) | **Estricto**: toda violación `error` o `warn` bloquea. |
| `legacy` (p. ej. v1) | **No empeorar**: bloquea solo lo que no está en el baseline (`.ai/baselines/openapi-*.json`). Lo nuevo que se agrega en v1 debe cumplir. |
| `components` | Toman la zona de las rutas que los usan, siguiendo los `$ref` de forma transitiva. **Si una ruta v2 usa un component, ese component es estricto aunque también lo use v1**: v2 no hereda deuda. |

Funciona igual con un documento por zona o con **un solo documento que mezcla v1 y v2**, que es lo más
común. Si una violación trae `hint` ("Component compartido con v1"), no toques el schema que usan los
endpoints existentes (sería cambiar su contrato): crea un schema propio para v2 (p. ej. `PolicyV2`).
El script funciona desde cualquier carpeta del workspace (p. ej. la terminal en `API_repo/`): busca
`.ai/repo-profile.json` hacia arriba y deja el baseline en la raíz.

## Prohibido

- Cambiar el contrato de un endpoint existente, por ningún motivo (paso 4). Si la HU lo exige, se avisa.
- Editar el ruleset, las funciones, el baseline o esta skill. El ruleset y la skill viven en el plugin del
  kit (copia de solo lectura); el baseline vive en `.ai/baselines/` del repo. Todos los cambia un humano
  por PR.
- Correr `--update-baseline`. Aceptar deuda es una decisión humana y **nunca** aplica a v2.
- Usar `x-public: true` para esquivar API-022 si la HU no dice explícitamente que el endpoint es público.
- "Arreglar" el lint cambiando el prefijo de la ruta para que caiga en otra zona.

## Reglas automáticas (resumen)

| Id | Regla |
|---|---|
| API-001 | `openapi: 3.0.x` |
| API-002 | `info` con title, description y version semver (+ `info-contact`) |
| API-003 | servers solo `https://` |
| API-010 / 011 / 012 | ruta con `/vN` o `/api/vN`, kebab-case, sin verbos |
| API-013 | parámetros de ruta y query en camelCase |
| API-020 / 021 | operationId camelCase y único; summary obligatorio |
| API-022 | seguridad efectiva en toda operación (propia o global) |
| API-023 | errores mínimos: 500 siempre; 401 y 403 si es segura; 404 si hay `{param}`; 400 si recibe datos |
| API-024 / 025 | header `X-Correlation-Id` (warn); `Idempotency-Key` en POST (info) |
| API-030 | errores 4xx/5xx con `application/problem+json` (RFC 9457) |
| API-031 / 032 | 2xx con content (salvo 204); la raíz de la respuesta es un objeto, nunca un array |
| API-033 / 034 | solo JSON; 2xx con example |
| API-040 | propiedades en camelCase |
| API-041 / 042 / 043 | strings con maxLength, enum o format acotado; arrays con maxItems; enteros con format |
| API-044 / 045 | enums UPPER_SNAKE_CASE; request bodies con `additionalProperties: false` |
| API-050 / 051 | sin API keys en query; solo OAuth2, OIDC o bearer |
| API-000 | interna: mapa component → rutas; no es una violación y no se toca |

Detalle, motivo y fuente de cada regla: [references/standards.md](references/standards.md).
