<!--
Descripción de la task de análisis (una por repo). Se publica con ado.mjs task-crear, que convierte este
markdown a HTML: títulos, párrafos, listas, tablas, negrita y enlaces. El HTML crudo se escapa.
Antes de publicar: reemplaza todos los marcadores y borra estos comentarios.
Público: PM, TL y gerencia. Lenguaje llano, sin rutas, sin nombres de archivos locales y sin hablar de cómo
se redactó el texto.
- huId y huTitulo: el id y el título de la HU.
- componente: el nombre del repo (por ejemplo, api-pagos).
- sp: los story points confirmados por el dev.
-->
## Objetivo

Analizar la historia {{huId}} ({{huTitulo}}) en el componente **{{componente}}** para acordar el alcance antes de empezar el desarrollo.

## Qué se revisa

- Los criterios de aceptación y cómo se va a comprobar cada uno.
- Los servicios y endpoints involucrados. Los contratos que ya usan otros sistemas no cambian.
- El impacto en la base de datos, limitado a lo que pide la historia.
- Las dudas que haya que aclarar con el Product Owner.

## Resultado esperado

- Alcance acordado y comentado en la historia.
- Preguntas al Product Owner publicadas en la historia, si las hay.
- Plan de trabajo listo para la task de desarrollo.

**Estimación de la historia:** {{sp}} story points.
