import type { EnrollRequest, EnrollResponse, MeResponse } from '@arca/contracts';
import type { AppUser } from './auth.js';
import { AuthAdminUnavailable, type AuthAdmin } from './auth-admin.js';
import { timestampOf, type Clock } from './common.js';
import { fail, orConflict } from './failure.js';
import type { OrganizationService } from './organizations.js';
import type { OrganizationsRepository, PlatformAdminsRepository, ProfilesRepository } from './types.js';

// One answer for every claim or invitation POST /auth/enroll cannot use (DN-13 §4.2): unknown, expired, spent, revoked, accepted, or
// of a deleted organization. The request names no email, so none is revealed either way.
const ENROLL_REFUSED = 'This link is no longer valid; start again from your results or ask for a new invitation';

export type AccountDeps = {
  profiles: ProfilesRepository;
  orgs: Pick<OrganizationsRepository, 'listOrganizationsForUser'>;
  admins: Pick<PlatformAdminsRepository, 'isPlatformAdmin'>;
  /** The view of each organization `me` lists, and the claims POST /auth/enroll accepts. */
  organizations: Pick<OrganizationService, 'view' | 'enrollableClaim'>;
  /** The email of an invitation acceptInvitation would take, or null: the invitations' own rule. */
  enrollableInvitation: (token: string) => Promise<string | null>;
  /**
   * Creates and deletes Supabase Auth users (DN-13 §4.2, §4.8): the admin API in the real webapp, the in-memory one in the debug
   * modes. Only POST /auth/enroll and DELETE /me need it; compose always passes one.
   */
  authAdmin?: AuthAdmin;
  clock: Clock;
};

/** The signed-in person (DN-13 §4): who they are, the closed sign-up that creates them, their profile and closing their account. */
export class AccountService {
  constructor(private readonly deps: AccountDeps) {}

  async me(user: AppUser): Promise<MeResponse> {
    await this.ensureProfile(user);
    const memberships = (await this.deps.orgs.listOrganizationsForUser(user.userId)).filter(({ org }) => org.deleted_at === null);
    return { user: { id: user.userId, email: user.email },
      organizations: await Promise.all(memberships.map(({ org, role }) => this.deps.organizations.view(org, role))),
      platformAdmin: await this.deps.admins.isPlatformAdmin(user.userId) };
  }

  /**
   * Closed sign-up (DN-13 §4.2): the Supabase Auth user of a claim's email, or of a pending invitation's, is created here and
   * nowhere else. The claim gets the checks of `redeemable` without being spent, and without a user to compare emails with: the
   * code that reaches that mailbox is what proves the person owns it. Already enrolled is the same answer. Nothing is written
   * before the Auth admin API answers, so its failure (503) leaves nothing half made.
   */
  async enroll(req: EnrollRequest): Promise<EnrollResponse> {
    const email = 'claimId' in req ? await this.deps.organizations.enrollableClaim(req.claimId)
      : await this.deps.enrollableInvitation(req.invitationToken);
    if (!email) throw fail('gone', ENROLL_REFUSED);
    try {
      await this.requireAuthAdmin().createUser(email);
    } catch (error) {
      if (error instanceof AuthAdminUnavailable) throw fail('auth_unavailable', 'Accounts cannot be created right now; try again in a minute');
      throw error;
    }
    return { email };
  }

  /**
   * A closed account is refused on every route (DN-13 §4.4): its access token stays valid until it expires, up to an hour, and
   * its Auth user may outlive the deletion if the admin API failed.
   */
  async requireLiveAccount(user: AppUser): Promise<void> {
    if ((await this.deps.profiles.getProfile(user.userId))?.deleted_at) throw fail('unauthorized', 'This account was deleted');
  }

  /**
   * DELETE /me (DN-13 §4.8). The store closes the account in one step, refusing a sole owner (409); then the Auth user goes,
   * which drops its sessions and refresh tokens. That second step is tried twice; if it still fails the account is closed already
   * (every route answers 401 to it) and the answer is 503, so the front asks again with the same token: both steps are idempotent.
   */
  async deleteAccount(user: AppUser): Promise<void> {
    const admin = this.requireAuthAdmin();
    // A user who never reached a route that writes the profile gets one now, so the tombstone exists and their token is refused
    // from here on.
    if (!(await this.deps.profiles.getProfile(user.userId))) await this.ensureProfile(user);
    await orConflict(this.deps.profiles.deleteAccount(user.userId, this.timestamp()));
    for (let attempt = 1; ; attempt++) {
      try {
        await admin.deleteUser(user.userId);
        return;
      } catch (error) {
        if (!(error instanceof AuthAdminUnavailable)) throw error;
        if (attempt === 2) {
          console.error(`[auth] account ${user.userId} was closed but its Auth user was not deleted; DELETE /me again retries`);
          throw fail('auth_unavailable', 'Your account was closed, but signing it out everywhere failed; try again');
        }
      }
    }
  }

  /**
   * Members are listed with the email of their profile, so every path that adds a member writes the profile first. The other
   * services are given this method.
   */
  async ensureProfile(user: AppUser): Promise<void> {
    const current = await this.deps.profiles.getProfile(user.userId);
    // Never deleted_at: a closed account's profile refuses this write (DN-13 §4.8).
    await this.deps.profiles.upsertProfile({ user_id: user.userId, email: user.email.toLowerCase(), full_name: current?.full_name ?? null,
      last_org_id: current?.last_org_id ?? null, created_at: current?.created_at ?? this.timestamp() });
  }

  private requireAuthAdmin(): AuthAdmin {
    if (!this.deps.authAdmin) throw new Error('The webapp has no Auth admin');
    return this.deps.authAdmin;
  }

  private timestamp() { return timestampOf(this.deps.clock); }
}
