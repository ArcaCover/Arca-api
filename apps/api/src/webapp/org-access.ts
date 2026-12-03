import { can, hasPaidAccess, type Permission, type Role } from '@arca/contracts';
import type { AppUser } from './auth.js';
import { asUuid } from './common.js';
import { fail } from './failure.js';
import type { MembersRepository, OrganizationRecord, OrganizationsRepository, PlatformAdminsRepository } from './types.js';

export type OrgAccessDeps = {
  orgs: Pick<OrganizationsRepository, 'getOrganization'>;
  members: Pick<MembersRepository, 'getMembership'>;
  admins: Pick<PlatformAdminsRepository, 'isPlatformAdmin'>;
  /** Writes the acting user's profile, so ARCA's own audit can name a platform admin (DN-11 §4.5). */
  ensureProfile: (user: AppUser) => Promise<void>;
  /** Whether the organization holds a policy in force today (Prompt 21); absent, no policy ever lets an organization in. */
  policyInForce?: (orgId: string) => Promise<boolean>;
};

/**
 * Who may do what (DN-10 §4.3, DN-11 §4.1): the rule every service of the webapp shares, injected into each. Against an
 * organization it answers in a fixed order, so an outsider learns nothing: not a member `not_found`, deleted `gone`, a role without
 * the permission `forbidden`, unpaid `payment_required`.
 */
export class OrgAccess {
  constructor(private readonly deps: OrgAccessDeps) {}

  /**
   * In this order, so an outsider learns nothing: not a member 404 (an id that is not a UUID included), deleted 410, role 403,
   * unpaid 402. The caller goes on with `org.id`, the id as stored, whatever case the request used.
   */
  async authorize(user: AppUser, orgId: string, permission: Permission | null,
    opts: { payment: boolean }): Promise<{ org: OrganizationRecord; role: Role }> {
    const id = asUuid(orgId);
    const membership = id && await this.deps.members.getMembership(id, user.userId);
    const org = id && membership && await this.deps.orgs.getOrganization(id);
    if (!membership || !org) throw fail('not_found', 'Organization not found');
    if (org.deleted_at !== null) throw fail('gone', 'This organization was deleted');
    if (permission && !can(membership.role, permission)) throw fail('forbidden', 'Your role does not allow this');
    if (opts.payment && !(await this.paidAccess(org))) throw fail('payment_required', 'This organization has no active subscription');
    return { org, role: membership.role };
  }

  /**
   * Whether the organization is in the platform: a paid subscription (DN-13 §6.6), or a policy in force today, bought from its quote
   * (Prompt 21: buying the policy gives access to the platform for as long as it runs). The subscription is checked first, so an
   * organization that pays for the platform never reads its policies.
   */
  async paidAccess(org: Pick<OrganizationRecord, 'id' | 'billing_status'>): Promise<boolean> {
    if (hasPaidAccess(org.billing_status) || !this.deps.policyInForce) return hasPaidAccess(org.billing_status);
    // Policies that cannot be read (the migration not applied yet, the store briefly away) let no one in, and break nothing else:
    // the organization reads as unpaid, as it would without a policy, and the log line says it happened.
    return this.deps.policyInForce(org.id).catch((error: unknown) => {
      console.error('[access] policies unavailable, read as no policy in force', org.id, error instanceof Error ? error.message : 'Unknown error');
      return false;
    });
  }

  /** Also keeps the admin's profile, so ARCA's own audit can name who acted (DN-11 §4.5). */
  async requirePlatformAdmin(user: AppUser): Promise<void> {
    if (!(await this.deps.admins.isPlatformAdmin(user.userId))) throw fail('forbidden', 'Only ARCA platform admins can do this');
    await this.deps.ensureProfile(user);
  }
}
