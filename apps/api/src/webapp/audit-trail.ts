import { randomUUID } from 'node:crypto';
import type { AuditActorKind } from '@arca/contracts';
import { timestampOf, type Clock } from './common.js';
import type { AuditActor, AuditLog } from './types.js';

/**
 * Writes the audit rows the services append themselves, and names the actor of the rows a store writes in its own step. Shared by
 * every service, so all of them name actors the same way.
 */
export class AuditTrail {
  constructor(private readonly deps: { log: Pick<AuditLog, 'appendAudit'>; clock: Clock;
    /** For the mock demo seed (DN-11 §4.6), which acts for no one: what a member's request would audit is the system's (§4.3). */
    asSystem?: boolean }) {}

  /**
   * Who acted is fixed here, at write time (DN-11 §4.3): `platform` for ARCA staff acting from /admin/*, `system` for a
   * billing event or the seed, and `member` for everything a signed-in user does in an organization. Every call names the kind,
   * with no default, so a new staff action cannot pass as a member's by leaving it out.
   */
  async record(actor: string | null, orgId: string | null, action: string, target: string, data: Record<string, unknown>,
    actorKind: AuditActorKind): Promise<void> {
    await this.deps.log.appendAudit({ id: randomUUID(), ...this.actor(actor, actorKind), org_id: orgId, action, target, data,
      created_at: timestampOf(this.deps.clock) });
  }

  /** Who an audit row names, the rows a store writes itself included: the mock seed's member actions are the system's. */
  actor(actor: string | null, actorKind: AuditActorKind): AuditActor {
    const system = this.deps.asSystem === true && actorKind === 'member';
    return { actor_kind: system ? 'system' : actorKind, actor_user_id: system ? null : actor };
  }
}
