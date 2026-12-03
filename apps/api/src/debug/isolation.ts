import type { SourceName } from '@arca/contracts';
import { newestIssuedFirst, type AnswerEvent, type AssessmentRecord, type AssessmentRepository, type AssessmentUpdate,
  type InMemoryAssessmentRepository, type PolicyOpen } from '../assessment/repository.js';
import type { InMemoryRepository } from '../repositories/in-memory.js';
import type { ApifyRunUpdate, RawRecord, ReserveApifyRun, ScanRecord, ScanRepository } from '../repositories/types.js';

/**
 * A scan with an injected fault lives entirely in memory (DN-09 5.5); every other scan keeps using the durable repository.
 * Task 5 isolates the scan id before the first write, and wipes `overlay` on a debug reset.
 */
export class RoutingScanRepository implements ScanRepository {
  private readonly isolated = new Set<string>();
  constructor(private readonly durable: ScanRepository, readonly overlay: InMemoryRepository) {}
  isolate(scanId: string): void { this.isolated.add(scanId); }
  isIsolated(scanId: string): boolean { return this.isolated.has(scanId); }
  private of(scanId: string): ScanRepository { return this.isolated.has(scanId) ? this.overlay : this.durable; }
  create(scan: ScanRecord) { return this.of(scan.scan_id).create(scan); }
  get(scanId: string) { return this.of(scanId).get(scanId); }
  complete(scanId: string, update: Pick<ScanRecord, 'status' | 'result' | 'completed_at' | 'duration_ms'>) {
    return this.of(scanId).complete(scanId, update);
  }
  saveRaw(record: RawRecord) { return this.of(record.scan_id).saveRaw(record); }
  // A clean scan must never be served from, or analysed against, a scan with an injected fault: these read durable storage only.
  cached(domain: string, since: string) { return this.durable.cached(domain, since); }
  findRaw(domain: string, source: SourceName, marker: string, since: string, limit: number) {
    return this.durable.findRaw(domain, source, marker, since, limit);
  }
  // Only ever asked for a record `findRaw` listed, which is a durable one.
  rawOf(scanId: string, source: SourceName) { return this.durable.rawOf(scanId, source); }
  async recoverInterrupted(before: string) {
    await this.durable.recoverInterrupted(before);
    await this.overlay.recoverInterrupted(before);
  }
  // The ledger holds real spend, so it stays durable. Injected sources never call Apify and the others run without a scanId.
  reserveApifyRun(request: ReserveApifyRun) { return this.durable.reserveApifyRun(request); }
  getApifyRun(id: string) { return this.durable.getApifyRun(id); }
  pendingApifyAccounting(limit: number) { return this.durable.pendingApifyAccounting(limit); }
  updateApifyRun(id: string, update: ApifyRunUpdate) { return this.durable.updateApifyRun(id, update); }
  recentApifyRuns(since: string, limit: number) { return this.durable.recentApifyRuns(since, limit); }
}

/**
 * Follows the scan routing: the assessment of an isolated scan never reaches durable storage. Its id is remembered as
 * isolated and, like the scan ids, never forgotten: after a reset wipes the overlay it answers "not found" from memory
 * instead of falling through to Supabase.
 */
export class RoutingAssessmentRepository implements AssessmentRepository {
  private readonly isolated = new Set<string>();
  constructor(private readonly durable: AssessmentRepository, readonly overlay: InMemoryAssessmentRepository,
    private readonly scans: RoutingScanRepository) {}
  private of(id: string): AssessmentRepository { return this.isolated.has(id) ? this.overlay : this.durable; }
  async create(record: AssessmentRecord) {
    if (!this.scans.isIsolated(record.scan_id)) return this.durable.create(record);
    // Before the write, so the id is never routed anywhere else.
    this.isolated.add(record.id);
    const created = await this.overlay.create(record);
    // An assessment that already existed for the scan is returned instead of the new one; that id is isolated too.
    this.isolated.add(created.id);
    return created;
  }
  get(id: string) { return this.of(id).get(id); }
  getByScan(scanId: string) {
    return (this.scans.isIsolated(scanId) ? this.overlay : this.durable).getByScan(scanId);
  }
  commit(id: string, revision: number, update: AssessmentUpdate, events?: AnswerEvent[]) {
    return this.of(id).commit(id, revision, update, events);
  }
  async planningBefore(before: string) {
    return [...await this.durable.planningBefore(before), ...await this.overlay.planningBefore(before)];
  }
  // A policy lives beside its assessment: an isolated assessment's policy never reaches the durable store.
  policy(assessmentId: string) { return this.of(assessmentId).policy(assessmentId); }
  openPendingPolicy(open: PolicyOpen) { return this.of(open.assessment_id).openPendingPolicy(open); }
  // A policy id names no assessment: the overlay is asked first, as it only ever holds an isolated scan's.
  async policyById(id: string) { return (await this.overlay.policyById(id)) ?? this.durable.policyById(id); }
  async setPolicyCheckout(id: string, checkout: { session_id: string; url: string; expires_at: string }) {
    return (await this.overlay.policyById(id) ? this.overlay : this.durable).setPolicyCheckout(id, checkout);
  }
  async issuePaidPolicy(id: string, paid: { issued_at: string; paid_session_id: string | null; subscription_id: string | null }) {
    return (await this.overlay.policyById(id) ? this.overlay : this.durable).issuePaidPolicy(id, paid);
  }
  async policyInForce(orgId: string, day: string) {
    return (await this.durable.policyInForce(orgId, day)) || this.overlay.policyInForce(orgId, day);
  }
  async issuedPolicies(orgId: string) {
    return [...await this.durable.issuedPolicies(orgId), ...await this.overlay.issuedPolicies(orgId)].sort(newestIssuedFirst);
  }
  async declinedUntil(canonicalDomain: string) {
    const ends = (await Promise.all([this.durable.declinedUntil(canonicalDomain), this.overlay.declinedUntil(canonicalDomain)]))
      .filter((end): end is string => end !== null).sort();
    return ends.at(-1) ?? null;
  }
}
