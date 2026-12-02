# Preanálisis HU {{id}}: {{titulo}}

> Documento de trabajo local, fuera de git. Lo generó `/hu:preanalisis` el {{fecha}}.
> No se publica en Azure DevOps: el preanálisis solo lee la HU.

## Resumen de la HU

| Dato | Valor |
|---|---|
| Tipo | {{tipo}} |
| Estado | {{estado}} |
| Iteración | {{iterationPath}} |
| Área | {{areaPath}} |
| Asignada a | {{asignado}} |
| Story points en ADO | {{storyPointsAdo}} |
| Tags | {{tags}} |
| Padre | {{padre}} |
| Hijos | {{hijos}} |
| Relaciones | {{relaciones}} |
| Enlaces de git en ADO | {{enlacesGit}} |
| Enlace | {{url}} |

**Qué pide, en dos o tres frases:** {{resumen}}

## Criterios de aceptación

{{criterios}}

**Lectura de los criterios:** {{lecturaCriterios}}

## Contexto en el repo

Sale de `contexto.mjs` (determinista, sin fetch) y de unas pocas búsquedas de lectura.

| Dato | Valor |
|---|---|
| Rama base | {{base}} |
| Commits con [{{id}}] o AB#{{id}} | {{commits}} |
| Ramas de la HU | {{ramas}} |
| Archivos que tocaron esos commits | {{archivosTocados}} |
| Proyectos y zonas | {{zonas}} |
| Otros repos que toca la HU | {{otrosRepos}} |

**Endpoints que menciona la HU:**

{{endpoints}}

**Archivos, tablas, SP y otros nombres que menciona la HU:**

{{menciones}}

**Avisos del contexto:** {{avisosContexto}}

## Impacto en BD y contratos

### Base de datos

La HU manda: no se cambia esquema, SP ni datos que la HU no pida.

{{bd}}

### Contratos de endpoints

El contrato de un endpoint existente con clientes no se cambia nunca; solo se agregan endpoints nuevos.

{{contratos}}

## Estimación

| Dato | Valor |
|---|---|
| Story points en ADO | {{storyPointsAdo}} |
| Story points propuestos | {{storyPointsPropuestos}} |
| Comparación | {{comparacion}} |
| Días hábiles (1 SP = 1 día) | {{dias}} |
| Horas del horario del equipo | {{horas}} |
| Fin estimado si se empieza ahora | {{finEstimado}} |
| Supuestos de la estimación | {{supuestos}} |
| Modelo sugerido | {{modelo}} |

**Justificación:** {{justificacion}}

## Activación sugerida

| Dato | Valor |
|---|---|
| Tipo de rama | {{tipoRama}} |
| Nombre de la rama | {{ramaSugerida}} |

El dev confirma los story points y el tipo de rama en `/hu:activar`.

## Riesgos y preguntas

### Riesgos

{{riesgos}}

### Preguntas para el PO

Se aclaran en el análisis (paso 5 del flujo); el preanálisis solo las anota y no las publica.

{{preguntas}}

## Siguiente paso

{{siguientePaso}}
