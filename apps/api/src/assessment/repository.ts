import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AnswerValue, AssessmentEvidence, AssessmentResult, AssessmentStatus, Layer1Result, RenderedQuestion } from '@arca/contracts';
import type { QuestionBank, planAssessment, underwriting } from '@arca/questions';

/** Bank 4.0 freezes its config in the record, as the demo bank froze itself: a stored assessment is replayed from it. */
export type UnderwritingSnapshot = { engine: 'underwriting'; config: underwriting.UnderwritingConfig };
export type UnderwritingPlan = { engine: 'underwriting'; configVersion: string; intro: string };
export type AssessmentPlan = Awaited<ReturnType<typeof planAssessment>>['plan'] | UnderwritingPlan;
export type AssessmentRecord = {
  id: string; scan_id: string; revision: number; status: AssessmentStatus;
  bank_version: string; bank_snapshot: QuestionBank | UnderwritingSnapshot; layer1_snapshot: Layer1Result; evidence_snapshot: AssessmentEvidence[];
  planner: 'agent' | 'rules'; planner_model: string | null; prompt_version: string | null;
  plan: AssessmentPlan | null; rendered: RenderedQuestion[]; answers: Record<string, AnswerValue>;
  result: AssessmentResult | null; attested_at: string | null; created_at: string; updated_at: string;
  expires_at: string; completed_at: string | null; answer_write_count: number;
};
export const isUnderwriting = (record: Pick<AssessmentRecord, 'bank_snapshot'>): record is AssessmentRecord & { bank_snapshot: UnderwritingSnapshot } =>
  'engine' in record.bank_snapshot && record.bank_snapshot.engine === 'underwriting';
export type AnswerEvent = {
  question_id: string; answer: AnswerValue | null; kind: 'saved' | 'invalidated';
  suggested: boolean; rendered: RenderedQuestion; created_at: string;
};
export type AssessmentUpdate = Partial<Pick<AssessmentRecord,
  'status' | 'planner' | 'planner_model' | 'prompt_version' | 'plan' | 'rendered' | 'answers' |
  'result' | 'attested_at' | 'updated_at' | 'completed_at' | 'answer_write_count'>>;
/** A row of `policies` (supabase/migrations/20261203000000_policies.sql). */
export type PolicyRecord = {
  id: string; policy_number: string; assessment_id: string; scan_id: string; limit_amount: number; annual_premium: number;
  payment_option: 'annual' | 'monthly'; total_amount: number; installment_count: number; installment_amount: number;
  first_installment_amount: number; effective_from: string; effective_to: string; status: 'issued' | 'cancelled';
  config_version: string; bank_version: string; issued_at: string;
};
/** What the API sends to issue a policy: every amount, never the number, which the store assigns. */
export type PolicyIssue = Omit<PolicyRecord, 'id' | 'policy_number' | 'status'> & { number_state: string };
export interface AssessmentRepository {
  /** Unique scan_id makes even simultaneous create requests return the same assessment. */
  create(record: AssessmentRecord): Promise<AssessmentRecord>;
  get(id: string): Promise<AssessmentRecord | null>;
  getByScan(scanId: string): Promise<AssessmentRecord | null>;
  /** A revision mismatch returns null. State changes and all audit events commit together. */
  commit(id: string, revision: number, update: AssessmentUpdate, events?: AnswerEvent[]): Promise<AssessmentRecord | null>;
  planningBefore(before: string): Promise<AssessmentRecord[]>;
  /** The policy an assessment issued, or null. */
  policy(assessmentId: string): Promise<PolicyRecord | null>;
  /**
   * Issues the assessment's policy, or returns the one it already issued (`created: false`), atomically: two simultaneous
   * calls get the same policy. The store numbers it; the caller never does.
   */
  issuePolicy(issue: PolicyIssue): Promise<{ created: boolean; policy: PolicyRecord }>;
  /**
   * Until when a declined assessment holds the domain from a new scan: its completion plus the `reassessAfterDays` its own
   * result carries, the latest across the domain's declined assessments; null when none holds it.
   */
  declinedUntil(canonicalDomain: string): Promise<string | null>;
}
const mutable = new Set(['status', 'planner', 'planner_model', 'prompt_version', 'plan', 'rendered', 'answers',
  'result', 'attested_at', 'updated_at', 'completed_at', 'answer_write_count']);

/** The latest end of a reassessment window among these assessments: what public.declined_until computes in the database. */
export function latestDeclinedUntil(records: AssessmentRecord[]): string | null {
  const ends = records.flatMap(record => {
    const result = record.result;
    if (record.status !== 'COMPLETED' || !record.completed_at || !result || !('outcome' in result) || result.outcome.type !== 'declined') return [];
    return [Date.parse(record.completed_at) + result.outcome.declined.reassessAfterDays * 86_400_000];
  });
  return ends.length ? new Date(Math.max(...ends)).toISOString() : null;
}

/** Deliberately ephemeral. Reusing this object survives an app recreation, never a process restart. */
export class InMemoryAssessmentRepository implements AssessmentRepository {
  private readonly records = new Map<string, AssessmentRecord>();
  private readonly byScan = new Map<string, string>();
  readonly events: Array<AnswerEvent & { assessment_id: string }> = [];
  private readonly policies = new Map<string, PolicyRecord>();
  /**
   * Stands in for public.policy_number_seq in mock mode and the tests only: wherever a database exists, the database numbers.
   * Deterministic: it starts at 1 and the debug reset starts it again, so the same steps after a reset give the same numbers
   * (the demo recording depends on it). A store that shares another's sequence (mock's overlay) numbers from that one.
   */
  constructor(private readonly policySequence: { next: number } = { next: 1 }) {}
  /** Forgets everything, the policy sequence included. The debug reset uses it; production never calls it. */
  clear(): void { this.records.clear(); this.byScan.clear(); this.events.length = 0; this.policies.clear(); this.policySequence.next = 1; }
  /** The sequence, for a second store that must not number a policy the first one already numbered. */
  get sequence() { return this.policySequence; }
  async create(record: AssessmentRecord) {
    const existing = this.byScan.get(record.scan_id);
    if (existing) return structuredClone(this.records.get(existing)!);
    if (this.records.has(record.id)) throw new Error('Duplicate assessment ID');
    if (record.revision !== 0 || record.answer_write_count !== 0 || Object.keys(record.answers).length) throw new Error('New assessment must have no answer history');
    this.records.set(record.id, structuredClone(record)); this.byScan.set(record.scan_id, record.id);
    return structuredClone(record);
  }
  async get(id: string) { return structuredClone(this.records.get(id) ?? null); }
  async getByScan(scanId: string) { return this.get(this.byScan.get(scanId) ?? ''); }
  async commit(id: string, revision: number, update: AssessmentUpdate, events: AnswerEvent[] = []) {
    const record = this.records.get(id);
    if (!record || record.revision !== revision || ['COMPLETED', 'EXPIRED', 'FAILED'].includes(record.status)) return null;
    if (Object.keys(update).some(key => !mutable.has(key))) throw new Error('Immutable assessment field');
    if (record.plan !== null && update.plan !== undefined && JSON.stringify(record.plan) !== JSON.stringify(update.plan)) {
      throw new Error('Assessment plan is immutable');
    }
    if (record.plan !== null && (update.planner !== undefined && update.planner !== record.planner ||
      update.planner_model !== undefined && update.planner_model !== record.planner_model ||
      update.prompt_version !== undefined && update.prompt_version !== record.prompt_version)) throw new Error('Planner audit is immutable');
    if (update.rendered && (JSON.stringify(update.rendered.slice(0, record.rendered.length)) !== JSON.stringify(record.rendered) ||
      new Set(update.rendered.map(question => question.id)).size !== update.rendered.length)) throw new Error('Rendered questions are immutable');
    const currentAnswers = update.answers ?? record.answers;
    const currentRendered = update.rendered ?? record.rendered;
    if (new Set(events.map(event => event.question_id)).size !== events.length) throw new Error('Duplicate answer event');
    for (const event of events) {
      if (JSON.stringify(currentRendered.find(question => question.id === event.question_id)) !== JSON.stringify(event.rendered)) {
        throw new Error('Answer event must retain the exact rendered question');
      }
      if (event.kind === 'saved' ? event.answer === null || JSON.stringify(currentAnswers[event.question_id]) !== JSON.stringify(event.answer)
        : event.answer !== null || currentAnswers[event.question_id] !== undefined || record.answers[event.question_id] === undefined) {
        throw new Error('Answer event must match the committed answer');
      }
    }
    for (const questionId of new Set([...Object.keys(record.answers), ...Object.keys(currentAnswers)])) {
      if (JSON.stringify(record.answers[questionId]) !== JSON.stringify(currentAnswers[questionId]) &&
        !events.some(event => event.question_id === questionId)) throw new Error('Every answer change requires an audit event');
    }
    if (update.status === 'COMPLETED' && (!record.plan || !update.result || !update.attested_at || !update.completed_at)) {
      throw new Error('Completed assessment requires a plan, result and attestation');
    }
    const saves = events.filter(event => event.kind === 'saved').length;
    const count = update.answer_write_count ?? record.answer_write_count;
    if (saves > 1 || count !== record.answer_write_count + saves || count > 1000) throw new Error('Invalid assessment answer write count');
    const next = structuredClone({ ...record, ...update, revision: revision + 1 });
    // No await between compare, record replacement and audit append: one atomic in-process operation.
    const audit = structuredClone(events).map(event => ({ ...event, assessment_id: id }));
    this.records.set(id, next);
    this.events.push(...audit);
    return structuredClone(next);
  }
  async planningBefore(before: string) {
    return structuredClone([...this.records.values()].filter(record => record.status === 'PLANNING' && record.updated_at < before));
  }
  async declinedUntil(canonicalDomain: string) {
    return latestDeclinedUntil([...this.records.values()].filter(record => record.layer1_snapshot.domain === canonicalDomain));
  }
  async policy(assessmentId: string) { return structuredClone(this.policies.get(assessmentId) ?? null); }
  async issuePolicy({ number_state: state, ...issue }: PolicyIssue) {
    // No await before the write: the check and the insert are one in-process step, as the database's lock makes them one there.
    const existing = this.policies.get(issue.assessment_id);
    if (existing) return { created: false, policy: structuredClone(existing) };
    const assessment = this.records.get(issue.assessment_id);
    if (!assessment) throw new Error('Unknown assessment');
    if (assessment.status !== 'COMPLETED') throw new Error('Only a completed assessment issues a policy');
    if (assessment.scan_id !== issue.scan_id) throw new Error('Policy scan does not match its assessment');
    if (!/^[A-Z]{2}$/.test(state)) throw new Error('Invalid policy number state');
    const year = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric' }).format(new Date(issue.issued_at));
    const policy: PolicyRecord = { ...issue, id: randomUUID(), status: 'issued',
      policy_number: `ARCA-${state}-${year}-${String(this.policySequence.next++).padStart(6, '0')}` };
    this.policies.set(issue.assessment_id, policy);
    return { created: true, policy: structuredClone(policy) };
  }
}

/** Durable writes use a PostgreSQL row lock/CAS and append audit events in the same RPC transaction. */
export class SupabaseAssessmentRepository implements AssessmentRepository {
  constructor(private readonly client: SupabaseClient) {}
  async create(record: AssessmentRecord): Promise<AssessmentRecord> {
    const { data, error } = await this.client.rpc('create_assessment', { p_record: record });
    if (error || !data) throw new Error('Unable to create assessment', { cause: error });
    return data as AssessmentRecord;
  }
  async get(id: string): Promise<AssessmentRecord | null> {
    const { data, error } = await this.client.from('assessments').select('*').eq('id', id).maybeSingle();
    if (error) throw new Error('Unable to read assessment', { cause: error });
    return data;
  }
  async getByScan(scanId: string): Promise<AssessmentRecord | null> {
    const { data, error } = await this.client.from('assessments').select('*').eq('scan_id', scanId).maybeSingle();
    if (error) throw new Error('Unable to read assessment', { cause: error });
    return data;
  }
  async commit(id: string, revision: number, update: AssessmentUpdate, events: AnswerEvent[] = []): Promise<AssessmentRecord | null> {
    const { data, error } = await this.client.rpc('update_assessment', { p_id: id, p_revision: revision, p_update: update, p_events: events });
    if (error) throw new Error('Unable to commit assessment', { cause: error });
    return data as AssessmentRecord | null;
  }
  async planningBefore(before: string): Promise<AssessmentRecord[]> {
    const { data, error } = await this.client.from('assessments').select('*').eq('status', 'PLANNING').lt('updated_at', before).limit(100);
    if (error) throw new Error('Unable to recover assessments', { cause: error });
    return data ?? [];
  }
  async declinedUntil(canonicalDomain: string): Promise<string | null> {
    const { data, error } = await this.client.rpc('declined_until', { p_domain: canonicalDomain });
    if (error) throw new Error('Unable to read the reassessment window', { cause: error });
    // Postgres prints the instant its own way; the caller compares instants, so it gets ISO.
    return data ? new Date(data as string).toISOString() : null;
  }
  async policy(assessmentId: string): Promise<PolicyRecord | null> {
    const { data, error } = await this.client.from('policies').select('*').eq('assessment_id', assessmentId).maybeSingle();
    if (error) throw new Error('Unable to read policy', { cause: error });
    return data;
  }
  async issuePolicy(issue: PolicyIssue): Promise<{ created: boolean; policy: PolicyRecord }> {
    const { data, error } = await this.client.rpc('issue_policy', { p_policy: issue });
    if (error || !data) throw new Error('Unable to issue policy', { cause: error });
    return data as { created: boolean; policy: PolicyRecord };
  }
}
