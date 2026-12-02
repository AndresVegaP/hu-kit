<!--
Descripción de la task de documentación (una por repo). Se publica con ado.mjs task-crear, que convierte este
markdown a HTML: títulos, párrafos, listas con casillas, tablas, negrita y enlaces. El HTML crudo se escapa.
Antes de publicar: reemplaza todos los marcadores y borra estos comentarios.
Público: PM, TL y gerencia. Lenguaje llano, sin rutas, sin nombres de archivos locales y sin hablar de cómo se
redactó el texto.
- huId, huTitulo y componente: el id y el título de la HU, y el nombre del repo.
- alcance: de dos a cinco viñetas con los entregables que aplican a esta historia. Por ejemplo: contrato de la
  API con los endpoints nuevos; colección de pruebas con los escenarios de la historia; notas de despliegue y
  configuración; guía de uso para quien consume la API.
- prEnlace: el PR como enlace markdown con su número.
- testCases: los casos de prueba como enlaces markdown con su número, separados por comas, o "Sin casos de
  prueba automatizados".
-->
## Objetivo

Documentar lo entregado en la historia {{huId}} ({{huTitulo}}) en el componente **{{componente}}**, para que el equipo, QA y quienes consumen la funcionalidad la puedan usar sin depender de quien la desarrolló.

## Alcance

{{alcance}}

## Criterio de terminado

- [ ] La documentación está publicada donde el equipo la consulta habitualmente.
- [ ] Explica qué hace la funcionalidad, cómo se usa y qué responde ante un error.
- [ ] Coincide con lo desplegado en QA.
- [ ] El enlace a cada documento queda en el comentario de cierre de esta task.

## Referencias

- Pull request: {{prEnlace}}
- Casos de prueba: {{testCases}}
