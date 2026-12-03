import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AssessmentView, type AnswerValue } from '@arca/contracts';
import { fixtureResult } from '../../../../packages/contracts/tests/fixture.js';
import { SupabaseAssessmentRepository, type PolicyOpen } from '../../src/assessment/repository.js';
import { AssessmentService } from '../../src/assessment/service.js';
import type { ScanRecord } from '../../src/repositories/types.js';
import { pglitePostgrest } from '../fixtures/pglite-postgrest.js';

// The policies migration against the real tables through supabase-js and the PostgREST stand-in over PGlite (Prompt 21): a policy
// is born pending with no number; only its paid issue takes one from the sequence, once, however often it is confirmed; an
// abandoned one takes none; one record per assessment; the table refuses what the API must never write; only the RPCs write.
const directory = new URL('../../../../supabase/migrations/', import.meta.url);
const NOW = Date.parse('2026-12-02T15:00:00.000Z');
const one = (optionId: string): AnswerValue => ({ kind: 'option', optionId });
const many = (...optionIds: string[]): AnswerValue => ({ kind: 'options', optionIds });
const answers: Record<string, AnswerValue> = {
  G1: many('G1-legal-research', 'G1-case-software'), G2: many('G2-research'), C1: many('C1-none'), C2: one('C2-yes'),
  F1: one('F1-6-15'), B1: { kind: 'number', value: 5 }, C3: one('C3-never'), 'P3-1': one('P31-always'), 'P3-2': one('P32-always'),
  'DG-1': one('DG1-anon'), 'P3-3': one('P33-owner'),
};

describe('the policies table and its RPCs', () => {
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

  async function organization(): Promise<string> {
    const id = randomUUID();
    await db.query(`insert into public.organizations (id, name, created_by) values ($1, 'Smith Law', $2)`, [id, randomUUID()]);
    return id;
  }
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
  const terms = (assessmentId: string, scanId: string, orgId: string, extra: Partial<PolicyOpen> = {}): PolicyOpen => ({
    assessment_id: assessmentId, scan_id: scanId, org_id: orgId, limit_amount: 1_000_000, annual_premium: 12_000, payment_option: 'monthly',
    total_amount: 12_005, installment_count: 12, installment_amount: 1000, first_installment_amount: 1005, config_version: '1.3.0',
    bank_version: '4.0', number_state: 'FL', policy_term_days: 365, at: new Date(NOW).toISOString(), ...extra });
  const paid = (session: string) => ({ issued_at: new Date(NOW).toISOString(), paid_session_id: session, subscription_id: null });

  it('opens a pending policy with no number, and numbers it only when it is paid, once', async () => {
    const org = await organization();
    const id = await completed('sc_pol1');
    const opened = await repository.openPendingPolicy(terms(id, 'sc_pol1', org));
    expect(opened).toMatchObject({ created: true, changed: false, policy: { status: 'pending_payment', policy_number: null, issued_at: null,
      effective_from: null, org_id: org } });
    const withCheckout = await repository.setPolicyCheckout(opened.policy.id, { session_id: 'cs_1', url: 'https://checkout.stripe.com/cs_1',
      expires_at: new Date(NOW + 3_600_000).toISOString() });
    expect(withCheckout).toMatchObject({ checkout_session_id: 'cs_1', checkout_url: 'https://checkout.stripe.com/cs_1' });
    const issued = await repository.issuePaidPolicy(opened.policy.id, paid('cs_1'));
    expect(issued).toMatchObject({ issued: true, policy: { status: 'issued', policy_number: 'ARCA-FL-2026-000001', effective_from: '2026-12-02',
      effective_to: '2027-12-02', issued_at: new Date(NOW).toISOString(), paid_session_id: 'cs_1', checkout_url: null } });
    // Stripe retries: the same confirmation again changes nothing and takes no number.
    const again = await repository.issuePaidPolicy(opened.policy.id, paid('cs_1'));
    expect(again).toEqual({ issued: false, policy: issued.policy });
    expect(await repository.policy(id)).toEqual(issued.policy);
  });
  it('keeps one record per assessment: the same terms return it, other terms change it while pending, never once issued', async () => {
    const org = await organization();
    const id = await completed('sc_pol2');
    const first = await repository.openPendingPolicy(terms(id, 'sc_pol2', org));
    const both = await Promise.all([repository.openPendingPolicy(terms(id, 'sc_pol2', org)), repository.openPendingPolicy(terms(id, 'sc_pol2', org))]);
    expect(both.map(result => [result.created, result.policy.id])).toEqual([[false, first.policy.id], [false, first.policy.id]]);
    await repository.setPolicyCheckout(first.policy.id, { session_id: 'cs_2', url: 'https://checkout.stripe.com/cs_2', expires_at: new Date(NOW).toISOString() });
    const changed = await repository.openPendingPolicy(terms(id, 'sc_pol2', org, { payment_option: 'annual', total_amount: 10_800,
      installment_count: 1, installment_amount: 10_800, first_installment_amount: 10_800 }));
    expect(changed).toMatchObject({ created: false, changed: true, policy: { id: first.policy.id, payment_option: 'annual', checkout_session_id: null } });
    await repository.issuePaidPolicy(first.policy.id, paid('cs_3'));
    const after = await repository.openPendingPolicy(terms(id, 'sc_pol2', org));
    expect(after).toMatchObject({ created: false, changed: false, policy: { status: 'issued', payment_option: 'annual' } });
    expect((await db.query<{ n: number }>('select count(*)::int as n from public.policies where assessment_id=$1', [id])).rows[0]!.n).toBe(1);
  });
  it('burns no number on an abandoned checkout, and keeps its record pending', async () => {
    const org = await organization();
    const abandoned = await completed('sc_pol3');
    const left = await repository.openPendingPolicy(terms(abandoned, 'sc_pol3', org));
    const bought = await completed('sc_pol4');
    const policy = await repository.openPendingPolicy(terms(bought, 'sc_pol4', org));
    const issued = await repository.issuePaidPolicy(policy.policy.id, paid('cs_4'));
    // Two policies were issued before in this file (000001, 000002); the abandoned one took nothing.
    expect(issued.policy.policy_number).toBe('ARCA-FL-2026-000003');
    expect(await repository.policyById(left.policy.id)).toMatchObject({ status: 'pending_payment', policy_number: null });
  });
  it('refuses an assessment that is not completed, and instalments that do not add up', async () => {
    const org = await organization();
    await expect(repository.openPendingPolicy(terms('as_missing', 'sc_x', org))).rejects.toThrow('Unable to open the policy');
    const id = await completed('sc_pol5');
    await expect(repository.openPendingPolicy(terms(id, 'sc_pol5', org, { first_installment_amount: 999 }))).rejects.toThrow('Unable to open the policy');
    expect(await repository.policy(id)).toBeNull();
  });
  it('keeps an issued policy unchanged except for its cancellation, never cancels a pending one, and never deletes', async () => {
    const org = await organization();
    const id = await completed('sc_pol6');
    const pending = await repository.openPendingPolicy(terms(id, 'sc_pol6', org));
    await expect(db.query(`update public.policies set status = 'cancelled' where id=$1`, [pending.policy.id])).rejects.toThrow('never cancelled before payment');
    await repository.issuePaidPolicy(pending.policy.id, paid('cs_6'));
    await expect(db.query('update public.policies set total_amount = 1 where id=$1', [pending.policy.id])).rejects.toThrow('can only be cancelled');
    await expect(db.query('delete from public.policies where id=$1', [pending.policy.id])).rejects.toThrow('never deleted');
    await db.query(`update public.policies set status = 'cancelled' where id=$1`, [pending.policy.id]);
    await expect(db.query(`update public.policies set status = 'issued' where id=$1`, [pending.policy.id])).rejects.toThrow('can only be cancelled');
  });
  it('says whether an organization holds a policy in force on a day', async () => {
    const org = await organization();
    const id = await completed('sc_pol7');
    const pending = await repository.openPendingPolicy(terms(id, 'sc_pol7', org));
    expect(await repository.policyInForce(org, '2026-12-02')).toBe(false); // pending is not in force
    await repository.issuePaidPolicy(pending.policy.id, paid('cs_7'));
    expect(await repository.policyInForce(org, '2026-12-01')).toBe(false);
    expect(await repository.policyInForce(org, '2026-12-02')).toBe(true);
    expect(await repository.policyInForce(org, '2027-12-01')).toBe(true);
    expect(await repository.policyInForce(org, '2027-12-02')).toBe(false);
    expect(await repository.policyInForce(await organization(), '2026-12-02')).toBe(false);
  });
  it('computes the reassessment window of a declined assessment in the database', async () => {
    expect(await repository.declinedUntil('smithlaw.com')).toBeNull(); // quoted assessments hold nothing
    await completed('sc_declined', { ...answers, C1: many('C1-claim-2to5y'), C2: one('C2-renewing'), C3: one('C3-unsure'),
      'P3-1': one('P31-no-rule'), 'P3-2': one('P32-time'), 'DG-1': one('DG1-unsure'), 'P3-3': one('P33-none') }, true);
    expect(await repository.declinedUntil('smithlaw.com')).toBe(new Date(NOW + 90 * 86_400_000).toISOString());
    expect(await repository.declinedUntil('other.com')).toBeNull();
  });
  it('lets the service role read policies and write them only through the RPCs', async () => {
    const grants = (await db.query<{ privilege_type: string }>(`select privilege_type from information_schema.role_table_grants
      where table_schema='public' and table_name='policies' and grantee='service_role' order by 1`)).rows.map(r => r.privilege_type);
    expect(grants).toEqual(['SELECT']);
    const rls = (await db.query<{ relrowsecurity: boolean }>(`select relrowsecurity from pg_class where oid='public.policies'::regclass`)).rows[0]!;
    expect(rls.relrowsecurity).toBe(true);
    for (const fn of ['public.open_pending_policy(jsonb)', 'public.set_policy_checkout(uuid,text,text,timestamptz)',
      'public.issue_paid_policy(uuid,timestamptz,text,text)', 'public.policy_in_force(uuid,date)', 'public.declined_until(text)']) {
      const execute = (await db.query<{ anon: boolean; service: boolean }>(`select has_function_privilege('anon',$1,'execute') as anon,
        has_function_privilege('service_role',$1,'execute') as service`, [fn])).rows[0]!;
      expect(execute, fn).toEqual({ anon: false, service: true });
    }
  });
});
