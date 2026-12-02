import { createHash, randomBytes } from 'node:crypto';
import type { DeletionRequestView, Layer1Result, PlanView } from '@arca/contracts';
import type { ScanRecord } from '../repositories/types.js';
import type { DeletionRequestRecord, PlanRecord } from './types.js';

/** Milliseconds since the epoch. Injected, so the tests move time. */
export type Clock = () => number;
export const timestampOf = (clock: Clock) => new Date(clock()).toISOString();
/** The time `offsetMs` from now, as a timestamp. */
export const timestampIn = (clock: Clock, offsetMs: number) => new Date(clock() + offsetMs).toISOString();
export const isExpired = (clock: Clock, at: string) => Date.parse(at) <= clock();

// Claim ids and invitation tokens are bearer secrets: 256 random bits, and only their hash is stored.
export const secretToken = () => randomBytes(32).toString('base64url');
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export const sameEmail = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * An id the store keeps in a uuid column (an organization, a user, an invitation, a deletion request), read the way Postgres reads
 * a uuid (any case), or null when it is not one. The store is never asked about anything else: its column would refuse the value
 * with an error instead of finding nothing. What follows a lookup uses the id the store returned.
 */
export const asUuid = (id: string) => UUID.test(id) ? id.toLowerCase() : null;

// The store may print a timestamp its own way (Postgres: '2026-10-25 12:00:00+00'); the contract wants ISO with Z.
export const iso = (value: string) => new Date(value).toISOString();

/** A deletion request as the organization's members and ARCA's staff see it. */
export const deletionView = (request: DeletionRequestRecord): DeletionRequestView => ({ id: request.id, orgId: request.org_id,
  reason: request.reason, status: request.status, requestedAt: iso(request.created_at),
  reviewedAt: request.reviewed_at && iso(request.reviewed_at), reviewNote: request.review_note });

export type FinishedScan = ScanRecord & { status: 'COMPLETED' | 'PARTIAL'; result: Layer1Result };
export const isFinished = (scan: ScanRecord): scan is FinishedScan =>
  (scan.status === 'COMPLETED' || scan.status === 'PARTIAL') && scan.result !== null;

/** A plan as the pricing page and ARCA's panel show it. */
export const planView = (plan: PlanRecord): PlanView => ({ code: plan.code, name: plan.name, amountCents: plan.amount_cents,
  currency: plan.currency, interval: plan.interval });
