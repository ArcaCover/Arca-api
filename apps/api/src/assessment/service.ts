import { randomUUID } from 'node:crypto';
import { AssessmentResult, AssessmentView, LegacyAssessmentResult, Policy, isUnderwritingResult, type AnswerValue, type IssuePolicyRequest,
  type RenderedQuestion } from '@arca/contracts';
import { DEMO_BANK, collectEvidence, planAssessment, reconcileAnswers, renderQuestions, rulesPlan, skippedQuestions,
  underwriting, validateAnswer, visibleQuestions, type AgentPlan, type QuestionBank } from '@arca/questions';
import { scoreAssessment } from '@arca/scoring';
import type { ScanRecord } from '../repositories/types.js';
import { isUnderwriting, type AnswerEvent, type AssessmentRecord, type AssessmentRepository, type AssessmentUpdate,
  type PolicyRecord, type UnderwritingSnapshot } from './repository.js';

/** Where a firm books an underwriter when the outcome is not a quote, until a dedicated calendar exists (DN-14 §3 decision 5). */
export const DEFAULT_BOOKING_URL = 'https://calendly.com/arcacover/discovery';
export const UNDERWRITING_INTRO = 'A few short questions about how your firm works. Most take one tap, and you can review every answer before you finish.';
// The record of a demo-bank assessment, which keeps the frozen bank and plan of the agent era.
type LegacyRecord = AssessmentRecord & { bank_snapshot: QuestionBank; plan: AgentPlan | null };
const legacy = (record: AssessmentRecord) => record as LegacyRecord;
type UnderwritingRecord = AssessmentRecord & { bank_snapshot: UnderwritingSnapshot };

export class AssessmentFailure extends Error {
  constructor(readonly code: 'scan_not_ready' | 'not_found' | 'invalid_answer' | 'not_visible' | 'incomplete' |
    'already_completed' | 'expired' | 'not_ready' | 'rate_limited' | 'conflict' | 'invalid_request' | 'pre_checkout_required', message: string,
    readonly status: 400 | 404 | 409 | 410 | 429 = 409) { super(message); }
}
/** The assessment already issued a policy with another limit or plan: answered 409 with that policy, never 200. */
export class PolicyExists extends Error {
  constructor(readonly policy: Policy) { super('This assessment already issued a policy with another limit or payment plan'); }
}
/**
 * Whether the assessment's quote can be bought where binding is on: completed, an underwriting quote, scored with a config that has
 * payment terms. The same conditions checkoutPolicy checks before it opens a payment, read here without throwing.
 */
export function isPurchasableQuote(record: AssessmentRecord | null): boolean {
  if (!record || record.status !== 'COMPLETED' || !record.result || !isUnderwriting(record)) return false;
  if (!isUnderwritingResult(record.result) || record.result.outcome.type !== 'quote') return false;
  const config = (record as UnderwritingRecord).bank_snapshot.config;
  return !!config.payment && !!config.policy;
}
/** The contract's view of a stored policy: pending ones have no number, no date of issue and no period yet. */
export function toPolicy(record: PolicyRecord): Policy {
  return Policy.parse({ policyId: record.id, policyNumber: record.policy_number, assessmentId: record.assessment_id,
    limitAmount: record.limit_amount, annualPremium: record.annual_premium, paymentOption: record.payment_option,
    totalAmount: record.total_amount, installmentCount: record.installment_count, installmentAmount: record.installment_amount,
    firstInstallmentAmount: record.first_installment_amount, effectiveFrom: record.effective_from, effectiveTo: record.effective_to,
    status: record.status, issuedAt: record.issued_at });
}
/**
 * The payment of a policy (Prompt 21), as the assessment sees it: implemented by the webapp's PolicyPaymentsService on its payment
 * provider (Stripe in the real webapp, the simulated one in the debug modes). Without it, as where no webapp is built, no policy can
 * be bought.
 */
export interface PolicyPayments {
  /** The organization that claimed the scan in the pre-checkout; null before it. */
  buyerOf(scanId: string): Promise<{ orgId: string } | null>;
  openCheckout(policy: PolicyRecord, payerEmail: string): Promise<{ sessionId: string; url: string; expiresAt: string }>;
  sessionState(sessionId: string): Promise<{ status: 'open' | 'complete' | 'expired' | null; paid: boolean; subscriptionId: string | null } | null>;
  /** Closes an open session; says `complete` when it was paid first. */
  expire(sessionId: string): Promise<'expired' | 'complete'>;
  /** Issues a policy whose payment was confirmed (idempotent: no second number). */
  settle(policyId: string, paid: { sessionId: string; subscriptionId: string | null }): Promise<{ issued: boolean; policy: PolicyRecord }>;
}
export type AssessmentAgent = Parameters<typeof planAssessment>[0]['agent'];
export type AssessmentServiceOptions = {
  repository: AssessmentRepository; now?: () => number; bank?: QuestionBank;
  agent?: AssessmentAgent; planningTimeoutMs?: number; maxWritesPerMinute?: number;
  /** Debug modes only: the agent for one scan's assessment, when it is not `agent`. */
  agentFor?: (scanId: string) => AssessmentAgent | undefined;
  /**
   * Which bank new assessments use. 'underwriting' is bank 4.0 (DN-14), what the app runs; 'demo' is the fixture bank the
   * older tests drive. A stored assessment always continues on the bank it started with.
   */
  engine?: 'underwriting' | 'demo';
  /** The payment of policies; absent where no webapp (and so no payment provider) is built. */
  payments?: PolicyPayments;
  underwriting?: { config?: underwriting.UnderwritingConfig; bookingUrl?: string;
    /**
     * BINDING_ENABLED: whether this deployment issues policies. Off (the default here, as in production) the quote carries no
     * payment plans and POST /policy answers 409; GET /policy still reads a policy that exists.
     */
    binding?: boolean;
    /** Debug modes only: the result keeps the underwriter's audit and summary, for the State panel. */
    exposeAudit?: boolean };
};
const SESSION_TTL_MS = 86_400_000;
const STALE_PLANNING_MS = 30_000;

export class AssessmentService {
  private readonly now: () => number;
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly answerHits = new Map<string, number[]>();
  constructor(private readonly options: AssessmentServiceOptions) { this.now = options.now ?? Date.now; }
  private timestamp() { return new Date(this.now()).toISOString(); }
  async start(scan: ScanRecord) {
    if (!['COMPLETED', 'PARTIAL'].includes(scan.status) || !scan.result) {
      throw new AssessmentFailure('scan_not_ready', 'Complete the scan before starting an assessment');
    }
    const existing = await this.options.repository.getByScan(scan.scan_id);
    if (existing) {
      return this.active(existing);
    }
    const expiresAt = Date.parse(scan.created_at) + SESSION_TTL_MS;
    if (this.now() >= expiresAt) throw new AssessmentFailure('expired', 'This scan session has expired', 410);
    const layer1 = structuredClone(scan.result);
    const assessmentId = `as_${randomUUID().replaceAll('-', '')}`;
    if (this.options.engine === 'underwriting' && !this.options.bank) {
      // No planning step: the selection is the config's, so the assessment is ready the moment it exists.
      const config = structuredClone(this.config());
      const facts = underwriting.layer1Facts(layer1, config);
      const { selection } = underwriting.reconcile(config, facts, {});
      const record = await this.options.repository.create({ id: assessmentId, scan_id: scan.scan_id,
        revision: 0, status: 'READY', bank_version: config.bank_version, bank_snapshot: { engine: 'underwriting', config },
        layer1_snapshot: layer1, evidence_snapshot: [], planner: 'rules', planner_model: null, prompt_version: null,
        plan: { engine: 'underwriting', configVersion: config.config_version, intro: UNDERWRITING_INTRO },
        rendered: selection.asked.map(id => underwriting.renderQuestion(config, facts, {}, id)), answers: {}, result: null,
        attested_at: null, created_at: this.timestamp(), updated_at: this.timestamp(), expires_at: new Date(expiresAt).toISOString(),
        completed_at: null, answer_write_count: 0 });
      return this.active(record);
    }
    const bank = structuredClone(this.options.bank ?? DEMO_BANK);
    const record = await this.options.repository.create({ id: assessmentId, scan_id: scan.scan_id,
      revision: 0, status: 'PLANNING', bank_version: bank.bankVersion, bank_snapshot: bank, layer1_snapshot: layer1,
      evidence_snapshot: collectEvidence(layer1), planner: 'rules', planner_model: null, prompt_version: null,
      plan: null, rendered: [], answers: {}, result: null, attested_at: null,
      created_at: this.timestamp(), updated_at: this.timestamp(), expires_at: new Date(expiresAt).toISOString(),
      completed_at: null, answer_write_count: 0 });
    // Only the winning creator dispatches the agent. Existing PLANNING records are repaired by
    // the bounded rules-only recovery, avoiding duplicate paid planning on repeated creates.
    if (record.id === assessmentId && record.status === 'PLANNING') this.schedule(record);
    return this.active(record);
  }
  async get(id: string) {
    const record = await this.options.repository.get(id);
    if (!record) throw new AssessmentFailure('not_found', 'Assessment not found', 404);
    return this.active(record);
  }
  private async active(record: AssessmentRecord): Promise<AssessmentRecord> {
    // Results are immutable after completion. Capability-token expiry still protects every HTTP read.
    if (record.status === 'EXPIRED') throw new AssessmentFailure('expired', 'This assessment session has expired', 410);
    if (this.now() >= Date.parse(record.expires_at)) {
      if (record.status === 'COMPLETED') throw new AssessmentFailure('expired', 'This assessment session has expired', 410);
      const expired = await this.options.repository.commit(record.id, record.revision, { status: 'EXPIRED', updated_at: this.timestamp() });
      if (!expired) {
        const fresh = await this.options.repository.get(record.id);
        if (fresh && fresh.revision !== record.revision) return this.active(fresh);
      }
      throw new AssessmentFailure('expired', 'This assessment session has expired', 410);
    }
    return record;
  }
  private schedule(record: AssessmentRecord, recovery = false) {
    if (this.jobs.has(record.id)) return;
    const job = Promise.resolve().then(() => this.prepare(record, recovery)).catch(error => {
      // Leave a persistence failure in PLANNING. Recovery can safely retry from the persisted snapshots.
      console.error('[assessment] planning failed', record.id, error instanceof Error ? error.message : 'Unknown error');
    });
    this.jobs.set(record.id, job);
    void job.finally(() => { if (this.jobs.get(record.id) === job) this.jobs.delete(record.id); });
  }
  private config() { return this.options.underwriting?.config ?? underwriting.UNDERWRITING_CONFIG; }
  private async prepare(record: AssessmentRecord, recovery: boolean) {
    if (isUnderwriting(record)) return;
    if (this.now() >= Date.parse(record.expires_at)) { await this.active(record).catch(error => {
      if (!(error instanceof AssessmentFailure && error.code === 'expired')) throw error;
    }); return; }
    const { bank_snapshot: bank, layer1_snapshot: layer1, evidence_snapshot: evidence } = legacy(record);
    const fallback = () => ({ plan: rulesPlan(bank, layer1, evidence), planner: 'rules' as const, model: null, promptVersion: null });
    let planned: Awaited<ReturnType<typeof planAssessment>>;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      planned = recovery ? fallback() : await Promise.race([
        planAssessment({ bank, layer1, evidence, agent: this.options.agentFor?.(record.scan_id) ?? this.options.agent, timeoutMs: this.options.planningTimeoutMs ?? 15_000 }),
        new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new Error('Assessment planning timed out')),
          this.options.planningTimeoutMs ?? 15_000); timeout.unref(); }),
      ]);
    } catch { planned = fallback(); }
    finally { if (timeout) clearTimeout(timeout); }
    const fresh = await this.options.repository.get(record.id);
    if (!fresh || fresh.status !== 'PLANNING' || fresh.revision !== record.revision) return;
    if (this.now() >= Date.parse(fresh.expires_at)) { await this.active(fresh).catch(error => {
      if (!(error instanceof AssessmentFailure && error.code === 'expired')) throw error;
    }); return; }
    await this.options.repository.commit(record.id, record.revision, {
      status: 'READY', plan: planned.plan, planner: planned.planner, planner_model: planned.model,
      prompt_version: planned.promptVersion, rendered: renderQuestions(bank, planned.plan, layer1, {}, evidence), updated_at: this.timestamp(),
    });
  }
  async recoverInterrupted() {
    const records = await this.options.repository.planningBefore(new Date(this.now() - STALE_PLANNING_MS).toISOString());
    for (const record of records) this.schedule(record, true);
    await this.drain();
  }
  async drain() { while (this.jobs.size) await Promise.all([...this.jobs.values()]); }
  /** The assessment once the planning that start() dispatched for it has ended, whichever way. */
  async planned(id: string) {
    await this.jobs.get(id);
    return this.get(id);
  }
  /** Bank 4.0's questions under the given answers, and those answers reconciled to them. */
  private underwritingState(record: UnderwritingRecord, answers = record.answers) {
    const config = record.bank_snapshot.config;
    const facts = underwriting.layer1Facts(record.layer1_snapshot, config);
    return { config, facts, ...underwriting.reconcile(config, facts, answers) };
  }
  private currentQuestions(record: AssessmentRecord): RenderedQuestion[] {
    if (!record.plan) return [];
    const ids = isUnderwriting(record) ? this.underwritingState(record).selection.asked
      : visibleQuestions(legacy(record).bank_snapshot, legacy(record).plan!, record.layer1_snapshot, record.answers).map(question => question.id);
    return ids.map(id => {
      const rendered = record.rendered.find(question => question.id === id);
      if (!rendered) throw new Error('Missing rendered assessment snapshot');
      return rendered;
    });
  }
  view(record: AssessmentRecord): AssessmentView {
    const questions = this.currentQuestions(record);
    const answered = questions.filter(question => record.answers[question.id] !== undefined).length;
    return AssessmentView.parse({ assessmentId: record.id, scanId: record.scan_id, status: record.status,
      bankVersion: record.bank_version, bankStatus: isUnderwriting(record) ? 'PROVISIONAL' : 'DEMO', planner: record.plan ? record.planner : null,
      intro: record.plan?.intro ?? null, expiresAt: new Date(record.expires_at).toISOString(), sessionScope: 'CURRENT_TAB_24H',
      questions, answers: record.answers,
      skipped: isUnderwriting(record) ? [] : skippedQuestions(legacy(record).bank_snapshot, record.layer1_snapshot),
      progress: { answered, total: questions.length }, estimatedMinutes: Math.ceil(Math.max(0, questions.length - answered) / 2) });
  }
  private checkWriteLimit(id: string) {
    const now = this.now();
    for (const [key, hits] of this.answerHits) {
      const fresh = hits.filter(time => now - time < 60_000);
      if (fresh.length) this.answerHits.set(key, fresh); else this.answerHits.delete(key);
    }
    const hits = this.answerHits.get(id) ?? [];
    if (hits.length >= (this.options.maxWritesPerMinute ?? 120)) throw new AssessmentFailure('rate_limited', 'Too many answer updates; try again in a minute', 429);
    this.answerHits.set(id, [...hits, now]);
  }
  async save(id: string, questionId: string, answer: AnswerValue) {
    this.checkWriteLimit(id);
    return this.mutate(id, record => {
      if (record.status === 'COMPLETED') throw new AssessmentFailure('already_completed', 'This assessment is already complete');
      if (!record.plan || !['READY', 'IN_PROGRESS'].includes(record.status)) throw new AssessmentFailure('not_ready', 'The assessment is not ready');
      if (record.answer_write_count >= 1000) throw new AssessmentFailure('rate_limited', 'Assessment answer update limit reached', 429);
      if (isUnderwriting(record)) return this.saveUnderwriting(record, questionId, answer);
      const { bank_snapshot: bank, plan } = legacy(record);
      const question = visibleQuestions(bank, plan!, record.layer1_snapshot, record.answers).find(item => item.id === questionId);
      if (!question) throw new AssessmentFailure('not_visible', 'This question is not currently visible');
      if (!validateAnswer(question, answer)) throw new AssessmentFailure('invalid_answer', 'The answer is not valid for this question', 400);
      const answers = reconcileAnswers(bank, plan!, record.layer1_snapshot, { ...record.answers, [questionId]: answer });
      const shown = renderQuestions(bank, plan!, record.layer1_snapshot, answers, record.evidence_snapshot);
      const rendered = [...record.rendered, ...shown.filter(item => !record.rendered.some(existing => existing.id === item.id))];
      const exact = record.rendered.find(item => item.id === questionId);
      if (!exact) throw new Error('Missing rendered answer snapshot');
      const events: AnswerEvent[] = [{ question_id: questionId, answer, kind: 'saved',
        suggested: sameAnswer(exact.suggestedAnswer, answer), rendered: exact, created_at: this.timestamp() }];
      for (const oldId of Object.keys(record.answers)) if (answers[oldId] === undefined) {
        const previous = record.rendered.find(item => item.id === oldId);
        if (!previous) throw new Error('Missing invalidated answer snapshot');
        events.push({ question_id: oldId, answer: null, kind: 'invalidated', suggested: false, rendered: previous, created_at: this.timestamp() });
      }
      return { update: { status: 'IN_PROGRESS', answers, rendered, answer_write_count: record.answer_write_count + 1,
        updated_at: this.timestamp() }, events };
    });
  }
  /**
   * Bank 4.0: the answer must be to a question asked now and one of its own options. A change to G1 or G2 can change the
   * profile and so the questions: answers to questions no longer asked are invalidated, each with its event, and questions
   * newly asked are rendered once and kept as rendered.
   */
  private saveUnderwriting(record: UnderwritingRecord, questionId: string, answer: AnswerValue): { update: AssessmentUpdate; events: AnswerEvent[] } {
    const before = this.underwritingState(record);
    if (!before.selection.asked.includes(questionId)) throw new AssessmentFailure('not_visible', 'This question is not currently visible');
    if (!underwriting.validUnderwritingAnswer(before.config, questionId, answer)) throw new AssessmentFailure('invalid_answer', 'The answer is not valid for this question', 400);
    const after = this.underwritingState(record, { ...before.answers, [questionId]: answer });
    const answers = after.answers;
    const rendered = [...record.rendered, ...after.selection.asked.filter(id => !record.rendered.some(item => item.id === id))
      .map(id => underwriting.renderQuestion(after.config, after.facts, answers, id))];
    const exact = rendered.find(item => item.id === questionId);
    if (!exact) throw new Error('Missing rendered answer snapshot');
    const events: AnswerEvent[] = [{ question_id: questionId, answer, kind: 'saved', suggested: false, rendered: exact, created_at: this.timestamp() }];
    for (const oldId of Object.keys(record.answers)) if (answers[oldId] === undefined) {
      const previous = record.rendered.find(item => item.id === oldId);
      if (!previous) throw new Error('Missing invalidated answer snapshot');
      events.push({ question_id: oldId, answer: null, kind: 'invalidated', suggested: false, rendered: previous, created_at: this.timestamp() });
    }
    return { update: { status: 'IN_PROGRESS', answers, rendered, answer_write_count: record.answer_write_count + 1,
      updated_at: this.timestamp() }, events };
  }
  /** What the firm receives: bank 4.0's result without the underwriter's audit and summary, except in the debug modes. */
  presented(result: AssessmentResult): AssessmentResult {
    if (!('outcome' in result)) return result;
    // A result stored while binding was on loses its plans once it is off, so no deployment ever shows what it cannot issue.
    const shown = this.binding() ? result : underwriting.withoutPaymentOptions(result);
    return this.options.underwriting?.exposeAudit ? shown : underwriting.publicResult(shown);
  }
  private binding() { return this.options.underwriting?.binding ?? false; }
  async complete(id: string): Promise<AssessmentResult> {
    const record = await this.mutate(id, current => {
      if (current.status === 'COMPLETED') return null;
      if (!current.plan || !['READY', 'IN_PROGRESS'].includes(current.status)) throw new AssessmentFailure('not_ready', 'The assessment is not ready');
      const completedAt = this.timestamp();
      let result: AssessmentResult;
      if (isUnderwriting(current)) {
        const state = this.underwritingState(current);
        if (state.selection.profile === null || state.selection.asked.some(id => !state.answers[id])) {
          throw new AssessmentFailure('incomplete', 'Answer every visible question before completing');
        }
        result = AssessmentResult.parse(underwriting.scoreUnderwriting({ config: state.config, layer1: current.layer1_snapshot,
          answers: state.answers, assessmentId: current.id, completedAt, binding: this.binding(),
          bookingUrl: this.options.underwriting?.bookingUrl ?? DEFAULT_BOOKING_URL }));
      } else {
        const { bank_snapshot: bank, plan } = legacy(current);
        const visible = visibleQuestions(bank, plan!, current.layer1_snapshot, current.answers);
        if (visible.some(question => !current.answers[question.id] || !validateAnswer(question, current.answers[question.id]!))) {
          throw new AssessmentFailure('incomplete', 'Answer every visible question before completing');
        }
        result = LegacyAssessmentResult.parse(scoreAssessment({ assessmentId: current.id, layer1: current.layer1_snapshot,
          bank, answers: current.answers, completedAt }));
      }
      return { update: { status: 'COMPLETED', result, attested_at: completedAt, completed_at: completedAt, updated_at: completedAt }, events: [] };
    });
    if (!record.result) throw new Error('Completed assessment is missing its result');
    return this.presented(record.result);
  }
  async result(id: string) {
    const record = await this.get(id);
    if (record.status !== 'COMPLETED' || !record.result) throw new AssessmentFailure('incomplete', 'Complete the assessment before requesting its result');
    return this.presented(record.result);
  }
  /**
   * The policy of the assessment, pending or issued; 404 when it has none. A pending policy whose checkout the provider already
   * reports paid is issued here, before the webhook arrives: the confirmation page polls this, so a slow webhook never leaves the
   * firm looking at an unpaid policy it paid for.
   */
  async policy(id: string): Promise<Policy> {
    await this.get(id);
    let stored = await this.options.repository.policy(id);
    if (!stored) throw new AssessmentFailure('not_found', 'This assessment has no policy', 404);
    if (stored.status === 'pending_payment' && stored.checkout_session_id && this.options.payments) {
      stored = (await this.settleIfPaid(stored)) ?? stored;
    }
    return toPolicy(stored);
  }
  /**
   * Opens the payment of the assessment's quote (Prompt 21): validates the request as the issue did (BINDING_ENABLED, a completed
   * quote, an offered limit), recomputes every amount from the frozen config, keeps one pending policy record for the assessment, and
   * sends the firm to a Checkout Session. The policy is issued only when the payment is confirmed, by the webhook (or the read above).
   * The organization that pays is the one that claimed the scan in the pre-checkout: before it, 409 pre_checkout_required.
   *
   * Again with the same terms: an issued policy comes back with no new session; a pending one with its open session, or a new one on
   * the same record when that session expired. Another limit or plan: an issued policy throws PolicyExists (409, with the policy); a
   * pending one takes the new terms and a new session, its open one closed first.
   */
  async checkoutPolicy(id: string, request: IssuePolicyRequest, payerEmail: string)
    : Promise<{ created: boolean; checkoutUrl: string | null; policy: Policy }> {
    const record = await this.get(id);
    // The server defends itself, whatever the front shows: no policy is sold where binding is off (production, until a carrier).
    if (!this.binding()) throw new AssessmentFailure('conflict', 'Policies cannot be issued from this assessment');
    if (record.status !== 'COMPLETED' || !record.result) throw new AssessmentFailure('incomplete', 'Complete the assessment before buying its policy');
    if (!isUnderwriting(record) || !isUnderwritingResult(record.result) || record.result.outcome.type !== 'quote') {
      throw new AssessmentFailure('conflict', 'Only an assessment whose outcome is a quote issues a policy');
    }
    const config = record.bank_snapshot.config;
    if (!config.payment || !config.policy) {
      // Scored with a config before payment terms (1.1.0, 1.2.0): the message names no internal version, it may reach a screen.
      throw new AssessmentFailure('conflict', 'This quote has no payment options, so no policy can be issued from it');
    }
    const payments = this.options.payments;
    if (!payments) throw new AssessmentFailure('conflict', 'Policies cannot be paid for on this server');
    let existing = await this.options.repository.policy(id);
    // A pending policy whose session was paid in the meantime is issued first, so its terms are the ones that hold.
    if (existing?.status === 'pending_payment' && existing.checkout_session_id) existing = (await this.settleIfPaid(existing)) ?? existing;
    const sameTerms = (policy: PolicyRecord) => policy.limit_amount === request.limitAmount && policy.payment_option === request.paymentOption;
    if (existing && existing.status !== 'pending_payment') {
      if (!sameTerms(existing)) throw new PolicyExists(toPolicy(existing));
      return { created: false, checkoutUrl: null, policy: toPolicy(existing) };
    }
    const buyer = await payments.buyerOf(record.scan_id);
    if (!buyer) throw new AssessmentFailure('pre_checkout_required', 'Create the firm\'s account before paying for its policy');
    if (!record.result.outcome.quote.limits.some(entry => entry.limit === request.limitAmount)) {
      throw new AssessmentFailure('invalid_request', `The quote offers no limit of ${request.limitAmount}`, 400);
    }
    // Replayed from the frozen config, Layer 1 and answers: never from the request, and checked against what the firm was shown.
    const state = this.underwritingState(record);
    const replayed = underwriting.scoreUnderwriting({ config, layer1: record.layer1_snapshot, answers: state.answers,
      assessmentId: record.id, completedAt: record.result.completedAt,
      bookingUrl: this.options.underwriting?.bookingUrl ?? DEFAULT_BOOKING_URL });
    const quoted = record.result.outcome.quote.limits.find(entry => entry.limit === request.limitAmount)!;
    const priced = replayed.outcome.type === 'quote' ? replayed.outcome.quote.limits.find(entry => entry.limit === request.limitAmount) : undefined;
    if (!priced || priced.annualPremium !== quoted.annualPremium) throw new Error(`Assessment ${record.id} no longer replays to the premium it quoted`);
    const plan = underwriting.paymentPlans(priced.annualPremium, config.payment).find(option => option.id === request.paymentOption)!;
    // Other terms on a pending policy: its open session is closed first, so the firm never holds two payable sessions.
    if (existing?.checkout_session_id && !sameTerms(existing) && await payments.expire(existing.checkout_session_id) === 'complete') {
      const paid = await this.settleIfPaid(existing);
      if (paid) throw new PolicyExists(toPolicy(paid));
    }
    const opened = await this.options.repository.openPendingPolicy({ assessment_id: record.id, scan_id: record.scan_id, org_id: buyer.orgId,
      limit_amount: request.limitAmount, annual_premium: priced.annualPremium, payment_option: plan.id, total_amount: plan.totalAmount,
      installment_count: plan.installmentCount, installment_amount: plan.installmentAmount, first_installment_amount: plan.firstInstallmentAmount,
      config_version: config.config_version, bank_version: config.bank_version, number_state: config.policy.number_state,
      policy_term_days: config.payment.policy_term_days, at: this.timestamp() });
    let policy = opened.policy;
    if (policy.status !== 'pending_payment') {
      // Issued by a payment that landed between the read and here.
      if (!sameTerms(policy)) throw new PolicyExists(toPolicy(policy));
      return { created: false, checkoutUrl: null, policy: toPolicy(policy) };
    }
    // The open session of the same terms is handed out again; a closed, expired or unknown one is replaced on the same record.
    if (policy.checkout_session_id && policy.checkout_url && policy.checkout_expires_at && Date.parse(policy.checkout_expires_at) > this.now()) {
      const session = await payments.sessionState(policy.checkout_session_id);
      if (session?.status === 'open') return { created: opened.created, checkoutUrl: policy.checkout_url, policy: toPolicy(policy) };
    }
    const checkout = await payments.openCheckout(policy, payerEmail);
    policy = await this.options.repository.setPolicyCheckout(policy.id, { session_id: checkout.sessionId, url: checkout.url,
      expires_at: checkout.expiresAt });
    return { created: opened.created, checkoutUrl: policy.status === 'pending_payment' ? checkout.url : null, policy: toPolicy(policy) };
  }
  /** Issues a pending policy whose session the provider reports paid; null when it was not paid (or the session is unknown). */
  private async settleIfPaid(policy: PolicyRecord): Promise<PolicyRecord | null> {
    const payments = this.options.payments;
    if (!payments || !policy.checkout_session_id) return null;
    const session = await payments.sessionState(policy.checkout_session_id);
    if (session?.status !== 'complete' || !session.paid) return null;
    return (await payments.settle(policy.id, { sessionId: policy.checkout_session_id, subscriptionId: session.subscriptionId })).policy;
  }
  private async mutate(id: string, build: (record: AssessmentRecord) => { update: AssessmentUpdate; events: AnswerEvent[] } | null) {
    for (let attempt = 0; attempt < 12; attempt++) {
      const record = await this.get(id);
      const change = build(record);
      if (!change) return record;
      const committed = await this.options.repository.commit(id, record.revision, change.update, change.events);
      if (committed) return committed;
    }
    throw new AssessmentFailure('conflict', 'The assessment changed while saving; reload and retry');
  }
}
function sameAnswer(a: AnswerValue | null, b: AnswerValue) {
  if (!a || a.kind !== b.kind) return false;
  if (a.kind === 'options' && b.kind === 'options') return JSON.stringify([...a.optionIds].sort()) === JSON.stringify([...b.optionIds].sort());
  return JSON.stringify(a) === JSON.stringify(b);
}
