# Análisis HU {{id}}: {{titulo}}

> Documento de trabajo local, fuera de git. Lo generó `/hu:analisis` el {{fecha}}.
> No se publica en Azure DevOps: lo que sale a ADO (preguntas, alcance) se redacta aparte, en lenguaje llano.

| Dato | Valor |
|---|---|
| Repo | {{repo}} |
| Rama | {{rama}} |
| Story points | {{sp}} |
| Task de análisis | {{taskAnalisis}} |
| Enlace de la HU | {{url}} |

## Qué pide la HU

{{resumen}}

## Criterios de aceptación

Un criterio por fila. "Verificable" dice si se puede comprobar con un test automático; si no, va a las preguntas.

| # | Criterio | Verificable | Proyecto y zona | Evidencia |
|---|---|---|---|---|
{{criterios}}

## Alcance

**Incluye:**

{{incluye}}

**No incluye:**

{{noIncluye}}

## Contexto determinista

Sale de `contexto.mjs` y `repo.mjs` (sin LLM). Las referencias de git son las locales.

| Dato | Valor |
|---|---|
| Rama base | {{base}} |
| Commits de la HU | {{commits}} |
| Ramas de la HU | {{ramas}} |
| Archivos ya tocados | {{archivosTocados}} |
| Rutas y archivos que menciona la HU | {{rutasMencionadas}} |
| Avisos | {{avisos}} |

## Mapa del repo

Dónde se implementa cada criterio, con evidencia (`archivo:línea`). Zona "por decidir" = la resuelve un humano.

{{mapa}}

**Patrones a seguir:** {{patrones}}

**Tests existentes y dónde van los nuevos:** {{tests}}

## Impacto en BD

La HU manda: nada de esquema, SP ni datos fuera de lo que pide. Las consultas fueron solo de lectura; cualquier cambio lo aplica un humano.

| Objeto | Tipo | Lectura o escritura | Lo pide la HU | Evidencia |
|---|---|---|---|---|
{{bd}}

**Consultas hechas:** {{consultasBd}}

## Contratos

El contrato de un endpoint existente no se cambia nunca; solo se agregan endpoints nuevos.

**Endpoints existentes involucrados (congelados):**

{{endpointsExistentes}}

**Endpoints nuevos propuestos:**

{{endpointsNuevos}}

**Specs OpenAPI afectados:** {{specs}}

## Riesgos

{{riesgos}}

## Preguntas para el PO

Estado: pendiente, publicada o respondida. Las respuestas se anotan aquí cuando llegan.

| # | Pregunta | Bloqueante | Estado | Respuesta |
|---|---|---|---|---|
{{preguntas}}

**Comentario publicado en la HU:** {{comentarioPreguntas}}

## Bloqueantes

Un bloqueante impide planificar: sin respuesta, `/hu:plan` se detiene. Un cambio en el contrato de un endpoint existente siempre es bloqueante.

{{bloqueantes}}

## Verificación

Afirmaciones clave revisadas por `hu-verificador`.

| Afirmación | Veredicto | Evidencia |
|---|---|---|
{{verificacion}}

## Siguiente paso

{{siguientePaso}}
