import type { ActionItemView, ActionPlanResponse,
  ActivityPage, AdminAuditPage, AdminMetricsView, AdminOrgDetailView, AdminOrgView, AnalysisView,
  BillingView, ClaimResponse, CreateActionRequest, CreateOrgWithProfileRequest,
  DeletionRequestView, EmbeddedCheckoutResponse, EnrollRequest, EnrollResponse,
  InvitationView, InviteRequest, MeResponse, MemberView, OrgView, Permission, PlanView,
  Role, UpdateActionRequest, UpdatePlanRequest } from '@arca/contracts';
import type { AccountService } from './accounts.js';
import type { AdminService } from './admin.js';
import type { ActionPlanService } from './action-plan.js';
import type { AppUser } from './auth.js';
import type { BillingEvent } from './billing.js';
import type { ReconcileReport, WebhookOutcome } from './billing-events.js';
import type { BillingService } from './billing-service.js';
import type { MembershipService } from './memberships.js';
import type { OrgAccess } from './org-access.js';
import type { OrganizationService } from './organizations.js';
import { composeWebapp, type WebappDeps } from './services.js';
import type { BillingApplyOutcome, OrganizationRecord } from './types.js';

// Where they were before the split: the routes and the tests import them from here.
export { WebappFailure, type FailureCode } from './failure.js';
export { ACTOR_KIND_OF_ACTION } from './audit-names.js';

export type WebappServiceDeps = WebappDeps & {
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
  private readonly access: OrgAccess;
  private readonly actionPlan: ActionPlanService;
  private readonly organizations: OrganizationService;
  private readonly accounts: AccountService;
  private readonly memberships: MembershipService;
  private readonly billing: BillingService;
  private readonly admin: AdminService;

  constructor(private readonly deps: WebappServiceDeps) {
    const services = composeWebapp(deps, { auditAsSystem: deps.auditAsSystem });
    this.access = services.access;
    this.actionPlan = services.actionPlan;
    this.organizations = services.organizations;
    this.accounts = services.accounts;
    this.memberships = services.memberships;
    this.billing = services.billing;
    this.admin = services.admin;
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
