import type { AdminAuditPage, AdminMetricsView, AdminOrgDetailView, AdminOrgView, DeletionRequestView, PlanView,
  UpdatePlanRequest } from '@arca/contracts';
import type { ActionPlanService } from './action-plan.js';
import { actorKindOf, type AuditNames } from './audit-names.js';
import type { AuditTrail } from './audit-trail.js';
import type { AppUser } from './auth.js';
import type { BillingProvider } from './billing.js';
import { orUnavailable, type BillingService } from './billing-service.js';
import { asUuid, deletionView, iso, planView, timestampOf, type Clock } from './common.js';
import { fail, orConflict } from './failure.js';
import type { MembershipService } from './memberships.js';
import type { OrgAccess } from './org-access.js';
import { catalogModeOf, catalogPatchOf } from './plans.js';
import type { AnalysesRepository, AuditLog, BillingRepository, DeletionRequestsRepository, MembersRepository, OrganizationsRepository,
  PlansRepository } from './types.js';

export type AdminDeps = {
  /** The writes check the platform admin themselves; the reads leave it to their caller. */
  access: Pick<OrgAccess, 'requirePlatformAdmin'>;
  orgs: Pick<OrganizationsRepository, 'listOrganizations' | 'getOrganization'>;
  members: Pick<MembersRepository, 'listMembers'>;
  analyses: Pick<AnalysesRepository, 'listAnalyses'>;
  deletions: Pick<DeletionRequestsRepository, 'listDeletionRequests' | 'getPendingDeletionRequest' | 'getDeletionRequest'
    | 'reviewDeletionRequest'>;
  subscriptions: Pick<BillingRepository, 'getSubscription'>;
  plans: Pick<PlansRepository, 'listPlans' | 'getPlan' | 'updatePlan'>;
  auditLog: Pick<AuditLog, 'listAllAudit'>;
  audit: AuditTrail;
  auditNames: AuditNames;
  /** Members as the organization lists them, closed accounts left out. */
  memberships: Pick<MembershipService, 'memberViews'>;
  /** Each organization's current plan, for the metrics. */
  actionPlan: Pick<ActionPlanService, 'statuses'>;
  /** An approved deletion stops the charges. */
  billing: Pick<BillingService, 'cancelSubscription'>;
  /** A new price is created in the catalog of the key's mode. */
  provider: Pick<BillingProvider, 'createPrice' | 'mode'>;
  clock: Clock;
};

/**
 * ARCA's own panel (DN-10 §4.6, DN-11 §4.5): every organization, ARCA's audit, the metrics, the review of deletion requests and the
 * plans. The reads take no user: their caller runs requirePlatformAdmin first. The writes run it themselves, before anything else.
 */
export class AdminService {
  constructor(private readonly deps: AdminDeps) {}

  async listOrganizations(): Promise<AdminOrgView[]> {
    return Promise.all((await this.deps.orgs.listOrganizations()).map(async org => ({ id: org.id, name: org.name,
      billingStatus: org.billing_status, deleted: org.deleted_at !== null, members: (await this.deps.members.listMembers(org.id)).length })));
  }

  async listDeletionRequests(): Promise<DeletionRequestView[]> {
    return (await this.deps.deletions.listDeletionRequests()).map(deletionView);
  }

  /** A deleted organization is found too: ARCA keeps seeing what it deleted. */
  async adminOrganization(id: string): Promise<AdminOrgDetailView> {
    const orgId = asUuid(id);
    const org = orgId && await this.deps.orgs.getOrganization(orgId);
    if (!orgId || !org) throw fail('not_found', 'Organization not found');
    const pending = await this.deps.deletions.getPendingDeletionRequest(orgId);
    const members = await this.deps.memberships.memberViews(await this.deps.members.listMembers(orgId));
    return { id: org.id, name: org.name, domain: org.domain, billingStatus: org.billing_status, deleted: org.deleted_at !== null,
      createdAt: iso(org.created_at), planCode: (await this.deps.subscriptions.getSubscription(orgId))?.plan_code ?? null,
      analysisCount: (await this.deps.analyses.listAnalyses(orgId)).length, pendingDeletion: pending && deletionView(pending),
      members: members.map(({ email, role, joinedAt }) => ({ email, role, joinedAt })) };
  }

  /** ARCA's own audit, across organizations or of one. Unlike an organization's activity, it names ARCA staff too. */
  async adminAudit(page: { orgId?: string; before?: number; limit: number }): Promise<AdminAuditPage> {
    // An orgId that names no organization gives an empty page (DN-11 §4.5), one that is not even a UUID included.
    const orgId = page.orgId === undefined ? undefined : asUuid(page.orgId);
    if (orgId === null) return { events: [], nextBefore: null };
    const rows = await this.deps.auditLog.listAllAudit({ orgId, before: page.before, limit: page.limit + 1 });
    const shown = rows.slice(0, page.limit);
    const names = this.deps.auditNames.page();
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
    for (const org of await this.deps.orgs.listOrganizations()) {
      if (org.deleted_at !== null) { organizations.deleted++; continue; }
      organizations[org.billing_status]++;
      members += (await this.deps.members.listMembers(org.id)).length;
      analyses += (await this.deps.analyses.listAnalyses(org.id)).length;
      for (const status of await this.deps.actionPlan.statuses(org.id)) actions[status]++;
    }
    const pendingDeletionRequests = (await this.deps.deletions.listDeletionRequests()).filter(request => request.status === 'pending').length;
    return { organizations, members, analyses, pendingDeletionRequests, actions };
  }

  /** Approving marks the organization deleted and stops the subscription; the data stays (DN-10 §4.6). Rejecting only closes the request. */
  async reviewDeletion(admin: AppUser, id: string, decision: 'approve' | 'reject', note?: string): Promise<DeletionRequestView> {
    // Anyone but ARCA staff gets the 403 first, whatever id they send.
    await this.deps.access.requirePlatformAdmin(admin);
    const requestId = asUuid(id);
    const request = requestId && await this.deps.deletions.getDeletionRequest(requestId);
    if (!request) throw fail('not_found', 'Deletion request not found');
    if (request.status !== 'pending') throw fail('conflict', 'This deletion request was already reviewed');
    const status = decision === 'approve' ? 'approved' : 'rejected';
    const at = this.timestamp();
    // The review, the deletion mark and the audit are one step; the second of two reviews that race is the same 409 (DN-13 §5.4).
    await orConflict(this.deps.deletions.reviewDeletionRequest(request.id, status, admin.userId, note ?? null, at,
      this.deps.audit.actor(admin.userId, 'platform')));
    if (status === 'approved') await this.deps.billing.cancelSubscription(request.org_id);
    return deletionView({ ...request, status, reviewed_by: admin.userId, reviewed_at: at, review_note: note ?? null });
  }

  /** Inactive plans included; the caller runs requirePlatformAdmin first. */
  async listAllPlans(): Promise<PlanView[]> {
    return (await this.deps.plans.listPlans()).map(planView);
  }

  /**
   * The price lives in the plans table and in a catalog price (DN-13 §6.1): a new amount, currency or interval first creates the new
   * price at the provider (502, with the table untouched, when it does not answer), then points the plan at it, so the next checkout
   * charges it. Subscribers keep the price they pay (F2).
   */
  async updatePlan(admin: AppUser, code: string, patch: UpdatePlanRequest): Promise<PlanView> {
    await this.deps.access.requirePlatformAdmin(admin);
    const before = await this.deps.plans.getPlan(code);
    if (!before) throw fail('not_found', 'Plan not found');
    const price = { amountCents: patch.amountCents ?? before.amount_cents, currency: patch.currency ?? before.currency,
      interval: patch.interval ?? before.interval };
    const repriced = price.amountCents !== before.amount_cents || price.currency !== before.currency || price.interval !== before.interval;
    const catalog = repriced ? await orUnavailable(this.deps.provider.createPrice({ plan: before, ...price })) : null;
    // A field left undefined is not changed. The new price is written in the slot of the key's mode; the other mode's stays (DN-13 §21).
    await this.deps.plans.updatePlan(code, { name: patch.name, amount_cents: patch.amountCents, currency: patch.currency,
      interval: patch.interval, active: patch.active,
      ...catalogPatchOf(catalogModeOf(this.deps.provider.mode), { priceId: catalog?.priceId, productId: catalog?.productId }) });
    const after = (await this.deps.plans.getPlan(code))!;
    await this.deps.audit.record(admin.userId, null, 'plan.updated', code, { before, after }, 'platform');
    return planView(after);
  }

  private timestamp() { return timestampOf(this.deps.clock); }
}
