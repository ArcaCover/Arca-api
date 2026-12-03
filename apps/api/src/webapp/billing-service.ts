import { can, hasPaidAccess, type BillingView, type EmbeddedCheckoutResponse, type OrgView, type PlanView } from '@arca/contracts';
import type { AuditTrail } from './audit-trail.js';
import type { AppUser } from './auth.js';
import { BillingUnavailable, POLICY_PREMIUM, type BillingEvent, type BillingProvider, type CustomerDetails, type ProviderEvent,
  type ProviderSubscription } from './billing.js';
import type { PolicyPaymentsService } from './policy-payments.js';
import { AFTER_APPLY, AUDITED_EVENTS, HANDLED_EVENT_TYPES, KeyedQueue, SUBSCRIPTION_EVENTS, WebhookRejected, billingStatusFor, type CheckoutToSync, type ReconcileReport,
  type WebhookOutcome } from './billing-events.js';
import { asUuid, iso, planView, timestampOf, type Clock } from './common.js';
import { fail } from './failure.js';
import type { OrgAccess } from './org-access.js';
import type { OrganizationService } from './organizations.js';
import { catalogIdsOf, catalogModeOf } from './plans.js';
import type { BillingApplyOutcome, BillingRepository, BillingStateRecord, CheckoutSessionRecord, CheckoutUiMode, OrganizationRecord,
  OrganizationsRepository, OrgProfileRecord, PlansRepository } from './types.js';

const ALREADY_PAID = 'This organization is already paid; use billing/portal';
/** Stripe did not answer: nothing was written (DN-13 §7.3). Shared with ARCA's plan updates. */
export async function orUnavailable<T>(work: Promise<T>): Promise<T> {
  try { return await work; } catch (error) {
    if (error instanceof BillingUnavailable) throw fail('billing_unavailable', 'Payments are unavailable right now; try again in a minute');
    throw error;
  }
}

/**
 * Who the organization's Stripe customer is: the firm's legal name, phone, address and EIN when it gave its profile, so Checkout asks
 * none of it again (DN-13 §19); otherwise its name, as before. The email is always the payer's, the one Checkout shows.
 */
const customerDetails = (org: OrganizationRecord, payer: Pick<AppUser, 'email'>, profile: OrgProfileRecord | null): CustomerDetails => profile
  ? { orgId: org.id, name: profile.legal_name, email: payer.email, phone: profile.contact_phone, ein: profile.ein,
    address: { line1: profile.address_line1, city: profile.address_city, state: profile.address_state, postalCode: profile.address_postal_code } }
  : { orgId: org.id, name: org.name, email: payer.email };
/**
 * The organization's Stripe customer: the one stored, brought up to the firm profile when there is one (DN-13 §19), or a new one made
 * from it; without a profile, a new one named after the organization, with the payer's email. Shared by the platform's Checkout and
 * the payment of a policy (Prompt 21), so an organization is one customer whatever it pays for.
 */
export async function organizationCustomer(deps: { provider: BillingProvider; store: Pick<BillingRepository, 'getBillingCustomer' | 'addBillingCustomer'>;
  orgs: Pick<OrganizationsRepository, 'getOrgProfile'>; clock: Clock }, org: OrganizationRecord, payer: Pick<AppUser, 'email'>)
  : Promise<{ customerId: string; prefilled: boolean }> {
  const profile = await deps.orgs.getOrgProfile(org.id);
  const details = customerDetails(org, payer, profile);
  // With the profile the customer holds the billing address, so Checkout need not ask for it.
  const prefilled = profile !== null;
  const stored = await deps.store.getBillingCustomer(org.id);
  if (stored) {
    if (profile) await orUnavailable(deps.provider.updateCustomer(stored.customer_id, details));
    return { customerId: stored.customer_id, prefilled };
  }
  const { customerId } = await orUnavailable(deps.provider.ensureCustomer(details));
  return { customerId: (await deps.store.addBillingCustomer({ org_id: org.id, customer_id: customerId,
    livemode: deps.provider.mode === 'live', created_at: timestampOf(deps.clock) })).customer_id, prefilled };
}
/** A Checkout session the organization may be sent to: Stripe's page (hosted) or the client secret ARCA's page mounts (embedded). */
type OpenCheckout = { sessionId: string; url: string | null; clientSecret: string | null };

const RECONCILE_WINDOW_MS = 48 * 60 * 60 * 1000;
const ACCESS = new Set(['active', 'past_due']);

export type BillingDeps = {
  access: OrgAccess;
  orgs: Pick<OrganizationsRepository, 'getOrganization' | 'getOrgProfile'>;
  store: BillingRepository;
  plans: Pick<PlansRepository, 'listPlans' | 'getPlan'>;
  audit: AuditTrail;
  /** The view the return from Checkout answers with. */
  organizations: Pick<OrganizationService, 'view'>;
  /** Stripe, or the simulated provider of the debug modes. */
  provider: BillingProvider;
  /** Where Checkout and the portal send the payer back: the front's origin, with no trailing slash needed. */
  appBaseUrl: string;
  clock: Clock;
  /**
   * The payment of policies (Prompt 21). Its events carry `purpose: policy_premium` and go there: they never move the organization's
   * platform subscription. Read when an event arrives, so it can be wired after the service is built.
   */
  policies?: () => Pick<PolicyPaymentsService, 'handleEvent'> | null;
};

/**
 * Paying for an organization (DN-13 §6, §7.2, §9.5): Checkout, hosted or embedded, the portal, the return from Checkout, what members
 * see of the subscription, and Stripe's events behind it, from the webhook and the daily reconciliation. Each event names a
 * subscription; the back reads that subscription's current state from Stripe and applies it with apply_billing_state, which records
 * the event and applies the state in one transaction, idempotent by event id. An organization's billing work (a checkout, the return,
 * its events) runs one at a time, so an older read never lands after a newer one and two clicks never open two sessions.
 */
export class BillingService {
  private readonly queue = new KeyedQueue();
  private readonly appBaseUrl: string;

  constructor(private readonly deps: BillingDeps) {
    this.appBaseUrl = deps.appBaseUrl.replace(/\/+$/, '');
  }

  async listPlans(): Promise<PlanView[]> {
    return (await this.deps.plans.listPlans()).filter(plan => plan.active).map(planView);
  }

  /**
   * Paying is how an organization gets in, so checkout and portal ask for billing.manage but not for a payment. One open Checkout
   * Session per organization (DN-13 §6.2): while Stripe holds it open for the same plan, every click, of any owner, gets its URL; for
   * another plan it is expired first; one Stripe says was paid is applied (the return's path) instead of opening a second. The
   * organization's billing work runs one at a time, so two clicks never open two sessions. 502 when Stripe does not answer.
   */
  async checkout(actor: AppUser, orgId: string, planCode: string): Promise<{ url: string }> {
    const { url } = await this.openCheckout(actor, orgId, planCode, 'hosted');
    if (!url) throw new Error('A hosted checkout without a URL');
    return { url };
  }

  /**
   * Checkout embedded in ARCA's page (DN-13 §19), under the same rules as the hosted one: one open session per organization, whatever
   * its kind, so asking for the other kind expires the open one first. The client secret is never stored: an open session's is read
   * again from Stripe.
   */
  async embeddedCheckout(actor: AppUser, orgId: string, planCode: string): Promise<EmbeddedCheckoutResponse> {
    const { sessionId, clientSecret } = await this.openCheckout(actor, orgId, planCode, 'embedded');
    if (!clientSecret) throw new Error('An embedded checkout without a client secret');
    return { clientSecret, sessionId };
  }

  /** 409 until the organization is a Stripe customer, which its first checkout makes it (DN-13 §6.4). */
  async portal(actor: AppUser, orgId: string): Promise<{ url: string }> {
    const { org } = await this.deps.access.authorize(actor, orgId, 'billing.manage', { payment: false });
    const customer = await this.deps.store.getBillingCustomer(org.id);
    if (!customer) throw fail('conflict', 'This organization has no billing customer yet: start with a checkout');
    const { url } = await orUnavailable(this.deps.provider.createPortal({ customerId: customer.customer_id,
      returnUrl: `${this.appBaseUrl}/app/billing` }));
    return { url };
  }

  /**
   * The return from Checkout (DN-13 §6.3): the session is read at Stripe and, when it belongs to this organization, its subscription
   * is applied by the webhook's path, before the webhook arrives. Answers the organization as it is now. A session of another
   * organization, or one Stripe does not know, is not found.
   */
  async syncCheckout(actor: AppUser, orgId: string, sessionId: string): Promise<OrgView> {
    const { org, role } = await this.deps.access.authorize(actor, orgId, 'billing.manage', { payment: false });
    const checkout = await orUnavailable(this.deps.provider.checkoutState(sessionId));
    if (!checkout || checkout.orgId?.toLowerCase() !== org.id) throw fail('not_found', 'Checkout session not found');
    await orUnavailable(this.forOrg(org.id, () => this.applyCheckout(org.id, checkout)));
    return this.deps.organizations.view((await this.deps.orgs.getOrganization(org.id)) ?? org, role);
  }

  /** What every member sees of the subscription (DN-13 §7.2, DN-11 D10), with no payment needed. */
  async billingView(user: AppUser, orgId: string): Promise<BillingView> {
    const { org, role } = await this.deps.access.authorize(user, orgId, null, { payment: false });
    const subscription = await this.deps.store.getSubscription(org.id);
    const plan = subscription && await this.deps.plans.getPlan(subscription.plan_code);
    return { billingStatus: org.billing_status, plan: plan ? planView(plan) : null,
      currentPeriodEnd: subscription?.current_period_end ? iso(subscription.current_period_end) : null,
      cancelAtPeriodEnd: subscription?.cancel_at_period_end ?? false, manageable: can(role, 'billing.manage') };
  }

  /** Whether POST /billing/webhook is served: only a provider that signs its webhooks (Stripe), never the simulated one. */
  get acceptsWebhooks(): boolean { return this.deps.provider.webhooks; }

  /** POST /billing/webhook (DN-13 §6.5). Throws WebhookRejected (400); any other error means "retry" (500), and nothing was recorded. */
  async webhook(raw: string | Uint8Array, signature: string | undefined): Promise<WebhookOutcome> {
    const event = await this.deps.provider.parseWebhook(raw, signature);
    if (!event) throw new WebhookRejected('invalid_signature', 'The Stripe signature does not verify');
    if (event.livemode !== (this.deps.provider.mode === 'live')) {
      console.error(`[billing] event ${event.id} ${event.type} refused: livemode=${event.livemode} does not match this process's ${this.deps.provider.mode} key`);
      throw new WebhookRejected('livemode_mismatch', 'The event is of the other Stripe mode');
    }
    try {
      const outcome = await this.handle(event);
      const log = outcome === 'unknown_org' ? console.warn : outcome === 'duplicate_subscription' ? console.error : console.log;
      log(`[billing] event ${event.id} ${event.type} ${outcome}`);
      return outcome;
    } catch (error) {
      console.error(`[billing] event ${event.id} ${event.type} failed (${error instanceof Error ? error.name : 'unknown error'})`);
      throw error;
    }
  }

  /**
   * The daily reconciliation (DN-13 §9.5): every subscription Stripe changed in the last 48 hours is read again and compared with the
   * row the back holds; one that disagrees is logged (`[billing] reconcile mismatch`) and applied by the webhook's path, under an id
   * that names what was seen, so the same disagreement is applied (and audited) once. A subscription it cannot read is counted as
   * failed and logged (`[billing] reconcile failed for subscription …`). server.ts schedules it daily (reconcile-schedule.ts).
   */
  async reconcile(options: { windowMs?: number } = {}): Promise<ReconcileReport> {
    const report: ReconcileReport = { checked: 0, mismatched: 0, applied: 0, failed: 0 };
    const since = new Date(this.deps.clock() - (options.windowMs ?? RECONCILE_WINDOW_MS));
    for (const subscriptionId of await this.deps.provider.recentSubscriptionIds(since)) {
      report.checked++;
      try {
        const subscription = await this.deps.provider.subscriptionState(subscriptionId);
        // A monthly policy's subscription pays a premium, not the platform: the reconciliation leaves it alone.
        if (subscription?.purpose === POLICY_PREMIUM) continue;
        const org = subscription && await this.organizationOf({ orgId: subscription.orgId, customerId: subscription.customerId });
        if (!subscription || !org) {
          console.warn(`[billing] reconcile: subscription ${subscriptionId} names no organization of this back`);
          continue;
        }
        await this.forOrg(org.id, async () => {
          const current = (await this.deps.orgs.getOrganization(org.id)) ?? org;
          const state = await this.stateOf(org.id, subscription, current);
          if (await this.agrees(current, state)) return;
          report.mismatched++;
          console.error(`[billing] reconcile mismatch org ${org.id} subscription ${subscriptionId}: Stripe says ${subscription.status}`);
          const outcome = await this.deps.store.applyBillingState({ id: `reconcile:${subscriptionId}:${subscription.status}:`
            + `${subscription.currentPeriodEnd ?? ''}:${subscription.cancelAtPeriodEnd}`, type: 'reconcile', livemode: subscription.livemode },
          org.id, state, this.timestamp());
          if (outcome === 'applied') report.applied++;
          if (outcome === 'duplicate_subscription') {
            console.error(`[billing] duplicate_subscription org ${org.id}: subscription ${subscriptionId} pays beside the live one; cancel and refund it`);
          }
        });
      } catch (error) {
        report.failed++;
        console.error(`[billing] reconcile failed for subscription ${subscriptionId} (${error instanceof Error ? error.name : 'unknown error'})`);
      }
    }
    // The line with the counts is the scheduler's (reconcile-schedule.ts), one per run.
    return report;
  }

  /**
   * The simulated provider's event (the debug modes' checkout): moves the subscription and billing_status, never the deletion state
   * (DN-10 §4.4). Each event id counts once. An event names its organization by the id its checkout carried; one that is not a UUID
   * names none.
   */
  async applySimulatedEvent(event: BillingEvent): Promise<BillingApplyOutcome | 'unknown_org'> {
    const orgId = asUuid(event.orgId);
    const org = orgId && await this.deps.orgs.getOrganization(orgId);
    if (!org) return 'unknown_org';
    // The simulated checkout that was paid closes, so the next checkout opens a new one.
    if (event.checkoutSessionId) await this.deps.store.closeCheckoutSession(event.checkoutSessionId, 'complete');
    // Recorded and applied in one step (DN-13 §6.5): a crash in between can no longer leave an event seen but never applied. An
    // event that names no plan, for an organization that never subscribed, only moves billing_status.
    return this.deps.store.applyBillingState({ id: event.id, type: event.type }, org.id, { status: event.status, plan_code: event.planCode,
      customer_id: event.customerId, subscription_id: event.subscriptionId, current_period_end: event.currentPeriodEnd }, this.timestamp());
  }

  /**
   * An approved deletion stops the charges (DN-13 §6.9): the live subscription is canceled at once at the provider; the webhook that
   * follows moves billing_status. The review is already written, so a provider failure does not undo it: it is logged for a person to
   * cancel from the dashboard.
   */
  async cancelSubscription(orgId: string): Promise<void> {
    const subscription = await this.deps.store.getSubscription(orgId);
    if (!subscription?.subscription_id || subscription.status === 'canceled') return;
    try {
      await this.deps.provider.cancel({ orgId, subscriptionId: subscription.subscription_id });
    } catch (error) {
      console.error(`[billing] failed to cancel subscription ${subscription.subscription_id} of deleted organization ${orgId} `
        + `(${error instanceof Error ? error.name : 'unknown error'}); cancel it in the Stripe dashboard`);
    }
  }

  /** One organization's billing work at a time: the webhook, the return from Checkout and a checkout itself. */
  private forOrg<T>(orgId: string, task: () => Promise<T>): Promise<T> { return this.queue.run(`org:${orgId}`, task); }

  private async openCheckout(actor: AppUser, orgId: string, planCode: string, uiMode: CheckoutUiMode): Promise<OpenCheckout> {
    const { org } = await this.deps.access.authorize(actor, orgId, 'billing.manage', { payment: false });
    return this.forOrg(org.id, async () => {
      // Read again in the organization's turn: a webhook or a return may have paid it meanwhile. A second checkout would start a
      // second subscription; changing plan or card is the portal's job.
      const current = (await this.deps.orgs.getOrganization(org.id)) ?? org;
      if (hasPaidAccess(current.billing_status)) throw fail('conflict', ALREADY_PAID);
      const plan = await this.deps.plans.getPlan(planCode);
      if (!plan?.active) throw fail('invalid_request', 'Unknown or inactive plan');
      // The price of the key's mode (DN-13 §21): a live key does not sell a plan that only has a test price.
      if (this.deps.provider.needsCatalogPrice && !catalogIdsOf(plan, catalogModeOf(this.deps.provider.mode)).priceId) {
        throw fail('conflict', 'This plan cannot be bought yet: it has no Stripe price (npm run stripe:catalog)');
      }
      const at = this.timestamp();
      const open = await this.deps.store.getOpenCheckoutSession(org.id, at);
      if (open) {
        const reused = await this.reuseCheckout(org.id, open, plan.code, uiMode);
        if (reused) return reused;
      }
      const { customerId, prefilled } = await this.billingCustomer(current, actor);
      // What came before this session keeps its idempotency key apart from a session closed in the same minute (DN-13 §6.2).
      const after = open?.id ?? (await this.deps.store.getSubscription(org.id))?.subscription_id ?? null;
      const created: OpenCheckout & { expiresAt: string } = uiMode === 'embedded'
        ? { url: null, ...await orUnavailable(this.deps.provider.createEmbeddedCheckout({ orgId: org.id, customerId, plan, after, prefilled,
          returnUrl: `${this.appBaseUrl}/app/billing/return?session_id={CHECKOUT_SESSION_ID}` })) }
        : { clientSecret: null, ...await orUnavailable(this.deps.provider.createCheckout({ orgId: org.id, customerId, plan, after, prefilled,
          successUrl: `${this.appBaseUrl}/app/billing/return?session_id={CHECKOUT_SESSION_ID}`, cancelUrl: `${this.appBaseUrl}/app/billing` })) };
      const stored = await this.deps.store.addCheckoutSession({ id: created.sessionId, org_id: org.id, plan_code: plan.code, url: created.url,
        status: 'open', created_by: actor.userId, expires_at: created.expiresAt, created_at: at, ui_mode: uiMode }, at);
      if (stored.id !== created.sessionId) {
        // Another process stored its session first: that one is the organization's, and this one must not be paid.
        await this.deps.provider.expireCheckout(created.sessionId).catch(() => undefined);
        const clientSecret = stored.ui_mode === 'embedded' ? (await orUnavailable(this.deps.provider.checkoutState(stored.id)))?.clientSecret ?? null : null;
        // Of the other kind, the caller cannot use it: one more click, after it, decides (reuseCheckout).
        if (stored.ui_mode !== uiMode || (uiMode === 'hosted' ? !stored.url : !clientSecret)) {
          throw fail('conflict', 'Another checkout of this organization was just opened; try again');
        }
        return { sessionId: stored.id, url: stored.url, clientSecret };
      }
      await this.deps.audit.record(actor.userId, org.id, 'billing.checkout_started', created.sessionId, { planCode: plan.code }, 'member');
      return { sessionId: created.sessionId, url: created.url, clientSecret: created.clientSecret };
    });
  }

  /**
   * The open session again while Stripe still holds it open for this plan and this kind of Checkout (an embedded one with the client
   * secret Stripe gives back). Otherwise it is closed here as Stripe says and null comes back, so a new one opens; or, when it was
   * paid, its subscription is applied and an organization that now pays gets the 409.
   */
  private async reuseCheckout(orgId: string, open: CheckoutSessionRecord, planCode: string, uiMode: CheckoutUiMode): Promise<OpenCheckout | null> {
    let checkout = await orUnavailable(this.deps.provider.checkoutState(open.id));
    if (checkout?.status === 'open') {
      const same = open.plan_code === planCode && open.ui_mode === uiMode;
      if (same && uiMode === 'hosted' && open.url) return { sessionId: open.id, url: open.url, clientSecret: null };
      if (same && uiMode === 'embedded' && checkout.clientSecret) return { sessionId: open.id, url: null, clientSecret: checkout.clientSecret };
      // Another plan or another kind: the open one is closed first, so the organization never holds two that could both be paid.
      if (await orUnavailable(this.deps.provider.expireCheckout(open.id)) === 'expired') {
        await this.deps.store.closeCheckoutSession(open.id, 'expired');
        return null;
      }
      checkout = await orUnavailable(this.deps.provider.checkoutState(open.id));
    }
    if (!checkout || checkout.status !== 'complete') {
      await this.deps.store.closeCheckoutSession(open.id, 'expired');
      return null;
    }
    const subscription = await orUnavailable(this.applyCheckout(orgId, checkout));
    const now = await this.deps.orgs.getOrganization(orgId);
    if (now && hasPaidAccess(now.billing_status)) throw fail('conflict', ALREADY_PAID);
    // Paid but still being confirmed (3-D Secure): a second checkout now could become a second subscription.
    if (subscription?.status === 'incomplete') throw fail('conflict', 'A payment of this organization is still being confirmed; try again in a few minutes');
    return null;
  }

  private billingCustomer(org: OrganizationRecord, payer: AppUser): Promise<{ customerId: string; prefilled: boolean }> {
    return organizationCustomer(this.deps, org, payer);
  }

  private async handle(event: ProviderEvent): Promise<WebhookOutcome> {
    // A policy's payment, or the subscription of a monthly policy: never the organization's platform subscription.
    if (event.purpose === POLICY_PREMIUM) {
      const policies = this.deps.policies?.() ?? null;
      return policies ? policies.handleEvent(event) : 'ignored';
    }
    if (!HANDLED_EVENT_TYPES.has(event.type)) return 'ignored';
    const store = this.deps.store;
    // A duplicate does not even read Stripe; apply_billing_state checks again in its transaction.
    if (await store.isBillingEventProcessed(event.id)) return 'duplicate';
    if (event.type === 'charge.dispute.created') {
      console.error(`[billing] dispute ${event.objectId} of event ${event.id}: answer it in the Stripe dashboard`);
    }
    const org = await this.organizationOf(event);
    if (!org) {
      await store.closeBillingEvent(event, null, { error: 'unknown_org', audit: null }, this.timestamp());
      return 'unknown_org';
    }
    return this.forOrg(org.id, async () => {
      if (event.checkoutSessionId && event.type === 'checkout.session.completed') await store.closeCheckoutSession(event.checkoutSessionId, 'complete');
      if (event.checkoutSessionId && event.type === 'checkout.session.expired') await store.closeCheckoutSession(event.checkoutSessionId, 'expired');
      if (SUBSCRIPTION_EVENTS.has(event.type) && event.subscriptionId) {
        const outcome = await this.applySubscription(org.id, event, event.subscriptionId);
        const after = AFTER_APPLY[event.type];
        if (outcome === 'applied' && after) {
          await this.deps.audit.record(null, org.id, after, event.id, { amountCents: event.amountCents, currency: event.currency }, 'system');
        }
        if (outcome === 'duplicate_subscription') {
          console.error(`[billing] duplicate_subscription org ${org.id}: subscription ${event.subscriptionId} pays beside the live one; cancel and refund it`);
        }
        return outcome;
      }
      const action = AUDITED_EVENTS[event.type];
      return store.closeBillingEvent(event, org.id, { error: null,
        audit: action ? { action, data: { amountCents: event.amountCents, currency: event.currency } } : null }, this.timestamp());
    });
  }

  /**
   * Reads the subscription from Stripe now and applies it under the event's id (DN-13 §6.5, step 6–7). The caller holds the
   * organization's turn. A subscription Stripe no longer knows is recorded and changes nothing.
   */
  private async applySubscription(orgId: string, event: { id: string; type: string; livemode?: boolean | null }, subscriptionId: string)
    : Promise<BillingApplyOutcome | 'recorded'> {
    const subscription = await this.deps.provider.subscriptionState(subscriptionId);
    if (!subscription) {
      return (await this.deps.store.closeBillingEvent(event, orgId, { error: 'unknown_subscription', audit: null }, this.timestamp()))
        === 'duplicate' ? 'duplicate' : 'recorded';
    }
    return this.deps.store.applyBillingState(event, orgId, await this.stateOf(orgId, subscription), this.timestamp());
  }

  /**
   * The return from Checkout, for a caller that holds the organization's turn. Closes the session as Stripe says, and applies its
   * subscription, if any, under `sync:<session>:<status>`: a second return with nothing new is a duplicate, a later state applies.
   * Returns the subscription it read.
   */
  private async applyCheckout(orgId: string, checkout: CheckoutToSync): Promise<ProviderSubscription | null> {
    if (checkout.status === 'complete') await this.deps.store.closeCheckoutSession(checkout.sessionId, 'complete');
    if (checkout.status === 'expired') await this.deps.store.closeCheckoutSession(checkout.sessionId, 'expired');
    if (!checkout.subscriptionId) return null;
    const subscription = await this.deps.provider.subscriptionState(checkout.subscriptionId);
    if (!subscription) return null;
    const outcome = await this.deps.store.applyBillingState({ id: `sync:${checkout.sessionId}:${subscription.status}`, type: 'checkout.sync',
      livemode: checkout.livemode }, orgId, await this.stateOf(orgId, subscription), this.timestamp());
    if (outcome === 'duplicate_subscription') {
      console.error(`[billing] duplicate_subscription org ${orgId}: subscription ${subscription.subscriptionId} pays beside the live one; cancel and refund it`);
    }
    return subscription;
  }

  /** The state to apply: Stripe's subscription, mapped with what the organization holds now (DN-13 §6.6). */
  private async stateOf(orgId: string, subscription: ProviderSubscription, org?: OrganizationRecord): Promise<BillingStateRecord> {
    const current = org ?? await this.deps.orgs.getOrganization(orgId);
    if (!current) throw new Error('Organization not found');
    const stored = await this.deps.store.getSubscription(orgId);
    const otherLiveSubscription = !!stored?.subscription_id && stored.subscription_id !== subscription.subscriptionId && stored.status !== 'canceled';
    return { status: billingStatusFor(subscription.status, { current: current.billing_status, otherLiveSubscription }),
      plan_code: await this.planCodeOf(subscription), customer_id: subscription.customerId, subscription_id: subscription.subscriptionId,
      current_period_end: subscription.currentPeriodEnd, current_period_start: subscription.currentPeriodStart, provider_status: subscription.status,
      price_id: subscription.priceId, cancel_at_period_end: subscription.cancelAtPeriodEnd, livemode: subscription.livemode };
  }

  /** Whether the back already holds this state: nothing for the reconciliation to correct. */
  private async agrees(org: OrganizationRecord, state: BillingStateRecord): Promise<boolean> {
    const stored = await this.deps.store.getSubscription(org.id);
    if (stored?.subscription_id && stored.subscription_id !== state.subscription_id && stored.status !== 'canceled') {
      // Another subscription is the live one: one that does not pay is stale, and stays out; one that pays is a double charge.
      return !ACCESS.has(state.status);
    }
    return !!stored && stored.subscription_id === state.subscription_id && stored.provider_status === state.provider_status
      && stored.current_period_end === state.current_period_end && stored.cancel_at_period_end === state.cancel_at_period_end
      && org.billing_status === state.status;
  }

  /**
   * The plan of the price: its `plan_code`, or the plan that charges that price in the key's mode (DN-13 §21), or the only active plan
   * of its interval.
   */
  private async planCodeOf(subscription: ProviderSubscription): Promise<string | null> {
    const plans = await this.deps.plans.listPlans();
    if (subscription.planCode && plans.some(plan => plan.code === subscription.planCode)) return subscription.planCode;
    const mode = catalogModeOf(this.deps.provider.mode);
    const byPrice = subscription.priceId ? plans.find(plan => catalogIdsOf(plan, mode).priceId === subscription.priceId) : undefined;
    if (byPrice) return byPrice.code;
    const byInterval = plans.filter(plan => plan.active && plan.interval === subscription.interval);
    return byInterval.length === 1 ? byInterval[0]!.code : null;
  }

  /** The organization an event names: by the `org_id` of its metadata, or else by the customer the back created for it. */
  private async organizationOf(event: Pick<ProviderEvent, 'orgId' | 'customerId'>): Promise<OrganizationRecord | null> {
    const orgId = event.orgId ? asUuid(event.orgId) : null;
    if (orgId) {
      const org = await this.deps.orgs.getOrganization(orgId);
      if (org) return org;
    }
    const customer = event.customerId ? await this.deps.store.findBillingCustomer(event.customerId) : null;
    return customer ? this.deps.orgs.getOrganization(customer.org_id) : null;
  }

  private timestamp() { return timestampOf(this.deps.clock); }
}
