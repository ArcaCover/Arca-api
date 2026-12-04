# Estado — 2026-12-04

Se actualiza al terminar cada tarea (CLAUDE.md §9). Lo permanente va en `CLAUDE.md`, no aquí.

## Dónde está el trabajo

- Rama `claude/festive-goldberg-2qgxv9` (Prompt 25, compra sin plan). PR ArcaCover/Arca-back#53 a `main`.

## Hecho (Prompt 25)

- `attachAnalysis` (`POST /orgs/:id/analyses`): una organización sin acceso pagado puede adjuntar la cotización que va a
  comprar (`isPurchasableQuote` en `assessment/service.ts`, con `BINDING_ENABLED`). Todo lo demás sigue en `402`.
- `bindingEnabled` llega a la webapp (`WebappDeps` → `OrganizationDeps`) desde `compose.ts`.
- Revisado el resto del camino de compra: `POST /claims`, `POST /orgs`, `POST/GET /assessment/:id/policy`, webhook y
  `GET /orgs/:id[/policies]` no exigen acceso pagado. No había otro eslabón.
- Tests: `mock-binding.test.ts` (checkout abandonado + vuelta con scan nuevo; con binding apagado no adjunta nada).
  1933 en verde; fallan los 33 conocidos de Chromium/`infra/aws`.
- Sin cambio de contrato, sin migración, sin tag.

## Anterior (PR ArcaCover/Arca-back#52)
- Rama `claude/compassionate-ptolemy-4y2g91` (sobre `main`, que ya tiene el PR #51 de pólizas). PR ArcaCover/Arca-back#52.

## Hecho

- `PolicyView` en `packages/contracts/src/webapp.ts`: `Policy` de `layer2.ts` extendido con `insured { name, domain }`.
- `GET /orgs/:id/policies`: pólizas `issued` de la organización con sesión, la más reciente primero; `[]` si no hay.
  Repositorio: `issuedPolicies(orgId)` (memoria, Supabase, aislamiento de debug). Sin migración nueva.
- Contratos subidos a `0.7.0` (final).
- Tests: 1931 en verde. Fallan en local los 33 de Chromium/`infra/aws` por el contenedor (también en `main`).

## Decisiones tomadas que no están en CLAUDE.md

- Ninguna: el nombre vivo del asegurado (con su disparador) y la lectura de pólizas sin acceso pagado están en CLAUDE.md §2.

## Lo que hace falta de una persona

1. **Tag `contracts-v0.7.0`, después de fusionar el PR.** El tag final va sobre `main`: el SHA definitivo es el del commit
   resultante en `main` tras la fusión (con squash cambia; no etiquetar el commit de la rama). Comandos:

   ```bash
   git fetch origin main
   git log origin/main -1 --format='%H %s'   # este SHA es el que se etiqueta
   git tag contracts-v0.7.0 <SHA>
   git push origin contracts-v0.7.0
   ```
2. Pendientes anteriores siguen: `db:push` de las migraciones de pólizas en "Arca-base", `bar-discipline-variants.sql`,
   Stripe en pilot, `bind_with_conditions` sin condiciones.
