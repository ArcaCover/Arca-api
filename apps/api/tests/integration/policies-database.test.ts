import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AssessmentView, type AnswerValue } from '@arca/contracts';
import { fixtureResult } from '../../../../packages/contracts/tests/fixture.js';
import { SupabaseAssessmentRepository } from '../../src/assessment/repository.js';
import { AssessmentService, PolicyExists } from '../../src/assessment/service.js';
import type { ScanRecord } from '../../src/repositories/types.js';
import { pglitePostgrest } from '../fixtures/pglite-postgrest.js';

// The policies migration against the real tables through supabase-js and the PostgREST stand-in over PGlite: the sequence
// numbers, the RPC is idempotent and leaves no gap, the table refuses what the API must never write, and only the RPC writes.
const directory = new URL('../../../../supabase/migrations/', import.meta.url);
const NOW = Date.parse('2026-12-02T15:00:00.000Z');
const one = (optionId: string): AnswerValue => ({ kind: 'option', optionId });
const many = (...optionIds: string[]): AnswerValue => ({ kind: 'options', optionIds });
const answers: Record<string, AnswerValue> = {
  G1: many('G1-legal-research', 'G1-case-software'), G2: many('G2-research'), C1: many('C1-none'), C2: one('C2-yes'),
  F1: one('F1-6-15'), B1: { kind: 'number', value: 5 }, C3: one('C3-never'), 'P3-1': one('P31-always'), 'P3-2': one('P32-always'), 'DG-1': one('DG1-anon'),
  'P3-3': one('P33-owner'),
};

describe('the policies table and issue_policy', () => {
  let db: PGlite;
  let service: AssessmentService;
  let repository: SupabaseAssessmentRepository;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
    for (const name of (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort()) {
      await db.exec(await readFile(new URL(name, directory), 'utf8'));
    }
    const client = createClient('http://pglite.test', 'sb_secret_fixture',
      { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: pglitePostgrest(db) } });
    repository = new SupabaseAssessmentRepository(client);
    service = new AssessmentService({ repository, now: () => NOW, engine: 'underwriting', underwriting: { binding: true } });
  });
  afterAll(async () => { await db?.close(); });

  async function completed(scanId: string, given = answers, zeroed = false): Promise<string> {
    const result = fixtureResult({ scanId });
    if (zeroed) for (const key of ['aiGovernance', 'professionalStanding', 'firmMaturity'] as const) result.preScore.categories[key].score = 0;
    await db.query(`insert into public.scans (scan_id,email,canonical_domain,domain_resolution,status,result,created_at,completed_at)
      values ($1,'contact@smithlaw.com','smithlaw.com',$2,'COMPLETED',$3,$4,$4)`,
    [scanId, JSON.stringify({ status: 'RESOLVED', canonicalDomain: 'smithlaw.com', source: 'request', reason: null }),
      JSON.stringify(result), new Date(NOW - 60_000).toISOString()]);
    const scan: ScanRecord = { id: scanId, scan_id: scanId, email: 'contact@smithlaw.com', canonical_domain: 'smithlaw.com',
      domain_resolution: { status: 'RESOLVED', canonicalDomain: 'smithlaw.com', source: 'request', reason: null },
      status: 'COMPLETED', result, created_at: new Date(NOW - 60_000).toISOString(), completed_at: new Date(NOW - 60_000).toISOString(),
      duration_ms: 1000, cached: false };
    const record = await service.start(scan);
    for (let i = 0; i < 20; i++) {
      const view = AssessmentView.parse(service.view(await service.get(record.id)));
      const pending = view.questions.find(q => !view.answers[q.id]);
      if (!pending) break;
      await service.save(record.id, pending.id, given[pending.id]!);
    }
    await service.complete(record.id);
    return record.id;
  }

  it('numbers policies from the sequence, padded to six digits, and stores the server’s amounts', async () => {
    const first = await completed('sc_pol1');
    const second = await completed('sc_pol2');
    const a = await service.issuePolicy(first, { limitAmount: 1_000_000, paymentOption: 'monthly' });
    const b = await service.issuePolicy(second, { limitAmount: 250_000, paymentOption: 'annual' });
    expect([a.created, b.created]).toEqual([true, true]);
    expect([a.policy.policyNumber, b.policy.policyNumber]).toEqual(['ARCA-FL-2026-000001', 'ARCA-FL-2026-000002']);
    expect(a.policy).toMatchObject({ effectiveFrom: '2026-12-02', effectiveTo: '2027-12-02', status: 'issued', issuedAt: '2026-12-02T15:00:00.000Z' });
    expect(a.policy.firstInstallmentAmount + a.policy.installmentAmount * 11).toBe(a.policy.totalAmount);
    const row = (await db.query<{ config_version: string; bank_version: string; scan_id: string }>(
      'select config_version, bank_version, scan_id from public.policies where assessment_id=$1', [first])).rows[0]!;
    expect(row).toEqual({ config_version: '1.3.0', bank_version: '4.0', scan_id: 'sc_pol1' });
    expect(await service.policy(first)).toEqual(a.policy);
  });
  it('returns the existing policy to a repeated or simultaneous request and spends no number on it', async () => {
    const id = await completed('sc_pol3');
    const both = await Promise.all([service.issuePolicy(id, { limitAmount: 500_000, paymentOption: 'annual' }),
      service.issuePolicy(id, { limitAmount: 500_000, paymentOption: 'annual' })]);
    expect(both.filter(r => r.created)).toHaveLength(1);
    expect(both[0]!.policy).toEqual(both[1]!.policy);
    expect(both[0]!.policy.policyNumber).toBe('ARCA-FL-2026-000003');
    await expect(service.issuePolicy(id, { limitAmount: 500_000, paymentOption: 'monthly' })).rejects.toBeInstanceOf(PolicyExists);
    // The RPC itself, called again behind the service's back, returns the stored policy and takes no number.
    const stored = (await repository.policy(id))!;
    const replay = await repository.issuePolicy({ ...stored, number_state: 'FL' } as never);
    expect(replay).toEqual({ created: false, policy: stored });
    const next = await service.issuePolicy(await completed('sc_pol4'), { limitAmount: 500_000, paymentOption: 'annual' });
    expect(next.policy.policyNumber).toBe('ARCA-FL-2026-000004');
    expect((await db.query<{ n: number }>('select count(*)::int as n from public.policies where assessment_id=$1', [id])).rows[0]!.n).toBe(1);
  });
  it('refuses an assessment that is not completed, and installments that do not add up', async () => {
    await expect(repository.issuePolicy({ assessment_id: 'as_missing', scan_id: 'sc_x', limit_amount: 1, annual_premium: 1,
      payment_option: 'annual', total_amount: 1, installment_count: 1, installment_amount: 1, first_installment_amount: 1,
      effective_from: '2026-12-02', effective_to: '2027-12-02', config_version: '1.3.0', bank_version: '4.0',
      issued_at: new Date(NOW).toISOString(), number_state: 'FL' })).rejects.toThrow('Unable to issue policy');
    const id = await completed('sc_pol5');
    await expect(repository.issuePolicy({ assessment_id: id, scan_id: 'sc_pol5', limit_amount: 1_000_000, annual_premium: 12_000,
      payment_option: 'monthly', total_amount: 12_000, installment_count: 12, installment_amount: 1000, first_installment_amount: 999,
      effective_from: '2026-12-02', effective_to: '2027-12-02', config_version: '1.3.0', bank_version: '4.0',
      issued_at: new Date(NOW).toISOString(), number_state: 'FL' })).rejects.toThrow('Unable to issue policy');
    expect(await repository.policy(id)).toBeNull();
  });
  it('keeps an issued policy unchanged except for its cancellation, and never deletes it', async () => {
    const id = await completed('sc_pol6');
    await service.issuePolicy(id, { limitAmount: 1_000_000, paymentOption: 'annual' });
    await expect(db.query('update public.policies set total_amount = 1 where assessment_id=$1', [id])).rejects.toThrow('can only be cancelled');
    await expect(db.query('delete from public.policies where assessment_id=$1', [id])).rejects.toThrow('never deleted');
    await db.query(`update public.policies set status = 'cancelled' where assessment_id=$1`, [id]);
    await expect(db.query(`update public.policies set status = 'issued' where assessment_id=$1`, [id])).rejects.toThrow('can only be cancelled');
  });
  it('computes the reassessment window of a declined assessment in the database', async () => {
    expect(await repository.declinedUntil('smithlaw.com')).toBeNull(); // quoted assessments hold nothing
    await completed('sc_declined', { ...answers, C1: many('C1-claim-2to5y'), C2: one('C2-renewing'), C3: one('C3-unsure'),
      'P3-1': one('P31-no-rule'), 'P3-2': one('P32-time'), 'DG-1': one('DG1-unsure'), 'P3-3': one('P33-none') }, true);
    expect(await repository.declinedUntil('smithlaw.com')).toBe(new Date(NOW + 90 * 86_400_000).toISOString());
    expect(await repository.declinedUntil('other.com')).toBeNull();
    const execute = (await db.query<{ anon: boolean; service: boolean }>(`select has_function_privilege('anon','public.declined_until(text)','execute') as anon,
      has_function_privilege('service_role','public.declined_until(text)','execute') as service`)).rows[0]!;
    expect(execute).toEqual({ anon: false, service: true });
  });
  it('lets the service role read policies and write them only through the RPC', async () => {
    const grants = (await db.query<{ privilege_type: string }>(`select privilege_type from information_schema.role_table_grants
      where table_schema='public' and table_name='policies' and grantee='service_role' order by 1`)).rows.map(r => r.privilege_type);
    expect(grants).toEqual(['SELECT']);
    const rls = (await db.query<{ relrowsecurity: boolean }>(`select relrowsecurity from pg_class where oid='public.policies'::regclass`)).rows[0]!;
    expect(rls.relrowsecurity).toBe(true);
    const execute = (await db.query<{ anon: boolean; service: boolean }>(`select has_function_privilege('anon','public.issue_policy(jsonb)','execute') as anon,
      has_function_privilege('service_role','public.issue_policy(jsonb)','execute') as service`)).rows[0]!;
    expect(execute).toEqual({ anon: false, service: true });
  });
});
