# Zona {{id}} de {{project}}: kernel compartido

Estas reglas aplican a: {{paths}}

- Solo tipos de valor, contratos y utilidades puras. No depende de ninguna zona ni de infraestructura.
- Todo cambio aquí afecta a todas las zonas: correr los tests de todas y dejarlo explícito en el plan.
- No agregar lógica de negocio de una zona concreta.
- El contrato de los endpoints existentes no se cambia nunca: un tipo compartido que serializa un endpoint
  existente no se modifica (ni para agregar o renombrar propiedades). Se crea uno nuevo para lo nuevo.
