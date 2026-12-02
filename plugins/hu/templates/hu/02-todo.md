# Plan de trabajo HU {{id}}: {{titulo}}

> Documento de trabajo local, fuera de git. Lo generó `/hu:plan` el {{fecha}} a partir del análisis.
> Lo sigue `/hu:dev`: primero los tests (en rojo), el dev los aprueba y se congelan; después el código hasta el gate en verde.

| Dato | Valor |
|---|---|
| Repo | {{repo}} |
| Rama | {{rama}} |
| Story points | {{sp}} |
| Task de desarrollo | {{taskDesarrollo}} |
| Alcance comentado en la HU | {{comentarioAlcance}} |

## Criterio → test → cambio

Una sección por proyecto y zona. Cada criterio tiene al menos un test; cada test, el cambio que lo pone en verde.

{{zonas}}

<!-- Formato de cada zona (bórralo al llenar):

### <proyecto> · <zona> (<clean|legacy|shared>)

| # | Criterio | Test (tipo, nombre y archivo) | Cambio (archivo y capa) |
|---|---|---|---|
| C1 | ... | Unitario: `Debe_...` en `tests/...` | `src/...` (Application) |

-->

## Contratos

- Endpoints existentes: sin cambios en ruta, parámetros, request, response, códigos ni seguridad. Lo verifica el paso `contrato` del gate.
- Endpoints nuevos: {{endpointsNuevos}}
- Cada cambio de contrato pasa por la skill `api-practices` y su lint.

## Base de datos

{{bd}}

## Pruebas de punta a punta (Bruno)

{{bruno}}

## Orden de trabajo

{{orden}}

## Definición de terminado

- [ ] Tests de todos los criterios escritos, en rojo y aprobados por el dev (se congelan con `locks.mjs`).
- [ ] Código de producción hasta `/hu:gate fast` en verde, sin tocar los tests congelados.
- [ ] `/hu:gate full` en verde: cobertura de líneas de al menos {{coberturaMinima}} %, contrato sin cambios en endpoints existentes, Semgrep y gitleaks limpios.
- [ ] Colección de Bruno de los endpoints nuevos o cambiados, en verde en local.
- [ ] Commit con el formato `tipo(scope): [{{id}}] - Mensaje`.

## Fuera de alcance

{{fueraDeAlcance}}
