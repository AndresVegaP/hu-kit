# API Practices: catálogo de reglas (baseline OpenAPI 3.0)

> Provisional hasta integrar el estándar corporativo de API Practices. La columna "Corporativo" se completa al hacer el mapeo
> (ver update-with-corporate-standard.md).

## 1. Reglas automáticas (Spectral)

| Id | Sev. | Regla | Por qué | Fuente | Corporativo |
|---|---|---|---|---|---|
| API-001 | error | `openapi: 3.0.x` | Estándar corporativo 3.0; las herramientas internas lo esperan | Corporativo | |
| API-002 | error | info.title, info.description, info.version semver, info.contact | Catálogo y ownership | Zalando #218, #116 | |
| API-003 | error | servers solo https | Transporte seguro | OWASP API8:2023 | |
| API-010 | error | Ruta empieza con `/vN` o `/api/vN`; solo versión mayor | Coexistencia v1/v2 | Google AIP-185 | |
| API-011 | error | Segmentos kebab-case; `{params}` camelCase | Consistencia | Zalando #129, Azure | |
| API-012 | warn | Sin verbos en rutas | El verbo es el método HTTP | Zalando #141 | |
| API-013 | error | Params de ruta y query en camelCase | Consistencia con el JSON | Azure (Zalando usa snake_case) | |
| API-020 | error | operationId camelCase, presente y único | Generación de clientes | spectral:oas + corporativo | |
| API-021 | error | summary obligatorio | Documentación mínima | Corporativo | |
| API-022 | error | Seguridad efectiva en toda operación; `x-public: true` explícito para excepciones | Broken auth | OWASP API2:2023 | |
| API-023 | error | 500; 401/403 si es segura; 404 con `{param}`; 400 si recibe datos | Contrato de errores completo | Zalando #151, OWASP API8 | |
| API-024 | warn | Header `X-Correlation-Id` | Trazabilidad entre servicios | Corporativo | |
| API-025 | info | `Idempotency-Key` en POST | Reintentos seguros (el draft IETF expiró: queda como recomendación) | Zalando #230 | |
| API-030 | error | Errores con `application/problem+json` | Formato estándar de error | RFC 9457, Zalando #176 | |
| API-031 | error | 2xx con content (salvo 204) | Contrato explícito | Corporativo | |
| API-032 | error | Raíz de la respuesta = objeto | Permite evolucionar y paginar | Zalando #110 | |
| API-033 | warn | Solo `application/json` y `application/problem+json` | Consistencia | Corporativo | |
| API-034 | warn | Ejemplos en respuestas 2xx | Mocks, docs y tests de contrato | Corporativo | |
| API-040 | error | Propiedades camelCase | Consistencia | Azure (Zalando usa snake_case) | |
| API-041 | error | Strings con maxLength, enum o format date/date-time/uuid | Consumo de recursos | OWASP API4:2023 | |
| API-042 | error | Arrays con maxItems | Consumo de recursos | OWASP API4:2023 | |
| API-043 | warn | Enteros con format int32/int64 | Interoperabilidad | OWASP API4:2023 | |
| API-044 | warn | Enums UPPER_SNAKE_CASE | Consistencia | Zalando #240 | |
| API-045 | warn | Request bodies con `additionalProperties: false` | Mass assignment | OWASP API3:2023 | |
| API-050 | error | Sin apiKey en query | Credenciales en logs y URLs | OWASP API2:2023 | |
| API-051 | error | Solo OAuth2, OIDC o bearer | Autenticación fuerte | OWASP API2:2023 | |

También aplican las reglas `spectral:oas` recomendadas (operation-tags, path-keys-no-trailing-slash,
oas3-valid-media-example, etc.).

## 2. Reglas de revisión (no automatizables: las verifica el subagente hu-verificador)

1. **Recursos en plural** y sustantivos del negocio (`/policies`, `/claims`), no de la base de datos.
2. **Códigos de estado con semántica:** 201 + `Location` al crear; 204 al borrar sin cuerpo; 409 en
   conflicto de estado; 422 si la validación de negocio falla (si el estándar lo adopta).
3. **Idempotencia:** GET, PUT y DELETE son idempotentes; PATCH y POST documentan su comportamiento.
4. **Paginación** en toda colección: `limit` + `offset`, o cursor (`pageSize` + `pageToken`); envoltorio
   `{ items, page }`.
5. **Fechas** ISO 8601 / RFC 3339 en UTC (`format: date-time`); **montos** como string decimal + moneda
   ISO 4217.
6. **Datos personales (PII):** nunca en la ruta ni en la query; marcar los campos sensibles
   (`x-data-classification`), y no loguearlos.
7. **Compatibilidad hacia atrás:** el contrato de un endpoint existente no se cambia, ni para agregar
   campos opcionales. Esta regla manda sobre cualquier estándar que se importe; solo el equipo puede
   flexibilizarla. Lo distinto va en endpoints nuevos o en una versión mayor nueva, y eso lo deciden
   humanos, no la HU.
8. **Deprecación:** `deprecated: true` + headers `Deprecation` (RFC 9745) y `Sunset` (RFC 8594), con una
   fecha acordada. Deprecar un endpoint existente cambia su contrato: lo decide un humano fuera de la HU
   y el agente nunca lo hace.

Estas reglas de revisión se aplican a los endpoints **nuevos**. Los existentes no se tocan (regla 7).
9. **Catálogo de errores:** `type` de Problem Details apunta a una URI documentada y estable.
10. **Rate limiting:** 429 con `Retry-After` en APIs expuestas.

## 3. Decisiones que el estándar corporativo debe fijar

Las guías públicas difieren en estos puntos. El baseline eligió la opción entre paréntesis:

- Nombres en JSON: camelCase o snake_case (camelCase).
- Versionado: en la ruta, en un header o en la query (ruta, versión mayor).
- Paginación: offset o cursor (offset en la plantilla).
- Header de correlación: nombre exacto (`X-Correlation-Id`).
- Idempotencia: `Idempotency-Key` o `Repeatability-Request-ID` (`Idempotency-Key`, opcional).
