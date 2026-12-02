import type { ActivityEventView, AuditActorKind } from '@arca/contracts';
import type { ScanRepository } from '../repositories/types.js';
import type { ActionPlanService } from './action-plan.js';
import type { AuditRecord, OrganizationsRepository, ProfilesRepository } from './types.js';

// The activity (DN-11 §4.3). The actions that only ARCA staff (from /admin/*) or the system ever perform. The views name their actor
// by this kind, whatever the row stores, so a row written as a member's never shows a staff email; the role views migration
// corrects the rows DN-10 wrote with the same list.
export const ACTOR_KIND_OF_ACTION: Readonly<Record<string, Exclude<AuditActorKind, 'member'>>> = Object.freeze({
  'org.deletion_approved': 'platform', 'org.deletion_rejected': 'platform', 'plan.updated': 'platform',
  'billing.event_applied': 'system', 'billing.duplicate_subscription': 'system', 'billing.invoice_paid': 'system',
  'billing.payment_failed': 'system', 'billing.payment_action_required': 'system', 'billing.refunded': 'system', 'billing.dispute': 'system',
});
// An action is a string from a row, so the tables below are read by own key only: one named like a property every object has
// ('constructor', '__proto__') names no entry.
const entryOf = <T>(table: Readonly<Record<string, T>>, action: string): T | undefined =>
  Object.hasOwn(table, action) ? table[action] : undefined;
export const actorKindOf = (row: AuditRecord): AuditActorKind => entryOf(ACTOR_KIND_OF_ACTION, row.action) ?? row.actor_kind;
// What the target of each audited action is, so the back can name it; an action not listed here (a billing event, a deletion
// request) has no label.
const TARGETS: Readonly<Record<string, 'user' | 'email' | 'scan' | 'org' | 'action' | 'plan'>> = {
  'member.joined': 'user', 'member.role_changed': 'user', 'member.removed': 'user',
  'member.invited': 'email', 'invitation.revoked': 'email',
  'analysis.claimed': 'scan',
  'org.created': 'org', 'org.renamed': 'org', 'account.deleted': 'user',
  'action.created': 'action', 'action.updated': 'action', 'action.deleted': 'action',
  'plan.updated': 'plan',
  'platform_admin.granted': 'user', 'platform_admin.revoked': 'user',
};
type Change = NonNullable<ActivityEventView['change']>;
const textOrNull = (value: unknown): string | null | undefined => typeof value === 'string' || value === null ? value : undefined;
function pair(from: unknown, to: unknown): Change | null {
  const [before, after] = [textOrNull(from), textOrNull(to)];
  return before === undefined || after === undefined || before === after ? null : { from: before, to: after };
}
const fields = (value: unknown): Record<string, unknown> => typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
/**
 * The raw `data` of an audit row never leaves the back. Only these fields do, as `{ from, to }`: a role, an action's status, a
 * name and a date. An action update shows its status, or its due date when the status stayed.
 */
export function changeOf({ action, data }: AuditRecord): Change | null {
  switch (action) {
    case 'member.role_changed': case 'org.renamed': return pair(data.from, data.to);
    case 'member.invited': case 'member.joined': return pair(null, data.role);
    case 'member.removed': case 'account.deleted': return pair(data.role, null);
    case 'org.created': return pair(null, data.name);
    case 'action.updated': {
      const [before, after] = [fields(data.before), fields(data.after)];
      return pair(before.status, after.status) ?? pair(before.dueDate, after.dueDate);
    }
    default: return null;
  }
}

export type AuditNamesDeps = {
  profiles: Pick<ProfilesRepository, 'getProfile'>;
  orgs: Pick<OrganizationsRepository, 'getOrganization'>;
  scans: Pick<ScanRepository, 'get'>;
  actionPlan: Pick<ActionPlanService, 'titleOf'>;
};

/** What the rows of the audit log are named by, shared by an organization's activity and ARCA's own audit. */
export class AuditNames {
  constructor(private readonly deps: AuditNamesDeps) {}

  /** Readable names for one page of the audit log, each looked up once. Whatever cannot be named is null. */
  page() {
    const cache = new Map<string, Promise<string | null>>();
    const once = (key: string, read: () => Promise<string | null>) => {
      if (!cache.has(key)) cache.set(key, read());
      return cache.get(key)!;
    };
    const email = (userId: string) => once(`user:${userId}`, async () => (await this.deps.profiles.getProfile(userId))?.email ?? null);
    const org = (orgId: string) => once(`org:${orgId}`, async () => (await this.deps.orgs.getOrganization(orgId))?.name ?? null);
    const actionTitle = async (orgId: string | null, key: string) => orgId === null ? null : this.deps.actionPlan.titleOf(orgId, key);
    const target = async (row: AuditRecord): Promise<string | null> => {
      const { target } = row;
      if (target === null) return null;
      switch (entryOf(TARGETS, row.action)) {
        case 'user': return email(target);
        case 'email': case 'plan': return target;
        case 'scan': return once(`scan:${target}`, async () => (await this.deps.scans.get(target))?.canonical_domain ?? null);
        case 'org': return org(target);
        // A deleted action of the organization's own keeps the title it was audited with.
        case 'action': return (await once(`action:${row.org_id}:${target}`, () => actionTitle(row.org_id, target)))
          ?? (typeof row.data.title === 'string' ? row.data.title : null);
        default: return null;
      }
    };
    return { email, org, target };
  }
}
