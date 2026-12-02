---
name: bd-acceso-datos
description: Al crear o editar SQL, repositorios, acceso a datos con Dapper o migraciones, la HU manda sobre la base de datos y el MCP de Oracle es solo de consulta.
applyTo: "**/*.sql,**/*.pks,**/*.pkb,**/*Repository.cs,**/*Repositorio.cs,**/Repositories/**/*.cs,**/Repositorios/**/*.cs,**/Persistence/**/*.cs,**/DataAccess/**/*.cs,**/Data/**/*.cs,**/Migrations/**,**/migrations/**,**/*.repository.ts,**/*.repository.js,**/repositories/**/*.ts,**/repositories/**/*.js"
---

Este archivo accede a la base de datos.

1. **La HU manda sobre la BD.** Solo se leen o escriben las tablas, consultas, SP y datos que pide la HU, según su análisis. Nada de cambios de esquema (DDL), SP nuevos o modificados ni datos fuera de eso. Si el código necesita algo que la HU no pide, te detienes y avisas al dev.
2. **Nunca ejecutas cambios en una BD.** El MCP de Oracle (SQLcl) es solo para consultas: SELECT, DESCRIBE y planes de ejecución. Un hook bloquea el resto. Si la HU pide un script (una migración o un SP), lo escribes como archivo para que lo revise y lo aplique un humano.
3. **No supongas el esquema.** Las columnas, los tipos y las firmas de los SP se consultan con el subagente `hu-analista-bd`, en solo lectura, o se buscan en el código.
4. **Dapper:**
   - SQL siempre parametrizado (`:nombre` en Oracle, con un objeto anónimo o `DynamicParameters`), nunca concatenado ni interpolado con valores.
   - Un SP se llama con `commandType: CommandType.StoredProcedure` y parámetros con nombre y tipo.
   - Llamadas async con el `CancellationToken` del método.
   - La conexión sale de la fábrica o del patrón que ya usa el repo, dentro de un `using`.
   - El resultado se mapea a DTOs o records de la capa que corresponde, sin exponer las filas de la BD hacia la API.
5. **Migración de un SP a Dapper:** mismo comportamiento que el SP (filtros, orden, nulos, redondeos, transacción y errores). Antes de reemplazarlo, un test de caracterización fija lo que devuelve hoy. El SP no se borra de la BD: lo decide un humano.
6. **Node** (oracledb, knex u otro): siempre con bind variables, nunca con template strings que llevan valores dentro del SQL.
7. **Consultas:** solo las columnas necesarias (sin `SELECT *`), paginación en el servidor si la HU la pide y nada de consultas dentro de un bucle.
8. **Sin credenciales** ni cadenas de conexión en el código, los tests o los textos: salen de la configuración. No leas `.env`.
9. **Tests:** los unitarios no usan una BD real, sino dobles o la infraestructura de tests del repo. Los de integración usan la configuración de tests que ya existe.
