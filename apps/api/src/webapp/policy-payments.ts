import type { AssessmentRepository, PolicyRecord } from '../assessment/repository.js';
import type { PolicyPayments } from '../assessment/service.js';
import { POLICY_PREMIUM, type BillingProvider, type ProviderEvent } from './billing.js';
import type { WebhookOutcome } from './billing-events.js';
import { organizationCustomer, orUnavailable } from './billing-service.js';
import { asUuid, timestampOf, type Clock } from './common.js';
import type { AnalysesRepository, BillingRepository, OrganizationsRepository } from './types.js';

export type PolicyPaymentsDeps = {
  provider: BillingProvider;
  store: Pick<BillingRepository, 'getBillingCustomer' | 'addBillingCustomer' | 'isBillingEventProcessed' | 'closeBillingEvent'>;
  orgs: Pick<OrganizationsRepository, 'getOrganization' | 'getOrgProfile'>;
  analyses: Pick<AnalysesRepository, 'getAnalysisByScan'>;
  policies: Pick<AssessmentRepository, 'policyById' | 'issuePaidPolicy'>;
  /** The front's origin: Checkout comes back to /checkout/confirmation, or to /checkout when the firm cancels. */
  appBaseUrl: string;
  clock: Clock;
};

/**
 * The payment of a policy's premium (Prompt 21), on the webapp's own payment provider: the organization's Stripe customer, a Checkout
 * Session, and the webhook endpoint the platform subscription already uses. A policy is bought by an organization (the pre-checkout
 * comes first), is issued only once its payment is confirmed, and then lets that organization into the platform while it is in force.
 */
export class PolicyPaymentsService implements PolicyPayments {
  private readonly appBaseUrl: string;

  constructor(private readonly deps: PolicyPaymentsDeps) {
    this.appBaseUrl = deps.appBaseUrl.replace(/\/+$/, '');
  }

  /** The organization that claimed the scan in the pre-checkout; null before it, or once that organization is deleted. */
  async buyerOf(scanId: string): Promise<{ orgId: string } | null> {
    const analysis = await this.deps.analyses.getAnalysisByScan(scanId);
    const org = analysis && await this.deps.orgs.getOrganization(analysis.org_id);
    return org && !org.deleted_at ? { orgId: org.id } : null;
  }

  async openCheckout(policy: PolicyRecord, payerEmail: string) {
    const org = await this.deps.orgs.getOrganization(policy.org_id);
    if (!org) throw new Error(`Policy ${policy.id} names an organization that does not exist`);
    const { customerId, prefilled } = await organizationCustomer(this.deps, org, { email: payerEmail });
    return orUnavailable(this.deps.provider.createPolicyCheckout({ orgId: org.id, customerId, policyId: policy.id,
      assessmentId: policy.assessment_id, scanId: policy.scan_id, limitAmount: policy.limit_amount, paymentOption: policy.payment_option,
      totalAmount: policy.total_amount, installmentCount: policy.installment_count, installmentAmount: policy.installment_amount,
      firstInstallmentAmount: policy.first_installment_amount, prefilled, after: policy.checkout_session_id,
      successUrl: `${this.appBaseUrl}/checkout/confirmation?session_id={CHECKOUT_SESSION_ID}`, cancelUrl: `${this.appBaseUrl}/checkout` }));
  }

  async sessionState(sessionId: string) {
    const state = await orUnavailable(this.deps.provider.checkoutState(sessionId));
    return state && { status: state.status, paid: state.paid === true, subscriptionId: state.subscriptionId };
  }

  expire(sessionId: string) { return orUnavailable(this.deps.provider.expireCheckout(sessionId)); }

  /**
   * Issues a policy whose payment was confirmed: its number now, from the store's sequence, and, for the monthly plan, a subscription
   * limited to its instalments. Idempotent: a policy already issued takes no second number, and its subscription is limited again
   * only if an earlier attempt stopped before (the provider leaves a limited one as it is).
   */
  async settle(policyId: string, paid: { sessionId: string; subscriptionId: string | null }): Promise<{ issued: boolean; policy: PolicyRecord }> {
    const result = await this.deps.policies.issuePaidPolicy(policyId, { issued_at: timestampOf(this.deps.clock),
      paid_session_id: paid.sessionId, subscription_id: paid.subscriptionId });
    const subscriptionId = result.policy.subscription_id ?? paid.subscriptionId;
    if (result.policy.status === 'issued' && result.policy.payment_option === 'monthly' && subscriptionId) {
      await orUnavailable(this.deps.provider.limitPolicySubscription(subscriptionId, result.policy.installment_count));
    }
    return result;
  }

  /**
   * A webhook event of a policy's payment (`purpose: policy_premium`). A paid checkout issues the policy; every other event of it (a
   * payment that failed, a session that expired, the monthly invoices) is recorded and changes nothing: the policy stays as it is,
   * pending when it was never paid. Each event id counts once.
   */
  async handleEvent(event: ProviderEvent): Promise<WebhookOutcome> {
    if (event.purpose !== POLICY_PREMIUM) return 'ignored';
    const store = this.deps.store;
    if (await store.isBillingEventProcessed(event.id)) return 'duplicate';
    const orgId = event.orgId ? asUuid(event.orgId) : null;
    const org = orgId ? await this.deps.orgs.getOrganization(orgId) : null;
    const paidCheckout = (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded')
      && event.paid === true && event.checkoutSessionId !== null;
    if (paidCheckout) {
      const policy = event.policyId ? await this.deps.policies.policyById(event.policyId) : null;
      if (!policy) {
        console.error(`[billing] policy event ${event.id}: names no policy of this back (${event.policyId ?? 'none'})`);
        await store.closeBillingEvent(event, org?.id ?? null, { error: 'unknown_policy', audit: null }, timestampOf(this.deps.clock));
        return 'recorded';
      }
      const { issued, policy: settled } = await this.settle(policy.id, { sessionId: event.checkoutSessionId!, subscriptionId: event.subscriptionId });
      await store.closeBillingEvent(event, policy.org_id, { error: null, audit: issued ? { action: 'policy.issued',
        data: { policyNumber: settled.policy_number, assessmentId: settled.assessment_id, paymentOption: settled.payment_option } } : null },
      timestampOf(this.deps.clock));
      return issued ? 'applied' : 'duplicate';
    }
    return store.closeBillingEvent(event, org?.id ?? null, { error: null, audit: null }, timestampOf(this.deps.clock)) as Promise<WebhookOutcome>;
  }
}
