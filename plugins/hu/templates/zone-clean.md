# Zona {{id}} de {{project}}: Clean Architecture (modo estricto)

Estas reglas aplican a: {{paths}}
Rutas HTTP de la zona: {{routePrefixes}}

## Dependencias
- Dirección permitida: presentation → application → domain. Infrastructure implementa los puertos
  (interfaces) que declaran application o domain.
- Domain no referencia frameworks (EF Core, ASP.NET, Express, ORM, HTTP, logging concreto).
- **Prohibido importar código de: {{forbidden}}.** Si esta zona necesita algo de ahí, se declara un
  puerto en application y se implementa un adaptador (anti-corruption layer) en infrastructure.
- Capas de esta zona: {{layers}}

## Cómo se trabaja aquí
- Antes de crear un tipo, buscar si ya existe en esta zona (`repo.mjs routes --zone {{id}}` del plugin hu;
  la skill `repo-preparar` indica la ruta, y el índice del repo). Reutilizar o extender; no duplicar.
- Un caso de uso por clase o archivo. Controladores y endpoints delgados: validar, mapear, invocar el caso
  de uso y mapear la respuesta. Nada de lógica de negocio en presentation.
- Contrato primero: todo endpoint nuevo pasa por la skill `api-practices` en modo estricto.
- El contrato de un endpoint existente no se cambia nunca, ni aunque la HU lo pida: si lo exige,
  detenerse y avisar.
- Los tests de aceptación y de arquitectura aprobados están bloqueados: no se editan. Si uno parece
  incorrecto, detenerse y registrar una `test-dispute`.
