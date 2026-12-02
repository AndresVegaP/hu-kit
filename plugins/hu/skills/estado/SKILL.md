---
name: estado
description: Dice en qué fase está la HU del repo abierto (preanálisis, activada, análisis, plan, dev, entregada, QA o cerrada), con su rama, carpeta, gate, commits, push y PR, y cuál es el siguiente comando. Solo lee y no cambia nada. Úsala cuando el usuario pida /hu:estado o pregunte dónde está la HU o qué sigue.
argument-hint: "[<id de la HU>] [carpeta raíz, si no es la abierta]"
---

# Estado de la HU

Regla central: **los agentes proponen, los scripts deciden.** `estado.mjs` decide cuál es el siguiente paso; tú lo informas tal cual.

Este comando solo informa. No corre el gate ni el siguiente comando. Tampoco commitea, empuja, crea ramas o carpetas, marca fases ni edita archivos.

## Ruta del script

Usa la ruta absoluta que aparece en tu contexto como "Base directory for this skill" (en adelante `<skill>`) y `/` como separador. El script es `<skill>/../../scripts/estado.mjs`. Ejecútalo desde la raíz del repo abierto.

## Pasos

1. **Correr el script:**

   ```
   node "<skill>/../../scripts/estado.mjs"
   ```

   - Si el usuario dio el id de una HU, agrega `--hu <id>`. Sin `--hu`, la HU sale de la rama (`feature/<id>_…` o `dummy/<id>_…`).
   - Si indicó otra carpeta, agrega `--root <carpeta>`.
   - En la fase entregada, el script lee el PR con `pr.mjs estado`, que solo consulta GitHub. Si el usuario pide no consultarlo, agrega `--sin-pr`.

2. **Leer solo el JSON** que imprime. No abras `estado.json`, el reporte del gate, el perfil ni otros archivos para completarlo. Si no hay JSON o trae `error`, muestra el error tal cual y te detienes.

3. **Responder con una tabla corta** de dos columnas (Dato, Valor). Usa "—" cuando un valor sea `null` o no venga. Si una parte trae `motivo` o `error`, agrégalo en su celda.

   | Dato | De dónde sale |
   |---|---|
   | Repo | `repo` (y `workspace`, si es distinto) |
   | Componente | `componente.nombre`; si `componente.origen` es `carpeta` (el repo no tiene remoto), agrega "sin remoto: sale de la carpeta" |
   | Rama | `rama` |
   | HU | `hu.id` y `hu.tipo` (feature o dummy); si `hu.enRama` es `false`, agrega "fuera de su rama" |
   | Base | `base.rama` (de dónde sale la HU); si `base.gate` no es `null`, agrega "el gate va con `--base <base.gate>`"; si `base.prConBase`, "el PR va hacia `<base.pr>`" |
   | Perfil | `perfil` (y `perfilMotivo`, si viene) |
   | Carpeta de la HU | `carpetaHu.ruta`, o "no existe" con `carpetaHu.motivo` |
   | Documentos | los de `documentos` que existen |
   | Fases | las claves de `fases`, en orden, con la fecha de su `ts`; la última es la fase actual |
   | Datos de la fase | de `fases`: la rama y los SP de `activada`, los ids de `tasks` y `testCases`, y el PR de `entregada` (`pr.numero`), si vienen |
   | Gate | `gate.status`, `gate.mode`, si fue parcial, `gate.reporte` y `gate.fecha` |
   | Gate = árbol de trabajo | `gate.coincideTrabajo` (sí, no o —) |
   | Gate = HEAD | `gate.coincideHead` (sí, no o —) |
   | Git | limpio o `git.cambios` cambios, `git.upstream` y `git.sinEmpujar` commits sin empujar (y `git.atrasados`, si es mayor que 0) |
   | PR | solo si viene `pr`: `pr.numero`, `pr.estado` (abierto, cerrado o fusionado), `pr.revision`, `pr.hilosSinResolver` hilos sin resolver, `pr.checksFallidos` y `pr.checksPendientes`; o `pr.error`. Si trae `pr.reemplazaA`, agrega "reemplaza al PR registrado #`pr.reemplazaA.numero`, que se cerró sin merge" |

   - Si no hay HU y viene `husEnCurso` con elementos, lístalos debajo de la tabla: id, fase y rama de cada una.
   - Si `avisos` no está vacío, lístalos debajo de la tabla.

4. **Cerrar con el siguiente paso**, copiado del JSON:

   **Siguiente:** `siguiente.comando`, porque `siguiente.motivo`

   Si `siguiente.comando` es `null`, no hay nada que correr: escribe solo `siguiente.motivo`. Pasa en dos casos:
   - `fin`: la HU está cerrada.
   - `esperar`: el PR está limpio y en verde, y falta la aprobación y el merge, que hace un humano. No propongas hacer el merge ni adelantar `/hu:qa`.

   No lo cambies, no agregues pasos y no propongas otro orden.

## Los pasos que decide el script

Sirve para entender `siguiente.paso`; el paso lo decide el script, no esta tabla.

| `siguiente.paso` | Cuándo |
|---|---|
| `repo`, `repo-preparar`, `confirmar-perfil` | Falta el repo git o el perfil confirmado del kit. |
| `preanalisis`, `activar`, `analisis`, `plan`, `dev` | La fase anterior está hecha: sigue ese comando. |
| `rama` | La HU está activada, en análisis, en plan o en desarrollo, y no estás en su rama: `git switch <rama de la HU>`. |
| `gate`, `commit`, `actualizar`, `remoto`, `push`, `entregar` | En desarrollo: lo que falta (gate, commit, pull, remoto o push) antes de `/hu:entregar`. El gate es `fast` mientras hay cambios sin commitear y `full` cuando lo que sigue es un push: la guardia de push exige el gate full. Con una base que el gate no elige solo, el comando trae `--base`. |
| `pr` | Entregada: el PR tiene hilos sin resolver, cambios pedidos o checks en rojo o pendientes; se cerró sin merge (con o sin otro PR en la rama, que hay que registrar); o no se pudo leer. |
| `esperar` | Entregada: el PR está limpio y en verde. Falta la aprobación y el merge, que hace un humano; si llegan comentarios, `/hu:pr <id>`. Comando `null`. |
| `qa` | Entregada: el PR ya está fusionado. QA va después del merge y del despliegue a QA. |
| `cerrar` | QA está hecho. |
| `revisar` | Algo que resuelve el dev: dos carpetas para la HU, o un error al ubicarla o al comparar el gate con HEAD. |
| `fin` | La HU está cerrada. Comando `null`. |

## Reglas

- No ejecutes el siguiente comando por tu cuenta. Solo lo dices; el dev decide cuándo correrlo.
- No interpretes a tu favor. Si el script dice que toca el gate, toca el gate, aunque creas que el código está bien.
- Las fases las marca cada comando del flujo con `estado.mjs marcar <fase>`. Este comando no marca nada y no edita `estado.json` a mano.
- Lo que muestra este comando (rutas locales, ramas, reportes, la carpeta de la HU) es solo para el chat. No lo copies en Azure DevOps ni en un PR.
