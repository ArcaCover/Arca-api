import type { BillingStatus } from '@arca/contracts';
import type { BillingApplyOutcome } from './types.js';

/**
 * What a webhook delivery came to (DN-13 §6.5), all answered 200: `applied` (a subscription state, through apply_billing_state),
 * `recorded` (an event that moves no subscription, through close_billing_event), `duplicate`, `ignored` (a type the back does not
 * act on, never recorded), `unknown_org`, and the two refusals of apply_billing_state.
 */
export type WebhookOutcome = BillingApplyOutcome | 'recorded' | 'ignored' | 'unknown_org';
export type ReconcileReport = { checked: number; mismatched: number; applied: number; failed: number };
/** What the return from Checkout read of the session at Stripe. */
export type CheckoutToSync = { sessionId: string; subscriptionId: string | null; status: string | null; livemode: boolean };

/** A delivery the back refuses before reading it: a signature that does not verify, or an event of the other mode. Always a 400. */
export class WebhookRejected extends Error {
  constructor(readonly reason: 'invalid_signature' | 'livemode_mismatch', message: string) {
    super(message);
    this.name = 'WebhookRejected';
  }
}

// The events of DN-13 §6.5 the back acts on (BillingService). Everything else is acknowledged and forgotten.
export const SUBSCRIPTION_EVENTS = new Set(['checkout.session.completed', 'customer.subscription.created', 'customer.subscription.updated',
  'customer.subscription.deleted', 'invoice.paid', 'invoice.payment_failed']);
export const AUDITED_EVENTS: Readonly<Record<string, string>> = {
  'invoice.payment_action_required': 'billing.payment_action_required', 'charge.refunded': 'billing.refunded',
  'charge.dispute.created': 'billing.dispute',
};
// After a subscription event is applied, the audit row of the money it moved.
export const AFTER_APPLY: Readonly<Record<string, string>> = { 'invoice.paid': 'billing.invoice_paid', 'invoice.payment_failed': 'billing.payment_failed' };
export const HANDLED_EVENT_TYPES: ReadonlySet<string> = new Set([...SUBSCRIPTION_EVENTS, ...Object.keys(AUDITED_EVENTS), 'checkout.session.expired']);

/**
 * The billing status a provider status leads to (DN-13 §6.6). `incomplete` and `incomplete_expired` read "never paid" from the
 * organization's current status: before a first payment it stays pending_payment; after one, an incomplete subscription changes
 * nothing and an expired one cancels. A subscription other than the live one never reads as access unless it pays, so
 * apply_billing_state can tell a double charge from a stale one. An unknown status gives no access.
 */
export function billingStatusFor(status: string, context: { current: BillingStatus; otherLiveSubscription: boolean }): BillingStatus {
  switch (status) {
    case 'active': case 'trialing': return 'active';
    case 'past_due': return 'past_due';
    case 'incomplete':
      return context.current === 'pending_payment' || context.otherLiveSubscription ? 'pending_payment' : context.current;
    case 'incomplete_expired':
      return context.current === 'pending_payment' ? 'pending_payment' : 'canceled';
    default: return 'canceled';
  }
}

/** Runs one task at a time per key, in arrival order. Per process: production runs one (DN-13 §6.5). */
export class KeyedQueue {
  private readonly tails = new Map<string, Promise<unknown>>();
  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(task, task);
    const tail = result.then(() => undefined, () => undefined);
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return result;
  }
}
