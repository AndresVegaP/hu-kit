# Zona {{id}} de {{project}}: legacy (modo "no empeorar")

Estas reglas aplican a: {{paths}}
Rutas HTTP de la zona: {{routePrefixes}}

## Reglas
- **No refactorizar a Clean Architecture** salvo que la HU sea de tipo `migrate`. No mover código a
  {{cleanZones}} "de paso".
- Respetar las convenciones locales del archivo y la carpeta (nombres, patrón existente), aunque no
  sean Clean Architecture. La consistencia local gana.
- Antes de cambiar comportamiento existente, escribir un test de caracterización (golden master) que
  fije lo que hace hoy el código.
- Cambio mínimo. Sin issues nuevos de Sonar ni del lint OpenAPI: la deuda aceptada está en el baseline,
  y lo nuevo debe cumplir.
- El contrato de los endpoints existentes no se cambia nunca, ni aunque la HU lo pida ni para remediar una
  vulnerabilidad (`oasdiff changelog` contra la base). Si la HU lo exige, detenerse y avisar.
- Solo puede delegar en {{cleanZones}} a través de sus casos de uso (capa application), mediante un
  adaptador explícito y con revisión humana.
