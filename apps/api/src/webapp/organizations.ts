import { randomUUID } from 'node:crypto';
import { ATTORNEY_COUNT_MAX, PolicyView, ATTORNEY_COUNT_MIN, US_STATES, attorneyRangeOf, type ActivityEventView, type ActivityPage,
  type AnalysisView, type ClaimPrefill, type ClaimResponse, type CreateOrgWithProfileRequest,
  type DeletionRequestView, type OrgProfileInput, type OrgView, type Role } from '@arca/contracts';
import { underwriting } from '@arca/questions';
import type { AssessmentRecord, AssessmentRepository } from '../assessment/repository.js';
import { isPurchasableQuote, toPolicy } from '../assessment/service.js';
import { verifySessionToken } from '../auth/session-token.js';
import type { ScanRecord, ScanRepository } from '../repositories/types.js';
import { actorKindOf, changeOf, type AuditNames } from './audit-names.js';
import type { AuditTrail } from './audit-trail.js';
import type { AppUser } from './auth.js';
import { deletionView, isExpired, isFinished, iso, sameEmail, secretToken, sha256, timestampIn, timestampOf, type Clock,
  type FinishedScan } from './common.js';
import { CONFLICTS, fail, orConflict } from './failure.js';
import type { OrgAccess } from './org-access.js';
import type { AnalysesRepository, AuditLog, AuditRecord, ClaimTicketsRepository, DeletionRequestRecord, DeletionRequestsRepository,
  OrgAnalysisRecord, OrganizationRecord, OrganizationsRepository, OrgProfileRecord } from './types.js';

const CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The attorney count the quote was priced on: the firm's answer to B1 in its completed bank 4.0 assessment. Null without a
 * completed assessment, or for one whose config did not ask B1 (before 1.2.0).
 */
export function pricedAttorneyCount(assessment: AssessmentRecord | null): number | null {
  if (!assessment || assessment.status !== 'COMPLETED') return null;
  const answer = assessment.answers.B1;
  return answer?.kind === 'number' && Number.isInteger(answer.value) ? answer.value : null;
}
const withinBounds = (count: number | null) => count !== null && Number.isInteger(count) && count >= ATTORNEY_COUNT_MIN && count <= ATTORNEY_COUNT_MAX
  ? count : null;
const usStateOf = (state: string | null) => (US_STATES as readonly string[]).includes(state ?? '') ? state as ClaimPrefill['state'] : null;

/** What the pre-checkout fills in from the scan's Layer 1 result and, once completed, the assessment (0.7.0). Unknown is null. */
export function claimPrefill(scan: FinishedScan, assessment: AssessmentRecord | null): ClaimPrefill {
  const { identity, multipliers, signals } = scan.result;
  const priced = withinBounds(pricedAttorneyCount(assessment));
  // An estimate when the firm has not answered B1: the team the website shows, or else the attorneys the Bar matched.
  const barMatched = signals.bar.attorneys?.filter(match => match.attorney !== null).length ?? 0;
  const estimate = withinBounds(signals.website.W5_teamSize) ?? withinBounds(barMatched || null);
  return {
    firmName: identity?.firmName ?? null, addressStreet: identity?.addressStreet ?? null, city: identity?.city ?? null,
    // multipliers.jurisdiction.state is set only when a Bar match certified the licence in that state.
    state: usStateOf(multipliers.jurisdiction.state), phone: identity?.phone ?? null,
    attorneyCount: priced ?? estimate, attorneyCountSource: priced !== null ? 'assessment' : estimate !== null ? 'estimate' : null,
  };
}

/** The pre-checkout's profile as its row (DN-13 §19): written once, with the organization, by the person who creates it. */
const profileRecord = (orgId: string, userId: string, profile: OrgProfileInput, at: string): OrgProfileRecord => ({ org_id: orgId,
  contact_name: profile.contactName, contact_role: profile.contactRole, contact_phone: profile.phone ?? null, legal_name: profile.legalName,
  ein: profile.ein ?? null, address_line1: profile.billingAddress.line1, address_city: profile.billingAddress.city,
  address_state: profile.billingAddress.state, address_postal_code: profile.billingAddress.postalCode, address_country: 'US',
  // The band follows the exact count when there is one: a form of 0.6.1 sends the band alone.
  attorney_range: profile.attorneyCount !== undefined ? attorneyRangeOf(profile.attorneyCount) : profile.attorneyRange!,
  attorney_count: profile.attorneyCount ?? null, practice_states: [...profile.practiceStates], created_by: userId, created_at: at, updated_at: at });

export type OrganizationDeps = {
  access: OrgAccess;
  orgs: Pick<OrganizationsRepository, 'createOrganization' | 'updateOrganizationName'>;
  analyses: AnalysesRepository;
  claimTickets: ClaimTicketsRepository;
  /** A deletion request is made here; ARCA's staff review it (AdminService). The view shows whether one is pending. */
  deletions: Pick<DeletionRequestsRepository, 'createDeletionRequest' | 'getPendingDeletionRequest'>;
  audit: AuditTrail;
  auditLog: Pick<AuditLog, 'listAudit'>;
  auditNames: AuditNames;
  scans: Pick<ScanRepository, 'get'>;
  assessments: Pick<AssessmentRepository, 'getByScan' | 'issuedPolicies'>;
  sessionSecret: string;
  /** False for a scan that lives only in memory (an injected fault, DN-09 §5.5): it can never be claimed. */
  isDurableScan?: (scanId: string) => boolean;
  /** BINDING_ENABLED: whether this deployment sells policies. Absent means off, and then no unpaid organization attaches anything. */
  bindingEnabled?: boolean;
  /** Members are listed with the email of their profile, so the person who creates an organization gets one first. */
  ensureProfile: (user: AppUser) => Promise<void>;
  clock: Clock;
};

/**
 * An organization and what it owns as a whole (DN-10 §4.2, §4.7, DN-11 §4.3, §4.4): the claim of a scan that creates it or adds
 * an analysis to it, its view and name, its analyses, the request to delete it and its activity.
 */
export class OrganizationService {
  constructor(private readonly deps: OrganizationDeps) {}

  /** Step 1 of the claim (DN-10 §4.7): the results page trades its scan session token for a one-use ticket that outlives the magic link. */
  async issueClaim(scanToken: string): Promise<ClaimResponse> {
    const session = await verifySessionToken(scanToken, this.deps.sessionSecret);
    const scan = session && await this.deps.scans.get(session.scanId);
    if (!session || !scan || scan.email !== session.email) throw fail('unauthorized', 'Invalid or missing scan session token');
    this.requireClaimable(scan);
    if (await this.deps.analyses.getAnalysisByScan(scan.scan_id)) throw fail('conflict', CONFLICTS.scan_claimed);
    const claimId = secretToken();
    const ticket = { id_hash: sha256(claimId), scan_id: scan.scan_id, email: scan.email.toLowerCase(),
      expires_at: timestampIn(this.deps.clock, CLAIM_TTL_MS), used_at: null };
    await this.deps.claimTickets.createClaimTicket(ticket);
    const assessment = await this.deps.assessments.getByScan(scan.scan_id);
    return { claimId, email: ticket.email, expiresAt: ticket.expires_at, prefill: claimPrefill(scan, assessment) };
  }

  /**
   * Step 2 of the claim: the organization, its owner, the analysis and, from the pre-checkout, the firm profile (DN-13 §19) are written
   * together, or nothing is. The profile stays out of the audit row, which every owner and admin reads.
   */
  async createOrganization(user: AppUser, req: CreateOrgWithProfileRequest): Promise<OrgView> {
    const { idHash, scan, assessmentId, assessment } = await this.redeemable(user, req.claimId);
    // The quote was priced on the firm's own attorney count (B1): another count is a new quote, not an edit of this form.
    const priced = pricedAttorneyCount(assessment);
    if (req.profile && priced !== null && (req.profile.attorneyCount !== undefined
      ? req.profile.attorneyCount !== priced : req.profile.attorneyRange !== attorneyRangeOf(priced))) {
      throw fail('invalid_request', `The attorney count must be ${priced}, the number the quote was priced on. A different number needs a new assessment.`);
    }
    const at = this.timestamp();
    const org: OrganizationRecord = { id: randomUUID(), name: req.name, domain: scan.canonical_domain, billing_status: 'pending_payment',
      deleted_at: null, created_by: user.userId, created_at: at };
    await this.deps.ensureProfile(user);
    await orConflict(this.deps.orgs.createOrganization(org, { org_id: org.id, user_id: user.userId, role: 'owner', invited_by: null,
      created_at: at }, { org_id: org.id, scan_id: scan.scan_id, assessment_id: assessmentId, claimed_by: user.userId, claimed_at: at },
    req.profile ? profileRecord(org.id, user.userId, req.profile, at) : null));
    // Spent only once the organization exists: a creation that fails does not burn the ticket.
    await this.deps.claimTickets.markClaimTicketUsed(idHash, at);
    await this.deps.audit.record(user.userId, org.id, 'org.created', org.id, { name: org.name, scanId: scan.scan_id }, 'member');
    return this.view(org, 'owner');
  }

  /**
   * Adds a claimed scan to the organization. It needs paid access, with one exception, the purchase: an organization without a
   * subscription or a policy in force may attach the analysis whose quote it is about to buy, since buying is how it gets access and
   * the policy is paid by the organization that claimed the scan. Only a quote that can be bought here and now qualifies; nothing it
   * attaches can be read until it pays, because listing analyses still needs paid access.
   */
  async attachAnalysis(user: AppUser, orgId: string, claimId: string): Promise<AnalysisView> {
    const { org } = await this.deps.access.authorize(user, orgId, 'analysis.create', { payment: false });
    const paid = await this.deps.access.paidAccess(org);
    if (!paid && !this.deps.bindingEnabled) throw fail('payment_required', 'This organization has no active subscription');
    const { idHash, scan, assessmentId, assessment } = await this.redeemable(user, claimId);
    if (!paid && !isPurchasableQuote(assessment)) throw fail('payment_required', 'This organization has no active subscription');
    const analysis: OrgAnalysisRecord = { org_id: org.id, scan_id: scan.scan_id, assessment_id: assessmentId, claimed_by: user.userId,
      claimed_at: this.timestamp() };
    await orConflict(this.deps.analyses.claimAnalysis(analysis));
    await this.deps.claimTickets.markClaimTicketUsed(idHash, analysis.claimed_at);
    await this.deps.audit.record(user.userId, org.id, 'analysis.claimed', scan.scan_id, {}, 'member');
    return this.analysisView(analysis, scan);
  }

  async orgView(user: AppUser, orgId: string): Promise<OrgView> {
    const { org, role } = await this.deps.access.authorize(user, orgId, null, { payment: false });
    return this.view(org, role);
  }

  /** Needs no payment, like reading the organization itself (DN-11 §4.4). The same name again changes and audits nothing. */
  async renameOrganization(user: AppUser, orgId: string, name: string): Promise<OrgView> {
    const { org, role } = await this.deps.access.authorize(user, orgId, 'org.update', { payment: false });
    if (org.name !== name) {
      await this.deps.orgs.updateOrganizationName(org.id, name);
      await this.deps.audit.record(user.userId, org.id, 'org.renamed', org.id, { from: org.name, to: name }, 'member');
    }
    return this.view({ ...org, name }, role);
  }

  /** `orgId` is the id `authorize` returned. */
  async listAnalyses(orgId: string): Promise<AnalysisView[]> {
    const views: AnalysisView[] = [];
    for (const analysis of await this.deps.analyses.listAnalyses(orgId)) {
      // Straight from the scan store, by membership: claimed results outlive the 24 h scan session (DN-10 §4.2).
      const scan = await this.deps.scans.get(analysis.scan_id);
      if (scan && isFinished(scan)) views.push(await this.analysisView(analysis, scan));
    }
    return views;
  }

  /**
   * The organization's issued policies, the most recent first: those whose assessment's scan this organization claimed. A pending one
   * is an abandoned payment, not a policy, and never shows. `org` is the record `authorize` returned.
   */
  async listPolicies(org: Pick<OrganizationRecord, 'id' | 'name' | 'domain'>): Promise<PolicyView[]> {
    const claimed = new Set((await this.deps.analyses.listAnalyses(org.id)).map(analysis => analysis.scan_id));
    const views: PolicyView[] = [];
    for (const policy of await this.deps.assessments.issuedPolicies(org.id)) {
      if (!claimed.has(policy.scan_id)) continue;
      const scan = await this.deps.scans.get(policy.scan_id);
      views.push(PolicyView.parse({ ...toPolicy(policy), insured: { name: org.name, domain: scan?.canonical_domain ?? org.domain } }));
    }
    return views;
  }

  /** Only a request: nothing changes until an ARCA person reviews it, and access stays meanwhile (DN-10 §4.5). */
  async requestDeletion(actor: AppUser, orgId: string, reason: string): Promise<DeletionRequestView> {
    const { org } = await this.deps.access.authorize(actor, orgId, 'org.request_deletion', { payment: false });
    const request: DeletionRequestRecord = { id: randomUUID(), org_id: org.id, requested_by: actor.userId, reason, status: 'pending',
      reviewed_by: null, reviewed_at: null, review_note: null, created_at: this.timestamp() };
    await orConflict(this.deps.deletions.createDeletionRequest(request));
    await this.deps.audit.record(actor.userId, org.id, 'org.deletion_requested', request.id, { reason }, 'member');
    return deletionView(request);
  }

  /**
   * The organization's audit log as its owner and admins see it (DN-11 §4.3), with no payment: they keep their trail even
   * unpaid. Only a member's email shows; ARCA staff and the system are named by kind alone.
   */
  async activity(user: AppUser, orgId: string, page: { before?: number; limit: number }): Promise<ActivityPage> {
    const { org } = await this.deps.access.authorize(user, orgId, 'activity.read', { payment: false });
    // One row past the page says whether there is a next one.
    const rows = await this.deps.auditLog.listAudit(org.id, { before: page.before, limit: page.limit + 1 });
    const shown = rows.slice(0, page.limit);
    const names = this.deps.auditNames.page();
    const actor = async (row: AuditRecord): Promise<ActivityEventView['actor']> => {
      const kind = actorKindOf(row);
      if (kind !== 'member') return { kind: kind === 'platform' ? 'arca' : 'system', email: null };
      return { kind: 'member', email: row.actor_user_id === null ? null : await names.email(row.actor_user_id) };
    };
    const events = await Promise.all(shown.map(async (row): Promise<ActivityEventView> => ({ id: row.id, at: iso(row.created_at),
      actor: await actor(row), action: row.action, targetLabel: await names.target(row), change: changeOf(row) })));
    return { events, nextBefore: rows.length > page.limit ? shown.at(-1)!.seq : null };
  }

  /** The organization as a member of it sees it, with the role they hold. Shared with the services that answer with it. */
  async view(org: OrganizationRecord, role: Role): Promise<OrgView> {
    return { id: org.id, name: org.name, domain: org.domain, billingStatus: org.billing_status, role,
      deletionPending: (await this.deps.deletions.getPendingDeletionRequest(org.id)) !== null, paidAccess: await this.deps.access.paidAccess(org) };
  }

  /** The email of a claim that `redeemable` would take, read and not spent; null for any claim it would refuse (POST /auth/enroll). */
  async enrollableClaim(claimId: string): Promise<string | null> {
    const ticket = await this.deps.claimTickets.getClaimTicket(sha256(claimId));
    if (!ticket || this.expired(ticket.expires_at) || ticket.used_at !== null) return null;
    const scan = await this.deps.scans.get(ticket.scan_id);
    if (!scan || !isFinished(scan) || this.deps.isDurableScan?.(scan.scan_id) === false) return null;
    return ticket.email.toLowerCase();
  }

  /** The checks a claim ticket passes before its scan joins an organization. Spending it is the caller's last step. */
  private async redeemable(user: AppUser, claimId: string) {
    const idHash = sha256(claimId);
    const ticket = await this.deps.claimTickets.getClaimTicket(idHash);
    if (!ticket || this.expired(ticket.expires_at)) throw fail('gone', 'This claim does not exist or has expired');
    if (ticket.used_at !== null) throw fail('conflict', 'This claim was already used');
    if (!sameEmail(ticket.email, user.email)) throw fail('forbidden', 'This claim belongs to another email');
    const scan = await this.deps.scans.get(ticket.scan_id);
    if (!scan) throw fail('gone', 'The claimed scan no longer exists');
    this.requireClaimable(scan);
    const assessment = await this.deps.assessments.getByScan(scan.scan_id);
    return { idHash, scan, assessmentId: assessment?.id ?? null, assessment };
  }

  private requireClaimable(scan: ScanRecord): asserts scan is FinishedScan {
    if (!isFinished(scan)) throw fail('conflict', 'Only a completed scan can be claimed');
    if (this.deps.isDurableScan?.(scan.scan_id) === false) throw fail('conflict', 'A scan with an injected fault cannot be claimed');
  }

  private async analysisView(analysis: OrgAnalysisRecord, scan: FinishedScan): Promise<AnalysisView> {
    const assessment = await this.deps.assessments.getByScan(scan.scan_id);
    return { scanId: scan.scan_id, domain: scan.canonical_domain, scanStatus: scan.status, claimedAt: iso(analysis.claimed_at), layer1: scan.result,
      // The firm's own members, never Arca's underwriters: bank 4.0's audit and summary stay out (DN-14).
      assessment: assessment?.status === 'COMPLETED' && assessment.result ? ('outcome' in assessment.result ? underwriting.publicResult(assessment.result) : assessment.result) : null };
  }

  private timestamp() { return timestampOf(this.deps.clock); }
  private expired(at: string) { return isExpired(this.deps.clock, at); }
}
