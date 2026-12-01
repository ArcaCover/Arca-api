import { describe, expect, it, vi } from 'vitest';
import type { Role } from '@arca/contracts';
import type { AppUser } from '../../src/webapp/auth.js';
import { WebappFailure } from '../../src/webapp/failure.js';
import { OrgAccess } from '../../src/webapp/org-access.js';
import type { OrganizationRecord } from '../../src/webapp/types.js';

const ORG = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b';
const user: AppUser = { userId: '0e9d8c7b-6a5f-4e4d-8c3b-2a1f0e9d8c7b', email: 'someone@firm.com' };
const organization = (patch: Partial<OrganizationRecord> = {}): OrganizationRecord => ({ id: ORG, name: 'Smith & Co', domain: 'firm.com',
  billing_status: 'active', deleted_at: null, created_by: user.userId, created_at: '2026-10-25T12:00:00.000Z', ...patch });

/** OrgAccess with nothing but the four things it is given: a membership, an organization, the platform admins and the profile. */
function access(state: { role?: Role; org?: OrganizationRecord | null; platformAdmin?: boolean } = {}) {
  const deps = {
    members: { getMembership: vi.fn(async (orgId: string, userId: string) => state.role
      ? { org_id: orgId, user_id: userId, role: state.role, invited_by: null, created_at: '2026-10-25T12:00:00.000Z' } : null) },
    orgs: { getOrganization: vi.fn(async () => state.org === undefined ? organization() : state.org) },
    admins: { isPlatformAdmin: vi.fn(async () => state.platformAdmin ?? false) },
    ensureProfile: vi.fn(async () => undefined),
  };
  return { deps, access: new OrgAccess(deps) };
}

async function codeOf(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(WebappFailure);
  return (error as WebappFailure).code;
}

describe('OrgAccess', () => {
  it('answers in a fixed order: not a member, deleted, role, payment', async () => {
    const deleted = organization({ deleted_at: '2026-10-26T12:00:00.000Z', billing_status: 'pending_payment' });
    expect(await codeOf(access().access.authorize(user, ORG, 'members.invite', { payment: true }))).toBe('not_found');
    expect(await codeOf(access({ role: 'viewer', org: deleted }).access.authorize(user, ORG, 'members.invite', { payment: true }))).toBe('gone');
    const unpaid = organization({ billing_status: 'pending_payment' });
    expect(await codeOf(access({ role: 'viewer', org: unpaid }).access.authorize(user, ORG, 'members.invite', { payment: true })))
      .toBe('forbidden');
    expect(await codeOf(access({ role: 'owner', org: unpaid }).access.authorize(user, ORG, 'members.invite', { payment: true })))
      .toBe('payment_required');
    expect(await access({ role: 'owner', org: unpaid }).access.authorize(user, ORG, 'billing.manage', { payment: false }))
      .toEqual({ org: unpaid, role: 'owner' });
  });

  it('asks the store nothing for an id that is not a UUID, and goes on with the id as stored', async () => {
    const { deps, access: rules } = access({ role: 'member' });
    expect(await codeOf(rules.authorize(user, 'not-a-uuid', null, { payment: false }))).toBe('not_found');
    expect(deps.members.getMembership).not.toHaveBeenCalled();
    const { org } = await rules.authorize(user, ORG.toUpperCase(), 'org.read', { payment: true });
    expect(deps.members.getMembership).toHaveBeenCalledWith(ORG, user.userId);
    expect(org.id).toBe(ORG);
  });

  it('lets only platform admins in, and keeps the profile of those it lets in', async () => {
    const outsider = access();
    expect(await codeOf(outsider.access.requirePlatformAdmin(user))).toBe('forbidden');
    expect(outsider.deps.ensureProfile).not.toHaveBeenCalled();
    const staff = access({ platformAdmin: true });
    await staff.access.requirePlatformAdmin(user);
    expect(staff.deps.ensureProfile).toHaveBeenCalledWith(user);
  });
});
