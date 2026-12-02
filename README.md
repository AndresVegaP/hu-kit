# Kit HU

Kit de agentes para llevar **historias de usuario (HU) de Azure DevOps de punta a punta con GitHub Copilot**, en repos .NET y Node:

- preanálisis, activación, análisis y plan;
- desarrollo con tests primero;
- entrega con PR, revisión y QA;
- cierre.

Se distribuye como **Agent Plugin**. Este repo es a la vez el marketplace (`hu-kit`) y el plugin (`hu`). Cada dev lo instala una vez y queda disponible en todos sus repos: en VS Code (Copilot harness), en la Copilot CLI y en la Copilot app.

**Principio de diseño: los agentes proponen y los scripts deciden.** Lo que se puede verificar lo decide un script determinista en Node, sin dependencias: el gate, la huella del commit, el filtro de publicación, el estado de la HU. Los hooks protegen lo que no se negocia. El agente redacta, implementa y pregunta.

## El flujo

| Paso | Comando | Qué hace |
|---|---|---|
| — | `/hu:entorno` | Revisa herramientas (node, git, gh, az, bru, SQLcl, oasdiff, dotnet, pwsh), sesiones y la configuración de ADO. |
| — | `/hu:repo-preparar` | Detecta proyectos, zonas, comandos (build, test, cobertura) y contratos OpenAPI, y propone el perfil `.ai/repo-profile.json`. El dev lo confirma. Una vez por repo. |
| 1–3 | `/hu:preanalisis <id>` | Lee la HU de ADO, crea la carpeta local de la HU, busca contexto en git (commits, ramas, endpoints), estima los story points y escribe `00-preanalisis.md`. No escribe en ADO. |
| 4 | `/hu:activar <id>` | Crea la rama `feature/<id>_<Nombre>` (o `dummy/…`), deja la HU activa con los SP y asignada, y crea la task de análisis del repo. |
| 5 | `/hu:analisis <id>` | Hace primero un contexto determinista y luego el análisis experto con subagentes (repo y BD). El verificador revisa las afirmaciones. Las preguntas al PO se publican con la confirmación del dev. |
| 6 | `/hu:plan <id>` | Cierra la task de análisis, comenta el alcance en la HU, crea la task de desarrollo y escribe `02-todo.md`. Se detiene ante un bloqueante real. |
| 6–7 | `/hu:dev <id>` | Escribe los tests a partir de los criterios, en rojo. Cuando el dev los aprueba, se congelan y nadie los edita. Después implementa hasta tener el gate en verde. Un hook no deja terminar con tests en rojo. |
| 8–9 | `/hu:entregar <id>` | Corre el gate full (cobertura y contrato), hace el commit con el formato del equipo, el push (la guardia exige el gate full en verde sobre ese commit) y el PR a `develop` con AB#. |
| 10–11 | `/hu:pr <id>` | Revisa los hilos y el pipeline y los clasifica. **Te muestra la tabla antes de actuar.** Después corrige, responde y resuelve. Se puede repetir. |
| 12–13 | `/hu:qa <id>` | Corre Bruno contra QA y cierra la task de desarrollo con los enlaces de Sonar y Veracode. Crea las tasks de documentación y certificación, y los test cases vinculados como Tested By. |
| 14 | `/hu:cerrar <id>` | Escribe el resumen con evidencias, publica el comentario de cierre, deja la HU cerrada y propone lecciones para la retro. |
| — | `/hu:estado` | Dice en qué fase está la HU y cuál es el siguiente comando. |
| — | `/hu:gate` | Gate determinista:<br>• **fast:** locks, supresiones nuevas, build, format, lint, tests, arquitectura, OpenAPI y contrato;<br>• **full:** además cobertura, e2e, Stryker, Semgrep y gitleaks. |

En VS Code el agente se llama **hu-dev**; en la CLI, **hu:hu-dev**. Los subagentes son de solo lectura:

- **hu-explorador:** mapa del repo con evidencias.
- **hu-analista-bd:** consultas a la BD.
- **hu-redactor:** textos para ADO y PR a partir de las plantillas.
- **hu-verificador:** revisa afirmaciones contra la evidencia.

## Lo que el kit no negocia

- **El contrato de un endpoint existente no cambia.** Solo se agregan endpoints nuevos. El paso `contrato` del gate compara cada OpenAPI con su versión en la rama base. Usa `oasdiff` o, en JSON, un comparador propio.
- **La HU manda sobre la base de datos.** El hook de SQL deja pasar a las herramientas de Oracle (MCP de SQLcl o terminal) solo consultas: SELECT, WITH, DESCRIBE, SHOW e INFO.
- **Nada local ni del contexto de la IA llega a ADO o a un PR.** Todo texto que sale pasa por `lib/publicable.mjs`, que rechaza:
  - rutas locales y carpetas de trabajo;
  - marcadores sin llenar;
  - frases de contexto de la IA;
  - secretos.
- **ADO y GitHub se escriben solo por el kit.** Las escrituras van por `ado.mjs` y `pr.mjs`, con filtro, `--dry-run` y la confirmación del dev. Los hooks niegan las escrituras directas: MCP, `az boards`, `gh pr` y REST.
- **Push solo con el gate full en verde, sobre el commit exacto.** La guardia compara la huella de contenido del gate full más reciente con la del commit que se empuja; un gate fast no alcanza y uno viejo en verde no tapa uno nuevo en rojo. Nunca empuja a main, master, develop ni release/*. El merge lo hace siempre un humano.
- **Los tests aprobados no se tocan.** `locks.mjs` los congela y un hook niega editarlos.
- **Secretos.** No se leen `.env` ni tokens (PAT de ADO, `az`, `gh auth token`), y no se vuelca el entorno.

Límite general: los hooks son la red del caso normal, no una barrera contra un agente que quiera esquivarlos. Las barreras reales son los permisos:

- un usuario de BD de solo lectura;
- tokens con el permiso justo;
- la protección de ramas en GitHub.

## Instalación

La guía completa, con la política de Copilot, el repo del kit, cada dev, cada repo, ADO, Oracle y la solución de problemas, está en [docs/onboarding.md](docs/onboarding.md). En corto:

**VS Code:** en los ajustes de usuario va `"chat.plugins.marketplaces": ["AndresVegaP/hu-kit"]`. Después, en Extensiones, filtra por **Complementos de agente** e instala **hu**.

**Copilot CLI:**

```powershell
copilot plugin marketplace add AndresVegaP/hu-kit
```

```powershell
copilot plugin install hu@hu-kit
```

Si tu empresa usa una copia propia (un fork), reemplaza `AndresVegaP/hu-kit` por la de tu organización.

## Configuración

Todo lo que es propio de un equipo vive en [`plugins/hu/config/equipo.json`](plugins/hu/config/equipo.json):

| Clave | Para qué |
|---|---|
| `ado.organization`, `ado.project`, `ado.team` | Dónde están las HU. También sirven `HU_ADO_ORG` y `HU_ADO_PROJECT`. |
| `ado.fields` | Campos de story points, criterios de aceptación, prioridad del backlog y actividad. |
| `ado.huTypes`, `ado.estados`, `ado.actividades` | Tipos de HU, estados lógicos (HU activa o cerrada; task por hacer, activa o cerrada) y actividad de cada task. |
| `ado.testPlan` | Plan y suite donde van los test cases. |
| `ramas`, `pr` | Prefijos y bases de las ramas `feature`/`dummy`, y la base del PR. |
| `gate.coberturaMinima` | Cobertura mínima de líneas (90 por defecto). |
| `publicacion.frasesProhibidas` | Frases que nunca se publican en ADO ni en un PR. |
| `calidad` | Enlaces de Sonar y Veracode, y la URL base de QA para los test cases. |
| `estimacion`, `horario` | 1 SP = 1 día hábil y el horario del equipo. |

**Autenticación en ADO.** Se usa `az login` (recomendado) o un PAT en `HU_ADO_PAT`. Para GitHub se usa `gh auth login`. Los scripts usan esas credenciales sin mostrarlas nunca.

`/hu:entorno` y `node plugins/hu/scripts/ado.mjs check` verifican la configuración contra tu ADO: campos, tipos, estados y test plan.

Por repo, el perfil `.ai/repo-profile.json` lo propone `/hu:repo-preparar` y lo confirma el dev.

## Adaptarlo a tu empresa

Si una IA o un equipo va a adaptar el kit a repos internos, estos son los puntos de ajuste, de menor a mayor esfuerzo:

1. **`config/equipo.json`:** organización, proyecto, estados reales del proceso, campos, test plan, ramas, horario y frases prohibidas.
2. **Plantillas** en [`plugins/hu/templates/`](plugins/hu/templates/):
   - `ado/`: las tasks y los comentarios que se publican en ADO, en markdown estilo Scrum;
   - `hu/`: los documentos locales de la HU;
   - `pr.md`: el PR;
   - `bruno/`: un ejemplo de colección.
3. **Estándar de APIs:** la skill `api-practices` trae un baseline sobre OpenAPI 3.0 (Spectral, 25 reglas). Para cambiarlo por el estándar corporativo, sigue [`references/update-with-corporate-standard.md`](plugins/hu/skills/api-practices/references/update-with-corporate-standard.md).
4. **Skills** en `plugins/hu/skills/*/SKILL.md`: los pasos de cada comando, en lenguaje natural.
5. **Reglas por zona** (clean, legacy y shared) y **reglas por tipo de archivo** (`com.github.copilot/rules/`: OpenAPI, endpoints y BD).
6. **Scripts** en `plugins/hu/scripts/`: la lógica determinista. Cada uno documenta su interfaz en la cabecera y tiene tests en `tests/`.

## Estructura

```
.github/plugin/marketplace.json   Catálogo del marketplace "hu-kit"
.github/workflows/tests.yml       CI: npm test en Ubuntu y Windows, con Node 20 y 22
plugins/
  hu/                             Plugin principal
    plugin.json
    config/equipo.json            Datos del equipo (ADO, ramas, gate, publicación, horario)
    com.github.copilot/
      agents/                     hu-dev y los subagentes de solo lectura
      hooks/hooks.json            sessionStart, preToolUse y agentStop → scripts/hooks/despachador.mjs
      rules/                      Instrucciones por tipo de archivo: OpenAPI, endpoints y BD
    skills/                       Un comando /hu:<skill> por carpeta, más api-practices
    scripts/
      ado.mjs                     ADO por REST: check, hu, comentarios, backlog, task-crear, actualizar, comentar, testcase-crear
      pr.mjs                      GitHub con gh: crear, estado, hilos, responder
      gate.mjs                    Gate fast/full, reporte JSON y huella de contenido
      repo.mjs                    Perfil del repo: detect, zone-of, routes, hu-dir, emit-rules
      estado.mjs                  Estado de la HU, siguiente comando y marcar <fase>
      rama.mjs                    Nombre y creación de la rama de la HU
      contexto.mjs                Contexto determinista: commits, ramas, archivos, rutas y contratos de la HU
      estimar.mjs                 Story points → horas y fecha estimada con el horario del equipo
      locks.mjs                   Congelar y verificar los tests aprobados
      bruno.mjs                   Correr colecciones de Bruno y generar los pasos de los test cases
      entorno.mjs                 Diagnóstico de herramientas y configuración
      lib/publicable.mjs          Filtro de publicación
      hooks/                      despachador, no-env, SQL, filtro-ado, filtro-github, tests congelados, guardia de push y agent-stop
    templates/                    Plantillas de ADO, PR, documentos de la HU, Bruno y reglas por zona
    schemas/                      Esquema del perfil del repo
  hu-oracle/                      Opcional: MCP de SQLcl para la CLI y la app
docs/onboarding.md                Instalación y adopción en un equipo
tests/                            Tests del kit (node:test, sin dependencias)
```

## Requisitos

- **Siempre:** Node.js 20 o superior y Git en la máquina del dev. El Node de los contenedores de los servicios no importa. Además, VS Code 1.142 o superior con GitHub Copilot, o la Copilot CLI (que en Windows necesita PowerShell 7).
- **Según el paso:**
  - ADO: `az` o un PAT;
  - PR: `gh`;
  - QA: Bruno CLI (`npm install -g @usebruno/cli`);
  - BD: SQLcl 25.2 o superior;
  - contratos YAML: `oasdiff`;
  - cobertura en .NET: `coverlet.collector` o `Microsoft.Testing.Extensions.CodeCoverage`.

  `/hu:entorno` dice qué falta.

## Tests

```powershell
npm test
```

No requiere `npm install`. Los tests usan repos git temporales, un servidor local que imita ADO y ejecutables falsos de `gh` y `bru`. Nunca contactan servicios reales. La skill `api-practices` usa Spectral por npx (versión fijada 6.16.3), así que la primera corrida necesita red.

## Licencia

[MIT](LICENSE).
