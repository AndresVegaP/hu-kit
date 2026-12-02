<!--
Comentario de cierre de la task de desarrollo (una por repo), justo antes de pasarla a cerrada. Se publica con
ado.mjs comentar, que convierte este markdown a HTML: párrafos, listas, tablas, negrita y enlaces. El HTML
crudo se escapa.
Antes de publicar: reemplaza todos los marcadores y borra estos comentarios.
Los enlaces de SonarQube y Veracode son obligatorios: sin los dos, la task no se cierra.
Público: PM, TL y gerencia. Lenguaje llano, sin rutas, sin nombres de archivos locales ni de clases, y sin
hablar de cómo se redactó el texto.
- componente: el nombre del repo.
- resultado: dos o tres viñetas en lenguaje de negocio con lo que quedó funcionando.
- prEnlace: el PR como enlace markdown con su número, por ejemplo [PR 45](url).
- sonarUrl y veracodeUrl: los enlaces del análisis de esta entrega, o los del proyecto si el dev lo decide.
- sonarResultado y veracodeResultado: lo que confirmó el dev, por ejemplo "sin hallazgos nuevos". Nunca un
  resultado supuesto.
- pruebasQa: los escenarios en verde contra QA, por ejemplo "4 de 4 escenarios en verde".
- cobertura: el porcentaje de líneas del último control de calidad completo, por ejemplo "92,4 % (mínimo
  90 %)", o "Sin dato".
- siguientes: viñetas con lo que sigue (documentación y certificación de QA), o "Sin pendientes".
-->
**Cierre de la task de Desarrollo en {{componente}}**

**Resultado**

{{resultado}}

**Evidencias**

| Evidencia | Resultado |
|---|---|
| Pull request | {{prEnlace}} |
| SonarQube | [Ver análisis]({{sonarUrl}}): {{sonarResultado}} |
| Veracode | [Ver análisis]({{veracodeUrl}}): {{veracodeResultado}} |
| Pruebas automatizadas en QA | {{pruebasQa}} |
| Cobertura de pruebas | {{cobertura}} |

**Siguientes pasos**

{{siguientes}}
