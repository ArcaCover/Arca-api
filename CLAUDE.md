# CLAUDE.md — Arca Backend

> Fuente de verdad del repo. Se lee al inicio de cada sesión.
> Si algo acá contradice al código, el código manda y hay que corregir este archivo.

---

## 1. Qué es Arca

MGA 100% digital de seguro de **AI Professional Malpractice** para firmas de abogados en EE.UU. Empezamos en Florida. Suscribimos y administramos pólizas en nombre de un carrier; ganamos comisión.

**No hay carrier todavía.** Eso condiciona varias decisiones de este repo.

**Equipo:** Juan José (CEO, frontend), Jesús (Founder Engineer, este repo), Insurance Advisor por contratar.

---

## 2. Decisiones cerradas (no se reabren)

1. **TypeScript** en todo el stack
2. **PostgreSQL vía Supabase** — nunca MongoDB. Datos no estructurados en `TEXT` o `JSONB`
3. **Magic links only** — Supabase Auth, sin contraseñas
4. **RLS obligatorio** en todas las tablas
5. **Migraciones versionadas** en `supabase/migrations/`
6. **`sessionToken`** — JWT de 24h que devuelve `POST /scan`, Bearer en todo lo demás
7. **Rate limiting** en endpoints públicos
8. **Unit tests obligatorios** para scoring y pricing
9. **Todo en inglés** — código, variables, comentarios, respuestas de API, commits
10. **Ningún valor ajustable hardcodeado** — va al config de underwriting

### Decisiones con disparador

- **Nombre del asegurado.** El nombre del asegurado en una póliza se lee de la organización, no se congela al emitir. Si la
  organización se renombra, cambia en sus pólizas. Decidido así porque no hay pólizas reales ni carrier.
  **DISPARADOR:** cuando haya carrier, antes de emitir la primera póliza real, el nombre debe congelarse al emitir — necesita
  migración.

### Otras decisiones

- **Ver pólizas no exige acceso pagado.** `GET /orgs/:id/policies` no pide suscripción ni póliza vigente: una póliza vencida
  sigue siendo un documento del cliente y tiene que poder verla.
- **Comprar no exige acceso pagado.** `POST /orgs/:id/analyses` deja a una organización sin suscripción ni póliza vigente
  adjuntar un análisis **solo** si es una cotización comprable ahora (`isPurchasableQuote`: completada, `quote`, config con
  `payment` y `policy`) y `BINDING_ENABLED` está encendido; cualquier otro análisis sigue en `402`. No abre el portal: leer
  análisis sigue exigiendo acceso pagado. Cubre el checkout abandonado que vuelve con un scan nuevo.

---

## 3. Las tres capas

**Capa 1 — scan pasivo.** Email + dominio → extracción agéntica del website por OpenAI (`gpt-6-luna`, `SIGNAL_LLM_MODEL`; varias rondas con citas literales de la página, `WEBSITE_EVIDENCE_PROVIDER=agentic`) + Florida Bar + Avvo, vía Apify. Devuelve pre-score, identidad de la firma, señales, multiplicadores, confianza y flags (el perfil P0–P4 es de Capa 2). Sin preguntarle nada al usuario.

Scrapers confirmados:
- Florida Bar: `scrapers_lat/florida-bar-lawyers-scraper`, busca por `firstName` + `lastNames` (nombre completo: una inicial sola no encuentra nada); una firma grande se busca por firma en cada ciudad de oficina de Florida (`firm` + `locations`)
- Avvo: `scrapers_lat/avvo-lawyers-scraper`, busca por nombre + ciudad. **La ciudad necesita el estado con coma: `"Miami, FL"`**

**Capa 2 — cuestionario.** Gate de 2 preguntas (G1 herramientas, G2 tareas autónomas) que clasifica en un perfil P0–P4. El perfil determina qué preguntas aplican. Tope duro de **11** preguntas desde la config 1.2.0 (10 puntuables más la B1, el número exacto de abogados, que no puntúa; la 1.1.0 tenía 10). Hoy es un formulario de botones, no un chat (DN-14 §2): el motor solo recibe IDs de opción, así que un chat futuro entraría por la misma puerta; seleccionar, sumar y decidir es código.

**Capa 3 — plataforma.** Donde el cliente gestiona su póliza y vive el contrato. Se activa con la compra.

### Score

Tres categorías, no cuatro:

| Categoría | Máximo |
|---|---|
| AI & Data Governance | 40 |
| Professional Standing | 35 |
| Firm Maturity | 25 |

Reputation salió del total (venía entera de Avvo y Capa 2 no podía recuperarla). Viaja como contexto en `reputationContext`.

Regla de datos faltantes: **"no sabemos" no gana puntos, "no aplica" sí los gana.**

**Confidence** no es un segundo score: dice cuánto se pudo verificar. Arranca del de Capa 1 y solo baja. En LOW no hay auto-bind sin importar el score.

**Exposición** (tamaño + área) no mueve el score, mueve el umbral que hace falta para bindear sin humano. E1 pide 70, E2 78, E3 85, E4 nunca.

**El tier es solo display.** Nunca razonar desde el tier, siempre desde el score.

### Salidas

Tres, sin campo `decision`: `quote`, `schedule` (sin ningún número de precio en ninguna parte de la respuesta), `declined`.

---

## 4. Entornos

| | Producción | Pilot | Dev |
|---|---|---|---|
| Rama | `main` | `pilot` | `dev` |
| Back | EC2, modo `production` | mismo EC2, proyecto Compose aparte, `live-debug` | no hay back |
| API | `api.arcacover.com` | `api-pilot.arcacover.com` | — |
| DB | Supabase "Arca-base" | Postgres local en el EC2 | — |
| Migraciones | **a mano** (`npm run db:push`) | automáticas en cada deploy | — |
| Stripe | real, modo test | simulado (`POST /__debug/billing/pay`) | simulado (grabación del mock) |
| `BINDING_ENABLED` | `true` (`deploy/production.env`) | `true` (`deploy/pilot/pilot.env`) | mock: `true` por defecto |
| Deploy | `.github/workflows/deploy-api.yml`, push a `main` | `.github/workflows/deploy-pilot.yml`, push a `pilot` | Vercel, solo front |

**La demo de Lloyd's Lab corre en producción (arcacover.com)**, así que ahí la compra de pólizas está encendida
(`BINDING_ENABLED=true`, decisión del CEO del 2026-12-03). Stripe sigue en modo test: no se mueve dinero real. Requiere las
migraciones de pólizas aplicadas en "Arca-base" antes del deploy.

CI de PRs: `.github/workflows/ci.yml` (typecheck, ESLint, tests). Dev no tiene back: el front responde desde una grabación
del mock (`npm run stack -- mock` aquí, `npm run demo:record` en Arca-front).

⚠ **Producción no migra sola.** Cada migración nueva necesita que alguien corra `npm run db:push`. Si un PR trae migración, decirlo en la descripción, no en un comentario.

Config por entorno: `deploy/production.env`, `deploy/pilot/pilot.env`. Secretos en AWS SSM (`/arca/prod`, `/arca/pilot`); la
lista de los obligatorios está en `deploy/render-env.py`. Esquema de variables: `apps/api/src/config/env.ts`. Detalle de los
entornos: `docs/deployment/ENVIRONMENTS.md`.

---

## 5. Contratos

`packages/contracts`, publicado como `@arca/contracts` en GitHub Releases por `.github/workflows/contracts-release.yml` en cada tag `contracts-v*`.

**El front valida con zod en `.strict()`.** Consecuencias:
- Todo campo nuevo de una respuesta que ya existe entra **opcional** (ejemplo: `ClaimResponse.prefill`, `QuoteLimit.paymentOptions`)
- **El front se despliega antes que el back**, siempre
- Un cambio de forma sin esa secuencia deja las pantallas sin cargar

Versiones: `packages/contracts/package.json` lleva la versión; el workflow exige que el tag coincida. `dev` y `pilot` usan
pre-releases (`contracts-vX.Y.Z-dev.N`), `main` la final, que se publica al fusionar. Una pre-release publicada no se reusa:
un cambio después va como `-dev.N+1`.

⚠ **Las sesiones de Claude Code no pueden crear tags.** Ni por `git push` ni por la API de GitHub — el entorno lo bloquea. Un tag nuevo lo tiene que publicar una persona desde su máquina. Cuando un cambio necesite tag, dejar listos los comandos con el SHA exacto y avisar.

---

## 6. Underwriting

`packages/questions/src/underwriting/`:
- `config.ts` — **todos** los números ajustables: umbrales, puntos, tarifas, bandas, pagos. Versionado e inmutable: una versión nueva no modifica la anterior.
  Versiones: 1.1.0 (base), 1.2.0 (B1, número exacto de abogados; tope de 11 preguntas), **1.3.0 = 1.2.0 + `payment` + `policy`**
  (la activa, `UNDERWRITING_CONFIG`).
- `engine.ts` — selección, scoring, knockouts, exposición, decisión, precio y planes de pago (`paymentPlans`). Determinista.
- `bank.ts` — el banco de preguntas: textos, opciones y el texto de mejora (`improvement`) que usan el `actionPlan` y las
  condiciones de la cotización. Las preguntas de historial no tienen mejora y nunca salen como paso.
- `validate.ts` + `tools/underwriting/validate_capa2.py` — **gemelos**, un test (`packages/questions/tests/underwriting.test.ts`)
  compara sus salidas. Cambio en uno, cambio en el otro.

Cada assessment congela su config en `bank_snapshot`. **Todo cálculo posterior sale del snapshot, nunca del request ni del config vivo.** Eso es lo que hace reproducible una cotización vieja.

### Pólizas y pago

- `POST /assessment/:id/policy` (`apps/api/src/assessment/service.ts`, `checkoutPolicy`) crea la Checkout Session de Stripe y
  un registro en `pending_payment` **sin número**. Responde `{ policyId, status, checkoutUrl, policy }`
- El webhook `checkout.session.completed` (o `async_payment_succeeded`) asigna el número y emite
  (`apps/api/src/webapp/policy-payments.ts`). `GET /assessment/:id/policy` también emite si Stripe ya da la sesión por pagada
- Anual = `mode: payment` por el total. Mensual = `mode: subscription` por la cuota regular, el residuo del redondeo como
  cargo único en la primera factura, y al pagar un subscription schedule de 12 meses (`duration`) que cancela al final
- El webhook es el mismo de la suscripción de la webapp (`/billing/webhook`), separado por `metadata.purpose = policy_premium`
- Idempotente por `event.id` y por el estado de la póliza (bloqueo de fila en `issue_paid_policy`)
- Un checkout abandonado no quema números de la secuencia
- Número: `ARCA-{policy.number_state}-{YYYY}-{NNNNNN}`, de `public.policy_number_seq`, en la base, nunca en código
- Migración: `supabase/migrations/20261203000000_policies.sql` (RPCs `open_pending_policy`, `set_policy_checkout`,
  `issue_paid_policy`, `policy_in_force`)

**Pólizas en la webapp:** `GET /orgs/:id/policies` (sesión de la organización, `org.read`, sin exigir acceso pagado: una
póliza vencida sigue siendo del cliente) devuelve `PolicyView[]`: el `Policy` de `layer2.ts` extendido con `insured`
(nombre de la organización y dominio del scan). Solo `issued`, la emitida más reciente primero; sin pólizas, `[]`. Una
sola definición de la forma: `PolicyView = Policy.extend(...)`, nunca una copia.

**Acceso a Capa 3:** una organización tiene acceso si tiene suscripción activa **o** una póliza con `status = 'issued'`
vigente hoy (día de America/New_York, `effective_from <= hoy < effective_to`). `OrgAccess.paidAccess`. No se activa una
suscripción falsa por comprar póliza: `billing_status` no se toca.

**Antes del checkout** hacen falta cuenta y organización (el pre-checkout: `POST /claims`, cuenta, `POST /orgs`). Sin
eso, `409 pre_checkout_required`. No se emite una póliza a un anónimo. `POST /claims` devuelve `prefill` con lo que ya
sabemos del scan y la B1; `POST /orgs` rechaza un número de abogados distinto de la B1 con que se cotizó.

**`BINDING_ENABLED`** — `true` en producción y en pilot, `true` por defecto en mock (ver §4). Sin definir, es `false` fuera
de mock. En `false`, el motor no manda `paymentOptions` y `POST /assessment/:id/policy` responde `409`.

**Ventana de reevaluación:** un `declined` bloquea el dominio en `POST /scan` (`409 reassessment_locked`, con
`availableFrom`) durante los `reassessAfterDays` de su resultado. Migración `20261203000001_reassessment_window.sql`.

---

## 7. Reglas de contenido

- Nada falso ni sin verificar en nada que llegue a pantalla
- **El reporte PDF de Capa 1 y 2 no es una póliza.** Es una evaluación compartible: un broker la manda a un cliente, un socio la reenvía al equipo. Sin cláusulas, sin condiciones de cobertura, sin nada contractual. El contrato vive en Capa 3 y solo existe después de la compra
- En `declined`, nada que permita deducir qué knockout se activó
- Los textos del `actionPlan` son mejoras, nunca acusaciones
- Sin lenguaje de provisionalidad en nada que vea un cliente

---

## 8. Pendientes conocidos

- Parser del Bar arreglado (PR #42): «None» → `false` («sin sanciones en la ventana de 10 años»), sanción → `true`, el resto → `null` (`barDisciplineHistory`, DN-01 revisado). **Falta correr `docs/queries/bar-discipline-variants.sql`** sobre `scan_raw_data`: si aparecen otras variantes limpias, agregarlas a `BAR_NO_DISCIPLINE_VALUES`
- Los pesos y umbrales son juicio, no calibración. Pendientes del Insurance Advisor
- El score no está anclado: un 70 no significa un 70% de nada
- Flags `WEBSITE_SCAN_OK` y `BAR_VERIFIED` se calculan internamente pero no salen en el contrato
- Si solo el historial de la firma la dejó bajo el umbral de auto-bind, la decisión sigue siendo `bind_with_conditions` pero sin condiciones listadas. Pendiente de decisión de producto
- Pilot no tiene Stripe real (su webapp es simulada): para pagar con tarjetas de test ahí hay que separar el proveedor de pagos de la webapp
- La ventana de reevaluación revela por implicación que un dominio fue rechazado, porque solo los rechazos la tienen

---

## 9. Protocolo entre sesiones

Las sesiones de Claude Code se agotan y mueren. Para no perder el hilo:

**Al empezar:** leer este archivo y `docs/ESTADO.md`. No re-explorar lo que ya está acá.

**Al terminar una tarea, o cuando la sesión se esté quedando sin espacio:** actualizar `docs/ESTADO.md` con, en pocas líneas:
- En qué rama y PR está el trabajo
- Qué quedó hecho y qué quedó a medias
- Qué decisiones se tomaron que no están en este archivo
- Qué hace falta de una persona (tags, migraciones, decisiones de producto)

Si una decisión es permanente, va en **este** archivo, no en `ESTADO.md`.

---

## 10. Disciplina de contexto

Cada token gastado acorta la sesión. Entonces:

- **Reportes cortos.** Lo que se hizo, lo que falta, lo que necesita decisión. Sin narrar el camino.
- **Terminar cada reporte con "lo que necesito de ti"**, separado del resto. Si no hace falta nada, decirlo en una línea.
- **No volver a leer archivos que ya están resumidos acá.**
- **No pegar salidas largas de tests.** El resultado y los fallos, nada más.
- **Una tarea por sesión** cuando se pueda.
