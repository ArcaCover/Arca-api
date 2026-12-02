import { randomUUID } from 'node:crypto';
import { canManageMember, type InvitationView, type InviteRequest, type MemberView, type OrgView, type Role } from '@arca/contracts';
import type { AuditTrail } from './audit-trail.js';
import type { AppUser } from './auth.js';
import { asUuid, isExpired, iso, sameEmail, secretToken, sha256, timestampIn, timestampOf, type Clock } from './common.js';
import { CONFLICTS, fail, orConflict } from './failure.js';
import type { InvitationNotifier } from './invitation-email.js';
import type { OrgAccess } from './org-access.js';
import type { OrganizationService } from './organizations.js';
import { MemberChangeRefused, WebappConflict, type InvitationRecord, type InvitationsRepository, type MembersRepository,
  type MembershipRecord, type OrganizationsRepository, type ProfilesRepository } from './types.js';

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const invitationView = (invitation: InvitationRecord): InvitationView => ({ id: invitation.id, email: invitation.email, role: invitation.role,
  expiresAt: iso(invitation.expires_at) });

export type MembershipDeps = {
  access: OrgAccess;
  members: Pick<MembersRepository, 'getMembership' | 'listMembers' | 'setRole' | 'removeMember'>;
  invitations: Pick<InvitationsRepository, 'createInvitation' | 'findInvitationByHash' | 'listInvitations' | 'acceptInvitation'
    | 'revokeInvitation'>;
  orgs: Pick<OrganizationsRepository, 'getOrganization'>;
  /** Members are listed with the email of their profile. */
  profiles: Pick<ProfilesRepository, 'getProfile'>;
  /** The view an accepted invitation answers with. */
  organizations: Pick<OrganizationService, 'view'>;
  /** The person who accepts an invitation gets a profile first. */
  ensureProfile: (user: AppUser) => Promise<void>;
  audit: AuditTrail;
  /** How each invitation reaches its invitee (DN-13 §4.6). */
  notifier: InvitationNotifier;
  /** Where the invitation links point: the front's origin, with no trailing slash needed. */
  appBaseUrl: string;
  clock: Clock;
};

/**
 * Who belongs to an organization and with which role (DN-10 §4.3, DN-11, DN-13 §4.6, §5.4): the members, the invitations that let
 * someone in, their acceptance, role changes and removals.
 */
export class MembershipService {
  private readonly appBaseUrl: string;

  constructor(private readonly deps: MembershipDeps) {
    this.appBaseUrl = deps.appBaseUrl.replace(/\/+$/, '');
  }

  /** `orgId` is the id `authorize` returned. */
  async listMembers(orgId: string): Promise<{ members: MemberView[]; invitations: InvitationView[] }> {
    const members = await this.memberViews(await this.deps.members.listMembers(orgId));
    const invitations = (await this.deps.invitations.listInvitations(orgId)).filter(invitation => !this.expired(invitation.expires_at))
      .map(invitationView);
    return { members, invitations };
  }

  /**
   * Once the invitation is written, the invitee is told through the notifier. The response does not change: `inviteUrl` stays, so
   * the owner can copy the link if the email is lost, and a failed notice never undoes the invitation. It is logged by invitation
   * id, with no address or link. The `emailSent` field of DN-13 §4.6 waits for contracts 0.5.0 (§7.6).
   */
  async invite(actor: AppUser, orgId: string, req: InviteRequest): Promise<InvitationView> {
    const { org } = await this.deps.access.authorize(actor, orgId, 'members.invite', { payment: true });
    const email = req.email.toLowerCase();
    for (const member of await this.deps.members.listMembers(org.id)) {
      if (sameEmail((await this.deps.profiles.getProfile(member.user_id))?.email ?? '', email)) throw fail('conflict', CONFLICTS.already_member);
    }
    // One pending invitation per email (invitations_pending_email_idx): the new link replaces the old one, expired or not.
    await this.revokePending(actor.userId, org.id, email, 'reinvited');
    const token = secretToken();
    const invitation: InvitationRecord = { id: randomUUID(), org_id: org.id, email, role: req.role, token_hash: sha256(token),
      invited_by: actor.userId, expires_at: timestampIn(this.deps.clock, INVITATION_TTL_MS), accepted_at: null, revoked_at: null,
      created_at: this.timestamp() };
    await orConflict(this.deps.invitations.createInvitation(invitation));
    await this.deps.audit.record(actor.userId, org.id, 'member.invited', invitation.email, { role: invitation.role,
      invitationId: invitation.id }, 'member');
    // The only time the token exists in clear.
    const view = { ...invitationView(invitation), inviteUrl: `${this.appBaseUrl}/app/invite/${token}` };
    try {
      await this.deps.notifier.notify({ invitationId: view.id, to: view.email, orgName: org.name, inviterEmail: actor.email, role: view.role,
        inviteUrl: view.inviteUrl, expiresAt: view.expiresAt });
    } catch (error) {
      const reason = error instanceof Error ? error.name : 'unknown error';
      console.error(`[mail] invitation ${view.id} was created but its email was not sent (${reason})`);
    }
    return view;
  }

  async revokeInvitation(actor: AppUser, orgId: string, invitationId: string): Promise<void> {
    const { org } = await this.deps.access.authorize(actor, orgId, 'members.invite', { payment: true });
    // Looked up among this organization's pending invitations only: another organization's id is not found.
    const id = asUuid(invitationId);
    const invitation = id && (await this.deps.invitations.listInvitations(org.id)).find(pending => pending.id === id);
    if (!invitation) throw fail('not_found', 'Invitation not found');
    // The second of two revokes that race finds it revoked already, and writes and audits nothing.
    if (!(await this.deps.invitations.revokeInvitation(org.id, invitation.id, this.timestamp(), this.deps.audit.actor(actor.userId, 'member'),
      null))) {
      throw fail('not_found', 'Invitation not found');
    }
  }

  async acceptInvitation(user: AppUser, token: string): Promise<OrgView> {
    const invitation = await this.deps.invitations.findInvitationByHash(sha256(token));
    if (!invitation) throw fail('not_found', 'Invitation not found');
    if (invitation.accepted_at || invitation.revoked_at || this.expired(invitation.expires_at)) {
      throw fail('gone', 'This invitation is no longer valid');
    }
    if (!sameEmail(invitation.email, user.email)) throw fail('forbidden', 'This invitation was sent to another email');
    const org = await this.deps.orgs.getOrganization(invitation.org_id);
    if (!org) throw fail('not_found', 'Invitation not found');
    if (org.deleted_at !== null) throw fail('gone', 'This organization was deleted');
    // Members are listed with the email of their profile, so the profile comes first.
    await this.deps.ensureProfile(user);
    // One step in the store (DN-13 §5.4): the membership, unless they already belong (then they keep their role), the acceptance,
    // the other links of that email revoked, since a member removed later could use one to come back, and the audit. An accept
    // that raced another, or a revoke, finds it closed: the same 410 as above.
    try {
      const { role } = await this.deps.invitations.acceptInvitation(invitation.id, user.userId, this.timestamp(),
        this.deps.audit.actor(user.userId, 'member'));
      return this.deps.organizations.view(org, role);
    } catch (error) {
      if (error instanceof WebappConflict && error.reason === 'invitation_closed') throw fail('gone', CONFLICTS.invitation_closed);
      throw error;
    }
  }

  /**
   * Only someone who can mark an action may hold it (D11): the store's setRole releases the actions of a role that cannot, in the
   * same call as the change, as removeMember does (D15). The audit row follows the write, as for every other change.
   */
  async setRole(actor: AppUser, orgId: string, targetUserId: string, role: Role): Promise<MemberView> {
    const { org, role: actorRole } = await this.deps.access.authorize(actor, orgId, 'members.set_role', { payment: true });
    const target = await this.member(org.id, targetUserId);
    if (!canManageMember(actorRole, target.role, role)) throw fail('forbidden', 'Your role cannot give this role to this member');
    if (target.role !== role) {
      // The store checks the actor's right again against the roles as it locks them, and audits the role it found (DN-13 §4.6).
      // Removed by another request since it was read: nothing was written, so nothing is audited.
      const before = await this.memberChange(this.deps.members.setRole(org.id, target.user_id, role, this.change(actor, actorRole)),
        'Your role cannot give this role to this member');
      if (before === null) throw fail('not_found', 'Member not found');
    }
    return this.memberView({ ...target, role });
  }

  /** Their actions go back to nobody in the same call that removes them, and stay so if they come back (DN-11 D15). */
  async removeMember(actor: AppUser, orgId: string, targetUserId: string): Promise<void> {
    const { org, role: actorRole } = await this.deps.access.authorize(actor, orgId, 'members.remove', { payment: true });
    const target = await this.member(org.id, targetUserId);
    if (!canManageMember(actorRole, target.role)) throw fail('forbidden', 'Your role cannot remove this member');
    // Two removals that race both find the member; only the one that removed them writes anything. The same step audits it and
    // revokes the links still pending for their email, which would let them back in.
    const before = await this.memberChange(this.deps.members.removeMember(org.id, target.user_id, this.change(actor, actorRole)),
      'Your role cannot remove this member');
    if (before === null) throw fail('not_found', 'Member not found');
  }

  /** The email of an invitation that acceptInvitation would take; null for any invitation it would refuse (POST /auth/enroll). */
  async enrollableInvitation(token: string): Promise<string | null> {
    const invitation = await this.deps.invitations.findInvitationByHash(sha256(token));
    if (!invitation || invitation.accepted_at || invitation.revoked_at || this.expired(invitation.expires_at)) return null;
    const org = await this.deps.orgs.getOrganization(invitation.org_id);
    return org && org.deleted_at === null ? invitation.email.toLowerCase() : null;
  }

  /**
   * A closed account leaves no member in a live organization, but a deleted one keeps its memberships (DN-13 §4.8): those show
   * nobody, since the person, and their email, are gone. ARCA's panel lists members the same way.
   */
  async memberViews(members: MembershipRecord[]): Promise<MemberView[]> {
    const live = await Promise.all(members.map(async member => (await this.deps.profiles.getProfile(member.user_id))?.deleted_at ? null : member));
    return Promise.all(live.filter(member => member !== null).map(member => this.memberView(member)));
  }

  /** The caller goes on with `user_id`, the id as stored. */
  private async member(orgId: string, userId: string): Promise<MembershipRecord> {
    const id = asUuid(userId);
    const membership = id && await this.deps.members.getMembership(orgId, id);
    if (!membership) throw fail('not_found', 'Member not found');
    return membership;
  }

  private async memberView(member: MembershipRecord): Promise<MemberView> {
    const profile = await this.deps.profiles.getProfile(member.user_id);
    if (!profile?.email) throw new Error('Member without a profile');
    return { userId: member.user_id, email: profile.email, role: member.role, joinedAt: iso(member.created_at) };
  }

  /**
   * Revokes every pending invitation of this email in the organization, expired ones included: listInvitations returns them all.
   * Accepting and removing a member revoke theirs in their own step.
   */
  private async revokePending(actor: string, orgId: string, email: string, reason: 'reinvited') {
    const at = this.timestamp();
    for (const invitation of (await this.deps.invitations.listInvitations(orgId)).filter(pending => sameEmail(pending.email, email))) {
      await this.deps.invitations.revokeInvitation(orgId, invitation.id, at, this.deps.audit.actor(actor, 'member'), reason);
    }
  }

  /** What the service checked before a member change, for the store to check again under its lock. */
  private change(actor: AppUser, actorRole: Role) {
    return { actorUserId: actor.userId, actorRole, audit: this.deps.audit.actor(actor.userId, 'member'), at: this.timestamp() };
  }
  /** A member change refused by the store, because a role moved meanwhile, is the 403 the service's own check gives. */
  private async memberChange(write: Promise<Role | null>, refusal: string): Promise<Role | null> {
    try { return await orConflict(write); } catch (error) {
      if (error instanceof MemberChangeRefused) throw fail('forbidden', refusal);
      throw error;
    }
  }

  private timestamp() { return timestampOf(this.deps.clock); }
  private expired(at: string) { return isExpired(this.deps.clock, at); }
}
