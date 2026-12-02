---
name: entregar
description: Entrega de una HU (pasos 8 y 9 del flujo del equipo). Corre el gate full (cobertura y contrato), commitea solo los archivos del cambio con el formato tipo(scope) [id] - Mensaje, empuja la rama y abre el PR hacia develop con AB#id, el checklist de criterios y el resultado del gate. Todo con la confirmación del dev. Úsala cuando el usuario pida /hu:entregar <id> o cuando /hu:estado la sugiera.
argument-hint: "<id de la HU>"
---

# Entregar la HU: gate full, commit, push y PR

Regla central: **los agentes proponen, los scripts deciden.** El gate full en verde es la condición para entregar. La guardia de push y `pr.mjs` deciden si se empuja y si se publica; tú no los esquivas.

Este es el único comando que commitea y empuja por su cuenta, porque ese es su objetivo. Aun así, **el dev confirma** el commit, el push y el PR.

## Ruta de los scripts

Usa la ruta absoluta que aparece en tu contexto como "Base directory for this skill" (en adelante `<skill>`) y `/` como separador. Los scripts están en `<skill>/../../scripts/` (`estado.mjs`, `gate.mjs` y `pr.mjs`) y la plantilla del PR en `<skill>/../../templates/pr.md`. Ejecuta todo desde la raíz del repo abierto.

## Pasos

1. **¿Corresponde este comando?**

   ```
   node "<skill>/../../scripts/estado.mjs"
   ```

   Agrega `--hu <id>` si el dev lo dio. Lee solo el JSON:

   - La última fase de `fases` tiene que ser `dev`. Si es `plan` o anterior, corresponde `siguiente.comando` (normalmente `/hu:dev <id>`). Si es `entregada`, el PR ya existe: corresponde `/hu:pr <id>`. Lo dices y te detienes.
   - Según `siguiente.paso`:

     | `siguiente.paso` | Qué haces |
     |---|---|
     | `gate`, `commit`, `push` o `entregar` | Sigues. |
     | `dev` | No hay gate o está en `fail`: corresponde `/hu:dev <id>`. Te detienes. |
     | `rama` | Le das al dev `siguiente.comando` (`git switch …`) y te detienes. |
     | `actualizar` | La rama remota tiene commits que no tienes. El dev decide si corre `git pull`; después vuelves a este paso. |
     | `remoto` o `revisar` | Muestras `siguiente.motivo` y te detienes: lo resuelve el dev. |

   Guarda `carpetaHu.ruta`, `carpetaHu.aiDir`, `rama`, `git.remoto` y `git.upstream`. Los archivos de trabajo (el cuerpo del PR, los JSON de las marcas) van en `<carpetaHu.aiDir>`, nunca en el árbol del repo: cambian la huella del gate.

2. **Revisar el árbol de trabajo:**

   ```
   git status --porcelain=v1 -uall
   ```

   Separa los archivos del cambio de la HU (producción, tests, `.ai/locks/hu-<id>.sha256`, contratos, `.bru`) de los ajenos. Si hay ajenos, le preguntas al dev qué hace con ellos; los guarda él, por ejemplo con `git stash`. La huella del gate cuenta todo el árbol, también lo que no se commitea: con archivos ajenos en el árbol, el commit no coincide con lo verificado y la guardia no deja empujar.

   Nunca entran al commit: `.env*`, credenciales, `docs/local`, carpetas `_ai`, reportes del gate, `TestResults`, salidas de build ni cobertura. El perfil `.ai/repo-profile.json` entra solo si el dev decidió versionarlo.

3. **Gate full:**

   ```
   node "<skill>/../../scripts/gate.mjs" --mode full --hu <id>
   ```

   Si `base.gate` de `estado.mjs` no es `null` (una HU que sale de una base que el gate no elige solo, como una dummy desde un release), agrega `--base <base.gate>` a cada corrida del gate.

   Actúa como dice la skill `gate`:

   | Salida | Qué haces |
   |---|---|
   | 0 | Sigues. |
   | 1 | Un `fail`: lo reparas en el código de producción. Si la cobertura queda bajo el mínimo, agregas tests nuevos que cubran el código de la HU; los congelados no se tocan. Si falla `contrato`, deshaces el cambio sobre el endpoint existente, o te detienes si la HU lo exige. Como máximo 3 ciclos de reparación. |
   | 2 | Un `error` de configuración o de entorno: lo explicas y te detienes. Lo resuelve un humano. |

   Guarda del reporte (`<carpetaHu.aiDir>/gate-report.json`) el estado de cada paso, `cobertura.lineas` y `cobertura.minimo` de cada proyecto, los `nuevos` del paso `contrato` y los pasos `skipped` con su motivo. Si reparaste algo, vuelve al paso 2.

4. **Proponer el commit.** Muéstrale al dev:

   - El mensaje, con el formato del equipo: `tipo(scope): [<id>] - Mensaje`.
     - `tipo`: `feat` si es una funcionalidad nueva, `fix` si es una corrección, o `refactor`, `test`, `docs` o `chore`.
     - `scope`: el módulo o proyecto, en minúsculas.
     - `Mensaje`: en español, empieza con mayúscula, sin punto final y dice el resultado. Por ejemplo: `feat(pagos): [1234] - Consulta de pagos pendientes por póliza`.
   - La lista exacta de archivos que vas a agregar.
   - El push que viene después: `git push -u <git.remoto> <rama>` si `git.upstream` es `null`, o `git push`.

   Pregúntale: "¿Commiteo y empujo así?". **Espera su confirmación explícita.** Si pide varios commits, cada uno sigue el formato.

5. **Commit y push**, con la confirmación:

   ```
   git add -- <archivo> [<archivo>...]
   git commit -m "<mensaje>"
   ```

   - Nunca `git add -A` ni `git add .`.
   - Si el hook de commits del repo rechaza el mensaje, muestras su salida, propones otro mensaje y vuelves a pedir confirmación.
   - Vuelve a correr `estado.mjs`: `gate.coincideHead` tiene que ser `true`. Si es `false`, el commit no es lo que verificó el gate (faltó un archivo o hubo cambios después): vuelves al paso 2.

   Después empuja con el comando que mostraste. Para empujar hace falta `/hu:gate full` en verde sobre el commit. La guardia de push lo revisa:

   - Exige un reporte del gate full (paso 3) en verde con la misma huella que el commit. Un gate fast no alcanza, aunque esté en verde.
   - El gate más reciente sobre ese contenido también tiene que estar en verde: uno viejo en verde no tapa uno nuevo en rojo. Si después del full corriste otro gate sobre el mismo árbol y falló, el push queda bloqueado hasta que el full vuelva a pasar.
   - Si bloquea, citas el motivo exacto ("[Kit HU] Push bloqueado: …") y no buscas otro camino. Lo normal es volver a correr `/hu:gate full --hu <id>` sobre el árbol igual a HEAD y repetir el push. Si tiene que salir igual, lo hace el dev a mano.
   - Si el remoto rechaza el push (por ejemplo, porque la rama remota avanzó), te detienes: el dev decide si trae los cambios. Después se repite el gate.

6. **Armar el cuerpo del PR** con `<skill>/../../templates/pr.md`. Delega la redacción en el subagente `hu-redactor`: pásale la plantilla y los datos de la tabla, y te devuelve el texto. Él no edita archivos; tú lo guardas en `<carpetaHu.aiDir>/pr.md`.

   | Marcador | De dónde sale |
   |---|---|
   | `id`, `titulo` | El id y el título de la HU, de `01-analisis.md`. |
   | `resumen` | De 2 a 4 líneas: qué cambia, por qué y para quién. |
   | `cambios` | `git diff --stat <mergeBase> HEAD` y `git log --format="%h %s" <mergeBase>..HEAD` (`mergeBase` sale del reporte del gate), agrupados por proyecto o capa, con los archivos principales del repo. |
   | `endpoints` | Los `nuevos` del paso `contrato`, y "los endpoints existentes no cambian". Si la HU no toca endpoints, "Sin cambios". |
   | `bd` | El impacto en BD de `01-analisis.md` (consultas, SP o migración a Dapper), o "Sin cambios en la base de datos". |
   | `criterios` | Una casilla `- [x]` por criterio de `01-analisis.md`, con el test o el `.bru` que lo cubre. `- [ ]` y el motivo si alguno no está cubierto. |
   | `commit` | El sha corto de HEAD. |
   | `tests`, `cobertura`, `contrato`, `lintOpenapi`, `analisis`, `otrosPasos` | El reporte del gate full: estado y dato clave de los pasos `build` y `test`, `coverage` (por ejemplo "92,4 % de líneas, mínimo 90 %"), `contrato`, `openapi`, `semgrep` y `gitleaks`, y el resto (`e2e`, `stryker`…). Un paso `skipped` dice "omitido" y su motivo. |
   | `bruno` | `fases.dev.bruno`: pasaron / total en local, o por qué no corrió. |
   | `revisar` | Dónde mirar con atención: decisiones de diseño, zona legacy, consultas a la BD. Si no hay nada, "Nada en particular". |
   | `fueraDeAlcance` | Lo que la HU no pide y no se tocó, o "Nada". |

   - Quita todos los comentarios `<!-- … -->` y comprueba que no quede ningún `{{…}}`.
   - El texto es para los revisores: puede nombrar archivos del repo, pero nunca rutas de la máquina, `docs/local`, `_ai`, `.ai`, los documentos de trabajo (`0X-*.md`) ni el contexto de la IA ("según el archivo", "en mi contexto", "como IA").
   - Delega en `hu-verificador` las afirmaciones del checklist y de la tabla de validación, con el reporte del gate y los archivos de test como evidencia. Lo `refutado` o `sin evidencia` se corrige o se quita.

7. **Publicar el PR.** El título es el del commit principal (`tipo(scope): [<id>] - Mensaje`). Primero, la simulación:

   ```
   node "<skill>/../../scripts/pr.mjs" crear --hu <id> --titulo "<título>" --archivo "<carpetaHu.aiDir>/pr.md" --dry-run
   ```

   Si `base.prConBase` de `estado.mjs` es `true`, agrega `--base <base.pr>` a `pr.mjs crear`.

   - **Exit 3** (texto no publicable): reescribes el título o el cuerpo según `problemas[]` (`campo`, `regla`, `fragmento`, `linea`) y repites la simulación.
   - **Exit 0:** muéstrale al dev `titulo`, `base`, `borrador`, `cuerpo` y `avisos`, y pregúntale "¿Creo el PR?". **Espera su confirmación explícita.** `--draft` solo si él lo pide.

   Con la confirmación, el mismo comando sin `--dry-run`:

   | Salida | Qué haces |
   |---|---|
   | 0, `creado: true` | Guardas `numero` y `url`. |
   | 0, `creado: false` | La rama ya tenía un PR abierto: muestras `aviso` y usas ese PR. No creas otro. `base` y `borrador` son los del PR que existe, no los pedidos; si no son los que el dev quiere, los cambia él en GitHub. |
   | 1 | Error de uso: rama protegida, rama de otra HU o rama sin empujar. Lo corriges según el mensaje (por ejemplo, vuelves al push). |
   | 2 | `gh` no está instalado o no tiene sesión: el dev corre `gh auth login`. Nunca pides ni muestras el token. Con `red` o `servicio`, muestras el error y te detienes. |
   | 3 | Como en la simulación: reescribes y vuelves a mostrar el texto antes de publicar. |

   `AB#<id>` vincula el PR con la HU en ADO. El PR hacia el release de QA lo abre el dev más adelante.

8. **Marcar la fase.** Escribe `<carpetaHu.aiDir>/marca-entregada.json` con `{"pr": {"numero": <n>, "url": "<url>"}, "commit": "<sha corto>", "gate": {"modo": "full", "status": "pass", "cobertura": <lineas>}}` y corre:

   ```
   node "<skill>/../../scripts/estado.mjs" marcar entregada --hu <id> --json-archivo "<carpetaHu.aiDir>/marca-entregada.json"
   ```

   Desde aquí el hook `agentStop` deja de actuar sobre la HU.

9. **Responder** con una tabla corta:

   | Qué | Resultado |
   |---|---|
   | Gate full | estado y cobertura de líneas por proyecto; los pasos `skipped` con su motivo |
   | Commit | sha corto y mensaje |
   | Push | rama y remoto |
   | PR | `#<numero>` con su enlace, base y si es borrador |
   | Task de desarrollo | el id de `fases.plan.tasks.desarrollo`; este comando no la cambia en ADO |

   Cierra con **Siguiente:** `/hu:pr <id>` cuando termine el pipeline o lleguen comentarios de revisión (`/hu:estado` lo indica).

## Prohibido

- Entregar sin el gate full en verde, o con un paso en `error`.
- Commitear o empujar sin la confirmación del dev, usar `git add -A` o `git add .`, o agregar archivos ajenos a la HU, secretos o carpetas de trabajo.
- Empujar a main, master, develop o release/*, usar `--force`, o esquivar la guardia de push.
- Crear el PR o escribir en GitHub con algo que no sea `pr.mjs`: nada de `gh pr create`, `gh api` con escritura, REST directo ni los MCP de escritura. Un hook lo bloquea.
- Hacer el merge del PR: lo hace siempre un humano.
- Editar tests congelados, el lock o el perfil para que el gate pase.
- Leer `.env`, o pedir, mostrar o comprobar tokens o PAT.
