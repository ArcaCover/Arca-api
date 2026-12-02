import { describe, expect, it } from 'vitest';
import { AssessmentResult, AssessmentView, PollResponse, Policy, ScanResponse, StartedAssessmentResponse,
  isUnderwritingResult, type AnswerValue, type RenderedQuestion } from '@arca/contracts';
import { loadEnv } from '../../src/config/env.js';
import { compose } from '../../src/compose.js';

// The demo of `dev` is recorded against a local back in mock (DN-14 §6, ENVIRONMENTS.md): mock has to reach a quote with
// payment plans on a test firm, issue its policy through both endpoints, and give the same policy number every time the same
// steps follow a reset. BINDING_ENABLED is on by default in mock; set to false, the quote loses its plans and issue answers 409.
const settings = { ARCA_MODE: 'mock', SESSION_TOKEN_SECRET: 's'.repeat(40), CORS_ALLOWED_ORIGINS: 'http://localhost:3000' };
const DOMAIN = 'robust.arca.example';
const one = (optionId: string): AnswerValue => ({ kind: 'option', optionId });
const many = (...optionIds: string[]): AnswerValue => ({ kind: 'options', optionIds });
// A well-run small firm that uses AI for legal work under review: the answers that end in a quote.
const quoteAnswers: Record<string, AnswerValue> = {
  G1: many('G1-legal-research', 'G1-case-software'), G2: many('G2-research'), C1: many('C1-none'), C2: one('C2-yes'),
  F1: one('F1-6-15'), B1: { kind: 'number', value: 5 }, C3: one('C3-never'), 'P3-1': one('P31-always'), 'P3-2': one('P32-always'), 'DG-1': one('DG1-anon'),
  'P3-3': one('P33-owner'), 'P1-1': one('P11-review-before'), 'P1-2': one('P12-isolated'), 'P1-4': one('P14-reviewed'),
};
const firstOption = (question: RenderedQuestion): AnswerValue => question.type === 'multi_select'
  ? { kind: 'options', optionIds: [question.options![0]!.id] } : question.type === 'text'
    ? { kind: 'text', value: 'None.' } : { kind: 'option', optionId: question.options![0]!.id };

async function quoted(app: Awaited<ReturnType<typeof compose>>['app']) {
  const response = await app.request('/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `owner@${DOMAIN}`, domain: DOMAIN }) });
  const started = ScanResponse.parse(await response.json());
  const auth = { Authorization: `Bearer ${started.sessionToken}`, 'Content-Type': 'application/json' };
  for (let i = 0; i < 200; i++) {
    const poll = PollResponse.parse(await (await app.request(`/scan/${started.scanId}`, { headers: auth })).json());
    if (poll.status !== 'RUNNING') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const { assessmentId } = StartedAssessmentResponse.parse(await (await app.request(`/scan/${started.scanId}/assessment`,
    { method: 'POST', headers: auth })).json());
  for (let i = 0; i < 30; i++) {
    const view = AssessmentView.parse(await (await app.request(`/assessment/${assessmentId}`, { headers: auth })).json());
    const pending = view.questions.find(q => !view.answers[q.id]);
    if (!pending) break;
    const saved = await app.request(`/assessment/${assessmentId}/answers/${pending.id}`, { method: 'PUT', headers: auth,
      body: JSON.stringify({ answer: quoteAnswers[pending.id] ?? firstOption(pending) }) });
    expect(saved.status).toBe(200);
  }
  const completed = await app.request(`/assessment/${assessmentId}/complete`, { method: 'POST', headers: auth, body: JSON.stringify({ attestation: true }) });
  expect(completed.status).toBe(200);
  const result = AssessmentResult.parse(await completed.json());
  if (!isUnderwritingResult(result) || result.outcome.type !== 'quote') throw new Error(`expected a quote, got ${JSON.stringify(isUnderwritingResult(result) && result.outcome.type)}`);
  const policy = (method: 'GET' | 'POST', body?: unknown) => app.request(`/assessment/${assessmentId}/policy`,
    { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) });
  return { assessmentId, quote: result.outcome.quote, policy };
}

describe('policies in mock mode', () => {
  it('reaches a quote with payment plans on robust.arca.example and issues its policy through both endpoints', async () => {
    const env = loadEnv(settings);
    expect(env.bindingEnabled).toBe(true);
    const { app, drain } = await compose(env);
    const { quote, policy } = await quoted(app);
    expect(quote.limits.length).toBeGreaterThan(0);
    for (const limit of quote.limits) expect(limit.paymentOptions?.map(option => option.id)).toEqual(['annual', 'monthly']);
    expect((await policy('GET')).status).toBe(404);
    const issued = await policy('POST', { limitAmount: quote.defaultLimit, paymentOption: 'monthly' });
    expect(issued.status).toBe(201);
    const body = Policy.parse(await issued.json());
    expect(body.policyNumber).toMatch(/^ARCA-FL-\d{4}-000001$/);
    const again = await policy('POST', { limitAmount: quote.defaultLimit, paymentOption: 'monthly' });
    expect([again.status, await again.json()]).toEqual([200, body]);
    expect((await policy('POST', { limitAmount: quote.defaultLimit, paymentOption: 'annual' })).status).toBe(409);
    expect(await (await policy('GET')).json()).toEqual(body);
    await drain();
  });
  it('gives the same policy number to the same steps after a reset', async () => {
    const { app, drain } = await compose(loadEnv(settings));
    const numbers: string[] = [];
    for (let run = 0; run < 2; run++) {
      const reset = await app.request('/__debug/reset', { method: 'POST', headers: { 'X-Arca-Debug': '1' } });
      expect([reset.status, await reset.text()]).toEqual([200, '{"ok":true}']);
      const first = await quoted(app);
      numbers.push(Policy.parse(await (await first.policy('POST', { limitAmount: first.quote.defaultLimit, paymentOption: 'annual' })).json()).policyNumber);
    }
    expect(numbers[0]).toMatch(/^ARCA-FL-\d{4}-000001$/);
    expect(numbers[1]).toBe(numbers[0]);
    await drain();
  });
  it('with BINDING_ENABLED=false, quotes the same figures without payment plans and refuses to issue', async () => {
    const on = await compose(loadEnv(settings));
    const withPlans = (await quoted(on.app)).quote;
    await on.drain();
    const env = loadEnv({ ...settings, BINDING_ENABLED: 'false' });
    expect(env.bindingEnabled).toBe(false);
    const { app, drain } = await compose(env);
    const { quote, policy } = await quoted(app);
    expect(quote.limits.every(limit => limit.paymentOptions === undefined)).toBe(true);
    // Everything else of the quote is unchanged: limits, premiums, build-up and conditions.
    expect(quote).toEqual({ ...withPlans, limits: withPlans.limits.map(({ paymentOptions: _plans, ...limit }) => limit) });
    const refused = await policy('POST', { limitAmount: quote.defaultLimit, paymentOption: 'annual' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: 'conflict' });
    expect((await policy('GET')).status).toBe(404);
    await drain();
  });
});
