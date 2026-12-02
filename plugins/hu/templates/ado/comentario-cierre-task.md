<!--
Comentario de cierre de una task (análisis, desarrollo, documentación o certificación), justo antes de pasarla
a cerrada. Se publica con ado.mjs comentar, que convierte este markdown a HTML: párrafos, listas, tablas,
negrita y enlaces. El HTML crudo se escapa.
Antes de publicar: reemplaza todos los marcadores y borra estos comentarios.
Público: PM, TL y gerencia. Lenguaje llano, viñetas cortas, sin rutas, sin nombres de archivos locales y sin
hablar de cómo se redactó el texto.
- etapa: Análisis, Desarrollo, Documentación o Certificación.
- componente: el nombre del repo.
- resultado: dos o tres viñetas con lo que quedó hecho.
- entregables: viñetas con lo que se puede consultar (comentarios en la historia, PR, enlaces de SonarQube o
  Veracode, test cases). Se pueden poner enlaces (URL).
- siguientes: viñetas con lo que sigue, o "Sin pendientes".
-->
**Cierre de la task de {{etapa}} en {{componente}}**

**Resultado**

{{resultado}}

**Entregables**

{{entregables}}

**Siguientes pasos**

{{siguientes}}
