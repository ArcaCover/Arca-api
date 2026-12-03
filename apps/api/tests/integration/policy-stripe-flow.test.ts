import { describe, expect, it } from 'vitest';
import { AssessmentView, PolicyCheckoutResponse, type AnswerValue } from '@arca/contracts';
import { fixtureResult } from '../../../../packages/contracts/tests/fixture.js';
import { issueSessionToken } from '../../src/auth/session-token.js';
import { InMemoryAssessmentRepository } from '../../src/assessment/repository.js';
import { assessmentRoutes } from '../../src/assessment/routes.js';
import { AssessmentService } from '../../src/assessment/service.js';
import { InMemoryRepository } from '../../src/repositories/in-memory.js';
import type { ScanRecord } from '../../src/repositories/types.js';
import { MockAppAuth } from '../../src/webapp/auth.js';
import { InMemoryWebappRepository } from '../../src/webapp/in-memory.js';
import { DEFAULT_PLANS } from '../../src/webapp/plans.js';
import { webappRoutes } from '../../src/webapp/routes.js';
import { composeWebapp } from '../../src/webapp/services.js';
import { StripeBillingProvider } from '../../src/webapp/stripe.js';
import { WEBHOOK_SECRET, fakeStripe } from '../fixtures/stripe.js';

// Buying a policy through Stripe (Prompt 21), end to end inside the process: StripeBillingProvider over a fake Stripe, the
// assessment route that opens the payment, and the webapp's own webhook endpoint that issues the policy. No network.
const SECRET = 'policy-stripe-flow-secret-'.repeat(2);
const APP = 'https://arcacover.com';
const T0 = Date.UTC(2026, 11, 3, 15);
const EMAIL = 'contact@smithlaw.com';
const one = (optionId: string): AnswerValue => ({ kind: 'option', optionId });
const many = (...optionIds: string[]): AnswerValue => ({ kind: 'options', optionIds });
const quoteAnswers: Record<string, AnswerValue> = {
  G1: many('G1-legal-research', 'G1-case-software'), G2: many('G2-research'), C1: many('C1-none'), C2: one('C2-yes'),
  F1: one('F1-6-15'), B1: { kind: 'number', value: 5 }, C3: one('C3-never'), 'P3-1': one('P31-always'), 'P3-2': one('P32-always'),
  'DG-1': one('DG1-anon'), 'P3-3': one('P33-owner'),
};

function scene() {
  let clock = T0;
  const now = () => clock;
  const stripe = fakeStripe({ now });
  const scans = new InMemoryRepository();
  const assessments = new InMemoryAssessmentRepository();
  const repository = new InMemoryWebappRepository(DEFAULT_PLANS);
  const billing = new StripeBillingProvider({ secretKey: 'rk_test_fixture', webhookSecret: WEBHOOK_SECRET, mode: 'test', appBaseUrl: APP },
    { fetch: stripe.fetch, now, maxNetworkRetries: 0 });
  const webapp = composeWebapp({ repository, scans, assessments, billing, sessionSecret: SECRET, appBaseUrl: APP, isDurableScan: () => true, now });
  const service = new AssessmentService({ repository: assessments, now, engine: 'underwriting', payments: webapp.policies,
    underwriting: { binding: true } });
  const auth = new MockAppAuth(SECRET, now);
  const routes = assessmentRoutes({ scans, repository: assessments, service, sessionSecret: SECRET });
  const webhookApp = webappRoutes({ services: webapp, auth, now });
  let count = 0;

  /** A firm that completed its assessment with a quote and went through the pre-checkout. */
  async function quotedFirm() {
    const scanId = `sc_flow${++count}`;
    const scan: ScanRecord = { id: scanId, scan_id: scanId, email: EMAIL, canonical_domain: 'smithlaw.com',
      domain_resolution: { status: 'RESOLVED', canonicalDomain: 'smithlaw.com', source: 'request', reason: null }, status: 'COMPLETED',
      result: fixtureResult({ scanId }), created_at: new Date(clock).toISOString(), completed_at: new Date(clock).toISOString(), duration_ms: 1, cached: false };
    await scans.create(scan);
    const record = await service.start(scan);
    for (let i = 0; i < 30; i++) {
      const view = AssessmentView.parse(service.view(await service.get(record.id)));
      const pending = view.questions.find(q => !view.answers[q.id]);
      if (!pending) break;
      await service.save(record.id, pending.id, quoteAnswers[pending.id]!);
    }
    await service.complete(record.id);
    const token = await issueSessionToken(scanId, EMAIL, SECRET);
    const { claimId } = await webapp.organizations.issueClaim(token);
    const org = await webapp.organizations.createOrganization((await auth.issue(EMAIL)).user, { name: 'Smith Law', claimId });
    const buy = async (body: { limitAmount: number; paymentOption: 'annual' | 'monthly' }) => {
      const response = await routes.request(`/assessment/${record.id}/policy`, { method: 'POST', body: JSON.stringify(body),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
      expect([200, 201], JSON.stringify(await response.clone().json())).toContain(response.status);
      const opened = PolicyCheckoutResponse.parse(await response.json());
      return { ...opened, sessionId: [...stripe.sessions.values()].find(session => session.url === opened.checkoutUrl)?.id ?? null };
    };
    return { assessmentId: record.id, org, buy };
  }
  /** Stripe delivers an event to the webapp's webhook endpoint, signed. */
  async function deliver(event: unknown) {
    const signed = stripe.signed(event);
    const response = await webhookApp.request('/billing/webhook', { method: 'POST', body: signed.body,
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signed.signature } });
    return response.status;
  }
  const sessionForm = (sessionId: string) => {
    const session = stripe.sessions.get(sessionId)!;
    return stripe.calls.find(call => call.method === 'POST' && call.path === '/v1/checkout/sessions'
      && (call.form.metadata as Record<string, string> | undefined)?.policy_id === session.metadata?.policy_id)!.form;
  };
  return { stripe, assessments, repository, webapp, quotedFirm, deliver, sessionForm, advance: (ms: number) => { clock += ms; } };
}

describe('a policy bought through Stripe', () => {
  it('annual: a one-time payment of the total, with the purpose and the policy in the metadata', async () => {
    const s = scene();
    const firm = await s.quotedFirm();
    const opened = await firm.buy({ limitAmount: 1_000_000, paymentOption: 'annual' });
    expect(opened).toMatchObject({ status: 'pending_payment', checkoutUrl: expect.stringMatching(/^https:\/\/checkout\.stripe\.com\//),
      policy: { policyNumber: null, status: 'pending_payment' } });
    const form = s.sessionForm(opened.sessionId!);
    expect(form.mode).toBe('payment');
    expect(form.line_items).toEqual({ 0: { quantity: '1', price_data: { currency: 'usd', unit_amount: String(opened.policy.totalAmount * 100),
      product_data: { name: 'Arca professional liability policy, $1M limit', metadata: { purpose: 'policy_premium' } } } } });
    const metadata = { purpose: 'policy_premium', org_id: firm.org.id, policy_id: opened.policyId, assessmentId: firm.assessmentId,
      scanId: expect.stringMatching(/^sc_flow/), limitAmount: '1000000', paymentOption: 'annual' };
    expect(form.metadata).toEqual(metadata);
    expect((form.payment_intent_data as { metadata: unknown }).metadata).toEqual(metadata);
    expect(form.success_url).toBe('https://arcacover.com/checkout/confirmation?session_id={CHECKOUT_SESSION_ID}');
    expect(form.cancel_url).toBe('https://arcacover.com/checkout');
    // The same request again: the same session, none new.
    const sessions = s.stripe.sessions.size;
    expect((await firm.buy({ limitAmount: 1_000_000, paymentOption: 'annual' })).checkoutUrl).toBe(opened.checkoutUrl);
    expect(s.stripe.sessions.size).toBe(sessions);
  });
  it('the webhook issues it, and a retried or repeated event neither issues twice nor takes a second number', async () => {
    const s = scene();
    const firm = await s.quotedFirm();
    const opened = await firm.buy({ limitAmount: 1_000_000, paymentOption: 'annual' });
    s.stripe.completeCheckout(opened.sessionId!);
    const event = s.stripe.event('checkout.session.completed', s.stripe.sessions.get(opened.sessionId!));
    expect(await s.deliver(event)).toBe(200);
    const issued = (await s.assessments.policy(firm.assessmentId))!;
    expect(issued).toMatchObject({ status: 'issued', policy_number: 'ARCA-FL-2026-000001', effective_from: '2026-12-03', effective_to: '2027-12-03' });
    expect(await s.deliver(event)).toBe(200); // Stripe retries the same event
    expect(await s.deliver(s.stripe.event('checkout.session.completed', s.stripe.sessions.get(opened.sessionId!)))).toBe(200); // a second one
    expect(await s.assessments.policy(firm.assessmentId)).toEqual(issued);
    const next = await s.quotedFirm();
    const second = await next.buy({ limitAmount: 1_000_000, paymentOption: 'annual' });
    s.stripe.completeCheckout(second.sessionId!);
    await s.deliver(s.stripe.event('checkout.session.completed', s.stripe.sessions.get(second.sessionId!)));
    expect((await s.assessments.policy(next.assessmentId))?.policy_number).toBe('ARCA-FL-2026-000002');
    // The organization is in the platform through its policy; its platform subscription was never touched.
    const org = (await s.repository.getOrganization(firm.org.id))!;
    expect(org.billing_status).toBe('pending_payment');
    expect(await s.webapp.access.paidAccess(org)).toBe(true);
    expect(await s.repository.getSubscription(firm.org.id)).toBeNull();
  });
  it('monthly: a subscription of the regular instalment, the remainder on the first invoice, ended after twelve months', async () => {
    const s = scene();
    const firm = await s.quotedFirm();
    const opened = await firm.buy({ limitAmount: 2_000_000, paymentOption: 'monthly' });
    const { installmentAmount, firstInstallmentAmount } = opened.policy;
    const form = s.sessionForm(opened.sessionId!);
    expect(form.mode).toBe('subscription');
    const items = form.line_items as Record<string, { price_data: { unit_amount: string; recurring?: { interval: string } } }>;
    expect(items[0]!.price_data).toMatchObject({ unit_amount: String(installmentAmount * 100), recurring: { interval: 'month' } });
    if (firstInstallmentAmount > installmentAmount) {
      expect(items[1]!.price_data).toMatchObject({ unit_amount: String((firstInstallmentAmount - installmentAmount) * 100) });
      expect(items[1]!.price_data.recurring).toBeUndefined();
    } else expect(items[1]).toBeUndefined();
    expect((form.subscription_data as { metadata: Record<string, string> }).metadata).toMatchObject({ purpose: 'policy_premium', policy_id: opened.policyId });

    const subscription = s.stripe.completeCheckout(opened.sessionId!);
    // The subscription's own events come too, and in any order: they never become the organization's platform subscription.
    expect(await s.deliver(s.stripe.event('customer.subscription.created', subscription))).toBe(200);
    expect(await s.repository.getSubscription(firm.org.id)).toBeNull();
    expect(await s.deliver(s.stripe.event('checkout.session.completed', s.stripe.sessions.get(opened.sessionId!)))).toBe(200);
    expect(await s.assessments.policy(firm.assessmentId)).toMatchObject({ status: 'issued', subscription_id: subscription.id,
      policy_number: 'ARCA-FL-2026-000001' });
    const schedule = s.stripe.calls.filter(call => call.path.startsWith('/v1/subscription_schedules/') && call.method === 'POST').at(-1)!;
    expect(schedule.form).toMatchObject({ end_behavior: 'cancel', phases: { 0: { duration: { interval: 'month', interval_count: '12' } } } });
    expect(await s.deliver(s.stripe.event('invoice.paid', s.stripe.invoice(subscription)))).toBe(200);
    expect((await s.repository.getOrganization(firm.org.id))!.billing_status).toBe('pending_payment');
    // A retried completion leaves the schedule as it is: no second one.
    await s.deliver(s.stripe.event('checkout.session.completed', s.stripe.sessions.get(opened.sessionId!)));
    expect(s.stripe.calls.filter(call => call.path === '/v1/subscription_schedules' && call.method === 'POST')).toHaveLength(1);
  });
  it('a payment that fails or a checkout that expires leaves the policy pending, with no number, and it can be paid later', async () => {
    const s = scene();
    const firm = await s.quotedFirm();
    const opened = await firm.buy({ limitAmount: 1_000_000, paymentOption: 'annual' });
    const session = s.stripe.sessions.get(opened.sessionId!)!;
    expect(await s.deliver(s.stripe.event('checkout.session.async_payment_failed', { ...session, payment_status: 'unpaid' }))).toBe(200);
    // Completed but not paid (an asynchronous method still pending): not issued either.
    expect(await s.deliver(s.stripe.event('checkout.session.completed', { ...session, status: 'complete', payment_status: 'unpaid' }))).toBe(200);
    session.status = 'expired';
    expect(await s.deliver(s.stripe.event('checkout.session.expired', session))).toBe(200);
    expect(await s.assessments.policy(firm.assessmentId)).toMatchObject({ status: 'pending_payment', policy_number: null });
    // Back on the quote: a new session on the same record, and the payment issues it.
    const retry = await firm.buy({ limitAmount: 1_000_000, paymentOption: 'annual' });
    expect(retry.policyId).toBe(opened.policyId);
    expect(retry.sessionId).not.toBe(opened.sessionId);
    s.stripe.completeCheckout(retry.sessionId!);
    await s.deliver(s.stripe.event('checkout.session.completed', s.stripe.sessions.get(retry.sessionId!)));
    expect((await s.assessments.policy(firm.assessmentId))?.policy_number).toBe('ARCA-FL-2026-000001');
  });
  it('a platform subscription still pays the platform: its events are not taken for a policy', async () => {
    const s = scene();
    const firm = await s.quotedFirm();
    const price = s.stripe.addPrice({ lookupKey: 'arca_monthly', amount: 49_900, interval: 'month', planCode: 'monthly' });
    const subscription = s.stripe.addSubscription({ customer: 'cus_unknown', price, orgId: firm.org.id });
    expect(await s.deliver(s.stripe.event('customer.subscription.created', subscription))).toBe(200);
    expect(await s.assessments.policy(firm.assessmentId)).toBeNull();
  });
});
