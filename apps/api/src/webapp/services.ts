import { newYorkDay, type AssessmentRepository } from '../assessment/repository.js';
import { PolicyPaymentsService } from './policy-payments.js';
import type { ScanRepository } from '../repositories/types.js';
import { AccountService } from './accounts.js';
import { ActionPlanService } from './action-plan.js';
import { AdminService } from './admin.js';
import { AuditNames } from './audit-names.js';
import { AuditTrail } from './audit-trail.js';
import type { AuthAdmin } from './auth-admin.js';
import type { BillingProvider } from './billing.js';
import { BillingService } from './billing-service.js';
import { NO_INVITATION_NOTIFIER, type InvitationNotifier } from './invitation-email.js';
import { MembershipService } from './memberships.js';
import { OrgAccess } from './org-access.js';
import { OrganizationService } from './organizations.js';
import type { WebappRepository } from './types.js';

export type WebappDeps = {
  repository: WebappRepository; scans: ScanRepository; assessments: AssessmentRepository; billing: BillingProvider;
  sessionSecret: string; appBaseUrl: string;
  /**
   * Creates and deletes Supabase Auth users (DN-13 §4.2, §4.8): the admin API in the real webapp, the in-memory one in the debug
   * modes. Only POST /auth/enroll and DELETE /me need it; compose always passes one.
   */
  authAdmin?: AuthAdmin;
  /** False for a scan that lives only in memory (an injected fault, DN-09 §5.5): it can never be claimed. */
  isDurableScan?: (scanId: string) => boolean;
  /** BINDING_ENABLED: lets an unpaid organization attach the analysis whose quote it buys (OrganizationService.attachAnalysis). */
  bindingEnabled?: boolean;
  now?: () => number;
  /** How each invitation reaches its invitee (DN-13 §4.6); none is told without one. */
  notifier?: InvitationNotifier;
};

/**
 * The private webapp (DN-10, DN-11, DN-13): one service per domain, all sharing one access rule (OrgAccess) and one audit trail.
 * Build it once per webapp and hand the same object to the routes, the reconciliation and the debug tools: BillingService keeps
 * each organization's billing work in one queue, and ActionPlanService the per-user write limit, both per instance.
 */
export type WebappServices = {
  access: OrgAccess;
  accounts: AccountService;
  organizations: OrganizationService;
  memberships: MembershipService;
  billing: BillingService;
  actionPlan: ActionPlanService;
  admin: AdminService;
  /** The payment of policies (Prompt 21), on the same provider and webhook as the platform subscription. */
  policies: PolicyPaymentsService;
  /** What the webapp was built on: its store, the scans and assessments it claims, the billing provider. */
  readonly deps: Readonly<WebappDeps>;
  /**
   * The same rules over the same store for the mock demo seed (DN-11 §4.6), which acts for no one: what a member's request would
   * audit is audited as the system's, with no user (§4.3). Its invitations, which it accepts itself, are sent to no one.
   */
  asSystem(): WebappServices;
};

/** The composition root of the webapp: each service gets, through its constructor, only what it uses. */
export function composeWebapp(deps: WebappDeps, options: { auditAsSystem?: boolean } = {}): WebappServices {
  const repo = deps.repository;
  const clock = deps.now ?? Date.now;
  const audit = new AuditTrail({ log: repo, clock, asSystem: options.auditAsSystem });
  // AccountService needs OrganizationService's view, which needs AccountService's ensureProfile: the callbacks below are read when
  // they are called, once everything is built.
  let accounts: AccountService;
  let memberships: MembershipService;
  const ensureProfile = (user: Parameters<AccountService['ensureProfile']>[0]) => accounts.ensureProfile(user);
  // A policy in force lets its organization in (Prompt 21), on the day of New York, the day a policy starts and ends.
  const policyInForce = (orgId: string) => deps.assessments.policyInForce(orgId, newYorkDay(clock()));
  const access = new OrgAccess({ orgs: repo, members: repo, admins: repo, ensureProfile, policyInForce });
  const actionPlan = new ActionPlanService({ access, actions: repo, analyses: repo, members: repo, profiles: repo, audit,
    scans: deps.scans, assessments: deps.assessments, clock });
  const auditNames = new AuditNames({ profiles: repo, orgs: repo, scans: deps.scans, actionPlan });
  const organizations = new OrganizationService({ access, orgs: repo, analyses: repo, claimTickets: repo, deletions: repo, audit,
    auditLog: repo, auditNames, scans: deps.scans, assessments: deps.assessments, sessionSecret: deps.sessionSecret,
    isDurableScan: deps.isDurableScan, bindingEnabled: deps.bindingEnabled, ensureProfile, clock });
  accounts = new AccountService({ profiles: repo, orgs: repo, admins: repo, organizations,
    enrollableInvitation: token => memberships.enrollableInvitation(token), authAdmin: deps.authAdmin, clock });
  memberships = new MembershipService({ access, members: repo, invitations: repo, orgs: repo, profiles: repo, organizations,
    ensureProfile, audit, notifier: deps.notifier ?? NO_INVITATION_NOTIFIER, appBaseUrl: deps.appBaseUrl, clock });
  const policies = new PolicyPaymentsService({ provider: deps.billing, store: repo, orgs: repo, analyses: repo, policies: deps.assessments,
    appBaseUrl: deps.appBaseUrl, clock });
  const billing = new BillingService({ access, orgs: repo, store: repo, plans: repo, audit, organizations, provider: deps.billing,
    appBaseUrl: deps.appBaseUrl, clock, policies: () => policies });
  const admin = new AdminService({ access, orgs: repo, members: repo, analyses: repo, deletions: repo, subscriptions: repo, plans: repo,
    auditLog: repo, audit, auditNames, memberships, actionPlan, billing, provider: deps.billing, clock });
  return { access, accounts, organizations, memberships, billing, actionPlan, admin, policies, deps,
    asSystem: () => composeWebapp({ ...deps, notifier: undefined }, { auditAsSystem: true }) };
}
