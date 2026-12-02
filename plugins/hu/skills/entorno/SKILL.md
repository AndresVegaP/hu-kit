---
name: entorno
description: Revisa la máquina del dev para el kit HU. Muestra qué herramientas hay y en qué versión (node, git, gh, az, bru, sql/SQLcl, oasdiff, dotnet y pwsh), si gh y az tienen sesión y qué le falta a la configuración de ADO. Solo lee y no instala nada. Úsala cuando el usuario pida /hu:entorno, al instalar el kit, o cuando un comando del kit diga que falta una herramienta o una sesión.
argument-hint: "[--config <archivo de equipo.json>]"
---

# Entorno del kit HU

Regla central: **los agentes proponen, los scripts deciden.** `entorno.mjs` revisa el entorno y tú informas lo que dice, sin agregar ni quitar nada.

Este comando solo informa. **No instales nada**: ni con winget, npm, choco o scoop, ni descargando binarios. Tampoco inicies sesión (`gh auth login`, `az login`) ni edites `config/equipo.json`. Todo eso lo hace el dev, si quiere y cuando quiera.

## Ruta del script

Usa la ruta absoluta que aparece en tu contexto como "Base directory for this skill" (en adelante `<skill>`) y `/` como separador. El script es `<skill>/../../scripts/entorno.mjs`. Se puede correr desde cualquier carpeta.

## Pasos

1. **Correr el script.** Agrega `--config <archivo>` solo si el usuario lo pidió:

   ```
   node "<skill>/../../scripts/entorno.mjs"
   ```

   Puede tardar unos segundos, porque `az` y `sql` arrancan lento.

2. **Leer solo el JSON** que imprime. No corras las herramientas por tu cuenta para completarlo y no abras archivos de configuración. Si trae `error`, muéstralo tal cual y detente.

3. **Responder con una tabla** con una fila por cada elemento de `herramientas`, en el mismo orden:

   | Herramienta | Está | Versión | Sesión | Para qué |
   |---|---|---|---|---|
   | `nombre` | sí o no; si `ok` es false y está, "sí, pero no sirve" | `version` (y `minimo`, si hay) o "—" | `sesion`: sí, no o "—" (solo gh y az) | `necesariaPara` |

4. **ADO.** En una línea, di si `ado.configurado` es true. Si no, lista `ado.faltan`. Agrega `ado.organizacion`, `ado.proyecto` y `ado.autenticacion` (pat o az) cuando vengan. Si `ado.autenticacion` es `pat`, di solo eso: nunca muestres ni pidas el valor del token.

5. **Avisos.** Si `avisos` no está vacío, cópialos en una lista, tal cual. Para instalar lo que falta, cita el campo `instalar` de esa herramienta como el comando que **puede correr el dev**, no tú.

6. **Cierre.** Si `ok` es false, di que falta algo obligatorio (Node 26 o superior, o git) y que el kit no funciona hasta resolverlo. Si `ok` es true, di qué comandos del kit quedan sin poder usarse por lo que falta, según `necesariaPara`. Por ejemplo: sin `gh` no hay `/hu:entregar` ni `/hu:pr`; sin `bru` no hay Bruno en `/hu:dev` ni `/hu:qa`.

## Reglas

- No instales, actualices ni desinstales nada, aunque el usuario lo pida en el mismo mensaje. Explícale el comando de `instalar` y deja que lo corra él.
- No leas `.env` ni variables de entorno para "confirmar" algo: el script ya dice lo que hace falta.
- Lo que muestra este comando (rutas locales, versiones, nombre de la organización) es solo para el chat. No lo copies en Azure DevOps ni en un PR.
