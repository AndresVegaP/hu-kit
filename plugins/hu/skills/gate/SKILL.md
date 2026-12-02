---
name: gate
description: Corre el gate determinista del kit HU sobre el repo abierto. Modo fast — locks, supresiones nuevas, build, format, lint, tests (y arquitectura), lint OpenAPI y contrato (los endpoints que ya existían no cambian). Modo full — además cobertura mínima, e2e, Stryker, Semgrep y gitleaks. Úsala cuando el usuario pida /hu:gate, antes de dar por terminado un cambio de código y antes de commitear o hacer push.
argument-hint: "[fast|full] [--hu <id>] [--only <pasos>]"
---

# Gate del kit HU

Regla central: **los agentes proponen, los scripts deciden.** El gate dice si el código cumple; tú no lo interpretas a tu favor.

## Ruta del script

Usa la ruta absoluta que aparece en tu contexto como "Base directory for this skill" (en adelante `<skill>`) y `/` como separador. El script es `<skill>/../../scripts/gate.mjs`. Ejecútalo desde la raíz del repo abierto. Necesita el perfil confirmado `.ai/repo-profile.json`; si no existe, corre antes `/hu:repo-preparar`.

## Pasos

1. **Correr el gate** (modo `fast` si el usuario no pidió otro):

   ```
   node "<skill>/../../scripts/gate.mjs" --mode fast
   ```

   Si conoces la HU (por la rama `feature/<id>_...`, `dummy/<id>_...` o el estado de la HU), agrega `--hu <id>`: el reporte queda en la carpeta de la HU (`.../_ai/gate-report.json`).

2. **Leer solo el JSON** que imprime el script. No abras logs crudos: cada paso trae `status`, `reason`, `tail` y `failures`.

3. **Actuar según el código de salida:**

   | Salida | Significa | Qué haces |
   |---|---|---|
   | 0 | Todo pasa | Informas y terminas. |
   | 1 | Algún paso en `fail`: el código no cumple | Reparas el **código de producción** con `failures` y `tail`. Repites solo esos pasos con `--only <paso>[,<paso>]` y al final corres el gate completo sin `--only`. |
   | 2 | Algún paso en `error`: configuración o entorno | **No lo esquivas ni tocas el código.** Explicas al dev qué falta (comando inexistente, perfil sin confirmar, Spectral sin red, Windows bloqueó un ejecutable, etc.) y te detienes. |

   Si hay pasos en `fail` y en `error` a la vez, el código de salida es 2: primero lo resuelve el dev.

   Excepciones, porque el contrato de un endpoint que ya existía no se cambia nunca:
   - si el `fail` del paso `openapi` está en un endpoint que ya existía antes de la HU, no lo repares. Te detienes y avisas al dev;
   - si falla el paso `contrato`, la única reparación es **deshacer** el cambio sobre ese endpoint (ver [Contrato](#contrato)). Si la HU no se puede cumplir sin él, te detienes y avisas al dev.

   **`fail` o `error`:** `fail` es que el código no cumple: un build roto, tests en rojo, una supresión nueva, una violación del lint OpenAPI, un cambio en un endpoint existente, cobertura bajo el mínimo o un timeout. Eso lo reparas tú. `error` es que el gate no pudo verificar por la configuración o el entorno, y eso no se arregla tocando el código. Por ejemplo:
   - un comando del perfil no existe;
   - el perfil no tiene `commands.test` o no hay tests;
   - el perfil tiene dos proyectos con el mismo nombre (el gate da `config-error` sin correr nada);
   - una herramienta se cayó, como Spectral sin red, oasdiff o semgrep mal configurado;
   - un contrato en YAML sin oasdiff en el PATH;
   - `commands.coverage` no dejó el reporte de `coverageReport`, el mínimo de cobertura no es válido, o hay varios reportes y alguno no trae el detalle por línea;
   - `config/equipo.json` no se puede leer o sus ramas no son válidas;
   - Windows bloqueó un ejecutable (Control de aplicaciones, Smart App Control o una directiva de grupo), como el `.exe` de los tests de integración. Pasa en cualquier paso: la salida trae `Win32Exception (4551)`, "Una directiva de Control de aplicaciones bloqueó este archivo" o "An Application Control policy has blocked this file". Lo resuelve el dev o TI autorizando ese ejecutable. No cuenta como ciclo de reparación.

4. Los pasos `skipped` no cuentan como aprobados: lístalos con su motivo. El paso `test` nunca queda en `skipped` por falta de tests: da `error` si el perfil no tiene `commands.test`, si un proyecto .NET no tiene ningún `.csproj` de tests o si el comando no ejecuta ningún test. Lo resuelve el dev con `/hu:repo-preparar`; no lo repares tú.

5. **Como máximo 3 ciclos de reparación.** Si sigue fallando, te detienes y resumes qué falla y por qué.

6. **Responder** con una tabla (paso, estado, motivo), la ruta del reporte y cuántos ciclos usaste.

## Base del diff

Los pasos `suppressions`, `contrato`, `semgrep` y `gitleaks`, y el `--since` de Stryker.NET, miran solo lo que agregó la rama: el diff contra el merge-base de una base y `HEAD`. El gate toma las bases de `config/equipo.json` (u otro indicado con `--config` o `HU_EQUIPO_CONFIG`): `ramas.feature.base` y `ramas.dummy.base`, que por defecto son `develop` y `main`. Elige según la rama actual y toma la primera que exista:

| Rama actual | Sale de | Candidatas, en orden (con las bases por defecto) |
|---|---|---|
| con el prefijo de `ramas.dummy.prefijo` (`dummy/<id>_...`) | `ramas.dummy.base` | `origin/main`, `main`, `origin/develop`, `develop` |
| `feature/<id>_...` o cualquier otra (también `HEAD` suelto) | `ramas.feature.base` | `origin/develop`, `develop`, `origin/main`, `main` |

- `--base <ref>` siempre manda. Úsalo si la rama sale de otra parte, por ejemplo una `dummy` creada desde `release/x.y`: `--base origin/release/x.y`.
- El reporte trae `branch`, `base` y `mergeBase`. Si las supresiones muestran archivos que la HU no tocó, revisa la base antes de reparar nada.
- Si el reporte trae `avisos`, la base no es la que el equipo configuró para esta rama: es la del otro tipo, o `develop` o `main` de respaldo porque no existe ninguna de `equipo.json`. Con una base equivocada, el paso `contrato` puede ver como nuevos endpoints que ya existían. Muéstrale el aviso al dev antes de dar el gate por bueno.
- Si no existe ninguna candidata, esos pasos quedan `skipped` con el motivo `sin base: …`. Pregunta al dev de qué rama salió la HU y vuelve a correr el gate con `--base <ref>`.
- Si `equipo.json` no se puede leer o sus ramas no son válidas, esos pasos dan `error`. Lo corrige el dev (o pasa `--base`).

## Contrato

El paso `contrato` (fast y full) comprueba la regla del equipo: **el contrato de un endpoint que ya existía no se cambia nunca**; solo se agregan endpoints nuevos. Por cada `openapiSpecs` del perfil compara el spec del árbol de trabajo con su versión en el merge-base (`git show <merge-base>:<ruta>`):

- **Con `oasdiff` en el PATH** manda `oasdiff changelog <base> <actual> -f json`. Solo pasa la entrada `endpoint-added`. Cualquier otra, aunque oasdiff la marque como INFO o WARN, es `fail`.
- **Sin oasdiff**, en specs JSON usa el comparador propio. Cada operación (ruta + método) que ya estaba en la base tiene que seguir igual, con sus `$ref` resueltos (también los recursivos): parámetros (los del path item más los propios), request, respuestas, media types, headers y seguridad efectiva. También cuenta lo que la operación hereda de afuera:
  - la ruta base de `servers` (OpenAPI 3.x: los de la operación, los del path item o los globales). Cuenta la ruta, no el host, que cambia por entorno;
  - en Swagger 2.0, `basePath` y los `consumes` y `produces` efectivos (los de la operación o, si no declara, los globales). `consumes` solo cuenta si la operación tiene cuerpo (`in: body` o `formData`).

  Los subtipos de `discriminator.mapping` (la herencia por `allOf` de NSwag y Swashbuckle) se comparan resueltos. En OpenAPI 3.1 cuentan las claves hermanas de un `$ref` (`default`, `enum`, `maxLength`...); en 3.0 no. No cuentan los textos de documentación (`description`, `summary`, `title`, ejemplos), el orden de las claves ni el de `enum`, `required`, `allOf` u `oneOf`, ni el nombre de los schemas. Las rutas se emparejan sin el nombre de sus parámetros (`/polizas/{id}` y `/polizas/{polizaId}` son el mismo endpoint), así que renombrar un parámetro de ruta aparece como un cambio en sus parámetros. Una operación que desaparece también es `fail`.
- Si el comparador propio no puede con el spec (demasiado grande o anidado), el paso da `error` y pide instalar oasdiff.
- **Un spec YAML sin oasdiff** da `error`: lo resuelve el dev instalando oasdiff o versionando el contrato en JSON.
- Un spec que no estaba en la base pasa (todo es nuevo). Sin `openapiSpecs` el paso queda `skipped`.

El paso trae `herramienta` (`oasdiff` o `comparador`), `nuevos` (los endpoints agregados) y, si falla, un `tail` con una línea por endpoint cambiado (`<spec>: <MÉTODO> <ruta>: <qué cambió>`). `avisos` lista lo que el comparador no pudo seguir, como un `$ref` externo o uno roto.

Cuando falla:
1. Deshaces el cambio sobre el endpoint existente: vuelves a dejar su ruta, parámetros, request, response y seguridad como en la base. Si el cambio llegó por un schema compartido, no lo toques: crea un schema propio para lo nuevo (por ejemplo `PolizaV2`).
2. Si la HU pide justamente ese cambio, no lo hagas. Te detienes y avisas al dev con el detalle del `tail`: la salida (un endpoint o una versión nueva) la deciden humanos.
3. Nunca cambias la base, el perfil (`openapiSpecs`) ni el spec de la rama base para que el paso pase.

## Cobertura

El paso `coverage` corre solo en modo full y solo si el proyecto tiene `commands.coverage` en el perfil; si no, queda `skipped`. Corre ese comando (los tests con cobertura) y lee `coverageReport`, relativo a la raíz del proyecto (admite globs, por ejemplo `**/TestResults/*/coverage.cobertura.xml`). Lee Cobertura XML, `lcov.info` y el `coverage-summary.json` de Istanbul. Si hay varios reportes (uno por proyecto de tests de .NET, y cada uno trae todos los ensamblados que carga), los une por archivo y línea: una línea cuenta una vez y está cubierta si tiene hits en alguno de los reportes. Con un solo reporte usa su total.

- **Mínimo:** `coverageMin` del proyecto en el perfil o, si no tiene, `gate.coberturaMinima` de `config/equipo.json` (90 por defecto). Otro `equipo.json` se indica con `--config <archivo>` o con `HU_EQUIPO_CONFIG`.
- **`fail`:** los tests fallan dentro del comando, o la cobertura de líneas queda bajo el mínimo. El paso trae `cobertura` (`lineas`, `minimo`, `origenMinimo`, `formato`, `reportes` y, si unió varios, `combinacion`). Lo reparas agregando tests que cubran el código de la HU.
- **`error`:** el comando no dejó un reporte nuevo (no existe o es de una corrida anterior), el reporte no se puede leer, falta `coverageReport` o el mínimo no es válido. También si hay varios reportes y alguno no trae el detalle por línea (como `coverage-summary.json`): no se pueden unir sin contar dos veces las mismas líneas, así que hace falta un reporte combinado (por ejemplo con ReportGenerator). Lo resuelve el dev con `/hu:repo-preparar`.
- El reporte de cobertura no entra en la huella `tree`.

## Prohibido

- Editar tests, archivos bajo `.ai/locks` o el perfil para que un paso pase. Eso incluye bajar `coverageMin`, cambiar `coverageReport` o sacar un spec de `openapiSpecs`.
- Agregar supresiones (`#pragma warning disable`, `.skip(`, `[Ignore]`, `eslint-disable`, `<NoWarn>`, `ExcludeFromCodeCoverage`, `istanbul ignore`, etc.): el paso `suppressions` las detecta en el diff.
- Cambiar el contrato de un endpoint que ya existía, aunque la HU lo pida.
- Reformatear archivos que no tocaste en esta HU. Si `format` falla por archivos ajenos al cambio (por ejemplo, finales de línea LF o CRLF de todo el repo), informa y no corras `dotnet format` sobre todo el repo.

## Huella y push

- `node "<skill>/../../scripts/gate.mjs" --fingerprint` devuelve `head`, `diffSha256` y `tree` del árbol actual. Si no coinciden con los del reporte, el reporte es viejo.
- `tree` no cuenta los reportes del gate, las carpetas `_ai/` ni el perfil del kit (`.ai/repo-profile*.json`): son del kit, no del producto. Los locks y los baselines de `.ai/` sí cuentan.
- `tree` es la huella de contenido. Si commiteas **exactamente** lo que verificó el gate, el commit tiene el mismo `tree` que el reporte (`--fingerprint --rev HEAD`), así que no hace falta repetir el gate después del commit.
- Un hook del plugin revisa cada `git push`. Solo lo deja pasar si el último gate (completo, sin `--only` ni `--project`) está en verde y su `tree` coincide con el del commit que se empuja. Nunca deja empujar a main, master, develop ni release/*. Si te bloquea, informa el motivo exacto y no intentes esquivarlo:
  - commitea lo que falta, o vuelve a correr el gate sobre el último commit;
  - si el push tiene que salir igual, lo hace el dev a mano.
