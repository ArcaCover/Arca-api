import type { ActionItemView, ActionPlanResponse,
  ActivityPage, AdminAuditPage, AdminMetricsView, AdminOrgDetailView, AdminOrgView, AnalysisView,
  AuditActorKind, BillingView, ClaimResponse, CreateActionRequest, CreateOrgWithProfileRequest,
  DeletionRequestView, EmbeddedCheckoutResponse, EnrollRequest, EnrollResponse,
  InvitationView, InviteRequest, MeResponse, MemberView, OrgView, Permission, PlanView,
  Role, UpdateActionRequest, UpdatePlanRequest } from '@arca/contracts';
import type { AssessmentRepository } from '../assessment/repository.js';
import type { ScanRepository } from '../repositories/types.js';
import { AccountService } from './accounts.js';
import { ActionPlanService } from './action-plan.js';
import { AuditNames, actorKindOf } from './audit-names.js';
import { AuditTrail } from './audit-trail.js';
import type { AppUser } from './auth.js';
import type { AuthAdmin } from './auth-admin.js';
import { BillingUnavailable, type BillingEvent, type BillingProvider } from './billing.js';
import type { ReconcileReport, WebhookOutcome } from './billing-events.js';
import { BillingService } from './billing-service.js';
import { asUuid, deletionView, iso, planView } from './common.js';
import { fail, orConflict } from './failure.js';
import { NO_INVITATION_NOTIFIER, type InvitationNotifier } from './invitation-email.js';
import { MembershipService } from './memberships.js';
import { OrgAccess } from './org-access.js';
import { OrganizationService } from './organizations.js';
import { catalogModeOf, catalogPatchOf } from './plans.js';
import type { AuditActor, BillingApplyOutcome, OrganizationRecord, WebappRepository } from './types.js';

// Where they were before the split: the routes and the tests import them from here.
export { WebappFailure, type FailureCode } from './failure.js';
export { ACTOR_KIND_OF_ACTION } from './audit-names.js';

/** Stripe did not answer: nothing was written (DN-13 §7.3). */
async function orUnavailable<T>(work: Promise<T>): Promise<T> {
  try { return await work; } catch (error) {
    if (error instanceof BillingUnavailable) throw fail('billing_unavailable', 'Payments are unavailable right now; try again in a minute');
    throw error;
  }
}

export type WebappServiceDeps = {
  repository: WebappRepository; scans: ScanRepository; assessments: AssessmentRepository; billing: BillingProvider;
  sessionSecret: string; appBaseUrl: string;
  /**
   * Creates and deletes Supabase Auth users (DN-13 §4.2, §4.8): the admin API in the real webapp, the in-memory one in the debug
   * modes. Only POST /auth/enroll and DELETE /me need it; compose always passes one.
   */
  authAdmin?: AuthAdmin;
  /** False for a scan that lives only in memory (an injected fault, DN-09 §5.5): it can never be claimed. */
  isDurableScan?: (scanId: string) => boolean;
  now?: () => number;
  /** How each invitation reaches its invitee (DN-13 §4.6); none is told without one. */
  notifier?: InvitationNotifier;
  /** Set only through asSystem(), for the mock demo seed. */
  auditAsSystem?: boolean;
};

/**
 * Every rule of the private webapp (DN-10, DN-11). The methods that receive the acting user check its permission and the
 * payment themselves; listAnalyses and listMembers receive only the organization, so their caller runs `authorize` first.
 *
 * A facade while the webapp is split into one service per domain: what has moved (access control, the action plan, organizations, accounts, memberships, billing) is delegated
 * to its own service, built here with only what it uses, so the routes and their tests do not change during the migration.
 */
export class WebappService {
  private readonly repo: WebappRepository;
  private readonly now: () => number;
  private readonly auditTrail: AuditTrail;
  private readonly access: OrgAccess;
  private readonly actionPlan: ActionPlanService;
  private readonly auditNames: AuditNames;
  private readonly organizations: OrganizationService;
  private readonly accounts: AccountService;
  private readonly memberships: MembershipService;
  private readonly billing: BillingService;

  constructor(private readonly deps: WebappServiceDeps) {
    this.repo = deps.repository;
    this.now = deps.now ?? Date.now;
    const repo = deps.repository;
    const clock = this.now;
    this.auditTrail = new AuditTrail({ log: repo, clock, asSystem: deps.auditAsSystem });
    this.access = new OrgAccess({ orgs: repo, members: repo, admins: repo, ensureProfile: user => this.accounts.ensureProfile(user) });
    this.actionPlan = new ActionPlanService({ access: this.access, actions: repo, analyses: repo, members: repo, profiles: repo,
      audit: this.auditTrail, scans: deps.scans, assessments: deps.assessments, clock });
    this.auditNames = new AuditNames({ profiles: repo, orgs: repo, scans: deps.scans, actionPlan: this.actionPlan });
    this.organizations = new OrganizationService({ access: this.access, orgs: repo, analyses: repo, claimTickets: repo, deletions: repo,
      audit: this.auditTrail, auditLog: repo, auditNames: this.auditNames, scans: deps.scans, assessments: deps.assessments,
      sessionSecret: deps.sessionSecret, isDurableScan: deps.isDurableScan, ensureProfile: user => this.accounts.ensureProfile(user), clock });
    this.accounts = new AccountService({ profiles: repo, orgs: repo, admins: repo, organizations: this.organizations,
      enrollableInvitation: token => this.memberships.enrollableInvitation(token), authAdmin: deps.authAdmin, clock });
    this.memberships = new MembershipService({ access: this.access, members: repo, invitations: repo, orgs: repo, profiles: repo,
      organizations: this.organizations, ensureProfile: user => this.accounts.ensureProfile(user), audit: this.auditTrail,
      notifier: deps.notifier ?? NO_INVITATION_NOTIFIER, appBaseUrl: deps.appBaseUrl, clock });
    this.billing = new BillingService({ access: this.access, orgs: repo, store: repo, plans: repo, audit: this.auditTrail,
      organizations: this.organizations, provider: deps.billing, appBaseUrl: deps.appBaseUrl, clock });
  }

  /**
   * The same rules over the same store for the mock demo seed (DN-11 §4.6), which acts for no one: what a member's request would
   * audit is audited as the system's, with no user (§4.3). Its invitations, which it accepts itself, are sent to no one.
   */
  asSystem(): WebappService {
    return new WebappService({ ...this.deps, auditAsSystem: true, notifier: undefined });
  }

  /** See OrgAccess.authorize. */
  authorize(user: AppUser, orgId: string, permission: Permission | null,
    opts: { payment: boolean }): Promise<{ org: OrganizationRecord; role: Role }> {
    return this.access.authorize(user, orgId, permission, opts);
  }

  /** See OrgAccess.requirePlatformAdmin. */
  requirePlatformAdmin(user: AppUser): Promise<void> {
    return this.access.requirePlatformAdmin(user);
  }

  /** The signed-in person: see AccountService. */
  me(user: AppUser): Promise<MeResponse> {
    return this.accounts.me(user);
  }

  enroll(req: EnrollRequest): Promise<EnrollResponse> {
    return this.accounts.enroll(req);
  }

  requireLiveAccount(user: AppUser): Promise<void> {
    return this.accounts.requireLiveAccount(user);
  }

  deleteAccount(user: AppUser): Promise<void> {
    return this.accounts.deleteAccount(user);
  }

  /** Claims, organizations, analyses, deletion requests and the activity: see OrganizationService. */
  issueClaim(scanToken: string): Promise<ClaimResponse> {
    return this.organizations.issueClaim(scanToken);
  }

  createOrganization(user: AppUser, req: CreateOrgWithProfileRequest): Promise<OrgView> {
    return this.organizations.createOrganization(user, req);
  }

  attachAnalysis(user: AppUser, orgId: string, claimId: string): Promise<AnalysisView> {
    return this.organizations.attachAnalysis(user, orgId, claimId);
  }

  orgView(user: AppUser, orgId: string): Promise<OrgView> {
    return this.organizations.orgView(user, orgId);
  }

  renameOrganization(user: AppUser, orgId: string, name: string): Promise<OrgView> {
    return this.organizations.renameOrganization(user, orgId, name);
  }

  /** `orgId` is the id `authorize` returned. */
  listAnalyses(orgId: string): Promise<AnalysisView[]> {
    return this.organizations.listAnalyses(orgId);
  }

  /** Members and invitations: see MembershipService. `orgId` is the id `authorize` returned. */
  listMembers(orgId: string): Promise<{ members: MemberView[]; invitations: InvitationView[] }> {
    return this.memberships.listMembers(orgId);
  }

  invite(actor: AppUser, orgId: string, req: InviteRequest): Promise<InvitationView> {
    return this.memberships.invite(actor, orgId, req);
  }

  revokeInvitation(actor: AppUser, orgId: string, invitationId: string): Promise<void> {
    return this.memberships.revokeInvitation(actor, orgId, invitationId);
  }

  acceptInvitation(user: AppUser, token: string): Promise<OrgView> {
    return this.memberships.acceptInvitation(user, token);
  }

  setRole(actor: AppUser, orgId: string, targetUserId: string, role: Role): Promise<MemberView> {
    return this.memberships.setRole(actor, orgId, targetUserId, role);
  }

  removeMember(actor: AppUser, orgId: string, targetUserId: string): Promise<void> {
    return this.memberships.removeMember(actor, orgId, targetUserId);
  }

  /** Paying for an organization: see BillingService. */
  checkout(actor: AppUser, orgId: string, planCode: string): Promise<{ url: string }> {
    return this.billing.checkout(actor, orgId, planCode);
  }

  embeddedCheckout(actor: AppUser, orgId: string, planCode: string): Promise<EmbeddedCheckoutResponse> {
    return this.billing.embeddedCheckout(actor, orgId, planCode);
  }

  portal(actor: AppUser, orgId: string): Promise<{ url: string }> {
    return this.billing.portal(actor, orgId);
  }

  syncCheckout(actor: AppUser, orgId: string, sessionId: string): Promise<OrgView> {
    return this.billing.syncCheckout(actor, orgId, sessionId);
  }

  billingView(user: AppUser, orgId: string): Promise<BillingView> {
    return this.billing.billingView(user, orgId);
  }

  get acceptsBillingWebhooks(): boolean { return this.billing.acceptsWebhooks; }

  billingWebhook(raw: string | Uint8Array, signature: string | undefined): Promise<WebhookOutcome> {
    return this.billing.webhook(raw, signature);
  }

  reconcileBilling(options: { windowMs?: number } = {}): Promise<ReconcileReport> { return this.billing.reconcile(options); }

  applyBillingEvent(event: BillingEvent): Promise<BillingApplyOutcome | 'unknown_org'> {
    return this.billing.applySimulatedEvent(event);
  }

  requestDeletion(actor: AppUser, orgId: string, reason: string): Promise<DeletionRequestView> {
    return this.organizations.requestDeletion(actor, orgId, reason);
  }

  /** The action plan (DN-11 §4.2): see ActionPlanService. */
  listActions(user: AppUser, orgId: string): Promise<ActionPlanResponse> {
    return this.actionPlan.listActions(user, orgId);
  }

  updateAction(user: AppUser, orgId: string, key: string, req: UpdateActionRequest): Promise<ActionItemView> {
    return this.actionPlan.updateAction(user, orgId, key, req);
  }

  createAction(user: AppUser, orgId: string, req: CreateActionRequest): Promise<ActionItemView> {
    return this.actionPlan.createAction(user, orgId, req);
  }

  deleteAction(user: AppUser, orgId: string, key: string): Promise<void> {
    return this.actionPlan.deleteAction(user, orgId, key);
  }

  activity(user: AppUser, orgId: string, page: { before?: number; limit: number }): Promise<ActivityPage> {
    return this.organizations.activity(user, orgId, page);
  }

  listPlans(): Promise<PlanView[]> {
    return this.billing.listPlans();
  }

  // The platform admin (DN-10 §4.6, DN-11 §4.5). The reads take no user: their caller runs requirePlatformAdmin first.
  async listOrganizations(): Promise<AdminOrgView[]> {
    return Promise.all((await this.repo.listOrganizations()).map(async org => ({ id: org.id, name: org.name, billingStatus: org.billing_status,
      deleted: org.deleted_at !== null, members: (await this.repo.listMembers(org.id)).length })));
  }

  async listDeletionRequests(): Promise<DeletionRequestView[]> {
    return (await this.repo.listDeletionRequests()).map(deletionView);
  }

  /** A deleted organization is found too: ARCA keeps seeing what it deleted. */
  async adminOrganization(id: string): Promise<AdminOrgDetailView> {
    const orgId = asUuid(id);
    const org = orgId && await this.repo.getOrganization(orgId);
    if (!orgId || !org) throw fail('not_found', 'Organization not found');
    const pending = await this.repo.getPendingDeletionRequest(orgId);
    const members = await this.memberships.memberViews(await this.repo.listMembers(orgId));
    return { id: org.id, name: org.name, domain: org.domain, billingStatus: org.billing_status, deleted: org.deleted_at !== null,
      createdAt: iso(org.created_at), planCode: (await this.repo.getSubscription(orgId))?.plan_code ?? null,
      analysisCount: (await this.repo.listAnalyses(orgId)).length, pendingDeletion: pending && deletionView(pending),
      members: members.map(({ email, role, joinedAt }) => ({ email, role, joinedAt })) };
  }

  /** ARCA's own audit, across organizations or of one. Unlike an organization's activity, it names ARCA staff too. */
  async adminAudit(page: { orgId?: string; before?: number; limit: number }): Promise<AdminAuditPage> {
    // An orgId that names no organization gives an empty page (DN-11 §4.5), one that is not even a UUID included.
    const orgId = page.orgId === undefined ? undefined : asUuid(page.orgId);
    if (orgId === null) return { events: [], nextBefore: null };
    const rows = await this.repo.listAllAudit({ orgId, before: page.before, limit: page.limit + 1 });
    const shown = rows.slice(0, page.limit);
    const names = this.auditNames.page();
    const events = await Promise.all(shown.map(async row => {
      const actorKind = actorKindOf(row);
      return { id: row.id, at: iso(row.created_at), orgId: row.org_id, orgName: row.org_id === null ? null : await names.org(row.org_id),
        actorKind, actorEmail: actorKind === 'system' || row.actor_user_id === null ? null : await names.email(row.actor_user_id),
        action: row.action, targetLabel: await names.target(row) };
    }));
    return { events, nextBefore: rows.length > page.limit ? shown.at(-1)!.seq : null };
  }

  /**
   * Counts only, never money. Members, analyses and actions are counted in the organizations that are not deleted, and the
   * actions over each one's current plan, an untouched assessment action as todo.
   */
  async adminMetrics(): Promise<AdminMetricsView> {
    const organizations = { pending_payment: 0, active: 0, past_due: 0, canceled: 0, deleted: 0 };
    const actions = { todo: 0, in_progress: 0, done: 0 };
    let members = 0, analyses = 0;
    for (const org of await this.repo.listOrganizations()) {
      if (org.deleted_at !== null) { organizations.deleted++; continue; }
      organizations[org.billing_status]++;
      members += (await this.repo.listMembers(org.id)).length;
      analyses += (await this.repo.listAnalyses(org.id)).length;
      for (const status of await this.actionPlan.statuses(org.id)) actions[status]++;
    }
    const pendingDeletionRequests = (await this.repo.listDeletionRequests()).filter(request => request.status === 'pending').length;
    return { organizations, members, analyses, pendingDeletionRequests, actions };
  }

  /** Approving marks the organization deleted and stops the subscription; the data stays (DN-10 §4.6). Rejecting only closes the request. */
  async reviewDeletion(admin: AppUser, id: string, decision: 'approve' | 'reject', note?: string): Promise<DeletionRequestView> {
    // Anyone but ARCA staff gets the 403 first, whatever id they send.
    await this.requirePlatformAdmin(admin);
    const requestId = asUuid(id);
    const request = requestId && await this.repo.getDeletionRequest(requestId);
    if (!request) throw fail('not_found', 'Deletion request not found');
    if (request.status !== 'pending') throw fail('conflict', 'This deletion request was already reviewed');
    const status = decision === 'approve' ? 'approved' : 'rejected';
    const at = this.timestamp();
    // The review, the deletion mark and the audit are one step; the second of two reviews that race is the same 409 (DN-13 §5.4).
    await orConflict(this.repo.reviewDeletionRequest(request.id, status, admin.userId, note ?? null, at, this.actor(admin.userId, 'platform')));
    if (status === 'approved') await this.billing.cancelSubscription(request.org_id);
    return deletionView({ ...request, status, reviewed_by: admin.userId, reviewed_at: at, review_note: note ?? null });
  }

  /** Inactive plans included; the caller runs requirePlatformAdmin first. */
  async listAllPlans(): Promise<PlanView[]> {
    return (await this.repo.listPlans()).map(planView);
  }

  /**
   * The price lives in the plans table and in a catalog price (DN-13 §6.1): a new amount, currency or interval first creates the new
   * price at the provider (502, with the table untouched, when it does not answer), then points the plan at it, so the next checkout
   * charges it. Subscribers keep the price they pay (F2).
   */
  async updatePlan(admin: AppUser, code: string, patch: UpdatePlanRequest): Promise<PlanView> {
    await this.requirePlatformAdmin(admin);
    const before = await this.repo.getPlan(code);
    if (!before) throw fail('not_found', 'Plan not found');
    const price = { amountCents: patch.amountCents ?? before.amount_cents, currency: patch.currency ?? before.currency,
      interval: patch.interval ?? before.interval };
    const repriced = price.amountCents !== before.amount_cents || price.currency !== before.currency || price.interval !== before.interval;
    const catalog = repriced ? await orUnavailable(this.deps.billing.createPrice({ plan: before, ...price })) : null;
    // A field left undefined is not changed. The new price is written in the slot of the key's mode; the other mode's stays (DN-13 §21).
    await this.repo.updatePlan(code, { name: patch.name, amount_cents: patch.amountCents, currency: patch.currency, interval: patch.interval,
      active: patch.active, ...catalogPatchOf(catalogModeOf(this.deps.billing.mode), { priceId: catalog?.priceId, productId: catalog?.productId }) });
    const after = (await this.repo.getPlan(code))!;
    await this.audit(admin.userId, null, 'plan.updated', code, { before, after }, 'platform');
    return planView(after);
  }

  /** See AuditTrail.record. */
  private audit(actor: string | null, orgId: string | null, action: string, target: string, data: Record<string, unknown>,
    actorKind: AuditActorKind): Promise<void> {
    return this.auditTrail.record(actor, orgId, action, target, data, actorKind);
  }

  /** See AuditTrail.actor. */
  private actor(actor: string | null, actorKind: AuditActorKind): AuditActor {
    return this.auditTrail.actor(actor, actorKind);
  }

  private timestamp() { return new Date(this.now()).toISOString(); }
}
