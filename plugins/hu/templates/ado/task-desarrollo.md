<!--
Descripción de la task de desarrollo (una por repo). Se publica con ado.mjs task-crear, que convierte este
markdown a HTML: títulos, párrafos, listas, tablas, negrita y enlaces. El HTML crudo se escapa.
Antes de publicar: reemplaza todos los marcadores y borra estos comentarios.
Público: PM, TL y gerencia. Lenguaje llano y de negocio: qué se entrega y cómo se comprueba, no cómo se
programa. Sin rutas, sin nombres de archivos locales ni de clases, y sin hablar de cómo se redactó el texto.
- huId, huTitulo y componente: como en la task de análisis.
- alcance: lo que entra, en viñetas cortas (sale del alcance acordado).
- criterios: un criterio por viñeta, con sus palabras de negocio.
- endpoints: los endpoints nuevos (método y ruta) o "No se agregan endpoints nuevos".
- coberturaMinima: gate.coberturaMinima del equipo (90 por defecto) o el mínimo del proyecto.
- fueraDeAlcance: lo que no entra, en viñetas, o "Nada adicional a lo acordado".
-->
## Objetivo

Implementar la historia {{huId}} ({{huTitulo}}) en el componente **{{componente}}**, según el alcance acordado.

## Alcance

{{alcance}}

## Criterios que se cubren

{{criterios}}

## Endpoints

{{endpoints}}

Los endpoints que ya existen mantienen su contrato sin cambios.

## Cómo se comprueba

- Pruebas automáticas de cada criterio, todas en verde.
- Cobertura de código de al menos {{coberturaMinima}} %.
- Pruebas de punta a punta de los endpoints involucrados.
- Análisis de calidad y de seguridad (SonarQube y Veracode) sin hallazgos nuevos.

## Fuera de alcance

{{fueraDeAlcance}}
