import { describe, expect, it } from 'vitest';
import { AssessmentView, ClaimResponse, unknownAttorney, type AnswerValue, type OrgProfileInput } from '@arca/contracts';
import { fixtureResult } from '../../../../packages/contracts/tests/fixture.js';
import { InMemoryAssessmentRepository } from '../../src/assessment/repository.js';
import { AssessmentService } from '../../src/assessment/service.js';
import { issueSessionToken } from '../../src/auth/session-token.js';
import { InMemoryRepository } from '../../src/repositories/in-memory.js';
import type { ScanRecord } from '../../src/repositories/types.js';
import { MockAppAuth } from '../../src/webapp/auth.js';
import { MockBillingProvider } from '../../src/webapp/billing.js';
import { WebappFailure } from '../../src/webapp/failure.js';
import { InMemoryWebappRepository } from '../../src/webapp/in-memory.js';
import { DEFAULT_PLANS } from '../../src/webapp/plans.js';
import { FAILURE_STATUS } from '../../src/webapp/routes.js';
import { composeWebapp } from '../../src/webapp/services.js';

// POST /claims fills the pre-checkout in from what Arca already knows (0.7.0), and POST /orgs holds the attorney count to the one
// the quote was priced on (B1). The fixture: Smith Law, 5 attorneys on the website, Florida Bar matches, Miami.
const SECRET = 'claim-prefill-test-secret-'.repeat(2);
const NOW = Date.parse('2026-12-03T15:00:00.000Z');
const EMAIL = 'contact@smithlaw.com';
const one = (optionId: string): AnswerValue => ({ kind: 'option', optionId });
const many = (...optionIds: string[]): AnswerValue => ({ kind: 'options', optionIds });
const answers = (attorneys: number): Record<string, AnswerValue> => ({
  G1: many('G1-legal-research', 'G1-case-software'), G2: many('G2-research'), C1: many('C1-none'), C2: one('C2-yes'),
  F1: one('F1-6-15'), B1: { kind: 'number', value: attorneys }, C3: one('C3-never'), 'P3-1': one('P31-always'),
  'P3-2': one('P32-always'), 'DG-1': one('DG1-anon'), 'P3-3': one('P33-owner'),
});
const profile = (extra: Partial<OrgProfileInput>): OrgProfileInput => ({ contactName: 'Jane Smith', contactRole: 'managing_partner',
  legalName: 'Smith Law PLLC', billingAddress: { line1: '1 Main St', city: 'Miami', state: 'FL', postalCode: '33101' }, practiceStates: ['FL'],
  ...extra } as OrgProfileInput);

function setup() {
  const scans = new InMemoryRepository();
  const assessments = new InMemoryAssessmentRepository();
  const auth = new MockAppAuth(SECRET, () => NOW);
  const webapp = composeWebapp({ repository: new InMemoryWebappRepository(DEFAULT_PLANS), scans, assessments,
    billing: new MockBillingProvider('http://localhost:3000', () => NOW), sessionSecret: SECRET, appBaseUrl: 'http://localhost:3000',
    isDurableScan: () => true, now: () => NOW });
  const flow = new AssessmentService({ repository: assessments, now: () => NOW, engine: 'underwriting' });
  /** A finished scan of the funnel; `assessment` completes (or only starts) its bank 4.0 assessment with that B1 answer. */
  async function scan(scanId: string, options: { result?: ScanRecord['result']; assessment?: { attorneys: number; complete: boolean } } = {}) {
    const record: ScanRecord = { id: scanId, scan_id: scanId, email: EMAIL, canonical_domain: 'smithlaw.com',
      domain_resolution: { status: 'RESOLVED', canonicalDomain: 'smithlaw.com', source: 'request', reason: null }, status: 'COMPLETED',
      result: options.result ?? fixtureResult({ scanId }), created_at: new Date(NOW - 60_000).toISOString(),
      completed_at: new Date(NOW - 30_000).toISOString(), duration_ms: 1000, cached: false };
    await scans.create(record);
    if (options.assessment) {
      const started = await flow.start(record);
      const given = answers(options.assessment.attorneys);
      for (let i = 0; i < 30; i++) {
        const view = AssessmentView.parse(flow.view(await flow.get(started.id)));
        const pending = view.questions.find(q => !view.answers[q.id]);
        if (!pending) break;
        await flow.save(started.id, pending.id, given[pending.id]!);
      }
      if (options.assessment.complete) await flow.complete(started.id);
    }
    return ClaimResponse.parse(await webapp.organizations.issueClaim(await issueSessionToken(scanId, EMAIL, SECRET)));
  }
  const user = async () => (await auth.issue(EMAIL)).user;
  return { webapp, scan, user };
}
async function refused(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(WebappFailure);
  expect((error as WebappFailure).code).toBe('invalid_request');
  expect(FAILURE_STATUS.invalid_request).toBe(400);
  return (error as WebappFailure).message;
}

describe('POST /claims prefill', () => {
  it('fills the firm in from the scan and locks the attorney count the completed assessment priced', async () => {
    const { scan } = setup();
    const claim = await scan('sc_priced', { assessment: { attorneys: 7, complete: true } });
    const identity = fixtureResult().identity!;
    expect(claim.prefill).toEqual({ firmName: identity.firmName, addressStreet: identity.addressStreet, city: identity.city, state: 'FL',
      phone: identity.phone, attorneyCount: 7, attorneyCountSource: 'assessment' });
  });
  it('estimates the count from the website when the assessment is not completed, or does not exist', async () => {
    const { scan } = setup();
    const website = fixtureResult().signals.website.W5_teamSize;
    expect((await scan('sc_started', { assessment: { attorneys: 7, complete: false } })).prefill)
      .toMatchObject({ attorneyCount: website, attorneyCountSource: 'estimate' });
    expect((await scan('sc_none')).prefill).toMatchObject({ attorneyCount: website, attorneyCountSource: 'estimate' });
  });
  it('falls back to the attorneys the Bar matched when the website shows no team', async () => {
    const { scan } = setup();
    const result = fixtureResult({ scanId: 'sc_bar' });
    result.signals.website.W5_teamSize = null;
    // Two lawyers the Bar matched and one lookup it did not: only the matches count.
    result.signals.bar.attorneys = [
      { searchedName: 'Jane Smith', matchConfidence: 'exact', attorney: unknownAttorney('Jane Smith'), ambiguous: false },
      { searchedName: 'John Doe', matchConfidence: 'exact', attorney: unknownAttorney('John Doe'), ambiguous: false },
      { searchedName: 'Ann Roe', matchConfidence: 'no_match', attorney: null, ambiguous: false },
    ];
    expect((await scan('sc_bar', { result })).prefill).toMatchObject({ attorneyCount: 2, attorneyCountSource: 'estimate' });
  });
  it('is null wherever a partial scan knows nothing: no identity, no Bar state, no count', async () => {
    const { scan } = setup();
    const result = fixtureResult({ scanId: 'sc_partial' });
    result.identity = null;
    result.multipliers.jurisdiction = { state: null, value: 1, known: false };
    result.signals.website.W5_teamSize = null;
    result.signals.bar.attorneys = null;
    expect((await scan('sc_partial', { result })).prefill).toEqual({ firmName: null, addressStreet: null, city: null, state: null,
      phone: null, attorneyCount: null, attorneyCountSource: null });
  });
});

describe('POST /orgs and the priced attorney count', () => {
  it('refuses a count, or an older form’s band, that contradicts the B1 the quote was priced on', async () => {
    const { webapp, scan, user } = setup();
    const { claimId } = await scan('sc_lock', { assessment: { attorneys: 7, complete: true } });
    const me = await user();
    expect(await refused(webapp.organizations.createOrganization(me, { name: 'Smith Law', claimId, profile: profile({ attorneyCount: 12 }) })))
      .toBe('The attorney count must be 7, the number the quote was priced on. A different number needs a new assessment.');
    await refused(webapp.organizations.createOrganization(me, { name: 'Smith Law', claimId, profile: profile({ attorneyRange: '21-50' }) }));
    // The refusals did not spend the claim: the matching count goes through.
    const org = await webapp.organizations.createOrganization(me, { name: 'Smith Law', claimId, profile: profile({ attorneyCount: 7 }) });
    expect(org.name).toBe('Smith Law');
  });
  it('accepts the band an older form sends when it holds the priced count', async () => {
    const { webapp, scan, user } = setup();
    const { claimId } = await scan('sc_band', { assessment: { attorneys: 7, complete: true } });
    await expect(webapp.organizations.createOrganization(await user(), { name: 'Smith Law', claimId, profile: profile({ attorneyRange: '6-20' }) }))
      .resolves.toMatchObject({ name: 'Smith Law' });
  });
  it('accepts whatever count the firm types when there is no completed assessment to hold it to', async () => {
    const { webapp, scan, user } = setup();
    const { claimId } = await scan('sc_free');
    await expect(webapp.organizations.createOrganization(await user(), { name: 'Smith Law', claimId, profile: profile({ attorneyCount: 40 }) }))
      .resolves.toMatchObject({ name: 'Smith Law' });
    const second = setup();
    const started = await second.scan('sc_unfinished', { assessment: { attorneys: 7, complete: false } });
    await expect(second.webapp.organizations.createOrganization(await second.user(), { name: 'Smith Law', claimId: started.claimId,
      profile: profile({ attorneyCount: 40 }) })).resolves.toMatchObject({ name: 'Smith Law' });
  });
});
