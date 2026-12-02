---
name: repo-preparar
description: Prepara un repo para el kit HU, una vez por repo. Detecta stack, proyectos, zonas (clean, legacy, shared), comandos de build, test y cobertura, contratos OpenAPI y la carpeta de documentos por sprint, y propone el perfil .ai/repo-profile.json para que el dev lo confirme. Úsala cuando el usuario pida /hu:repo-preparar o cuando un script del kit diga que falta el perfil o que no está confirmado.
argument-hint: "[carpeta raíz, si no es la abierta]"
---

# Preparar el repo para el kit HU

El perfil del repo es la **única fuente de verdad** para los scripts del kit: qué proyectos hay, qué zonas tienen arquitectura clean o legacy, con qué comandos se compila y se prueba, dónde están los contratos OpenAPI y dónde van los documentos de cada HU. **Los scripts proponen y un humano confirma. Tú nunca confirmas por el dev.**

## Ruta del script

Usa la ruta absoluta que aparece en tu contexto como "Base directory for this skill" (en adelante `<skill>`) y `/` como separador. El script es `<skill>/../../scripts/repo.mjs`. Ejecútalo desde la carpeta abierta en el editor (la raíz del workspace), o pasa `--root <carpeta>` si el usuario indicó otra.

## Pasos

1. **Detectar:**

   ```
   node "<skill>/../../scripts/repo.mjs" detect
   ```

   Deja `.ai/repo-profile.proposed.json` y devuelve un resumen en JSON.

2. **Mostrar la propuesta** en una tabla corta, en lenguaje simple:
   - proyectos (nombre, stack, tipo);
   - zonas (id, arquitectura y carpetas);
   - comandos (build, test, format, lint, e2e y coverage);
   - cobertura: `coverageReport` y, si el dev lo pide, `coverageMin`;
   - contratos OpenAPI (`openapiSpecs`);
   - carpeta de las HU (`docs.root` y plantillas);
   - notas y advertencias.

   Marca qué se infirió y qué falta. Haz como máximo 3 preguntas, solo sobre campos en `null` o advertencias que cambian algo.
   Si un proyecto no tiene `commands.test`, pregúntalo siempre: sin ese comando el gate da `error` y no hay push. Si el proyecto no tiene código que probar, propón sacarlo del perfil.

   **Nombres de proyecto:** son únicos en el perfil, porque los usan `--project` y el reporte del gate. Si dos proyectos se llamaban igual, `detect` ya los distinguió (por ejemplo `web@apps/web`) y lo dejó en las notas. El dev puede cambiarlos, pero sin repetir: con nombres repetidos el gate da `config-error`.

   **Cobertura** (paso `coverage` del gate full; el mínimo es `gate.coberturaMinima` de `config/equipo.json`, 90 por defecto):
   - **Node:** si hay un script `coverage` o `test:coverage`, `detect` lo propone en `commands.coverage` y propone `coverageReport` (`coverage/coverage-summary.json` con el reporter `json-summary`, o `coverage/lcov.info`). Si una nota pide confirmar el reporte, pregúntalo.
   - **.NET:** `detect` deja `commands.coverage` y `coverageReport` en `null` y anota el comando sugerido según el runner de tests. Con Microsoft.Testing.Platform es `dotnet test … --coverage --coverage-output-format cobertura` con el paquete `Microsoft.Testing.Extensions.CodeCoverage`. Con VSTest es `dotnet test … --collect "XPlat Code Coverage"` con `coverlet.collector`. Pregunta si los proyectos de test ya tienen ese paquete. Si el dev lo confirma, completa los dos campos con lo de la nota. Agregar el paquete es un cambio del repo que decide el dev.
   - `coverageMin` (opcional, por proyecto) solo si el dev lo pide: manda sobre el mínimo del equipo.

   **Contratos:** el paso `contrato` del gate compara cada `openapiSpecs` con su versión en la rama base. Sin `oasdiff` en el PATH solo compara los JSON: si un contrato es YAML, avisa que hace falta oasdiff (o versionarlo en JSON).

3. **Esperar la confirmación explícita del dev en el chat** (por ejemplo: "confirmo el perfil", con o sin correcciones). Recién entonces escribe `.ai/repo-profile.json` con la propuesta, las correcciones del dev y `"confirmed": true`. Si el dev no confirma, no escribas nada más.

4. **Preguntar si el perfil se versiona.** Recomienda versionarlo con un PR en el repo, para que todo el equipo use el mismo. Si el dev prefiere dejarlo local, agrega a `.git/info/exclude` solo `/.ai/repo-profile.json` y `/.ai/repo-profile.proposed.json`, no toda la carpeta `.ai/`: los locks y los baselines que viven ahí se versionan. No edites el `.gitignore` del repo y no hagas commits por tu cuenta. El gate no cuenta el perfil en su huella, así que dejarlo sin versionar no bloquea el push.

5. **Reglas por zona (opcional, solo si el dev acepta):**

   ```
   node "<skill>/../../scripts/repo.mjs" emit-rules
   ```

   Genera `.github/instructions/zone-*.instructions.md`, que Copilot carga solo al tocar archivos de cada zona. Son archivos para versionar en el repo. Con `--claude` también se generan las de Claude Code; solo si el dev lo pide.

6. **Comprobar la carpeta de las HU** sin crear nada:

   ```
   node "<skill>/../../scripts/repo.mjs" hu-dir 0 --iteration "Sprint 26.4.3"
   ```

   Muestra dónde quedaría una HU de ese sprint. La convención del kit es `docs/local/sprint-26_4_3/HU-<id>`, fuera de git. Si el repo ya tenía carpetas de sprint versionadas en `docs/`, `detect` adoptó esa convención y lo dice en `docsWarnings`: ahí `hu-dir --create` deja fuera de git (en `.git/info/exclude`) solo los documentos de trabajo del kit (`0X-*.md`) y la carpeta `_ai` de cada HU. Díselo al dev; si prefiere no mezclarlos con los docs del repo, propón `docs.root` `"docs/local"`.

7. **Responder** con lo que quedó: perfil confirmado (sí o no), dónde está, si se versiona, si se generaron reglas, y la carpeta de ejemplo para una HU.

## Reglas

- Nunca pongas `"confirmed": true` sin la confirmación del dev en el chat.
- Nunca cambies un comando del perfil para que un gate pase (por ejemplo, `commands.format: null`) sin preguntar. Lo mismo con `commands.coverage`, `coverageReport`, `coverageMin` y `openapiSpecs`.
- Si `detect` falla o el repo es demasiado grande, informa el error tal cual y propone `--root` sobre una carpeta más acotada.
