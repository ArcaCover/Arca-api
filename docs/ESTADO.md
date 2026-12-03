# Estado — 2026-12-03

Se actualiza al terminar cada tarea (CLAUDE.md §9). Lo permanente va en `CLAUDE.md`, no aquí.

## Dónde está el trabajo

- Rama `claude/zen-babbage-uyygjs`, PR **ArcaCover/Arca-back#42** (borrador). Incluye `main` hasta el CI de PRs.
- **No se fusiona** hasta que el front esté en `main` con contratos 0.7.0 (valida en `.strict()`).

## Hecho en el PR

- Config de underwriting 1.3.0: planes de pago (anual con descuento, mensual en 12 cuotas, residuo en la primera) y número de póliza.
- Compra de póliza por Stripe: registro `pending_payment` sin número, emisión por webhook, acceso a Capa 3 con póliza vigente.
- Pre-checkout obligatorio antes de pagar. `POST /claims` con `prefill`; `POST /orgs` exige la B1 cotizada.
- `BINDING_ENABLED` (env), modo mock con el flujo completo y número determinista para la grabación del demo.
- Encuadre en firme: PDF sin lenguaje provisional ni versiones, `declined` sin PDF (409), textos de mejora en `actionPlan`
  y condiciones, ventana de reevaluación en `POST /scan`.
- Parser del Bar: "None" → `false` (sin sanciones en la ventana de 10 años), sanción → `true`, el resto → `null`.
- `BINDING_ENABLED=true` en `deploy/production.env` (decisión del CEO: la demo de Lloyd's Lab corre en arcacover.com).
- `CLAUDE.md` en la raíz, verificado contra el código.
- Contratos: `0.7.0-dev.1` publicado (sobre `d191c4a`); `0.7.0-dev.2` en la rama (`ClaimResponse.prefill` opcional), sin tag.
- Tests: 1905 en verde. CI del PR en verde en `d191c4a`. Fallan en local 33 tests de Chromium/`infra/aws` por el contenedor
  (también en `main`).

## A medias / no hecho

- Pilot sin Stripe real: falta separar el proveedor de pagos de la webapp (decisión pendiente, "opción b").
- Parser del Bar: arreglado ("None" → `false`, sanción → `true`, el resto → `null`; DN-01 revisado). Falta la verificación:
  correr `docs/queries/bar-discipline-variants.sql` (solo lectura) en Supabase y agregar a `BAR_NO_DISCIPLINE_VALUES` las
  variantes limpias que aparezcan. Sin correrla el cambio es seguro: lo no listado sigue en `null`.

## Decisiones tomadas que no están en CLAUDE.md

- Un `declined` bloquea el **dominio**, con cualquier email; los escenarios de debug no lo consultan.
- La ventana de reevaluación y la lectura de pólizas fallan "abiertas a no romper": si la base no responde, el scan sigue y
  la organización se lee sin póliza, con una línea `[reassessment]` o `[access]` en el log.
- Con otra combinación de límite o plan **antes de pagar**, la póliza pendiente cambia de términos (misma fila, sesión nueva);
  después de emitida, `409 policy_exists`.

## Lo que hace falta de una persona

1. **Tag `contracts-v0.7.0-dev.2`** sobre `e872c64` (o el último commit del PR; los contratos no cambiaron desde `3c53ee2`): `ClaimResponse.prefill` pasó a opcional después de
   publicar dev.1 (`d191c4a`, publicado y con tarball). El comando, con el SHA, está en la descripción del PR. Las sesiones de
   Claude Code no pueden crear tags.
2. **Producción:** `npm run db:push` para `20261203000000_policies.sql` y `20261203000001_reassessment_window.sql` **antes**
   de que el PR llegue a `main`: producción ya tiene `BINDING_ENABLED=true` (demo de Lloyd's Lab) y la compra las necesita.
3. **Correr `docs/queries/bar-discipline-variants.sql`** en Supabase "Arca-base" y pasar el resultado a la próxima sesión.
4. **Decisiones de producto:** pilot con Stripe test (opción b); qué hacer con un `bind_with_conditions` sin condiciones.

## Siguiente paso

Aplicar las dos migraciones en "Arca-base" (`npm run db:push`), publicar `contracts-v0.7.0-dev.2`, integrar el front con ese
contrato y, cuando el front esté en `main`, fusionar el PR #42 (que enciende la compra en producción), subir contratos a
`0.7.0` y publicar `contracts-v0.7.0`. En paralelo: correr `docs/queries/bar-discipline-variants.sql`.
