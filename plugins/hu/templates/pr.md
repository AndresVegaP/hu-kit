<!-- Cuerpo del PR hacia la rama base. Reemplaza todos los marcadores y borra todos los comentarios como este antes de publicar. GitHub lo muestra como markdown: no se convierte a HTML. Lo leen los revisores: puede ser técnico y nombrar archivos del repo, pero nunca rutas de la máquina, carpetas o documentos de trabajo, ni menciones a la IA o a la herramienta que lo redactó. -->
## Resumen

<!-- De 2 a 4 líneas: qué cambia, por qué y para quién. -->
{{resumen}}

**Historia de usuario:** AB#{{id}} · {{titulo}}

## Cambios

<!-- Una viñeta por proyecto o capa, con los archivos principales del repo y qué hace cada cambio. -->
{{cambios}}

**Endpoints:** {{endpoints}}

**Base de datos:** {{bd}}

## Criterios de aceptación

<!-- Una casilla por criterio, en el orden de la HU: marcada solo si un test lo verifica y está en verde. Al lado, el nombre del test o de la petición E2E que lo cubre. -->
{{criterios}}

## Validación

Resultado de la validación completa sobre el commit {{commit}}:

| Verificación | Resultado |
|---|---|
| Build y tests | {{tests}} |
| Cobertura de líneas | {{cobertura}} |
| Contrato de los endpoints existentes | {{contrato}} |
| Lint del contrato OpenAPI | {{lintOpenapi}} |
| Análisis estático y secretos | {{analisis}} |
| Otros pasos | {{otrosPasos}} |
| E2E con Bruno (local) | {{bruno}} |

## Para revisar

<!-- Dónde conviene mirar con atención: decisiones de diseño, zonas legacy, consultas a la BD, riesgos. Si no hay nada especial, escribe "Nada en particular". -->
{{revisar}}

## Fuera de alcance

<!-- Lo que la HU no pide y no se tocó a propósito, o lo que queda para otra HU. Si no hay nada, escribe "Nada". -->
{{fueraDeAlcance}}
