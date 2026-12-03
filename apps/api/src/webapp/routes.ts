import { createHash } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { AttachAnalysisRequest, BillingSyncRequest, CheckoutSessionRequest, CreateActionRequest, CreateClaimRequest, CreateOrgWithProfileRequest,
  DeletionRequestBody, EnrollRequest, InviteRequest, ReviewRequest, SetRoleRequest, UpdateActionRequest, UpdateOrgRequest,
  UpdatePlanRequest } from '@arca/contracts';
import { WindowLimiter } from '../http/rate-limit.js';
import { AuthUnavailable, type AppAuth, type AppUser } from './auth.js';
import { WebhookRejected } from './billing-events.js';
import { WebappFailure, type FailureCode } from './failure.js';
import type { WebappServices } from './services.js';

// Every path the private webapp answers on (DN-10 §4.7, DN-11 §4.9, DN-13 §7.2). Production answers 501 on all of them unless
// WEBAPP_ENABLED=true.
const WEBAPP_PATHS = ['/me', '/claims', '/plans', '/auth/*', '/orgs', '/orgs/*', '/invitations/*', '/admin/*', '/billing/*'] as const;

// DN-13 §7.4, per process, over an hour. Enrolling creates an Auth user and lets a code be mailed to that address; closing an account
// deletes one.
const HOUR_MS = 60 * 60 * 1000;
const ENROLL_PER_ADDRESS = 10;
const ENROLL_PER_LINK = 5;
const ACCOUNT_DELETIONS_PER_USER = 3;
// Checkout and the portal each open a Stripe session; the return reads Stripe twice. Counted per organization (DN-13 §7.4).
const BILLING_SESSIONS_PER_ORG = 10;
const BILLING_SYNCS_PER_ORG = 30;
// Each invitation mails a stranger from no-reply@arcacover.com, with a name the organization chose: counted per organization
// over a day (DN-13 §7.4; missing until the security review of 2026-12-01 found invitations unlimited).
const DAY_MS = 24 * HOUR_MS;
const INVITATIONS_PER_ORG_PER_DAY = 30;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** The HTTP status of every way the webapp refuses a request: the services speak only in codes, and this is the one translation. */
export const FAILURE_STATUS = { invalid_request: 400, unauthorized: 401, payment_required: 402, forbidden: 403, not_found: 404,
  conflict: 409, gone: 410, rate_limited: 429, billing_unavailable: 502, auth_unavailable: 503 } as const satisfies Record<FailureCode, number>;

// A page of the audit log (DN-11 §4.3, §4.5): `before` is the seq the previous page ended on; a limit out of range is a 400.
const auditPage = (max: number, fallback: number) => z.object({
  before: z.string().regex(/^[1-9]\d{0,14}$/).transform(Number).optional(),
  limit: z.string().regex(/^\d{1,4}$/).transform(Number).pipe(z.number().int().min(1).max(max)).default(String(fallback)),
});

/**
 * Accounts, organizations and billing of the private webapp. The services own every rule; these routes only authenticate, parse,
 * count requests and send each one to the service of its domain. `clientIp` is the caller's address as the server resolved it;
 * `limiter` is shared with the debug reset.
 */
export function webappRoutes(deps: { services: WebappServices; auth: AppAuth; clientIp?: (request: Request) => string;
  limiter?: WindowLimiter; dailyLimiter?: WindowLimiter; now?: () => number }): Hono {
  const { services } = deps;
  const limiter = deps.limiter ?? new WindowLimiter(HOUR_MS, deps.now);
  const dailyLimiter = deps.dailyLimiter ?? new WindowLimiter(DAY_MS, deps.now);
  const app = new Hono();
  for (const path of WEBAPP_PATHS) app.use(path, noStore);
  app.onError((error, c) => {
    if (error instanceof WebappFailure) {
      if (error.retryAfter) c.header('Retry-After', String(error.retryAfter));
      return c.json({ error: error.code, message: error.message }, FAILURE_STATUS[error.code]);
    }
    // The verifier holds no key yet (Supabase unreachable since the start): 503, never a 401 that would sign the user out.
    if (error instanceof AuthUnavailable) return c.json({ error: 'auth_unavailable', message: error.message }, 503);
    throw error;
  });

  // The app's session token: Supabase's, or the simulated issuer's in the debug modes, never both. A scan session token is refused
  // here: its issuer and audience are not the app's. A closed account is refused too (DN-13 §4.4), except by DELETE /me, which
  // finishes a deletion whose Auth step failed.
  async function user(c: Context, options: { closed?: boolean } = {}): Promise<AppUser> {
    const token = /^Bearer\s+(.+)$/i.exec(c.req.header('Authorization') ?? '')?.[1];
    const verified = token ? await deps.auth.verify(token) : null;
    if (!verified) throw new WebappFailure('unauthorized', 'Invalid or missing session token');
    if (!options.closed) await services.accounts.requireLiveAccount(verified);
    return verified;
  }
  const signedIn = (handler: (c: Context, user: AppUser) => Promise<Response>) => async (c: Context) => handler(c, await user(c));
  /** Counts the request against every key it names; 429 with Retry-After once one of them is full. */
  function limit(limits: ReadonlyArray<readonly [string, number]>, window: WindowLimiter = limiter) {
    const { allowed, retryAfter } = window.check(limits);
    if (!allowed) throw new WebappFailure('rate_limited', 'Too many requests; try again later', retryAfter);
  }
  const platformAdmin = (handler: (c: Context, user: AppUser) => Promise<Response>) => signedIn(async (c, admin) => {
    await services.access.requirePlatformAdmin(admin);
    return handler(c, admin);
  });

  app.get('/plans', async c => c.json(await services.billing.listPlans()));
  // The scan token travels in the body, so CORS keeps allowing only Content-Type and Authorization.
  app.post('/claims', async c => c.json(await services.organizations.issueClaim((await body(c, CreateClaimRequest)).scanToken), 201));
  // Closed sign-up (DN-13 §4.2): public, counted per address and per claim or invitation, which are kept here only as their hash.
  app.post('/auth/enroll', async c => {
    const req = await body(c, EnrollRequest);
    limit([[`enroll:address:${deps.clientIp?.(c.req.raw) ?? 'unknown'}`, ENROLL_PER_ADDRESS],
      [`enroll:link:${sha256('claimId' in req ? `claim:${req.claimId}` : `invitation:${req.invitationToken}`)}`, ENROLL_PER_LINK]]);
    return c.json(await services.accounts.enroll(req));
  });
  app.get('/me', signedIn(async (c, me) => c.json(await services.accounts.me(me))));
  // Closing one's own account (DN-13 §4.8): 204, 409 for a sole owner, 503 when the Auth user could not be deleted (send it again).
  app.delete('/me', async c => {
    const me = await user(c, { closed: true });
    limit([[`delete-account:${me.userId}`, ACCOUNT_DELETIONS_PER_USER]]);
    await services.accounts.deleteAccount(me);
    return c.body(null, 204);
  });
  // The firm profile of the pre-checkout (DN-13 §19) is optional, so the request of 0.4.0 still works.
  app.post('/orgs', signedIn(async (c, me) =>
    c.json(await services.organizations.createOrganization(me, await body(c, CreateOrgWithProfileRequest)), 201)));
  app.get('/orgs/:id', signedIn(async (c, me) => c.json(await services.organizations.orgView(me, param(c, 'id')))));
  app.patch('/orgs/:id', signedIn(async (c, me) =>
    c.json(await services.organizations.renameOrganization(me, param(c, 'id'), (await body(c, UpdateOrgRequest)).name))));
  // These two read with the organization id as stored, which authorize returns whatever case the path used.
  app.get('/orgs/:id/analyses', signedIn(async (c, me) => {
    const { org } = await services.access.authorize(me, param(c, 'id'), 'org.read', { payment: true });
    return c.json(await services.organizations.listAnalyses(org.id));
  }));
  app.post('/orgs/:id/analyses', signedIn(async (c, me) =>
    c.json(await services.organizations.attachAnalysis(me, param(c, 'id'), (await body(c, AttachAnalysisRequest)).claimId), 201)));
  // A firm sees the policies it bought whether or not its access is active today: an expired policy is still its document.
  app.get('/orgs/:id/policies', signedIn(async (c, me) => {
    const { org } = await services.access.authorize(me, param(c, 'id'), 'org.read', { payment: false });
    return c.json(await services.organizations.listPolicies(org));
  }));
  app.get('/orgs/:id/members', signedIn(async (c, me) => {
    const { org } = await services.access.authorize(me, param(c, 'id'), 'org.read', { payment: true });
    return c.json(await services.memberships.listMembers(org.id));
  }));
  app.post('/orgs/:id/invitations', signedIn(async (c, me) => {
    const req = await body(c, InviteRequest);
    // Counted only once the caller may invite, under the verified organization: an outsider cannot spend another's quota.
    const { org } = await services.access.authorize(me, param(c, 'id'), 'members.invite', { payment: true });
    limit([[`invitations:${org.id}`, INVITATIONS_PER_ORG_PER_DAY]], dailyLimiter);
    return c.json(await services.memberships.invite(me, org.id, req), 201);
  }));
  app.delete('/orgs/:id/invitations/:invitationId', signedIn(async (c, me) => {
    await services.memberships.revokeInvitation(me, param(c, 'id'), param(c, 'invitationId'));
    return c.body(null, 204);
  }));
  app.patch('/orgs/:id/members/:userId', signedIn(async (c, me) =>
    c.json(await services.memberships.setRole(me, param(c, 'id'), param(c, 'userId'), (await body(c, SetRoleRequest)).role))));
  app.delete('/orgs/:id/members/:userId', signedIn(async (c, me) => {
    await services.memberships.removeMember(me, param(c, 'id'), param(c, 'userId'));
    return c.body(null, 204);
  }));
  app.post('/invitations/:token/accept', signedIn(async (c, me) => c.json(await services.memberships.acceptInvitation(me, param(c, 'token')))));
  // Billing (DN-13 §6.2–§6.4, §7.2). The limits count an organization's sessions once its owner is authorized, so nobody else can
  // spend them.
  app.get('/orgs/:id/billing', signedIn(async (c, me) => c.json(await services.billing.billingView(me, param(c, 'id')))));
  // Stripe's page by default ({ url }), or Checkout embedded in ARCA's page with `uiMode: 'embedded'` ({ clientSecret, sessionId }, §19).
  app.post('/orgs/:id/billing/checkout', signedIn(async (c, me) => {
    const { planCode, uiMode } = await body(c, CheckoutSessionRequest);
    const { org } = await services.access.authorize(me, param(c, 'id'), 'billing.manage', { payment: false });
    limit([[`billing:checkout:${org.id}`, BILLING_SESSIONS_PER_ORG]]);
    return c.json(uiMode === 'embedded' ? await services.billing.embeddedCheckout(me, org.id, planCode)
      : await services.billing.checkout(me, org.id, planCode));
  }));
  app.post('/orgs/:id/billing/portal', signedIn(async (c, me) => {
    const { org } = await services.access.authorize(me, param(c, 'id'), 'billing.manage', { payment: false });
    limit([[`billing:portal:${org.id}`, BILLING_SESSIONS_PER_ORG]]);
    return c.json(await services.billing.portal(me, org.id));
  }));
  app.post('/orgs/:id/billing/sync', signedIn(async (c, me) => {
    const { sessionId } = await body(c, BillingSyncRequest);
    const { org } = await services.access.authorize(me, param(c, 'id'), 'billing.manage', { payment: false });
    limit([[`billing:sync:${org.id}`, BILLING_SYNCS_PER_ORG]]);
    return c.json(await services.billing.syncCheckout(me, org.id, sessionId));
  }));
  app.post('/orgs/:id/deletion-request', signedIn(async (c, me) =>
    c.json(await services.organizations.requestDeletion(me, param(c, 'id'), (await body(c, DeletionRequestBody)).reason), 201)));
  // The action plan (DN-11 §4.2). Hono decodes the key, which the front sends through encodeURIComponent.
  app.get('/orgs/:id/actions', signedIn(async (c, me) => c.json(await services.actionPlan.listActions(me, param(c, 'id')))));
  app.post('/orgs/:id/actions', signedIn(async (c, me) =>
    c.json(await services.actionPlan.createAction(me, param(c, 'id'), await body(c, CreateActionRequest)), 201)));
  app.patch('/orgs/:id/actions/:key', signedIn(async (c, me) =>
    c.json(await services.actionPlan.updateAction(me, param(c, 'id'), param(c, 'key'), await body(c, UpdateActionRequest)))));
  app.delete('/orgs/:id/actions/:key', signedIn(async (c, me) => {
    await services.actionPlan.deleteAction(me, param(c, 'id'), param(c, 'key'));
    return c.body(null, 204);
  }));
  app.get('/orgs/:id/activity', signedIn(async (c, me) =>
    c.json(await services.organizations.activity(me, param(c, 'id'), query(c, auditPage(200, 50))))));

  // The platform admin is checked before the body, so anyone else gets the same 403 whatever they send.
  app.get('/admin/organizations', platformAdmin(async c => c.json(await services.admin.listOrganizations())));
  app.get('/admin/organizations/:id', platformAdmin(async c => c.json(await services.admin.adminOrganization(param(c, 'id')))));
  // An orgId that names no organization gives an empty page.
  app.get('/admin/audit', platformAdmin(async c => c.json(await services.admin.adminAudit(query(c, auditPage(500, 100).extend({
    orgId: z.string().min(1).optional() }))))));
  app.get('/admin/metrics', platformAdmin(async c => c.json(await services.admin.adminMetrics())));
  app.get('/admin/deletion-requests', platformAdmin(async c => c.json(await services.admin.listDeletionRequests())));
  app.get('/admin/plans', platformAdmin(async c => c.json(await services.admin.listAllPlans())));
  for (const decision of ['approve', 'reject'] as const) {
    // The note is optional, so the body may be left out altogether.
    app.post(`/admin/deletion-requests/:id/${decision}`, platformAdmin(async (c, admin) =>
      c.json(await services.admin.reviewDeletion(admin, param(c, 'id'), decision, (await body(c, ReviewRequest, { optional: true })).note))));
  }
  app.put('/admin/plans/:code', platformAdmin(async (c, admin) =>
    c.json(await services.admin.updatePlan(admin, param(c, 'code'), await body(c, UpdatePlanRequest)))));

  // Stripe's webhook (DN-13 §6.5): public, with no CORS and no session; the signature over the raw body is the only defence. 400 for
  // a signature that does not verify or an event of the other mode, 200 once the event is applied, recorded, a duplicate or of a type
  // the back ignores, 500 for anything else so Stripe retries. The simulated provider signs nothing, so its webapp keeps the 501.
  app.post('/billing/webhook', async c => {
    if (!services.billing.acceptsWebhooks) return notConfigured(c);
    const raw = new Uint8Array(await c.req.arrayBuffer());
    try {
      return c.json({ received: true, outcome: await services.billing.webhook(raw, c.req.header('Stripe-Signature')) });
    } catch (error) {
      if (error instanceof WebhookRejected) return c.json({ error: error.reason, message: error.message }, 400);
      return c.json({ error: 'internal_error', message: 'The event was not processed; Stripe retries it' }, 500);
    }
  });
  return app;
}

/** What production serves while WEBAPP_ENABLED is not true (DN-13 §3.2). */
export function notConfiguredWebapp(): Hono {
  const app = new Hono();
  for (const path of WEBAPP_PATHS) app.all(path, noStore, c => notConfigured(c));
  return app;
}

async function noStore(c: Context, next: () => Promise<void>) {
  c.header('Cache-Control', 'no-store');
  await next();
}

const notConfigured = (c: Context) => c.json({ error: 'not_configured', message: 'The webapp is not configured in this environment' }, 501);

async function body<T extends z.ZodTypeAny>(c: Context, schema: T, options: { optional?: boolean } = {}): Promise<z.output<T>> {
  const raw = await c.req.text();
  let value: unknown = null;
  try { value = options.optional && raw.trim() === '' ? {} : JSON.parse(raw); } catch { /* not JSON: refused below */ }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new WebappFailure('invalid_request', 'The request body is not valid');
  return parsed.data;
}

function query<T extends z.ZodTypeAny>(c: Context, schema: T): z.output<T> {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) throw new WebappFailure('invalid_request', 'The query is not valid');
  return parsed.data;
}

// Hono only calls a handler on a path that carries the parameter; the untyped Context cannot tell.
const param = (c: Context, name: string) => c.req.param(name) as string;
