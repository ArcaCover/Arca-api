import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UnderwritingResult, type AnswerValue } from '@arca/contracts';
import { fixtureResult } from '../../contracts/tests/fixture.js';
import { underwriting } from '../src/index.js';

const { UNDERWRITING_CONFIG: config, UNDERWRITING_CONFIG_1_1_0: config110, UnderwritingConfig, validateConfig, premium, select, layer1Facts,
  scoreUnderwriting, renderQuestion, validUnderwritingAnswer, publicResult, BANK, UNDERWRITING_CONFIG_1_1_0, UNDERWRITING_CONFIG_1_2_0,
  UNDERWRITING_CONFIG_1_3_0, paymentPlans, splitInstallments, roundDollars } = underwriting;
const one = (optionId: string): AnswerValue => ({ kind: 'option', optionId });
const many = (...optionIds: string[]): AnswerValue => ({ kind: 'options', optionIds });
const count = (value: number): AnswerValue => ({ kind: 'number', value });
const BOOKING = 'https://calendly.com/arcacover/discovery';
const score = (answers: Record<string, AnswerValue>, layer1 = fixtureResult()) =>
  scoreUnderwriting({ config, layer1, answers, assessmentId: 'as_test', completedAt: '2026-11-27T12:00:00.000Z', bookingUrl: BOOKING });

// The fixture: Smith Law, 5 attorneys, Immigration, Florida, Harvey named on the website, every source answered (HIGH).
const legalWork = {
  G1: many('G1-legal-research', 'G1-case-software'), G2: many('G2-research'), C1: many('C1-none'), C2: one('C2-yes'),
  F1: one('F1-6-15'), B1: count(5), C3: one('C3-never'), 'P3-1': one('P31-always'), 'P3-2': one('P32-always'), 'DG-1': one('DG1-anon'),
  'P3-3': one('P33-owner'),
};

describe('config 1.2.0 and its validator', () => {
  it('parses, and the TypeScript validator reproduces the figures of the rules document (§16)', () => {
    expect(UnderwritingConfig.safeParse(config110).success).toBe(true);
    const report = validateConfig(config110);
    expect(report.failures).toEqual([]);
    expect(Object.fromEntries(Object.entries(report.budget).map(([p, b]) => [p, b.asked]))).toEqual({ P0: 7, P1: 10, P2: 10, P3: 10, P4: 10 });
    expect(report.bestCase).toEqual({ P0: { aidg: 43, ps: 10, fm: 6 }, P1: { aidg: 40, ps: 10, fm: 6 }, P2: { aidg: 43, ps: 10, fm: 6 },
      P3: { aidg: 44, ps: 10, fm: 6 }, P4: { aidg: 48, ps: 10, fm: 6 } });
    expect(report.floor).toEqual({ P0: 57, P1: 58, P2: 58, P3: 60, P4: 60 });
    expect(Object.values(report.budget).flatMap(b => b.knockoutsDropped)).toEqual([]);
  });
  it('1.2.0 adds B1 and one place under the cap, and leaves every scored budget, ceiling and floor of 1.1.0 as it was', () => {
    expect(UNDERWRITING_CONFIG_1_2_0.config_version).toBe('1.2.0');
    const report = validateConfig(config), before = validateConfig(config110);
    expect(report.failures).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(Object.fromEntries(Object.entries(report.budget).map(([p, b]) => [p, b.asked]))).toEqual({ P0: 8, P1: 11, P2: 11, P3: 11, P4: 11 });
    expect(report.bestCase).toEqual(before.bestCase);
    expect(report.floor).toEqual(before.floor);
  });
  it('fails a config that breaks an invariant', () => {
    const broken = structuredClone(config);
    broken.scoring.categories.aidg = 45;
    broken.exposure.thresholds.E2!.conditions = 90;
    const report = validateConfig(broken);
    expect(report.failures.map(f => f.check).sort()).toEqual(['sum-100', 'threshold-order']);
  });
  it('passes the founder’s Python validator unchanged, when Python is installed', () => {
    let python: string | null = null;
    for (const candidate of ['python3', 'python']) {
      try { execFileSync(candidate, ['--version'], { stdio: 'ignore' }); python = candidate; break; } catch { /* next */ }
    }
    if (!python) return;
    const dir = mkdtempSync(join(tmpdir(), 'arca-uw-'));
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
    const output = execFileSync(python, [join(__dirname, '../../../tools/underwriting/validate_capa2.py'), join(dir, 'config.json')], { encoding: 'utf8' });
    expect(output).toContain('VALID: all invariants hold.');
    for (const [profile, floor] of Object.entries(validateConfig(config).floor)) expect(output).toMatch(new RegExp(`${profile} floor\\s+${floor} / 100`));
    const { monthly, annual } = validateConfig(config).payment!;
    expect(output).toMatch(new RegExp(`monthly plan on the minimum premium\\s+${monthly.first} \\+ ${monthly.count - 1} x ${monthly.regular} = ${monthly.total}`));
    expect(output).toMatch(new RegExp(`annual plan on the minimum premium\\s+${annual}\\n`));
  });
  it('fails the same payment invariants in Python as in TypeScript, when Python is installed', () => {
    let python: string | null = null;
    for (const candidate of ['python3', 'python']) {
      try { execFileSync(candidate, ['--version'], { stdio: 'ignore' }); python = candidate; break; } catch { /* next */ }
    }
    if (!python) return;
    const broken = structuredClone(config) as unknown as { payment: Record<string, number> };
    Object.assign(broken.payment, { annual_discount_pct: 0.6, installment_count: 0, installment_surcharge_pct: -0.1, policy_term_days: 0 });
    const expected = validateConfig(broken as unknown as typeof config).failures.map(f => f.check).sort();
    expect(expected).toEqual(['payment-discount', 'payment-installments', 'payment-surcharge', 'payment-term']);
    const dir = mkdtempSync(join(tmpdir(), 'arca-uw-'));
    writeFileSync(join(dir, 'config.json'), JSON.stringify(broken));
    let output = '';
    try { execFileSync(python, [join(__dirname, '../../../tools/underwriting/validate_capa2.py'), join(dir, 'config.json')], { encoding: 'utf8' }); }
    catch (error) { output = String((error as { stdout?: string }).stdout); }
    const failed = [...output.matchAll(/^ {2}\[([a-z0-9-]+)\]/gm)].map(m => m[1]).filter(check => check!.startsWith('payment') || check === 'policy-number');
    expect(output).toContain('INVALID');
    expect(failed.sort()).toEqual(expected);
  });
});

describe('pricing (§14 worked examples)', () => {
  it('10 lawyers, 2 admin, real estate, score 80, HIGH, $1M, Florida: about $10,900, and about $12,000 at MEDIUM', () => {
    const base = { attorneys: 10, supportStaff: 2, areas: ['real_estate'], score: 80, limit: 1_000_000, state: 'FL' } as const;
    const high = premium(config, { ...base, confidence: 'HIGH' });
    expect(high.buildUp.ratedUnits).toBe(9.675);
    expect(high.annualPremium).toBe(10855);
    expect(premium(config, { ...base, confidence: 'MEDIUM' }).annualPremium).toBe(11941);
  });
  it('100 lawyers, 50 admin, criminal and real estate, score 85, HIGH, $2M, Florida: about $218,000', () => {
    const result = premium(config, { attorneys: 100, supportStaff: 50, areas: ['criminal', 'real_estate'], score: 85, confidence: 'HIGH', limit: 2_000_000, state: 'FL' });
    expect(result.buildUp.ratedUnits).toBe(76.875);
    expect(result.buildUp.areaFactor).toBe(1.655);
    expect(result.annualPremium).toBe(218347);
  });
  it('never quotes below the minimum premium', () => {
    const result = premium(config, { attorneys: 1, supportStaff: 0, areas: ['tax'], score: 100, confidence: 'HIGH', limit: 250_000, state: null });
    expect(result.annualPremium).toBe(1500);
    expect(result.buildUp.minimumApplied).toBe(true);
  });
});

describe('selection (§7, §8)', () => {
  const facts = layer1Facts(fixtureResult(), config);
  it('asks only the questions before the profile until G1 and G2 are answered', () => {
    expect(select(config, facts, {}).asked).toEqual(['G1', 'G2', 'C1', 'C2', 'F1', 'B1']);
  });
  it('selects the P3 set, capped at 11, and drops the rest for the cap', () => {
    const selection = select(config, facts, legalWork);
    expect(selection.profile).toBe('P3');
    expect(selection.asked).toEqual(['G1', 'G2', 'C1', 'C2', 'F1', 'B1', 'C3', 'P3-1', 'P3-2', 'DG-1', 'P3-3']);
    expect(selection.dropped.filter(d => d.reason === 'cap').map(d => d.id)).toEqual(['P3-4', 'E-immigration']);
    expect(selection.knockoutDropped).toBe(false);
  });
  it.each([
    [['G1-chat-assistant'], ['G2-client-questions'], 'P1'],
    [['G1-case-software'], ['G2-drafting'], 'P2'],
    [['G1-general-ai'], ['G2-drafting'], 'P3'],
    [['G1-general-ai'], ['G2-review', 'G2-intake'], 'P3'],
    [['G1-legal-research'], ['G2-filings'], 'P4'],
    [['G1-general-ai'], ['G2-billing'], 'P2'],
    [['G1-unsure'], ['G2-unsure'], 'P2'],
  ])('classifies G1 %j and G2 %j as %s', (g1, g2, profile) => {
    expect(select(config, facts, { G1: many(...g1), G2: many(...g2) }).profile).toBe(profile);
  });
  it('never classifies P0 when Layer 1 saw AI tools, and classifies from what it saw', () => {
    expect(select(config, facts, { G1: many('G1-none'), G2: many('G2-nowhere') }).profile).toBe('P3');
  });
  it('asks F2 and the matching area question when Layer 1 found no practice areas', () => {
    const layer1 = fixtureResult();
    layer1.signals.website.W9_practiceAreas = null; layer1.signals.avvo.A2_practiceAreas = null;
    const noAreas = layer1Facts(layer1, config);
    const answers = { G1: many('G1-legal-research'), G2: many('G2-filings'), F2: many('F2-litigation') };
    const selection = select(config, noAreas, answers);
    expect(selection.asked.slice(0, 7)).toEqual(['G1', 'G2', 'C1', 'C2', 'F1', 'B1', 'F2']);
    expect(selection.areaQuestion).toBe('E-litigation');
  });
  it('refers a firm when the cap drops a question that can knock out (Bar lookup failed, P4)', () => {
    const layer1 = fixtureResult();
    layer1.signals.bar.B1_allActive = null;
    const selection = select(config, layer1Facts(layer1, config), { G1: many('G1-legal-research'), G2: many('G2-filings') });
    expect(selection.asked).toContain('PS-1');
    expect(selection.dropped).toContainEqual({ id: 'DG-1', reason: 'cap' });
    expect(selection.knockoutDropped).toBe(true);
  });
  it('renders each question from the bank, filling only known slots', () => {
    expect(renderQuestion(config, facts, legalWork, 'P3-3').text).toBe('We saw that Smith Law has written guidance on using these tools. Who makes sure the team follows it?');
    expect(renderQuestion(config, facts, {}, 'G1').options?.find(o => o.id === 'G1-none')?.exclusive).toBe(true);
    expect(renderQuestion(config, facts, {}, 'E-other')).toMatchObject({ type: 'text', options: null, textInput: { maxLength: 1000 } });
  });
  it('accepts only the question’s own option IDs and keeps exclusive options alone', () => {
    expect(validUnderwritingAnswer(config, 'C1', many('C1-claim-2y', 'C1-claim-tech'))).toBe(true);
    expect(validUnderwritingAnswer(config, 'C1', many('C1-none', 'C1-claim-2y'))).toBe(false);
    expect(validUnderwritingAnswer(config, 'C2', one('C1-none'))).toBe(false);
    expect(validUnderwritingAnswer(config, 'E-other', { kind: 'text', value: 'A missed deadline' })).toBe(true);
  });
  it('has wording for every question and option in the config', () => {
    for (const [id, question] of Object.entries(config.questions)) {
      const entries = id === 'P3-3' ? [BANK['P3-3a']!, BANK['P3-3b']!] : [BANK[id]!];
      for (const entry of entries) {
        expect(entry, id).toBeDefined();
        if (entry.type !== 'text') expect(Object.keys(entry.options).sort(), id).toEqual(question.options.map(o => o.id).sort());
      }
    }
  });
});

describe('B1, the exact attorney count (config 1.2.0)', () => {
  const facts = layer1Facts(fixtureResult(), config);
  it('asks it as a number from 1 to 500, worded with the firm, offering the count the website showed', () => {
    expect(renderQuestion(config, facts, {}, 'B1')).toMatchObject({ type: 'number', options: null, scored: false,
      text: 'How many actively licensed attorneys does Smith Law have today?', number: { min: 1, max: 500, unit: 'attorneys' },
      suggestedAnswer: { kind: 'number', value: 5 } });
  });
  it('accepts only a whole number within its bounds', () => {
    expect(validUnderwritingAnswer(config, 'B1', count(12))).toBe(true);
    for (const value of [0, 501, 2.5]) expect(validUnderwritingAnswer(config, 'B1', count(value)), String(value)).toBe(false);
    expect(validUnderwritingAnswer(config, 'B1', one('F1-2-5'))).toBe(false);
  });
  it('prices the premium on the exact count, never an assumed one', () => {
    const result = score({ ...legalWork, B1: count(8) });
    if (result.outcome.type !== 'quote') throw new Error('expected a quote');
    expect(result.outcome.quote.buildUp).toMatchObject({ attorneys: 8, supportStaff: 3, attorneyCountAssumed: false });
    expect(result.audit?.questionsAsked.find(q => q.id === 'B1')).toMatchObject({ answerText: '8 attorneys', pointsApplied: 0, optionIds: [] });
    expect(result.flags).not.toContain('ATTORNEY_COUNT_ASSUMED');
  });
  it('lowers confidence when the firm reports fewer attorneys than its website lists', () => {
    const result = score({ ...legalWork, B1: count(3) });
    expect(result.confidence.level).toBe('MEDIUM');
    expect(result.confidence.contradictions).toContainEqual({ layer1Said: 'The website lists 5 attorneys', firmSaid: '3 actively licensed attorneys' });
  });
  it('does not finish an assessment whose attorney count is missing', () => {
    const { B1: _missing, ...unanswered } = legalWork;
    expect(score(unanswered).audit?.decisionRuleFired).toBe('abandoned');
  });
});

describe('the result (§10–§15)', () => {
  it('quotes a well-run small firm and prices it from the exposure base', () => {
    const result = score(legalWork);
    expect(UnderwritingResult.safeParse(result).success).toBe(true);
    expect(result.categories.map(c => [c.key, c.layer1, c.score])).toEqual([
      ['ai_data_governance', 26.29, 40], ['professional_standing', 35, 35], ['firm_maturity', 25, 25]]);
    expect(result.compositeScore).toBe(100);
    expect(result.exposure).toMatchObject({ usageProfile: 'P3', sizeBand: 'Small', areaBand: 'High', level: 'E2' });
    expect(result.audit?.decisionRuleFired).toBe('auto_bind');
    if (result.outcome.type !== 'quote') throw new Error('expected a quote');
    expect(result.outcome.quote.limits.find(l => l.limit === 1_000_000)?.annualPremium).toBe(12707);
    expect(result.outcome.quote.conditions).toEqual([]);
  });
  it('refers on a knockout and gives no price anywhere', () => {
    const result = score({ ...legalWork, 'P3-2': one('P32-trust') });
    expect(result.outcome.type).toBe('schedule');
    expect(result.audit?.knockoutsFired).toEqual([{ questionId: 'P3-2', optionId: 'P32-trust', forced: 'REFERRAL' }]);
    expect(JSON.stringify(result.outcome)).not.toMatch(/premium|\$/i);
  });
  it('sends an expected claim to a senior underwriter', () => {
    const result = score({ ...legalWork, C1: many('C1-expected') });
    expect(result.outcome).toMatchObject({ type: 'schedule', schedule: { withWhom: 'senior underwriter' } });
  });
  it('takes the worst box of the claims checklist, not the sum', () => {
    const result = score({ ...legalWork, C1: many('C1-claim-2to5y', 'C1-claims-multi') });
    expect(result.audit?.questionsAsked.find(q => q.id === 'C1')?.pointsApplied).toBe(-12);
  });
  it('makes no E&O policy plus a claim a knockout, but neither alone', () => {
    expect(score({ ...legalWork, C2: one('C2-no') }).outcome.type).toBe('quote');
    expect(score({ ...legalWork, C1: many('C1-claim-2to5y') }).outcome.type).toBe('quote');
    expect(score({ ...legalWork, C2: one('C2-no'), C1: many('C1-claim-2to5y') }).audit?.decisionRuleFired).toBe('knockout');
  });
  it('routes a firm unsure of its claims to an underwriter', () => {
    expect(score({ ...legalWork, C1: many('C1-unsure') }).audit?.decisionRuleFired).toBe('route_to_human');
  });
  it('never binds a large firm in a high-risk area, whatever the score', () => {
    const result = score({ ...legalWork, F1: one('F1-76-150') });
    expect(result.exposure.level).toBe('E4');
    expect(result.audit?.decisionRuleFired).toBe('exposure_e4');
    expect(result.outcome.type).toBe('schedule');
  });
  it('lowers confidence on a contradiction with Layer 1 and on a missing size', () => {
    const contradicted = score({ ...legalWork, G1: many('G1-case-software'), G2: many('G2-review') });
    expect(contradicted.confidence.level).toBe('MEDIUM');
    expect(contradicted.confidence.contradictions[0]?.layer1Said).toContain('Harvey');
    const unsized = score({ ...legalWork, F1: one('F1-unsure') });
    expect(unsized.confidence.level).toBe('LOW');
    expect(unsized.outcome.type).toBe('schedule');
  });
  it('treats a claim of no tools against Layer 1’s sighting as LOW, not P0', () => {
    const result = score({ G1: many('G1-none'), G2: many('G2-nowhere'), C1: many('C1-none'), C2: one('C2-yes'), F1: one('F1-2-5'), B1: count(5) });
    expect(result.exposure.usageProfile).toBe('P3');
    expect(result.confidence.level).toBe('LOW');
    expect(result.audit?.decisionRuleFired).toBe('abandoned');
  });
  it('awards the verified P0 points to a firm with no automation that the website confirms', () => {
    const layer1 = fixtureResult();
    layer1.signals.website.W2_aiInServices = { found: false, tools: [], points: 0 };
    const result = score({ G1: many('G1-none'), G2: many('G2-nowhere'), C1: many('C1-none'), C2: one('C2-yes'), F1: one('F1-2-5'), B1: count(5),
      'P0-1': one('P01-no-plans'), 'P0-2': one('P02-own') }, layer1);
    expect(result.exposure.usageProfile).toBe('P0');
    expect(result.categories[0]?.layer2).toBe(43);
    expect(result.confidence.level).toBe('HIGH');
    expect(result.outcome.type).toBe('quote');
  });
  it('declines below the floor and still gives the booking link, never a number', () => {
    const layer1 = fixtureResult();
    for (const key of ['aiGovernance', 'professionalStanding', 'firmMaturity'] as const) layer1.preScore.categories[key].score = 0;
    const result = score({ ...legalWork, C1: many('C1-claim-2to5y'), C2: one('C2-no'), 'P3-1': one('P31-no-rule'), 'P3-2': one('P32-time'),
      'DG-1': one('DG1-unsure'), C3: one('C3-unsure'), 'P3-3': one('P33-none') }, layer1);
    // C2-no plus a claim is a knockout, which comes first; without it the score alone declines.
    expect(result.audit?.decisionRuleFired).toBe('knockout');
    const declined = score({ ...legalWork, C1: many('C1-claim-2to5y'), 'P3-1': one('P31-no-rule'), 'P3-2': one('P32-time'),
      'DG-1': one('DG1-unsure'), C3: one('C3-unsure'), 'P3-3': one('P33-none'), C2: one('C2-renewing') }, layer1);
    expect(declined.compositeScore).toBeLessThan(25);
    expect(declined.outcome).toMatchObject({ type: 'declined', declined: { bookingUrl: BOOKING, reassessAfterDays: 90 } });
    // The decline names no rule and no answer; its steps are improvements, never the firm's history (C1's claim, C3).
    const ids = declined.actionPlan.map(step => step.id);
    expect(ids).not.toContain('improve:C1');
    expect(ids).not.toContain('improve:C3');
    for (const step of declined.actionPlan) expect(step.title).not.toMatch(/\?$/);
    expect(JSON.stringify(declined.outcome)).not.toMatch(/claim|knock|floor|score|provisional|indicative/i);
  });
  it('words every step of the action plan as an improvement, and only questions about a practice have one', () => {
    const history = ['C1', 'C3', 'P2-3', 'PS-1', 'P0-1', 'P3-4'];
    for (const id of history) expect(BANK[id]?.improvement).toBeUndefined();
    for (const [id, question] of Object.entries(config.questions)) {
      if (!question.category || question.open || history.includes(id)) continue;
      const entries = id === 'P3-3' ? [BANK['P3-3a']!, BANK['P3-3b']!] : [BANK[id]!];
      for (const entry of entries) expect(entry.improvement?.title, id).toMatch(/^[A-Z][^?]*$/);
    }
  });
  it('binds with conditions in the band below auto-bind, listing at most three fixes from the answers', () => {
    const layer1 = fixtureResult();
    layer1.preScore.categories.aiGovernance.score = 0;
    layer1.preScore.categories.firmMaturity.score = 0;
    const result = score({ ...legalWork, 'P3-1': one('P31-most'), 'DG-1': one('DG1-agreement'), 'P3-3': one('P33-partner'), C3: one('C3-nearmiss') }, layer1);
    expect(result.compositeScore).toBeGreaterThanOrEqual(62);
    expect(result.compositeScore).toBeLessThan(78);
    if (result.outcome.type !== 'quote') throw new Error('expected a quote');
    // C3 (a near miss that reached no client) lost more points than P3-3, but it is the firm's history, not a fix: it is
    // never a condition. The next improvement takes its place.
    expect(result.outcome.quote.conditions.map(c => c.fromQuestion)).toEqual(['P3-1', 'P3-3', 'DG-1']);
    expect(result.outcome.quote.conditions[0]).toEqual({ what: BANK['P3-1']!.improvement!.title, why: BANK['P3-1']!.improvement!.detail,
      dueDays: 90, fromQuestion: 'P3-1' });
    for (const condition of result.outcome.quote.conditions) {
      expect(condition.what).not.toMatch(/\?$/);
      expect(condition.why).not.toMatch(/\?$/);
    }
    // The decision is the same: only the wording and the choice of steps changed.
    expect(result.audit?.decisionRuleFired).toBe('bind_with_conditions');
  });
  it('never lists the firm’s history as a condition, even when it lost the most points', () => {
    const layer1 = fixtureResult();
    layer1.preScore.categories.aiGovernance.score = 0;
    layer1.preScore.categories.firmMaturity.score = 0;
    const result = score({ ...legalWork, C1: many('C1-claim-2to5y'), C3: one('C3-nearmiss'), 'P3-1': one('P31-most') }, layer1);
    if (result.outcome.type !== 'quote') throw new Error(`expected a quote, got ${result.outcome.type}`);
    expect(result.audit?.decisionRuleFired).toBe('bind_with_conditions');
    // C1 and C3 lost more points than P3-1, yet only P3-1 is a fix the firm can make.
    expect(result.outcome.quote.conditions.map(c => c.fromQuestion)).toEqual(['P3-1']);
    expect(JSON.stringify(result.outcome.quote.conditions)).not.toMatch(/happened|claim|None of these|Never/i);
  });
  it('quotes with no condition when only the firm’s history kept it below auto-bind (the decision itself is unchanged)', () => {
    const layer1 = fixtureResult();
    layer1.preScore.categories.aiGovernance.score = 0;
    layer1.preScore.categories.firmMaturity.score = 0;
    const result = score({ ...legalWork, C1: many('C1-claim-2to5y'), C3: one('C3-nearmiss') }, layer1);
    expect(result.audit?.decisionRuleFired).toBe('bind_with_conditions');
    if (result.outcome.type !== 'quote') throw new Error('expected a quote');
    expect(result.outcome.quote.conditions).toEqual([]);
  });
  it('is deterministic and hides the underwriter’s notes from the firm', () => {
    expect(score(legalWork)).toEqual(score(legalWork));
    expect(publicResult(score(legalWork))).toMatchObject({ audit: null, underwriterSummary: null });
    expect(score(legalWork).underwriterSummary).toContain('Smith Law: usage profile P3');
  });
  it('scores a stored Layer 1 result of either contract version on the same scale', () => {
    const v3 = fixtureResult();
    v3.preScore.categories.aiGovernance = { ...v3.preScore.categories.aiGovernance, score: 26.29, max: 40 };
    v3.preScore.categories.professionalStanding = { ...v3.preScore.categories.professionalStanding, score: 35, max: 35 };
    v3.preScore.categories.firmMaturity = { ...v3.preScore.categories.firmMaturity, score: 25, max: 25 };
    expect(layer1Facts(v3, config).categories).toEqual(layer1Facts(fixtureResult(), config).categories);
  });
});

describe('payment plans (config 1.3.0)', () => {
  const terms = UNDERWRITING_CONFIG_1_3_0.payment!;
  it('adds the payment and policy blocks to 1.2.0 and changes nothing else', () => {
    for (const earlier of [UNDERWRITING_CONFIG_1_1_0, UNDERWRITING_CONFIG_1_2_0]) {
      expect(earlier.payment).toBeUndefined();
      expect(earlier.policy).toBeUndefined();
    }
    expect(config).toBe(UNDERWRITING_CONFIG_1_3_0);
    expect(terms).toEqual({ annual_discount_pct: 0.10, installment_count: 12, installment_surcharge_pct: 0, policy_term_days: 365 });
    expect(UNDERWRITING_CONFIG_1_3_0.policy).toEqual({ number_state: 'FL' });
    const { payment: _p, policy: _n, config_version: _v, _comment: _c, ...rest } = UNDERWRITING_CONFIG_1_3_0;
    const { config_version: _v1, _comment: _c1, ...before } = UNDERWRITING_CONFIG_1_2_0;
    expect(rest).toEqual(before);
    expect(validateConfig(UNDERWRITING_CONFIG_1_3_0).failures).toEqual([]);
  });
  it('rejects a payment block without a policy block, and the reverse', () => {
    const { policy: _policy, ...noPolicy } = UNDERWRITING_CONFIG_1_3_0;
    expect(UnderwritingConfig.safeParse(noPolicy).success).toBe(false);
    expect(UnderwritingConfig.safeParse({ ...UNDERWRITING_CONFIG_1_2_0, policy: { number_state: 'FL' } }).success).toBe(false);
  });
  it.each([1500, 10_000, 10_001, 10_855, 12_707, 99_999, 218_347, 1_000_003])('splits %i into instalments that add up exactly', total => {
    for (const count of [1, 2, 3, 7, 12]) {
      const { first, regular } = splitInstallments(total, count);
      expect(first + regular * (count - 1)).toBe(total);
      expect(first - regular).toBeGreaterThanOrEqual(0);
      expect(first - regular).toBeLessThan(count);
      if (total % count === 0) expect(first).toBe(regular);
    }
  });
  it('puts the rounding remainder on the first instalment, never the last', () => {
    expect(splitInstallments(10_001, 12)).toEqual({ first: 838, regular: 833 });
    expect(splitInstallments(12_000, 12)).toEqual({ first: 1000, regular: 1000 });
  });
  it('prices both plans of a premium that does not divide evenly', () => {
    expect(paymentPlans(10_001, terms)).toEqual([
      { id: 'annual', totalAmount: 9001, installmentCount: 1, installmentAmount: 9001, firstInstallmentAmount: 9001, savingsAmount: 1000 },
      { id: 'monthly', totalAmount: 10_001, installmentCount: 12, installmentAmount: 833, firstInstallmentAmount: 838, savingsAmount: 0 },
    ]);
  });
  it('applies a surcharge to the monthly plan and never shows it as a saving', () => {
    const [, monthly] = paymentPlans(10_000, { ...terms, installment_surcharge_pct: 0.05 });
    expect(monthly).toEqual({ id: 'monthly', totalAmount: 10_500, installmentCount: 12, installmentAmount: 875, firstInstallmentAmount: 875, savingsAmount: 0 });
  });
  it('rounds half up, whatever the binary form of the product', () => {
    expect(roundDollars(1234.5)).toBe(1235);
    expect(roundDollars(10_005 * 0.9)).toBe(9005); // 9004.5 in decimal, 9004.499999… in floating point
    expect(roundDollars(9000.9)).toBe(9001);
  });
  it('gives every limit of a quote its two plans, from the premium of that limit', () => {
    const result = score(legalWork);
    if (result.outcome.type !== 'quote') throw new Error('expected a quote');
    for (const limit of result.outcome.quote.limits) expect(limit.paymentOptions).toEqual(paymentPlans(limit.annualPremium, terms));
    expect(UnderwritingResult.safeParse(result).success).toBe(true);
  });
  it('leaves the payment plans out where binding is off, and nothing else of the quote', () => {
    const off = scoreUnderwriting({ config, layer1: fixtureResult(), answers: legalWork, assessmentId: 'as_test',
      completedAt: '2026-11-27T12:00:00.000Z', bookingUrl: BOOKING, binding: false });
    const on = score(legalWork);
    if (off.outcome.type !== 'quote' || on.outcome.type !== 'quote') throw new Error('expected a quote');
    expect(off.outcome.quote.limits.every(limit => !('paymentOptions' in limit))).toBe(true);
    expect(off).toEqual(underwriting.withoutPaymentOptions(on));
  });
  it('keeps a 1.2.0 quote without payment plans, as it was scored', () => {
    const result = scoreUnderwriting({ config: UNDERWRITING_CONFIG_1_2_0, layer1: fixtureResult(), answers: legalWork,
      assessmentId: 'as_test', completedAt: '2026-11-27T12:00:00.000Z', bookingUrl: BOOKING });
    if (result.outcome.type !== 'quote') throw new Error('expected a quote');
    expect(result.outcome.quote.limits.every(limit => !('paymentOptions' in limit))).toBe(true);
  });
  it('fails a config whose instalments fall under a dollar on the minimum premium', () => {
    const broken = { ...UNDERWRITING_CONFIG_1_3_0, payment: { ...terms, installment_count: 2000 } };
    expect(validateConfig(broken).failures.map(f => f.check)).toEqual(['payment-split']);
  });
});
