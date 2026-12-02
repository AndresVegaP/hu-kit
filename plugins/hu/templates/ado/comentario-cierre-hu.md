<!--
Comentario de cierre de la HU, antes de pasarla a cerrada. Se publica con ado.mjs comentar, que convierte este
markdown a HTML: párrafos, listas, tablas, negrita y enlaces. El HTML crudo se escapa.
Antes de publicar: reemplaza todos los marcadores y borra estos comentarios.
Público: PM, TL y gerencia. Lenguaje de negocio, viñetas cortas, sin rutas, sin nombres de archivos locales ni
de clases, y sin hablar de cómo se redactó el texto.
- huId: el id de la HU.
- resumen: dos o tres frases con lo que puede hacer ahora el usuario y desde cuándo está en QA.
- filasCriterios: una fila de tabla por criterio, "| criterio resumido | Cumplido | [Caso 123](url) |". Si no
  aplica, "No aplica" y el motivo. Un criterio sin evidencia no se marca como cumplido.
- prEnlace: el PR como enlace markdown con su número.
- sonarUrl, veracodeUrl, sonarResultado y veracodeResultado: los de la task de desarrollo.
- pruebasQa: los escenarios en verde contra QA, por ejemplo "4 de 4 escenarios en verde".
- testCases: los casos de prueba como enlaces markdown con su número, separados por comas.
- tareas: una viñeta por task (análisis, desarrollo, documentación y certificación), con su enlace markdown,
  el componente si hay varios repos y su estado.
- observaciones: fuera de alcance, deuda acordada o pasos siguientes, o "Sin observaciones".
-->
**Cierre de la historia {{huId}}**

{{resumen}}

**Criterios de aceptación**

| Criterio | Resultado | Evidencia |
|---|---|---|
{{filasCriterios}}

**Evidencias**

- Pull request: {{prEnlace}}
- SonarQube: [ver análisis]({{sonarUrl}}), {{sonarResultado}}
- Veracode: [ver análisis]({{veracodeUrl}}), {{veracodeResultado}}
- Pruebas automatizadas en QA: {{pruebasQa}}
- Casos de prueba: {{testCases}}

**Tareas**

{{tareas}}

**Observaciones**

{{observaciones}}
