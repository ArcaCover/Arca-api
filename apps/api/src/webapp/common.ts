import type { Layer1Result } from '@arca/contracts';
import type { ScanRecord } from '../repositories/types.js';

/** Milliseconds since the epoch. Injected, so the tests move time. */
export type Clock = () => number;
export const timestampOf = (clock: Clock) => new Date(clock()).toISOString();

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * An id the store keeps in a uuid column (an organization, a user, an invitation, a deletion request), read the way Postgres reads
 * a uuid (any case), or null when it is not one. The store is never asked about anything else: its column would refuse the value
 * with an error instead of finding nothing. What follows a lookup uses the id the store returned.
 */
export const asUuid = (id: string) => UUID.test(id) ? id.toLowerCase() : null;

// The store may print a timestamp its own way (Postgres: '2026-10-25 12:00:00+00'); the contract wants ISO with Z.
export const iso = (value: string) => new Date(value).toISOString();

export type FinishedScan = ScanRecord & { status: 'COMPLETED' | 'PARTIAL'; result: Layer1Result };
export const isFinished = (scan: ScanRecord): scan is FinishedScan =>
  (scan.status === 'COMPLETED' || scan.status === 'PARTIAL') && scan.result !== null;
