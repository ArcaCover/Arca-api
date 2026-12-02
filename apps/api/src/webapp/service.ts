import type { ActionItemView, ActionPlanResponse,
  ActivityPage, AdminAuditPage, AdminMetricsView, AdminOrgDetailView, AdminOrgView, AnalysisView,
  BillingView, ClaimResponse, CreateActionRequest, CreateOrgWithProfileRequest,
  DeletionRequestView, EmbeddedCheckoutResponse, EnrollRequest, EnrollResponse,
  InvitationView, InviteRequest, MeResponse, MemberView, OrgView, Permission, PlanView,
  Role, UpdateActionRequest, UpdatePlanRequest } from '@arca/contracts';
import type { AssessmentRepository } from '../assessment/repository.js';
import type { ScanRepository } from '../repositories/types.js';
import { AccountService } from './accounts.js';
import { AdminService } from './admin.js';
import { ActionPlanService } from './action-plan.js';
import { AuditNames } from './audit-names.js';
import { AuditTrail } from './audit-trail.js';
import type { AppUser } from './auth.js';
import type { AuthAdmin } from './auth-admin.js';
import type { BillingEvent, BillingProvider } from './billing.js';
import type { ReconcileReport, WebhookOutcome } from './billing-events.js';
import { BillingService } from './billing-service.js';
import { NO_INVITATION_NOTIFIER, type InvitationNotifier } from './invitation-email.js';
import { MembershipService } from './memberships.js';
import { OrgAccess } from './org-access.js';
import { OrganizationService } from './organizations.js';
import type { BillingApplyOutcome, OrganizationRecord, WebappRepository } from './types.js';

// Where they were before the split: the routes and the tests import them from here.
export { WebappFailure, type FailureCode } from './failure.js';
export { ACTOR_KIND_OF_ACTION } from './audit-names.js';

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
 * A facade while the webapp is split into one service per domain: what has moved (access control, the action plan, organizations, accounts, memberships, billing, admin) is delegated
 * to its own service, built here with only what it uses, so the routes and their tests do not change during the migration.
 */
export class WebappService {
  private readonly now: () => number;
  private readonly auditTrail: AuditTrail;
  private readonly access: OrgAccess;
  private readonly actionPlan: ActionPlanService;
  private readonly auditNames: AuditNames;
  private readonly organizations: OrganizationService;
  private readonly accounts: AccountService;
  private readonly memberships: MembershipService;
  private readonly billing: BillingService;
  private readonly admin: AdminService;

  constructor(private readonly deps: WebappServiceDeps) {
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
    this.admin = new AdminService({ access: this.access, orgs: repo, members: repo, analyses: repo, deletions: repo, subscriptions: repo,
      plans: repo, auditLog: repo, audit: this.auditTrail, auditNames: this.auditNames, memberships: this.memberships,
      actionPlan: this.actionPlan, billing: this.billing, provider: deps.billing, clock });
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

  /** ARCA's own panel: see AdminService. The reads take no user: their caller runs requirePlatformAdmin first. */
  listOrganizations(): Promise<AdminOrgView[]> {
    return this.admin.listOrganizations();
  }

  listDeletionRequests(): Promise<DeletionRequestView[]> {
    return this.admin.listDeletionRequests();
  }

  adminOrganization(id: string): Promise<AdminOrgDetailView> {
    return this.admin.adminOrganization(id);
  }

  adminAudit(page: { orgId?: string; before?: number; limit: number }): Promise<AdminAuditPage> {
    return this.admin.adminAudit(page);
  }

  adminMetrics(): Promise<AdminMetricsView> {
    return this.admin.adminMetrics();
  }

  reviewDeletion(admin: AppUser, id: string, decision: 'approve' | 'reject', note?: string): Promise<DeletionRequestView> {
    return this.admin.reviewDeletion(admin, id, decision, note);
  }

  listAllPlans(): Promise<PlanView[]> {
    return this.admin.listAllPlans();
  }

  updatePlan(admin: AppUser, code: string, patch: UpdatePlanRequest): Promise<PlanView> {
    return this.admin.updatePlan(admin, code, patch);
  }
}
