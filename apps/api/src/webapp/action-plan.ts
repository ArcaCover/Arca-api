import { randomUUID } from 'node:crypto';
import { can, type ActionItemView, type ActionPlanResponse, type ActionStatus, type AssessmentResult, type CreateActionRequest,
  type UpdateActionRequest } from '@arca/contracts';
import type { AssessmentRepository } from '../assessment/repository.js';
import type { ScanRepository } from '../repositories/types.js';
import type { AuditTrail } from './audit-trail.js';
import type { AppUser } from './auth.js';
import { UUID, isFinished, iso, timestampOf, type Clock, type FinishedScan } from './common.js';
import { CONFLICTS, fail, orConflict } from './failure.js';
import type { OrgAccess } from './org-access.js';
import { IneligibleAssignee, MAX_CUSTOM_ACTIONS, type ActionPatch, type ActionsRepository, type AnalysesRepository,
  type CustomActionRecord, type MembersRepository, type OrgAnalysisRecord, type ProfilesRepository } from './types.js';

// The action plan (DN-11 §4.2).
const ACTION_WRITES_PER_MINUTE = 60;
type ActionItem = AssessmentResult['actionPlan'][number];
type Tracked = { status: ActionStatus; assignee_user_id: string | null; due_date: string | null };
const TRACKED_FIELDS = ['status', 'assignee_user_id', 'due_date'] as const satisfies ReadonlyArray<keyof Tracked>;
const UNTOUCHED: Tracked = { status: 'todo', assignee_user_id: null, due_date: null };

// One answer whether the user exists or not, from the service's early check and from the write's own (DN-11 D11).
const ASSIGNEE_REFUSED = 'The assignee must be a member of the organization who can update actions';
/** The write checks the assignee again, against their role at that moment: a race the early check lost is the same 400. */
async function orIneligible<T>(write: Promise<T>): Promise<T> {
  try { return await write; } catch (error) {
    if (error instanceof IneligibleAssignee) throw fail('invalid_request', ASSIGNEE_REFUSED);
    throw error;
  }
}

// Public keys, split on their first two dots: `a.<scanId>.<actionKey>`, where the action key may hold more dots (improve:D1.1),
// and `c.<uuid>`. Anything else names no action. The uuid is checked here, so a SQL store never sees a malformed one.
const SCAN_ID = /^sc_[a-zA-Z0-9]+$/;
type ParsedKey = { source: 'assessment'; scanId: string; actionKey: string } | { source: 'custom'; id: string };
export function parseActionKey(key: string): ParsedKey | null {
  const [kind, head, ...rest] = key.split('.');
  if (kind === 'a' && head !== undefined && SCAN_ID.test(head) && rest.join('.') !== '') {
    return { source: 'assessment', scanId: head, actionKey: rest.join('.') };
  }
  if (kind === 'c' && head !== undefined && rest.length === 0 && UUID.test(head)) return { source: 'custom', id: head.toLowerCase() };
  return null;
}
const assessmentKey = (scanId: string, actionKey: string) => `a.${scanId}.${actionKey}`;
const customKey = (id: string) => `c.${id}`;

/** The current plan is the analysis whose assessment is completed and whose claim is the latest; the scan id breaks a tie. */
type CurrentPlan = { analysis: OrgAnalysisRecord; scan: FinishedScan; actions: ActionItem[] };
const laterClaim = (a: OrgAnalysisRecord, b: OrgAnalysisRecord) =>
  Date.parse(a.claimed_at) > Date.parse(b.claimed_at) || (Date.parse(a.claimed_at) === Date.parse(b.claimed_at) && a.scan_id > b.scan_id);
/** One action of the plan: an assessment action has a row only once something changed. */
type PlanEntry = { source: 'assessment'; scanId: string; item: ActionItem; row: (Tracked & { updated_at: string }) | null }
  | { source: 'custom'; row: CustomActionRecord };
const entryKey = (entry: PlanEntry) => entry.source === 'assessment' ? assessmentKey(entry.scanId, entry.item.id) : customKey(entry.row.id);
// What action.updated keeps of each side: the fields the change moved, in the contract's names.
const CONTRACT_NAMES = { status: 'status', assignee_user_id: 'assigneeUserId', due_date: 'dueDate' } as const;
const trackedData = (tracked: Tracked, fields: ReadonlyArray<keyof Tracked>) =>
  Object.fromEntries(fields.map(field => [CONTRACT_NAMES[field], tracked[field]]));

export type ActionPlanDeps = {
  access: OrgAccess;
  actions: ActionsRepository;
  analyses: Pick<AnalysesRepository, 'listAnalyses'>;
  /** Who may hold an action (D11). */
  members: Pick<MembersRepository, 'getMembership'>;
  /** The assignee's email. */
  profiles: Pick<ProfilesRepository, 'getProfile'>;
  audit: AuditTrail;
  scans: Pick<ScanRepository, 'get'>;
  assessments: Pick<AssessmentRepository, 'getByScan'>;
  clock: Clock;
};

/**
 * The organization's action plan (DN-11 §4.2): the current assessment's actions, tracked once something changes, and the
 * organization's own. Every method that receives the acting user checks its permission and the payment through OrgAccess.
 */
export class ActionPlanService {
  // When each user wrote to an action plan in the last minute. Per process, like the assessment's answer limit.
  private readonly actionWrites = new Map<string, number[]>();

  constructor(private readonly deps: ActionPlanDeps) {}

  /** The current plan and the organization's own actions (DN-11 §4.2). An action of the assessment nobody touched reads as todo. */
  async listActions(user: AppUser, orgId: string): Promise<ActionPlanResponse> {
    const { org } = await this.deps.access.authorize(user, orgId, 'org.read', { payment: true });
    const { plan, entries } = await this.planEntries(org.id);
    return { source: plan && { scanId: plan.scan.scan_id, domain: plan.scan.canonical_domain, claimedAt: iso(plan.analysis.claimed_at) },
      items: await Promise.all(entries.map(entry => this.actionView(entry))) };
  }

  /**
   * In a fixed order (DN-11 §4.2): the permission follows the fields sent, then the key, then the assignee. Sending the assignee or
   * the due date, even as null, takes actions.assign for the whole request: nothing is applied in part. A request that changes
   * nothing writes and audits nothing, and answers with the action as it is now.
   */
  async updateAction(user: AppUser, orgId: string, key: string, req: UpdateActionRequest): Promise<ActionItemView> {
    const assigns = req.assigneeUserId !== undefined || req.dueDate !== undefined;
    const { org } = await this.deps.access.authorize(user, orgId, assigns ? 'actions.assign' : 'actions.update', { payment: true });
    const target = await this.resolveAction(org.id, key);
    // An early answer that spends no write slot; the write checks the assignee again, which settles a race with a role change.
    if (typeof req.assigneeUserId === 'string') await this.requireAssignee(org.id, req.assigneeUserId);
    const before: Tracked = target.row ?? UNTOUCHED;
    // Only the fields sent that differ from what was read are written and audited. Another request may have changed the row since
    // the read: writing nothing else leaves its change in place, and the audit names no change this request did not make.
    const changes: Partial<Tracked> = {};
    if (req.status !== undefined && req.status !== before.status) changes.status = req.status;
    if (req.assigneeUserId !== undefined && req.assigneeUserId !== before.assignee_user_id) changes.assignee_user_id = req.assigneeUserId;
    if (req.dueDate !== undefined && req.dueDate !== before.due_date) changes.due_date = req.dueDate;
    const changed = TRACKED_FIELDS.filter(field => field in changes);
    // What was read may be stale by now; read again rather than answer with it.
    if (changed.length === 0) return this.actionView(await this.reread(org.id, target));
    this.checkActionWrites(user.userId);
    const at = this.timestamp();
    const patch: ActionPatch = { ...changes, updated_by: user.userId, updated_at: at };
    let row: Tracked;
    let written: PlanEntry;
    if (target.source === 'assessment') {
      // The first change creates the row. A row that exists by now, from an earlier change or from a request that raced this one,
      // only gets the patch.
      const upserted = await orIneligible(this.deps.actions.upsertAssessmentAction({ id: randomUUID(), org_id: org.id, source: 'assessment',
        scan_id: target.scanId, action_key: target.item.id, title: null, detail: null, domain: null, ...UNTOUCHED, ...patch,
        created_by: user.userId, created_at: at }, patch));
      row = upserted;
      written = { ...target, row: upserted };
    } else {
      const updated = await orIneligible(this.deps.actions.updateAction(org.id, target.row.id, patch));
      // Deleted by another request since it was read: nothing was written, so nothing is audited.
      if (!updated) throw fail('not_found', 'Action not found');
      if (updated.source !== 'custom') throw new Error('An action of the organization\'s own changed its source');
      row = updated;
      written = { source: 'custom', row: updated };
    }
    // Before is what this request read, after what its write left: the row as written, which may also hold another request's change.
    const title = target.source === 'assessment' ? target.item.title : target.row.title;
    await this.deps.audit.record(user.userId, org.id, 'action.updated', entryKey(target), { title, before: trackedData(before, changed),
      after: trackedData(row, changed) }, 'member');
    return this.actionView(written);
  }

  async createAction(user: AppUser, orgId: string, req: CreateActionRequest): Promise<ActionItemView> {
    const { org } = await this.deps.access.authorize(user, orgId, 'actions.assign', { payment: true });
    // An early answer that spends no write slot; the repository enforces the cap with the insert, which settles a race.
    if (await this.deps.actions.countCustomActions(org.id) >= MAX_CUSTOM_ACTIONS) throw fail('conflict', CONFLICTS.action_limit);
    this.checkActionWrites(user.userId);
    const at = this.timestamp();
    const action: CustomActionRecord = { id: randomUUID(), org_id: org.id, source: 'custom', scan_id: null, action_key: null,
      title: req.title, detail: req.detail || null, domain: req.domain ?? null, ...UNTOUCHED, created_by: user.userId, created_at: at,
      updated_by: user.userId, updated_at: at };
    // Created unassigned today, but the store checks any assignee it is given; its refusal stays the 400, never a 500.
    await orIneligible(orConflict(this.deps.actions.createCustomAction(action)));
    await this.deps.audit.record(user.userId, org.id, 'action.created', customKey(action.id), { title: action.title }, 'member');
    return this.actionView({ source: 'custom', row: action });
  }

  /** Only the organization's own actions are deleted; the assessment's only change status (DN-11 D13). */
  async deleteAction(user: AppUser, orgId: string, key: string): Promise<void> {
    const { org } = await this.deps.access.authorize(user, orgId, 'actions.assign', { payment: true });
    // Any assessment key gets the same answer, whatever plan it names, so the refusal says nothing about the plan.
    if (key.startsWith('a.')) throw fail('invalid_request', 'An action of the assessment cannot be deleted, only its status changed');
    const parsed = parseActionKey(key);
    const action = parsed?.source === 'custom' ? await this.deps.actions.getCustomAction(org.id, parsed.id) : null;
    if (!action) throw fail('not_found', 'Action not found');
    this.checkActionWrites(user.userId);
    // Two deletions that race both find the action; only the one that deleted it audits.
    if (!(await this.deps.actions.deleteCustomAction(org.id, action.id))) throw fail('not_found', 'Action not found');
    await this.deps.audit.record(user.userId, org.id, 'action.deleted', customKey(action.id), { title: action.title }, 'member');
  }

  /**
   * The status of every action of the organization's current plan and of its own, an untouched assessment action as todo. For
   * ARCA's metrics, which ask no permission: their caller is a platform admin.
   */
  async statuses(orgId: string): Promise<ActionStatus[]> {
    return (await this.planEntries(orgId)).entries.map(({ row }) => row?.status ?? 'todo');
  }

  /**
   * The title of an action an audit row names, of any plan, not only the current one: an older action keeps its title in the log.
   * Null when the key names no action this organization still has.
   */
  async titleOf(orgId: string, key: string): Promise<string | null> {
    const parsed = parseActionKey(key);
    if (!parsed) return null;
    if (parsed.source === 'custom') return (await this.deps.actions.getCustomAction(orgId, parsed.id))?.title ?? null;
    const assessment = await this.deps.assessments.getByScan(parsed.scanId);
    return assessment?.result?.actionPlan.find(action => action.id === parsed.actionKey)?.title ?? null;
  }

  /** The analysis behind the current plan, or null when no analysis of the organization has a completed assessment. */
  private async currentPlan(orgId: string): Promise<CurrentPlan | null> {
    let current: CurrentPlan | null = null;
    for (const analysis of await this.deps.analyses.listAnalyses(orgId)) {
      // Read live: org_analyses.assessment_id is fixed at the claim and goes stale when the assessment is completed later.
      const assessment = await this.deps.assessments.getByScan(analysis.scan_id);
      if (assessment?.status !== 'COMPLETED' || !assessment.result) continue;
      const scan = await this.deps.scans.get(analysis.scan_id);
      if (!scan || !isFinished(scan)) continue;
      if (!current || laterClaim(analysis, current.analysis)) current = { analysis, scan, actions: assessment.result.actionPlan };
    }
    return current;
  }

  /**
   * The current plan's actions in the assessment's order, then the organization's own, oldest first. The rows of an older plan
   * stay in the store but never show (D14).
   */
  private async planEntries(orgId: string): Promise<{ plan: CurrentPlan | null; entries: PlanEntry[] }> {
    const [plan, rows] = await Promise.all([this.currentPlan(orgId), this.deps.actions.listActions(orgId)]);
    const entries: PlanEntry[] = (plan?.actions ?? []).map(item => ({ source: 'assessment', scanId: plan!.scan.scan_id, item,
      row: rows.find(row => row.source === 'assessment' && row.scan_id === plan!.scan.scan_id && row.action_key === item.id) ?? null }));
    for (const row of rows) if (row.source === 'custom') entries.push({ source: 'custom', row });
    return { plan, entries };
  }

  /**
   * A key names an action only within this organization's current plan or its own actions (DN-11 §4.2). Anything else, a key of
   * another organization or of an older plan included, is not found.
   */
  private async resolveAction(orgId: string, key: string): Promise<PlanEntry> {
    const parsed = parseActionKey(key);
    const missing = () => fail('not_found', 'Action not found');
    if (!parsed) throw missing();
    if (parsed.source === 'custom') {
      const row = await this.deps.actions.getCustomAction(orgId, parsed.id);
      if (!row) throw missing();
      return { source: 'custom', row };
    }
    const plan = await this.currentPlan(orgId);
    const item = plan?.scan.scan_id === parsed.scanId ? plan.actions.find(action => action.id === parsed.actionKey) : undefined;
    if (!item) throw missing();
    return { source: 'assessment', scanId: parsed.scanId, item,
      row: await this.deps.actions.getAssessmentAction(orgId, parsed.scanId, item.id) };
  }

  /** Only someone who can mark an action may hold it (D11). One answer whether the user exists or not. */
  private async requireAssignee(orgId: string, userId: string) {
    const membership = await this.deps.members.getMembership(orgId, userId);
    if (!membership || !can(membership.role, 'actions.update')) throw fail('invalid_request', ASSIGNEE_REFUSED);
  }

  /** The action as the store holds it now. An action of the organization's own deleted meanwhile is not found. */
  private async reread(orgId: string, entry: PlanEntry): Promise<PlanEntry> {
    if (entry.source === 'assessment') {
      return { ...entry, row: await this.deps.actions.getAssessmentAction(orgId, entry.scanId, entry.item.id) };
    }
    const row = await this.deps.actions.getCustomAction(orgId, entry.row.id);
    if (!row) throw fail('not_found', 'Action not found');
    return { source: 'custom', row };
  }

  private async actionView(entry: PlanEntry): Promise<ActionItemView> {
    const { row } = entry;
    const tracking = { status: row?.status ?? 'todo', dueDate: row?.due_date ?? null, updatedAt: row ? iso(row.updated_at) : null,
      assignee: row?.assignee_user_id ? { userId: row.assignee_user_id, email: await this.profileEmail(row.assignee_user_id) } : null };
    return entry.source === 'assessment'
      ? { key: entryKey(entry), source: 'assessment', title: entry.item.title, detail: entry.item.detail, domain: entry.item.domain,
        pointsGain: entry.item.pointsGain, ...tracking }
      : { key: entryKey(entry), source: 'custom', title: entry.row.title, detail: entry.row.detail, domain: entry.row.domain, pointsGain: null,
        ...tracking };
  }

  /** At most 60 writes to action plans per user and minute (DN-11 §4.2). Each write takes its slot before it runs. */
  private checkActionWrites(userId: string) {
    const now = this.deps.clock();
    for (const [key, hits] of this.actionWrites) {
      const fresh = hits.filter(time => now - time < 60_000);
      if (fresh.length) this.actionWrites.set(key, fresh); else this.actionWrites.delete(key);
    }
    const hits = this.actionWrites.get(userId) ?? [];
    if (hits.length >= ACTION_WRITES_PER_MINUTE) throw fail('rate_limited', 'Too many changes to the action plan; try again in a minute');
    this.actionWrites.set(userId, [...hits, now]);
  }

  /** An assignee is always a member, and every member has a profile. */
  private async profileEmail(userId: string): Promise<string> {
    const profile = await this.deps.profiles.getProfile(userId);
    if (!profile?.email) throw new Error('Member without a profile');
    return profile.email;
  }

  private timestamp() { return timestampOf(this.deps.clock); }
}
