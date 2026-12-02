# Colección de Bruno de ejemplo

Ejemplo mínimo para las pruebas E2E de una HU con Bruno. `bruno.mjs correr` la ejecuta y `bruno.mjs testcase` arma con cada `.bru` los pasos del test case de ADO. Los `.bru` no admiten comentarios: las reglas van aquí.

| Archivo | Para qué |
|---|---|
| `bruno.json` | Marca la raíz de la colección. Los scripts buscan esta carpeta. |
| `solicitudes/crear-solicitud.bru` | Una petición: método, URL, encabezados, cuerpo, `assert` y `docs`. |
| `environments/local.bru` | Variables para correr contra la API local o el mock local. |
| `environments/qa.bru` | Las mismas variables para QA. Solo cambia `baseUrl`. |

## Reglas

- **Un `.bru` por escenario** (caso feliz, 400, 404…), agrupados en una carpeta por recurso. Cada `.bru` es un test case. `meta.name` dice el escenario en lenguaje de negocio, porque es el título del test case.
- **`baseUrl` es lo único que cambia entre `local.bru` y `qa.bru`.** Los datos de prueba (`clienteId` y los demás) son los mismos en los dos environments: el mock local responde lo mismo que QA y el test case es idéntico a lo que se probó en local.
- **`baseUrl` de `qa.bru` es la URL real de la API en QA**, la misma que `calidad.qaUrlBase` de `config/equipo.json`. Reemplaza `https://api-qa.example.com` antes de usarla. Nunca va una URL de producción: los scripts no aceptan un environment `prod`, `production`, `produccion` ni `prd`.
- **El token y el `x-transaction-id` son falsos** y no se reemplazan por valores reales. En el test case, el token queda como `Bearer <token de prueba>` y el `x-transaction-id` como `00000000-0000-4000-8000-000000000000`. Una variable con nombre de secreto (`token`, `password`, `apiKey`…) nunca se copia al test case.
- **`assert` empieza con `res.status: eq <código>`**: es el "Responde HTTP" del test case. Las demás aserciones se convierten en las validaciones. Los textos van entre comillas (`eq "PENDIENTE"`).
- **`docs` documenta la respuesta** con una línea `Respuesta esperada:` seguida de un bloque `json`. Ese JSON es el "Respuesta esperada" del test case y tiene que ser idéntico al que devuelve el mock local.
- **Nada de datos reales de clientes** en el cuerpo, las variables ni `docs`: el test case se publica en ADO.

Para copiarla en un repo, deja la colección en su propia carpeta (por ejemplo `bruno/`) y versiónala con el código.
