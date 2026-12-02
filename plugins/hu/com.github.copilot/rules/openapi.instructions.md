---
name: openapi-contracts
description: Al crear o editar un contrato OpenAPI o Swagger, aplicar la skill api-practices del kit HU y su lint por zona.
applyTo: "**/openapi*.yaml,**/openapi*.yml,**/openapi*.json,**/swagger*.yaml,**/swagger*.yml,**/swagger*.json"
---

Este archivo es un contrato de API.

1. Antes de editarlo, carga la skill `api-practices` del plugin `hu`. Con el script `repo.mjs` que indica la skill, ubica la zona de cada ruta que toques (`zone-of --route <ruta>`).
2. Después de editarlo, corre el lint de la skill sobre este archivo (`lint-openapi.mjs --spec <este archivo>`). La tarea no está terminada hasta que devuelva `"status":"pass"`.
3. No edites el ruleset ni los baselines, y no uses `--update-baseline`.
4. El contrato de un endpoint que ya existe no se cambia nunca, aunque la HU lo pida o sea para remediar una vulnerabilidad: esta regla manda sobre cualquier otra. Solo se agregan endpoints nuevos. Si la HU exige cambiar uno existente, te detienes y avisas al dev.
