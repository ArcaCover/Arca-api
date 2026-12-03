# Estado — 2026-12-03

Se actualiza al terminar cada tarea (CLAUDE.md §9). Lo permanente va en `CLAUDE.md`, no aquí.

## Dónde está el trabajo

- Rama `claude/compassionate-ptolemy-4y2g91` (sobre `main`, que ya tiene el PR #51 de pólizas). Sin PR todavía.

## Hecho

- `PolicyView` en `packages/contracts/src/webapp.ts`: `Policy` de `layer2.ts` extendido con `insured { name, domain }`.
- `GET /orgs/:id/policies`: pólizas `issued` de la organización con sesión, la más reciente primero; `[]` si no hay.
  Repositorio: `issuedPolicies(orgId)` (memoria, Supabase, aislamiento de debug). Sin migración nueva.
- Contratos subidos a `0.7.0` (final).
- Tests: 1931 en verde. Fallan en local los 33 de Chromium/`infra/aws` por el contenedor (también en `main`).

## Decisiones tomadas que no están en CLAUDE.md

- El asegurado es el nombre de la organización hoy (no hay copia congelada al emitir). Si se renombra, cambia en la lista.

## Lo que hace falta de una persona

1. **Tag `contracts-v0.7.0`** sobre el commit de esta rama que sube la versión (comandos en el reporte de la sesión).
2. Pendientes anteriores siguen: `db:push` de las migraciones de pólizas en "Arca-base", `bar-discipline-variants.sql`,
   Stripe en pilot, `bind_with_conditions` sin condiciones.
