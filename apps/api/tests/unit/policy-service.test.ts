import { describe, expect, it } from 'vitest';
import { AssessmentView, Policy, PolicyConflictResponse, isUnderwritingResult, type AnswerValue } from '@arca/contracts';
import { underwriting } from '@arca/questions';
import { fixtureResult } from '../../../../packages/contracts/tests/fixture.js';
import { issueSessionToken } from '../../src/auth/session-token.js';
import { assessmentRoutes } from '../../src/assessment/routes.js';
import { InMemoryAssessmentRepository } from '../../src/assessment/repository.js';
import { AssessmentService, PolicyExists } from '../../src/assessment/service.js';
import type { ScanRecord, ScanRepository } from '../../src/repositories/types.js';

// Policy issue (config 1.3.0): validation, amounts recomputed from the frozen config and never taken from the request, and
// idempotence. The database's own guards and sequence are covered in tests/integration/policies-database.test.ts.
const NOW = Date.parse('2026-12-02T15:00:00.000Z');
const SECRET = 'a'.repeat(48);
const one = (optionId: string): AnswerValue => ({ kind: 'option', optionId });
const many = (...optionIds: string[]): AnswerValue => ({ kind: 'options', optionIds });
const legalWork: Record<string, AnswerValue> = {
  G1: many('G1-legal-research', 'G1-case-software'), G2: many('G2-research'), C1: many('C1-none'), C2: one('C2-yes'),
  F1: one('F1-6-15'), B1: { kind: 'number', value: 5 }, C3: one('C3-never'), 'P3-1': one('P31-always'), 'P3-2': one('P32-always'), 'DG-1': one('DG1-anon'),
  'P3-3': one('P33-owner'),
};
function scan(scanId = 'sc_policy'): ScanRecord {
  return { id: `id_${scanId}`, scan_id: scanId, email: 'contact@smithlaw.com', canonical_domain: 'smithlaw.com',
    domain_resolution: { status: 'RESOLVED', canonicalDomain: 'smithlaw.com', source: 'request', reason: null },
    status: 'COMPLETED', result: fixtureResult({ scanId }), created_at: new Date(NOW - 60_000).toISOString(),
    completed_at: new Date(NOW - 30_000).toISOString(), duration_ms: 1000, cached: false };
}
function setup(config?: underwriting.UnderwritingConfig, binding = true) {
  const repository = new InMemoryAssessmentRepository();
  let now = NOW;
  const service = new AssessmentService({ repository, now: () => now, engine: 'underwriting', underwriting: { config, binding } });
  return { repository, service, advance: (ms: number) => { now += ms; } };
}
async function completed(service: AssessmentService, answers = legalWork, scanId = 'sc_policy') {
  const record = await service.start(scan(scanId));
  for (let i = 0; i < 20; i++) {
    const view = AssessmentView.parse(service.view(await service.get(record.id)));
    const pending = view.questions.find(q => !view.answers[q.id]);
    if (!pending) break;
    await service.save(record.id, pending.id, answers[pending.id]!);
  }
  const result = await service.complete(record.id);
  return { id: record.id, result };
}
const quoteOf = (result: Awaited<ReturnType<typeof completed>>['result']) => {
  if (!isUnderwritingResult(result) || result.outcome.type !== 'quote') throw new Error('expected a quote');
  return result.outcome.quote;
};

describe('issuing a policy', () => {
  it('issues the chosen limit and plan with the server’s amounts, numbered by the store', async () => {
    const { service } = setup();
    const { id, result } = await completed(service);
    const limit = quoteOf(result).limits.find(l => l.limit === 1_000_000)!;
    const monthly = limit.paymentOptions!.find(o => o.id === 'monthly')!;
    const { created, policy } = await service.issuePolicy(id, { limitAmount: 1_000_000, paymentOption: 'monthly' });
    expect(created).toBe(true);
    expect(Policy.parse(policy)).toEqual({
      policyNumber: 'ARCA-FL-2026-000001', assessmentId: id, limitAmount: 1_000_000, annualPremium: limit.annualPremium,
      paymentOption: 'monthly', totalAmount: monthly.totalAmount, installmentCount: 12, installmentAmount: monthly.installmentAmount,
      firstInstallmentAmount: monthly.firstInstallmentAmount, effectiveFrom: '2026-12-02', effectiveTo: '2027-12-02',
      status: 'issued', issuedAt: '2026-12-02T15:00:00.000Z' });
    expect(monthly.firstInstallmentAmount + monthly.installmentAmount * 11).toBe(monthly.totalAmount);
    expect(await service.policy(id)).toEqual(policy);
  });
  it('dates the policy on the New York day of issue', async () => {
    const { service, advance } = setup();
    const { id } = await completed(service);
    advance(9 * 3_600_000); // 2026-12-03T00:00Z is still 2 December in New York
    const { policy } = await service.issuePolicy(id, { limitAmount: 250_000, paymentOption: 'annual' });
    expect([policy.effectiveFrom, policy.effectiveTo]).toEqual(['2026-12-02', '2027-12-02']);
    expect(policy.installmentCount).toBe(1);
  });
  it('returns the same policy for the same request, and never issues a second one', async () => {
    const { service } = setup();
    const { id } = await completed(service);
    const first = await service.issuePolicy(id, { limitAmount: 2_000_000, paymentOption: 'annual' });
    const again = await service.issuePolicy(id, { limitAmount: 2_000_000, paymentOption: 'annual' });
    expect(again).toEqual({ created: false, policy: first.policy });
    // Two clicks at once: one issue, the other gets it back.
    const { service: other } = setup();
    const { id: otherId } = await completed(other, legalWork, 'sc_double');
    const both = await Promise.all([other.issuePolicy(otherId, { limitAmount: 500_000, paymentOption: 'monthly' }),
      other.issuePolicy(otherId, { limitAmount: 500_000, paymentOption: 'monthly' })]);
    expect(both.filter(r => r.created)).toHaveLength(1);
    expect(both[0]!.policy).toEqual(both[1]!.policy);
  });
  it('refuses another limit or plan once a policy exists, and names the policy it has', async () => {
    const { service } = setup();
    const { id } = await completed(service);
    const { policy } = await service.issuePolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' });
    await expect(service.issuePolicy(id, { limitAmount: 1_000_000, paymentOption: 'monthly' })).rejects.toEqual(new PolicyExists(policy));
    await expect(service.issuePolicy(id, { limitAmount: 5_000_000, paymentOption: 'annual' })).rejects.toBeInstanceOf(PolicyExists);
    expect(await service.policy(id)).toEqual(policy);
  });
  it('refuses a limit the quote does not offer', async () => {
    const { service } = setup();
    const { id } = await completed(service);
    await expect(service.issuePolicy(id, { limitAmount: 750_000, paymentOption: 'annual' }))
      .rejects.toMatchObject({ code: 'invalid_request', status: 400 });
  });
  it('refuses an assessment that is not completed, or whose outcome is not a quote', async () => {
    const { service } = setup();
    const record = await service.start(scan());
    await expect(service.issuePolicy(record.id, { limitAmount: 1_000_000, paymentOption: 'annual' }))
      .rejects.toMatchObject({ code: 'incomplete', status: 409 });
    const { service: referred } = setup();
    const { id, result } = await completed(referred, { ...legalWork, 'P3-2': one('P32-trust') });
    expect(isUnderwritingResult(result) && result.outcome.type).toBe('schedule');
    await expect(referred.issuePolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }))
      .rejects.toMatchObject({ code: 'conflict', status: 409 });
  });
  it('refuses a quote scored with config 1.1.0, which has no payment terms', async () => {
    const { service } = setup(underwriting.UNDERWRITING_CONFIG_1_1_0);
    const { id, result } = await completed(service);
    expect(quoteOf(result).limits.every(l => l.paymentOptions === undefined)).toBe(true);
    await expect(service.issuePolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }))
      .rejects.toMatchObject({ code: 'conflict', status: 409, message: expect.stringContaining('no payment options') });
  });
  it('prices from the frozen config, not from the config the server runs today', async () => {
    const { repository, service } = setup();
    const { id, result } = await completed(service);
    const quoted = quoteOf(result).limits.find(l => l.limit === 1_000_000)!.paymentOptions!.find(o => o.id === 'annual')!;
    // A later server with a bigger discount issues this assessment's policy at the terms it was quoted with.
    const later = new AssessmentService({ repository, now: () => NOW, engine: 'underwriting', underwriting: { binding: true, config: underwriting.UnderwritingConfig.parse({
      ...underwriting.UNDERWRITING_CONFIG_1_3_0, config_version: '9.9.9',
      payment: { ...underwriting.UNDERWRITING_CONFIG_1_3_0.payment!, annual_discount_pct: 0.5 } }) } });
    const { policy } = await later.issuePolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' });
    expect(policy.totalAmount).toBe(quoted.totalAmount);
  });
  it('answers 404 when no policy was issued', async () => {
    const { service } = setup();
    const { id } = await completed(service);
    await expect(service.policy(id)).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });
  it('refuses once the 24-hour session is over (a known limitation until re-entry exists)', async () => {
    const { service, advance } = setup();
    const { id } = await completed(service);
    advance(86_400_000);
    await expect(service.issuePolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' })).rejects.toMatchObject({ code: 'expired', status: 410 });
  });
});

describe('BINDING_ENABLED', () => {
  it('is off unless the deployment turns it on', async () => {
    const repository = new InMemoryAssessmentRepository();
    const service = new AssessmentService({ repository, now: () => NOW, engine: 'underwriting' });
    const { id, result } = await completed(service);
    expect(quoteOf(result).limits.every(l => l.paymentOptions === undefined)).toBe(true);
    await expect(service.issuePolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' })).rejects.toMatchObject({ code: 'conflict', status: 409 });
  });
  it('off: quotes the same figures without payment plans and refuses to issue', async () => {
    const { service: on } = setup();
    const { result: withPlans } = await completed(on);
    const { service: off } = setup(undefined, false);
    const { id, result } = await completed(off);
    const plain = quoteOf(withPlans);
    expect(quoteOf(result)).toEqual({ ...plain, limits: plain.limits.map(({ paymentOptions: _plans, ...limit }) => limit) });
    expect({ ...result, outcome: null }).toEqual({ ...withPlans, assessmentId: id, outcome: null });
    await expect(off.issuePolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' }))
      .rejects.toMatchObject({ code: 'conflict', status: 409, message: expect.stringContaining('cannot be issued') });
    expect((await off.result(id)).outcome).toEqual(result.outcome);
  });
  it('off after a policy was issued: GET still reads it, and the stored quote no longer shows its plans', async () => {
    const { repository, service: on } = setup();
    const { id } = await completed(on);
    const { policy } = await on.issuePolicy(id, { limitAmount: 1_000_000, paymentOption: 'monthly' });
    const off = new AssessmentService({ repository, now: () => NOW, engine: 'underwriting', underwriting: { binding: false } });
    expect(await off.policy(id)).toEqual(policy);
    expect(quoteOf(await off.result(id)).limits.every(l => l.paymentOptions === undefined)).toBe(true);
    await expect(off.issuePolicy(id, { limitAmount: 1_000_000, paymentOption: 'monthly' })).rejects.toMatchObject({ code: 'conflict' });
  });
});

describe('POST and GET /assessment/:id/policy', () => {
  async function app() {
    const { repository, service } = setup();
    const { id } = await completed(service);
    const scans = { get: async (scanId: string) => scanId === 'sc_policy' ? scan() : null } as unknown as ScanRepository;
    const routes = assessmentRoutes({ scans, repository, service, sessionSecret: SECRET });
    const token = await issueSessionToken('sc_policy', 'contact@smithlaw.com', SECRET);
    const call = (method: 'GET' | 'POST', body?: unknown, auth = `Bearer ${token}`) => routes.request(`/assessment/${id}/policy`,
      { method, headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { call };
  }
  it('answers 201, then 200 for the same request, 409 with the policy for another, and GET reads it', async () => {
    const { call } = await app();
    expect((await call('GET')).status).toBe(404);
    const created = await call('POST', { limitAmount: 1_000_000, paymentOption: 'monthly' });
    expect(created.status).toBe(201);
    const policy = Policy.parse(await created.json());
    const again = await call('POST', { limitAmount: 1_000_000, paymentOption: 'monthly' });
    expect([again.status, await again.json()]).toEqual([200, policy]);
    const other = await call('POST', { limitAmount: 1_000_000, paymentOption: 'annual' });
    expect(other.status).toBe(409);
    expect(PolicyConflictResponse.parse(await other.json()).policy).toEqual(policy);
    const read = await call('GET');
    expect([read.status, await read.json()]).toEqual([200, policy]);
  });
  it('answers 400 to a bad request and never takes an amount from it', async () => {
    const { call } = await app();
    expect((await call('POST', { limitAmount: 1_000_000, paymentOption: 'weekly' })).status).toBe(400);
    expect((await call('POST', { limitAmount: 1_000_000, paymentOption: 'annual', totalAmount: 1 })).status).toBe(400);
    expect((await call('POST', { limitAmount: 123, paymentOption: 'annual' })).status).toBe(400);
  });
  it('answers 401 without the scan’s token', async () => {
    const { call } = await app();
    expect((await call('POST', { limitAmount: 1_000_000, paymentOption: 'annual' }, 'Bearer nope')).status).toBe(401);
  });
});
