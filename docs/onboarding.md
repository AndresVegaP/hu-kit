# Llevar el kit HU a un equipo

Guía para instalar el kit HU en un equipo que lleva historias de usuario de Azure DevOps en repos .NET y Node con GitHub Copilot.

## 1. Lo que decide el admin de Copilot (una vez)

En la organización de GitHub, con Copilot Business o Enterprise, conviene revisar estos puntos antes de instalar:

- **Plugins de agente permitidos.** En VS Code es la política `ChatPluginsEnabled`. Si el admin restringe los marketplaces (`strictMarketplaces` o `extraMarketplaces`), tiene que autorizar el del kit.
- **Servidores MCP permitidos**, si se va a usar el de Oracle.
- **Copilot CLI permitida**, si alguien la va a usar.
- **Modelos disponibles.** Los subagentes rinden mejor con un modelo barato, y el verificador con uno de otra familia que el agente principal. Se fija con `model:` en cada `.agent.md`.

## 2. El repo del kit (una vez)

1. Usar este repo o, mejor, un fork en la organización, por ejemplo `<org>/hu-kit`, privado si se va a adaptar.
2. Dar permiso de lectura a cada dev y nombrar un dueño, que es quien aprueba los PR al kit.
3. Completar `plugins/hu/config/equipo.json` y versionarlo en el fork. Si se edita dentro del plugin instalado, se pierde al actualizar. Hay que completar:
   - organización, proyecto y equipo de ADO;
   - estados reales del proceso: `ado.estados` traduce los estados lógicos (HU activa o cerrada; task por hacer, activa o cerrada) a los del proceso;
   - campos de story points, criterios y prioridad: `BacklogPriority` en Scrum, `StackRank` en Agile o CMMI;
   - la actividad de cada task;
   - el test plan y la suite;
   - prefijos y bases de las ramas;
   - la cobertura mínima;
   - los enlaces de Sonar y Veracode, y la URL base de QA;
   - el horario.
4. Revisar las plantillas de `plugins/hu/templates/ado/` y `pr.md`: son lo que el equipo va a ver publicado en ADO y en GitHub.
5. Si la empresa tiene un estándar de APIs, cargarlo en la skill `api-practices` siguiendo `references/update-with-corporate-standard.md`.

Mientras `equipo.json` no esté listo, cada dev puede usar `HU_ADO_ORG` y `HU_ADO_PROJECT`, o `HU_EQUIPO_CONFIG` con la ruta a su propio archivo.

## 3. Cada dev (una vez)

**Requisitos:**

- Node.js 20 o superior en la máquina del dev. El Node de las imágenes de los servicios (por ejemplo `node26-alpine`) no importa: el kit no corre dentro del contenedor.
- Git.
- VS Code 1.142 o superior con GitHub Copilot.
- Para la Copilot CLI en Windows, además PowerShell 7.

**VS Code:**

1. En los ajustes de usuario, agregar `"chat.plugins.marketplaces": ["<org>/hu-kit"]`.
2. En Extensiones, filtrar por **Complementos de agente**, instalar **hu** y aceptar la confianza en el marketplace.
3. En el chat, elegir el agente **hu-dev**.

**Copilot CLI:**

```powershell
copilot plugin marketplace add <org>/hu-kit
```

```powershell
copilot plugin install hu@hu-kit
```

En la CLI, el agente se llama `hu:hu-dev`.

**Credenciales.** Los scripts las usan sin mostrarlas nunca, y los hooks impiden que el agente las lea.

| Para | Cómo |
|---|---|
| Azure DevOps | **`az login` (recomendado).** Alternativa: un PAT en la variable de entorno de usuario `HU_ADO_PAT`, nunca dentro de un repo, con estos permisos:<br>• **Work Items: Read & Write**;<br>• **Test Management: Read & Write**, para los test cases. |
| GitHub (PR y revisión) | `gh auth login`. |

**Herramientas según el paso:**

| Herramienta | Para qué | Instalación |
|---|---|---|
| Bruno CLI | `/hu:dev` y `/hu:qa` con colecciones `.bru` | `npm install -g @usebruno/cli` |
| oasdiff | Paso `contrato` del gate con contratos YAML | ver el sitio de oasdiff |
| SQLcl 25.2 o superior | MCP de Oracle en la CLI y la app (plugin `hu-oracle`) | — |
| Cobertura en .NET | Paso `coverage` del gate full | `coverlet.collector` (VSTest) o `Microsoft.Testing.Extensions.CodeCoverage` (Microsoft.Testing.Platform) en los proyectos de test |

**Para verificar todo:** correr `/hu:entorno`. Dice qué herramienta falta, si hay sesión en `gh` y en `az`, y si la configuración de ADO está completa.

**Oracle:**

- En VS Code sirve el MCP que trae la extensión **SQL Developer**. En la CLI y en la Copilot app se instala el plugin **hu-oracle**.
- En los dos casos, usar una **conexión con un usuario de solo lectura**. Esa es la barrera real. El hook del kit bloquea todo lo que no sea consulta, pero no detecta una función con efectos llamada desde un SELECT.
- En la terminal, el SQL solo pasa si va visible en el comando. Se niegan `@script`, heredocs y sesiones interactivas.

## 4. Cada repo (una vez)

1. **Confiar la carpeta.** En VS Code es "Confiar" en la ventana de modo restringido. En la CLI se responde la pregunta de confianza con "recordar esta carpeta". **Sin esto, los hooks no corren.**
2. Correr `/hu:repo-preparar`, revisar el perfil propuesto y confirmarlo. El perfil incluye proyectos, zonas, comandos de build, test y cobertura, y contratos OpenAPI.
3. Decidir si el perfil se versiona (recomendado, con un PR) o queda local.
4. La primera vez que el agente corra un script del kit, la herramienta puede pedir que se apruebe esa ruta, porque el plugin vive fuera del repo.

No hace falta crear `.github` en cada repo.

## 5. Uso diario

`/hu:estado` siempre dice cuál es el siguiente comando. El recorrido normal de una HU:

1. `/hu:preanalisis <id>`: lee la HU, estima y deja el preanálisis local.
2. `/hu:activar <id>`: rama, story points, HU activa y task de análisis.
3. `/hu:analisis <id>`: análisis con evidencia y preguntas al PO.
4. `/hu:plan <id>`: cierra el análisis y crea la task de desarrollo.
5. `/hu:dev <id>`: tests primero, el dev los aprueba (quedan congelados) y luego la implementación hasta el gate en verde.
6. `/hu:entregar <id>`: gate full, commit, push y PR a develop.
7. `/hu:pr <id>`: comentarios de revisión y pipeline, las veces que haga falta.
8. `/hu:qa <id>`: cuando el PR está en QA. Bruno contra QA, cierre de desarrollo con Sonar y Veracode, tasks de documentación y certificación, y test cases.
9. `/hu:cerrar <id>`: resumen, HU cerrada y retro.

Antes de cada escritura en ADO o GitHub, el agente muestra el texto y espera la confirmación del dev.

## 6. Problemas comunes

| Síntoma | Causa y solución |
|---|---|
| El agente no ve la línea `[Kit HU]` o los hooks no bloquean nada | La carpeta no es de confianza. Confíala (punto 4.1). |
| "Permission denied … shell path" | El script del kit vive fuera del repo. Aprueba la ruta, o en la CLI usa `--add-dir <carpeta del plugin>`. |
| Un comando de ADO dice que falta la organización o la autenticación | Completa `config/equipo.json` o las variables `HU_ADO_*`, y haz `az login` (o configura `HU_ADO_PAT`). `ado.mjs check` muestra qué campos, estados o test plan no coinciden con tu proceso. |
| Una escritura termina con "texto no publicable" (exit 3) | El texto cita algo local, deja un marcador sin llenar o contiene una frase prohibida. No se envió nada. El agente reescribe y vuelve a mostrarlo. |
| El gate da `error`: "Windows bloqueó la ejecución" | El Control de aplicaciones de Windows bloquea un ejecutable de tests. Lo resuelve TI; el kit no lo esquiva. |
| El gate da `error` en `contrato` con un spec YAML | Falta `oasdiff`. Instálalo o versiona el contrato en JSON. |
| El gate da `error` en `coverage` | Falta `coverageReport` en el perfil, el comando de cobertura no generó un reporte nuevo, o hay varios reportes y alguno no trae el detalle por línea (hace falta un reporte combinado, por ejemplo con ReportGenerator). Revisa `/hu:repo-preparar`. |
| El push queda bloqueado después de commitear | El commit no es lo que verificó el gate. Corre `/hu:gate` sobre el último commit o commitea lo que falta. |
| El agente no puede editar un test | Es un test congelado: el dev lo aprobó en `/hu:dev`. Se repara el código de producción; si el test está mal, lo cambia el dev. |
| No sabes por qué un hook bloqueó o dejó pasar algo | Define `HU_KIT_DEBUG=1` y repite. Las decisiones quedan en `<datos del plugin>/hu-kit/debug.jsonl` (o en `%TEMP%\hu-kit\debug.jsonl`), sin valores de entorno y con los tokens redactados. |

## 7. Créditos

Como referencia, cada comando del agente costó entre 0,15 y 0,8 créditos de Copilot en las pruebas, según cuánto código leyó y cuántos ciclos de reparación hizo. Los subagentes con un modelo barato bajan el costo de la exploración y la redacción.
