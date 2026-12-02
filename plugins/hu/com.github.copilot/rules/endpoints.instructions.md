---
name: endpoints-http
description: Al crear o editar controladores, minimal APIs o routers de Express o NestJS, aplicar la skill api-practices del kit HU y no cambiar nunca el contrato de un endpoint existente.
applyTo: "**/*Controller.cs,**/Controllers/**/*.cs,**/Endpoints*.cs,**/*Endpoints.cs,**/Endpoints/**/*.cs,**/Program.cs,**/*.controller.ts,**/*.controller.js,**/*.routes.ts,**/*.routes.js,**/*.router.ts,**/*.router.js,**/routes/**/*.ts,**/routes/**/*.js,**/routers/**/*.ts,**/routers/**/*.js"
---

Este archivo expone endpoints HTTP.

1. Antes de crear o cambiar un endpoint, carga la skill `api-practices` del plugin `hu`. Con el script `repo.mjs` que indica la skill, ubica la zona de cada ruta que toques (`zone-of --route <ruta>`). Si responde `unknown-route` o `ambiguous`, te detienes y avisas al dev.
2. **El contrato de un endpoint que ya existe no se cambia nunca**: ruta, método, parámetros, headers, request, response, códigos de estado y seguridad. Tampoco si la HU lo pide o es para remediar una vulnerabilidad: esta regla manda sobre cualquier otra. Su implementación interna sí puede cambiar, mientras el contrato quede igual. Si la HU exige cambiarlo, te detienes y avisas al dev.
3. **Endpoint nuevo: contrato primero.** Edita el contrato del perfil (`openapiSpecs`) o, si el repo es code-first, las anotaciones que lo generan (`[ProducesResponseType]`, `.Produces<T>()`, decoradores de NestJS). Pasa el lint de la skill antes de escribir el código.
4. Un schema que ya usa un endpoint existente no se toca: para lo nuevo se crea uno propio (por ejemplo `PolizaV2`).
5. **Controlador o handler delgado:** valida la entrada, mapea, llama al caso de uso o al servicio y mapea la respuesta. Ni lógica de negocio ni SQL aquí: el acceso a datos sigue las reglas de BD.
6. **Errores** con `application/problem+json` (RFC 9457), sin stack traces ni mensajes internos. Una respuesta 2xx tiene un objeto como raíz, nunca un array.
7. **Seguridad:** la misma autorización que el resto de la zona. Nada de `[AllowAnonymous]`, `x-public: true` ni rutas sin autenticación si la HU no lo dice de forma explícita.
8. **Tests:** cada endpoint nuevo tiene tests de su contrato (ruta, códigos de estado y forma del JSON). Si el repo tiene una colección Bruno, también su `.bru`, con `assert` y un bloque `docs` con el JSON de respuesta.
9. La tarea no está terminada hasta que `/hu:gate fast` esté en verde, con los pasos `openapi` y `contrato` en `pass`. No edites el ruleset ni los baselines, y no uses `--update-baseline`.
