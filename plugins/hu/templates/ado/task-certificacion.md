<!--
Descripción de la task de certificación para QA. Se publica con ado.mjs task-crear, que convierte este
markdown a HTML: títulos, párrafos, listas, tablas, negrita y enlaces. El HTML crudo se escapa.
Antes de publicar: reemplaza todos los marcadores y borra estos comentarios.
Público: QA, PM, TL y gerencia. Lenguaje llano, sin rutas, sin nombres de archivos locales y sin hablar de
cómo se redactó el texto.
- huId, huTitulo y componente: el id y el título de la HU, y el nombre del repo.
- prEnlace: el PR integrado como enlace markdown con su número.
- despliegueQa: la versión o la fecha del despliegue en QA que indicó el dev.
- urlQa: la URL base de la API en QA.
- pruebasQa: los escenarios en verde contra QA, por ejemplo "4 de 4 escenarios en verde".
- planSuite: "plan N, suite M", o "Sin suite asignada: los casos están vinculados a la historia".
- testCases: una viñeta por caso, con el enlace markdown (número y título) y el criterio que cubre.
- criterios: los criterios de aceptación de la historia en lenguaje de negocio, uno por viñeta.
- consideraciones: datos de prueba que necesita QA, dependencias del ambiente o ventanas de despliegue. El
  token y el identificador de transacción de los casos son valores de prueba: dilo si QA tiene que usar los
  suyos. Si no hay nada, "Sin consideraciones adicionales".
-->
## Objetivo

Certificar en el ambiente de QA la historia {{huId}} ({{huTitulo}}) del componente **{{componente}}** contra sus criterios de aceptación.

## Qué se entrega a QA

| Dato | Valor |
|---|---|
| Cambio integrado | {{prEnlace}} |
| Despliegue en QA | {{despliegueQa}} |
| URL de la API en QA | {{urlQa}} |
| Pruebas automatizadas en QA | {{pruebasQa}} |
| Plan y suite de pruebas | {{planSuite}} |

## Casos de prueba a ejecutar

{{testCases}}

## Criterios de aceptación a validar

{{criterios}}

## Datos y consideraciones

{{consideraciones}}

## Cómo cerrar

- Si todos los casos pasan, QA registra el resultado en el plan de pruebas y cierra esta task.
- Si un caso falla, QA crea un bug vinculado a la historia con el paso, el resultado obtenido y el esperado.
