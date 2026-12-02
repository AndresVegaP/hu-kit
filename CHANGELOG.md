# Cambios

## 1.0.0 (2026-12-01)

Primera versión pública. El kit lleva una historia de usuario de Azure DevOps de punta a punta con GitHub Copilot.

**Comandos**
- `/hu:preanalisis`, `/hu:activar`, `/hu:analisis`, `/hu:plan`, `/hu:dev`, `/hu:entregar`, `/hu:pr`, `/hu:qa` y `/hu:cerrar`: los 14 pasos del flujo.
- `/hu:estado`: fase y siguiente comando.
- `/hu:entorno`: diagnóstico de herramientas y configuración.
- `/hu:repo-preparar`: perfil del repo.
- `/hu:gate`: gate determinista.

**Scripts** (Node 26 o superior, sin dependencias)
- `ado.mjs`: lectura y escritura en Azure DevOps por REST. Escribe tasks, estados, story points, comentarios y test cases en el plan y la suite. Todas las escrituras pasan por el filtro de publicación y aceptan `--dry-run`.
- `pr.mjs`: PR, estado, hilos y respuestas en GitHub, con `gh`.
- `gate.mjs`:
  - **fast:** locks, supresiones nuevas, build, format, lint, tests, arquitectura, OpenAPI y **contrato** (los endpoints existentes no cambian);
  - **full:** además **cobertura** (Cobertura, lcov o Istanbul), e2e, Stryker, Semgrep y gitleaks;
  - una huella de contenido para la guardia de push.
- `estado.mjs` (fases de la HU), `rama.mjs`, `contexto.mjs`, `estimar.mjs`, `locks.mjs`, `bruno.mjs`, `entorno.mjs`, `repo.mjs` y `lib/publicable.mjs`.

**Hooks**
- **no-env y secretos:** `.env`, tokens de ADO, `az` y `gh`, y volcados del entorno.
- **SQL de solo lectura.**
- **ADO y GitHub:** solo se escriben por el kit.
- **Tests congelados:** no se editan.
- **Guardia de push:** solo con el gate full en verde sobre el commit exacto; manda el gate más reciente sobre ese contenido.
- **agentStop:** no deja terminar con tests en rojo durante `/hu:dev`.
- **Contexto al iniciar la sesión.**

**Agentes**
- `hu-dev`: el agente principal.
- Subagentes de solo lectura: `hu-explorador`, `hu-analista-bd`, `hu-redactor` y `hu-verificador`.
