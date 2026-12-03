import { describe, expect, it, vi } from 'vitest';
import { AssessmentView, ScanErrorResponse, ScanResponse, isUnderwritingResult, type AnswerValue } from '@arca/contracts';
import { fixtureResult } from '../../../../packages/contracts/tests/fixture.js';
import { issueSessionToken } from '../../src/auth/session-token.js';
import { InMemoryAssessmentRepository } from '../../src/assessment/repository.js';
import { createApp } from '../../src/http/app.js';
import { PublicDomainResolver } from '../../src/pipeline/domain-resolution.js';
import { InMemoryRepository } from '../../src/repositories/in-memory.js';
import type { ScanRecord } from '../../src/repositories/types.js';

// A declined application: no report (it would carry the score and tier the screen no longer shows), and the reassessment
// window its result promises is held by POST /scan, before the scan cache is read.
const SECRET = 's'.repeat(40);
const DOMAIN = 'smithlaw.com';
const DAY = 86_400_000;
const START = Date.parse('2026-12-03T15:00:00.000Z');
const one = (optionId: string): AnswerValue => ({ kind: 'option', optionId });
const many = (...optionIds: string[]): AnswerValue => ({ kind: 'options', optionIds });
// Score alone below the decline floor, with no knockout: the same answers the engine's own decline test uses.
const declinedAnswers: Record<string, AnswerValue> = {
  G1: many('G1-legal-research', 'G1-case-software'), G2: many('G2-research'), C1: many('C1-claim-2to5y'), C2: one('C2-renewing'),
  F1: one('F1-6-15'), B1: { kind: 'number', value: 5 }, C3: one('C3-unsure'), 'P3-1': one('P31-no-rule'), 'P3-2': one('P32-time'),
  'DG-1': one('DG1-unsure'), 'P3-3': one('P33-none'),
};
const quoteAnswers: Record<string, AnswerValue> = {
  ...declinedAnswers, C1: many('C1-none'), C2: one('C2-yes'), C3: one('C3-never'), 'P3-1': one('P31-always'), 'P3-2': one('P32-always'),
  'DG-1': one('DG1-anon'), 'P3-3': one('P33-owner'),
};

function setup() {
  let now = START;
  const repository = new InMemoryRepository();
  const assessments = new InMemoryAssessmentRepository();
  const { app } = createApp({ domainResolver: new PublicDomainResolver(async () => {}), repository, assessmentRepository: assessments,
    pipeline: { run: vi.fn(() => new Promise(() => {})) }, sessionSecret: SECRET, corsOrigins: [], clientIp: () => '127.0.0.1',
    now: () => now, assessmentEngine: 'underwriting', renderReport: async () => new Uint8Array([37, 80, 68, 70]) });
  return { app, repository, advance: (ms: number) => { now += ms; }, at: () => now };
}
/** Stores a finished scan of the domain, as the pipeline would; `zeroed` leaves Layer 1 nothing, so the answers decide. */
async function storedScan(repository: InMemoryRepository, scanId: string, at: number, zeroed: boolean): Promise<string> {
  const result = fixtureResult({ scanId });
  if (zeroed) for (const key of ['aiGovernance', 'professionalStanding', 'firmMaturity'] as const) result.preScore.categories[key].score = 0;
  const record: ScanRecord = { id: scanId, scan_id: scanId, email: `owner@${DOMAIN}`, canonical_domain: DOMAIN,
    domain_resolution: { status: 'RESOLVED', canonicalDomain: DOMAIN, source: 'request', reason: null }, status: 'COMPLETED',
    result, created_at: new Date(at - 60_000).toISOString(), completed_at: new Date(at - 30_000).toISOString(), duration_ms: 1000, cached: false };
  await repository.create(record);
  return issueSessionToken(scanId, `owner@${DOMAIN}`, SECRET);
}
async function complete(app: ReturnType<typeof setup>['app'], scanId: string, token: string, answers: Record<string, AnswerValue>) {
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const { assessmentId } = await (await app.request(`/scan/${scanId}/assessment`, { method: 'POST', headers: auth })).json() as { assessmentId: string };
  for (let i = 0; i < 30; i++) {
    const view = AssessmentView.parse(await (await app.request(`/assessment/${assessmentId}`, { headers: auth })).json());
    const pending = view.questions.find(q => !view.answers[q.id]);
    if (!pending) break;
    expect((await app.request(`/assessment/${assessmentId}/answers/${pending.id}`, { method: 'PUT', headers: auth,
      body: JSON.stringify({ answer: answers[pending.id]! }) })).status).toBe(200);
  }
  const result = await (await app.request(`/assessment/${assessmentId}/complete`, { method: 'POST', headers: auth,
    body: JSON.stringify({ attestation: true }) })).json();
  return { assessmentId, auth, result };
}
const scan = (app: ReturnType<typeof setup>['app']) => app.request('/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: `someone.else@${DOMAIN}`, domain: DOMAIN }) });

describe('a declined assessment', () => {
  it('has no report: GET report.pdf answers 409, while a quote still downloads', async () => {
    const { app, repository } = setup();
    const declined = await complete(app, 'sc_declined', await storedScan(repository, 'sc_declined', START, true), declinedAnswers);
    expect(isUnderwritingResult(declined.result) && declined.result.outcome.type).toBe('declined');
    const refused = await app.request(`/assessment/${declined.assessmentId}/report.pdf`, { headers: declined.auth });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'conflict', message: 'There is no report for this assessment' });

    const quoted = await complete(app, 'sc_quoted', await storedScan(repository, 'sc_quoted', START, false), quoteAnswers);
    expect(quoted.result.outcome.type).toBe('quote');
    expect((await app.request(`/assessment/${quoted.assessmentId}/report.pdf`, { headers: quoted.auth })).status).toBe(200);
  });
  it('says nothing that names a rule or reads as an accusation, and offers only improvements', async () => {
    const { app, repository } = setup();
    const { result } = await complete(app, 'sc_words', await storedScan(repository, 'sc_words', START, true), declinedAnswers);
    if (!isUnderwritingResult(result) || result.outcome.type !== 'declined') throw new Error('expected a decline');
    const text = JSON.stringify({ message: result.outcome.declined.message, plan: result.actionPlan });
    expect(text).not.toMatch(/provisional|indicative|estimate|knock.?out|claim|floor|\bscore\b|rule fired|below_decline|C1|C3/i);
    // The answers about the firm's history (a past claim, C1; a mistake that reached a client, C3) are never steps.
    expect(result.actionPlan.map(step => step.id)).not.toEqual(expect.arrayContaining(['improve:C1']));
    expect(result.actionPlan.map(step => step.id)).not.toContain('improve:C3');
    expect(result.actionPlan.length).toBeGreaterThan(0);
    for (const step of result.actionPlan) expect(step.title).not.toMatch(/\?$/);
    expect(result.outcome.declined.message).toContain('You can run a new assessment in 90 days.');
  });
});

describe('the reassessment window', () => {
  it('holds the domain until the window ends, then lets it scan again', async () => {
    const { app, repository, advance } = setup();
    await complete(app, 'sc_window', await storedScan(repository, 'sc_window', START, true), declinedAnswers);
    const held = await scan(app);
    expect(held.status).toBe(409);
    expect(ScanErrorResponse.parse(await held.json())).toEqual({ error: 'reassessment_locked', availableFrom: '2027-03-03',
      message: 'This firm completed an assessment recently. A new assessment can be run from March 3, 2027.' });
    advance(89 * DAY);
    expect((await scan(app)).status).toBe(409);
    advance(DAY);
    // Free again: a new scan starts (the scan cache, a separate and shorter window, has long expired).
    const again = await scan(app);
    expect(again.status).toBe(202);
    expect(ScanResponse.parse(await again.json()).status).toBe('RUNNING');
  });
  it('is checked before the scan cache: a cached result never lets a held domain start again', async () => {
    const { app, repository, advance } = setup();
    await complete(app, 'sc_cache', await storedScan(repository, 'sc_cache', START, true), declinedAnswers);
    advance(60_000);
    // The domain's scan is inside the cache window, so without the hold POST /scan would answer 200 from the cache.
    expect((await scan(app)).status).toBe(409);
  });
  it('lets the scan go ahead when the window cannot be read, and logs it', async () => {
    const repository = new InMemoryRepository();
    const assessments = new InMemoryAssessmentRepository();
    assessments.declinedUntil = async () => { throw new Error('function public.declined_until does not exist'); };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { app } = createApp({ domainResolver: new PublicDomainResolver(async () => {}), repository, assessmentRepository: assessments,
      pipeline: { run: vi.fn(() => new Promise(() => {})) }, sessionSecret: SECRET, corsOrigins: [], clientIp: () => '127.0.0.1',
      now: () => START, assessmentEngine: 'underwriting' });
    expect((await scan(app)).status).toBe(202);
    expect(log).toHaveBeenCalledWith('[reassessment] window unavailable, scan allowed', DOMAIN, 'function public.declined_until does not exist');
    log.mockRestore();
  });
  it('does not hold a domain whose assessment was quoted', async () => {
    const { app, repository } = setup();
    await complete(app, 'sc_free', await storedScan(repository, 'sc_free', START, false), quoteAnswers);
    expect([200, 202]).toContain((await scan(app)).status);
  });
});
