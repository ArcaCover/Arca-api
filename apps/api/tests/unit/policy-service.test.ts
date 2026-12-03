import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AssessmentView, Policy, PolicyCheckoutResponse, PolicyConflictResponse, PolicyView, isUnderwritingResult, type AnswerValue } from '@arca/contracts';
import { underwriting } from '@arca/questions';
import { fixtureResult } from '../../../../packages/contracts/tests/fixture.js';
import { issueSessionToken } from '../../src/auth/session-token.js';
import { assessmentRoutes } from '../../src/assessment/routes.js';
import { InMemoryAssessmentRepository } from '../../src/assessment/repository.js';
import { AssessmentService, PolicyExists, toPolicy } from '../../src/assessment/service.js';
import { InMemoryRepository } from '../../src/repositories/in-memory.js';
import type { ScanRecord } from '../../src/repositories/types.js';
import { MockAppAuth } from '../../src/webapp/auth.js';
import { MockBillingProvider } from '../../src/webapp/billing.js';
import { InMemoryWebappRepository } from '../../src/webapp/in-memory.js';
import { DEFAULT_PLANS } from '../../src/webapp/plans.js';
import { webappRoutes } from '../../src/webapp/routes.js';
import { composeWebapp } from '../../src/webapp/services.js';

// Buying a policy (Prompt 21) on the simulated payment provider: POST /policy opens a payment and never issues; the policy is
// issued, with its number, only when the payment is confirmed. Stripe itself, its sessions and its webhook are covered in
// tests/integration/policy-stripe-flow.test.ts, and the database's guards and sequence in tests/integration/policies-database.test.ts.
const NOW = Date.parse('2026-12-02T15:00:00.000Z');
const SECRET = 'a'.repeat(48);
const APP = 'https://arcacover.com';
const EMAIL = 'contact@smithlaw.com';
const one = (optionId: string): AnswerValue => ({ kind: 'option', optionId });
const many = (...optionIds: string[]): AnswerValue => ({ kind: 'options', optionIds });
const quoteAnswers: Record<string, AnswerValue> = {
  G1: many('G1-legal-research', 'G1-case-software'), G2: many('G2-research'), C1: many('C1-none'), C2: one('C2-yes'),
  F1: one('F1-6-15'), B1: { kind: 'number', value: 5 }, C3: one('C3-never'), 'P3-1': one('P31-always'), 'P3-2': one('P32-always'),
  'DG-1': one('DG1-anon'), 'P3-3': one('P33-owner'),
};

function setup(options: { config?: underwriting.UnderwritingConfig; binding?: boolean } = {}) {
  let now = NOW;
  const clock = () => now;
  const scans = new InMemoryRepository();
  const assessments = new InMemoryAssessmentRepository();
  const billing = new MockBillingProvider(APP, clock);
  const webapp = composeWebapp({ repository: new InMemoryWebappRepository(DEFAULT_PLANS), scans, assessments, billing, sessionSecret: SECRET,
    appBaseUrl: APP, isDurableScan: () => true, now: clock });
  const service = new AssessmentService({ repository: assessments, now: clock, engine: 'underwriting', payments: webapp.policies,
    underwriting: { config: options.config, binding: options.binding ?? true } });
  const auth = new MockAppAuth(SECRET, clock);

  async function completed(scanId = 'sc_policy', answers = quoteAnswers) {
    const scan: ScanRecord = { id: scanId, scan_id: scanId, email: EMAIL, canonical_domain: 'smithlaw.com',
      domain_resolution: { status: 'RESOLVED', canonicalDomain: 'smithlaw.com', source: 'request', reason: null }, status: 'COMPLETED',
      result: fixtureResult({ scanId }), created_at: new Date(now - 60_000).toISOString(), completed_at: new Date(now - 30_000).toISOString(),
      duration_ms: 1000, cached: false };
    await scans.create(scan);
    const record = await service.start(scan);
    for (let i = 0; i < 30; i++) {
      const view = AssessmentView.parse(service.view(await service.get(record.id)));
      const pending = view.questions.find(q => !view.answers[q.id]);
      if (!pending) break;
      await service.save(record.id, pending.id, answers[pending.id]!);
    }
    const result = await service.complete(record.id);
    return { id: record.id, scanId, result, token: await issueSessionToken(scanId, EMAIL, SECRET) };
  }
  /** The pre-checkout: the firm's account, its organization and the claim of the scan. */
  async function preCheckout(scanToken: string) {
    const { claimId } = await webapp.organizations.issueClaim(scanToken);
    const { user } = await auth.issue(EMAIL);
    return webapp.organizations.createOrganization(user, { name: 'Smith Law', claimId });
  }
  /** What the firm does on the payment page: the simulated checkout is paid and the policy issued, as the webhook would. */
  async function pay(sessionId: string) {
    const paid = billing.payPolicy(sessionId);
    if (!paid) throw new Error(`Session ${sessionId} cannot be paid`);
    return webapp.policies.settle(paid.policyId, { sessionId: paid.sessionId, subscriptionId: paid.subscriptionId });
  }
  const sessionOf = (url: string | null) => new URL(url!).searchParams.get('session')!;
  return { service, webapp, billing, assessments, completed, preCheckout, pay, sessionOf, advance: (ms: number) => { now += ms; } };
}
const quoteOf = (result: Awaited<ReturnType<ReturnType<typeof setup>['completed']>>['result']) => {
  if (!isUnderwritingResult(result) || result.outcome.type !== 'quote') throw new Error('expected a quote');
  return result.outcome.quote;
};

describe('opening the payment of a policy', () => {
  it('needs the pre-checkout first: no organization, no payment', async () => {
    const s = setup();
    const { id } = await s.completed();
    await expect(s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL))
      .rejects.toMatchObject({ code: 'pre_checkout_required', status: 409 });
    expect(await s.assessments.policy(id)).toBeNull();
  });
  it('opens a pending policy with no number and the server’s amounts, and sends the firm to a checkout', async () => {
    const s = setup();
    const { id, result, token } = await s.completed();
    const org = await s.preCheckout(token);
    const annual = quoteOf(result).limits.find(l => l.limit === 1_000_000)!.paymentOptions!.find(o => o.id === 'annual')!;
    const opened = await s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL);
    expect(opened.created).toBe(true);
    expect(opened.checkoutUrl).toMatch(/^https:\/\/arcacover\.com\/checkout\/mock-payment\?session=cs_mock_/);
    expect(Policy.parse(opened.policy)).toMatchObject({ policyNumber: null, status: 'pending_payment', effectiveFrom: null, effectiveTo: null,
      issuedAt: null, limitAmount: 1_000_000, paymentOption: 'annual', totalAmount: annual.totalAmount, installmentCount: 1 });
    expect((await s.assessments.policy(id))?.org_id).toBe(org.id);
  });
  it('hands out the same open session again, and opens a new one on the same record once it expired', async () => {
    const s = setup();
    const { id, token } = await s.completed();
    await s.preCheckout(token);
    const first = await s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'monthly' }, EMAIL);
    const again = await s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'monthly' }, EMAIL);
    expect(again).toEqual({ ...first, created: false });
    await s.billing.expireCheckout(s.sessionOf(first.checkoutUrl));
    const renewed = await s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'monthly' }, EMAIL);
    expect(renewed.checkoutUrl).not.toBe(first.checkoutUrl);
    expect(renewed.policy.policyId).toBe(first.policy.policyId);
  });
  it('lets the firm change the limit or plan before paying: the same record, new terms, the old session closed', async () => {
    const s = setup();
    const { id, token } = await s.completed();
    await s.preCheckout(token);
    const first = await s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL);
    const changed = await s.service.checkoutPolicy(id, { limitAmount: 2_000_000, paymentOption: 'monthly' }, EMAIL);
    expect(changed.policy).toMatchObject({ policyId: first.policy.policyId, limitAmount: 2_000_000, paymentOption: 'monthly', installmentCount: 12 });
    expect((await s.billing.checkoutState(s.sessionOf(first.checkoutUrl)))?.status).toBe('expired');
    expect((await s.billing.checkoutState(s.sessionOf(changed.checkoutUrl)))?.status).toBe('open');
  });
  it('refuses a limit the quote does not offer, a quote with no payment terms, and an assessment that is no quote', async () => {
    const s = setup();
    const { id, token } = await s.completed();
    await s.preCheckout(token);
    await expect(s.service.checkoutPolicy(id, { limitAmount: 750_000, paymentOption: 'annual' }, EMAIL))
      .rejects.toMatchObject({ code: 'invalid_request', status: 400 });
    const old = setup({ config: underwriting.UNDERWRITING_CONFIG_1_2_0 });
    const legacy = await old.completed();
    await old.preCheckout(legacy.token);
    await expect(old.service.checkoutPolicy(legacy.id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL))
      .rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('no payment options') });
    const referred = setup();
    const schedule = await referred.completed('sc_referred', { ...quoteAnswers, 'P3-2': one('P32-trust') });
    await expect(referred.service.checkoutPolicy(schedule.id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL))
      .rejects.toMatchObject({ code: 'conflict' });
  });
  it('prices from the frozen config, not from the config the server runs today', async () => {
    const s = setup();
    const { id, result, token } = await s.completed();
    await s.preCheckout(token);
    const quoted = quoteOf(result).limits.find(l => l.limit === 1_000_000)!.paymentOptions!.find(o => o.id === 'annual')!;
    const later = new AssessmentService({ repository: s.assessments, now: () => NOW, engine: 'underwriting', payments: s.webapp.policies,
      underwriting: { binding: true, config: underwriting.UnderwritingConfig.parse({ ...underwriting.UNDERWRITING_CONFIG_1_3_0, config_version: '9.9.9',
        payment: { ...underwriting.UNDERWRITING_CONFIG_1_3_0.payment!, annual_discount_pct: 0.5 } }) } });
    const { policy } = await later.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL);
    expect(policy.totalAmount).toBe(quoted.totalAmount);
  });
  it('refuses once the 24-hour session is over (a known limitation until re-entry exists)', async () => {
    const s = setup();
    const { id, token } = await s.completed();
    await s.preCheckout(token);
    s.advance(86_400_000);
    await expect(s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL)).rejects.toMatchObject({ code: 'expired', status: 410 });
  });
});

describe('the payment issues the policy', () => {
  it('numbers the policy only once it is paid, with its period from the New York day of issue', async () => {
    const s = setup();
    const { id, token } = await s.completed();
    await s.preCheckout(token);
    const { checkoutUrl } = await s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL);
    expect((await s.service.policy(id)).policyNumber).toBeNull();
    s.advance(9 * 3_600_000); // 2026-12-03T00:00Z is still 2 December in New York
    const { issued } = await s.pay(s.sessionOf(checkoutUrl));
    expect(issued).toBe(true);
    expect(await s.service.policy(id)).toMatchObject({ status: 'issued', policyNumber: 'ARCA-FL-2026-000001', effectiveFrom: '2026-12-02',
      effectiveTo: '2027-12-02', issuedAt: '2026-12-03T00:00:00.000Z' });
  });
  it('issues once and takes one number however often the payment is confirmed', async () => {
    const s = setup();
    const { id, token } = await s.completed();
    await s.preCheckout(token);
    const { checkoutUrl, policy } = await s.service.checkoutPolicy(id, { limitAmount: 500_000, paymentOption: 'annual' }, EMAIL);
    const sessionId = s.sessionOf(checkoutUrl);
    await s.pay(sessionId);
    const repeat = await s.webapp.policies.settle(policy.policyId, { sessionId, subscriptionId: null });
    expect(repeat.issued).toBe(false);
    expect(repeat.policy.policy_number).toBe('ARCA-FL-2026-000001');
    // The next policy of this store takes the next number: the repeat took none.
    const other = await s.completed('sc_other');
    await s.preCheckout(other.token);
    const next = await s.service.checkoutPolicy(other.id, { limitAmount: 500_000, paymentOption: 'annual' }, EMAIL);
    await s.pay(s.sessionOf(next.checkoutUrl));
    expect((await s.service.policy(other.id)).policyNumber).toBe('ARCA-FL-2026-000002');
  });
  it('burns no number on an abandoned checkout, and keeps the abandoned record pending', async () => {
    const s = setup();
    const abandoned = await s.completed('sc_abandoned');
    await s.preCheckout(abandoned.token);
    const left = await s.service.checkoutPolicy(abandoned.id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL);
    await s.billing.expireCheckout(s.sessionOf(left.checkoutUrl));
    const paid = await s.completed('sc_paid');
    await s.preCheckout(paid.token);
    const bought = await s.service.checkoutPolicy(paid.id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL);
    await s.pay(s.sessionOf(bought.checkoutUrl));
    expect((await s.service.policy(paid.id)).policyNumber).toBe('ARCA-FL-2026-000001');
    expect(await s.service.policy(abandoned.id)).toMatchObject({ status: 'pending_payment', policyNumber: null });
  });
  it('limits a monthly plan’s subscription to its instalments', async () => {
    const s = setup();
    const { id, token } = await s.completed();
    await s.preCheckout(token);
    const { checkoutUrl } = await s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'monthly' }, EMAIL);
    const { policy } = await s.pay(s.sessionOf(checkoutUrl));
    expect(policy.subscription_id).toMatch(/^sub_mock_/);
    expect(s.billing.limitedPolicySubscriptions.get(policy.subscription_id!)).toBe(12);
  });
  it('reads a pending policy whose checkout was paid as issued, before the webhook arrives', async () => {
    const s = setup();
    const { id, token } = await s.completed();
    await s.preCheckout(token);
    const { checkoutUrl } = await s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL);
    s.billing.payPolicy(s.sessionOf(checkoutUrl)); // paid at the provider; nothing told the back
    expect(await s.service.policy(id)).toMatchObject({ status: 'issued', policyNumber: 'ARCA-FL-2026-000001' });
  });
  it('after the payment: the same terms answer the issued policy with no session; other terms are refused with it', async () => {
    const s = setup();
    const { id, token } = await s.completed();
    await s.preCheckout(token);
    const { checkoutUrl } = await s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL);
    await s.pay(s.sessionOf(checkoutUrl));
    const same = await s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL);
    expect(same).toMatchObject({ created: false, checkoutUrl: null, policy: { status: 'issued' } });
    await expect(s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'monthly' }, EMAIL)).rejects.toBeInstanceOf(PolicyExists);
  });
  it('lets the organization into the platform while the policy is in force, and not after', async () => {
    const s = setup();
    const { id, token } = await s.completed();
    const org = await s.preCheckout(token);
    expect(org.paidAccess).toBe(false);
    const { checkoutUrl } = await s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL);
    await s.pay(s.sessionOf(checkoutUrl));
    const stored = (await s.webapp.deps.repository.getOrganization(org.id))!;
    expect(stored.billing_status).toBe('pending_payment'); // no platform subscription: the policy is what lets it in
    expect(await s.webapp.access.paidAccess(stored)).toBe(true);
    s.advance(366 * 86_400_000);
    expect(await s.webapp.access.paidAccess(stored)).toBe(false);
  });
});

describe('policies that cannot be read', () => {
  it('let no organization in through a policy, and break nothing else', async () => {
    const s = setup();
    const { token } = await s.completed();
    const org = await s.preCheckout(token);
    s.assessments.policyInForce = async () => { throw new Error('function public.policy_in_force does not exist'); };
    const log = (await import('vitest')).vi.spyOn(console, 'error').mockImplementation(() => {});
    const stored = (await s.webapp.deps.repository.getOrganization(org.id))!;
    expect(await s.webapp.access.paidAccess(stored)).toBe(false);
    expect(log).toHaveBeenCalledWith('[access] policies unavailable, read as no policy in force', org.id, 'function public.policy_in_force does not exist');
    log.mockRestore();
  });
});

describe('BINDING_ENABLED', () => {
  it('off: quotes without payment plans and opens no payment', async () => {
    const s = setup({ binding: false });
    const { id, result, token } = await s.completed();
    await s.preCheckout(token);
    expect(quoteOf(result).limits.every(l => l.paymentOptions === undefined)).toBe(true);
    await expect(s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL))
      .rejects.toMatchObject({ code: 'conflict', status: 409, message: expect.stringContaining('cannot be issued') });
  });
});

describe('POST and GET /assessment/:id/policy', () => {
  async function app() {
    const s = setup();
    const { id, token } = await s.completed();
    const scans = { get: async () => ({ scan_id: 'sc_policy', email: EMAIL }) } as never;
    const routes = assessmentRoutes({ scans, repository: s.assessments, service: s.service, sessionSecret: SECRET });
    const call = (method: 'GET' | 'POST', body?: unknown, auth = `Bearer ${token}`) => routes.request(`/assessment/${id}/policy`,
      { method, headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { s, call, token };
  }
  it('answers 409 before the pre-checkout, 201 with the checkout, 200 again, then the issued policy, and 409 for other terms', async () => {
    const { s, call, token } = await app();
    expect(await (await call('POST', { limitAmount: 1_000_000, paymentOption: 'annual' })).json()).toMatchObject({ error: 'pre_checkout_required' });
    expect((await call('GET')).status).toBe(404);
    await s.preCheckout(token);
    const created = await call('POST', { limitAmount: 1_000_000, paymentOption: 'annual' });
    expect(created.status).toBe(201);
    const opened = PolicyCheckoutResponse.parse(await created.json());
    expect(opened).toMatchObject({ status: 'pending_payment', policy: { policyNumber: null } });
    const again = await call('POST', { limitAmount: 1_000_000, paymentOption: 'annual' });
    expect([again.status, (await again.json()).checkoutUrl]).toEqual([200, opened.checkoutUrl]);
    await s.pay(s.sessionOf(opened.checkoutUrl));
    const after = PolicyCheckoutResponse.parse(await (await call('POST', { limitAmount: 1_000_000, paymentOption: 'annual' })).json());
    expect(after).toMatchObject({ status: 'issued', checkoutUrl: null, policy: { policyNumber: 'ARCA-FL-2026-000001' } });
    const other = await call('POST', { limitAmount: 1_000_000, paymentOption: 'monthly' });
    expect(other.status).toBe(409);
    expect(PolicyConflictResponse.parse(await other.json()).policy.status).toBe('issued');
    expect(Policy.parse(await (await call('GET')).json()).status).toBe('issued');
  });
  it('answers 400 to a bad request and never takes an amount from it, and 401 without the scan’s token', async () => {
    const { call } = await app();
    expect((await call('POST', { limitAmount: 1_000_000, paymentOption: 'weekly' })).status).toBe(400);
    expect((await call('POST', { limitAmount: 1_000_000, paymentOption: 'annual', totalAmount: 1 })).status).toBe(400);
    expect((await call('POST', { limitAmount: 1_000_000, paymentOption: 'annual' }, 'Bearer nope')).status).toBe(401);
  });
});

describe('GET /orgs/:id/policies', () => {
  async function app() {
    const s = setup();
    const auth = new MockAppAuth(SECRET);
    const routes = webappRoutes({ services: s.webapp, auth });
    const login = async (email = EMAIL) => (await auth.issue(email)).token;
    const list = async (orgId: string, token: string) => {
      const reply = await routes.request(`/orgs/${orgId}/policies`, { headers: { Authorization: `Bearer ${token}` } });
      return { status: reply.status, body: await reply.json() };
    };
    /** Buys the assessment's policy and pays it. */
    const buy = async (id: string, limitAmount = 1_000_000, paymentOption: 'annual' | 'monthly' = 'annual') => {
      const { checkoutUrl } = await s.service.checkoutPolicy(id, { limitAmount, paymentOption }, EMAIL);
      await s.pay(s.sessionOf(checkoutUrl));
    };
    return { s, list, login, buy };
  }

  it('answers an empty list, not an error, to an organization with no policy, and to one whose checkout was abandoned', async () => {
    const { s, list, login } = await app();
    const { id, token } = await s.completed();
    const org = await s.preCheckout(token);
    expect(await list(org.id, await login())).toEqual({ status: 200, body: [] });
    await s.service.checkoutPolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL); // pending, never paid
    expect(await list(org.id, await login())).toEqual({ status: 200, body: [] });
  });

  it('lists only issued policies, newest first, each with its terms and the insured firm', async () => {
    const { s, list, login, buy } = await app();
    const first = await s.completed('sc_first');
    const org = await s.preCheckout(first.token);
    await buy(first.id, 1_000_000, 'annual');
    // A second assessment claimed into the same organization, bought a day later on the monthly plan.
    s.advance(86_400_000);
    const second = await s.completed('sc_second');
    const { claimId } = await s.webapp.organizations.issueClaim(second.token);
    await s.webapp.organizations.attachAnalysis((await new MockAppAuth(SECRET).issue(EMAIL)).user, org.id, claimId);
    await buy(second.id, 2_000_000, 'monthly');
    // A third, left pending: not a policy of the firm.
    const third = await s.completed('sc_third');
    await s.webapp.organizations.attachAnalysis((await new MockAppAuth(SECRET).issue(EMAIL)).user, org.id,
      (await s.webapp.organizations.issueClaim(third.token)).claimId);
    await s.service.checkoutPolicy(third.id, { limitAmount: 1_000_000, paymentOption: 'annual' }, EMAIL);

    const { status, body } = await list(org.id, await login());
    expect(status).toBe(200);
    const policies = z.array(PolicyView).parse(body);
    expect(policies.map(policy => [policy.assessmentId, policy.policyNumber, policy.paymentOption, policy.limitAmount])).toEqual([
      [second.id, 'ARCA-FL-2026-000002', 'monthly', 2_000_000],
      [first.id, 'ARCA-FL-2026-000001', 'annual', 1_000_000],
    ]);
    expect(policies.every(policy => policy.status === 'issued')).toBe(true);
    expect(policies[0]).toMatchObject({ insured: { name: 'Smith Law', domain: 'smithlaw.com' }, installmentCount: 12,
      effectiveFrom: '2026-12-03', effectiveTo: '2027-12-03' });
    // The same terms the assessment's own endpoint answers: one shape of a policy.
    const { insured: _insured, ...terms } = policies[1]!;
    expect(terms).toEqual(toPolicy((await s.assessments.policy(first.id))!));
  });

  it('never shows one organization another’s policies', async () => {
    const { s, list, login, buy } = await app();
    const a = await s.completed('sc_a');
    const orgA = await s.preCheckout(a.token);
    await buy(a.id);
    const b = await s.completed('sc_b');
    const orgB = await s.preCheckout(b.token);
    expect((await list(orgA.id, await login())).body).toHaveLength(1);
    expect(await list(orgB.id, await login())).toEqual({ status: 200, body: [] });
    // Someone outside the organization learns nothing, not even that it exists.
    expect((await list(orgA.id, await login('stranger@elsewhere.example'))).status).toBe(404);
    // Without the organization's session (here, the scan's token) there is no answer at all.
    expect((await list(orgA.id, a.token)).status).toBe(401);
  });

  it('still lists a policy once it is no longer in force', async () => {
    const { s, list, login, buy } = await app();
    const { id, token } = await s.completed();
    const org = await s.preCheckout(token);
    await buy(id);
    s.advance(400 * 86_400_000);
    const { status, body } = await list(org.id, await login());
    expect([status, body.length]).toEqual([200, 1]);
  });
});
