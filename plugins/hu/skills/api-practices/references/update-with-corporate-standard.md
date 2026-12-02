# Cómo reemplazar el baseline por el estándar corporativo de API Practices

Esto lo hace una persona, con ayuda de un agente, **dentro de la empresa**. El resultado es un PR que
revisa el dueño del estándar.

## Pasos

1. **Traer el estándar.** Copiar el documento oficial (PDF o wiki exportada a Markdown) a
   `references/corporativo/`. Si es confidencial, no sacarlo de la red corporativa.
2. **Mapear las reglas.** Pedir al agente:
   > "Carga la skill api-practices. Compara `references/corporativo/*` con `references/standards.md`. Para cada
   > regla del estándar corporativo indica: (a) el `API-###` existente que la cubre, si lo hay, y si hay que ajustar su
   > severidad o su patrón; (b) si es nueva, propón un id `API-###` libre, la regla Spectral y si es
   > automatizable o de revisión; (c) las reglas del baseline que el estándar corporativo no pide o contradice. Devuelve
   > una tabla. No edites nada todavía."
3. **Revisar la tabla** con el dueño del estándar. Decidir los puntos de standards.md §3.
4. **Aplicar el cambio**, con la tabla aprobada:
   - Ajustar `rulesets/api-practices.spectral.yaml`. Los ids existentes no se renombran; una regla que se
     retira pasa a `off` con un comentario.
   - Completar la columna "Corporativo" de `references/standards.md`.
   - Ajustar `assets/openapi-3.0-template.yaml` para que siga pasando el lint.
   - Agregar al fixture `tests/fixtures/openapi/bad.yaml` una violación por cada regla nueva y sumar su id
     a la lista del test "el spec malo dispara cada regla" (`tests/api-practices.test.mjs`).
5. **Verificar:** `npm test` en el repo del kit. Deben pasar la plantilla (sin violaciones) y el spec malo
   (todas las reglas disparan).
6. **Regenerar los baselines de v1** en cada repo que use el kit: lo hace un humano con
   `lint-openapi.mjs --update-baseline`, y lo revisa en el PR. La deuda de v2 nunca entra al baseline.
   Si una regla nueva falla en un endpoint v2 que ya existe, no se corrige su contrato (está congelado):
   un humano decide cómo aceptarlo. Hoy el baseline no admite deuda de v2. Mientras tanto, el paso
   `contrato` del gate garantiza que nadie "arregle" esa deuda cambiando el contrato del endpoint.
7. Cambiar el aviso de estado en `SKILL.md` de "BASELINE provisional" a "Estándar corporativo vX".

## Reglas del juego

- El ruleset es la fuente de verdad automática y `standards.md` explica el porqué. Si se contradicen,
  gana el ruleset y se corrige el documento.
- Nunca cambiar una regla solo para que pase un repo. Lo que agrega una HU se corrige; la deuda de los
  endpoints existentes se acepta (en el baseline de v1), nunca se corrige cambiando su contrato.
