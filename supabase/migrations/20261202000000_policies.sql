-- Policies issued from bank 4.0 quotes (config 1.2.0). One assessment issues at most one policy.
-- The policy number comes from a database sequence, never from application code, so it is unique under concurrency.
-- Every write goes through the service-role-only issue_policy RPC, as assessments go through theirs.
--
-- Production: this migration is NOT applied by any deploy. Run `npm run db:push` against Supabase "Arca-base" by hand.
-- Pilot applies it on its next deploy (deploy/pilot/db/migrate.sh).
begin;

-- Global and never reset: the year in the number is the year of issue, not a counter boundary.
create sequence public.policy_number_seq as bigint start with 1 increment by 1 no cycle;

create table public.policies (
  id uuid primary key default gen_random_uuid(),
  policy_number text not null unique check (policy_number ~ '^ARCA-[A-Z]{2}-[0-9]{4}-[0-9]{6,}$'),
  assessment_id text not null unique references public.assessments(id) on delete restrict,
  scan_id text not null check (length(scan_id) > 0),
  limit_amount integer not null check (limit_amount > 0),
  annual_premium integer not null check (annual_premium > 0),
  payment_option text not null check (payment_option in ('annual', 'monthly')),
  total_amount integer not null check (total_amount > 0),
  installment_count integer not null check (installment_count >= 1),
  installment_amount integer not null check (installment_amount > 0),
  first_installment_amount integer not null check (first_installment_amount >= installment_amount),
  effective_from date not null,
  effective_to date not null,
  status text not null default 'issued' check (status in ('issued', 'cancelled')),
  config_version text not null check (length(config_version) > 0),
  bank_version text not null check (length(bank_version) > 0),
  issued_at timestamptz not null default now(),
  constraint policy_effective_order check (effective_to > effective_from),
  -- The instalments add up to exactly what the firm pays, and the remainder of the split sits on the first one.
  constraint policy_installments_add_up check (first_installment_amount + installment_amount * (installment_count - 1) = total_amount),
  constraint policy_remainder_on_first check (first_installment_amount - installment_amount < installment_count),
  constraint policy_annual_single_installment check (payment_option <> 'annual' or installment_count = 1)
);

-- An issued policy never changes, except to be cancelled, and is never deleted.
create function public.guard_policy_history() returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if tg_op = 'DELETE' then raise exception 'Policies are never deleted; cancel them instead'; end if;
  if (to_jsonb(new) - 'status') is distinct from (to_jsonb(old) - 'status')
    or not (old.status = 'issued' and new.status in ('issued', 'cancelled')) then
    raise exception 'An issued policy can only be cancelled';
  end if;
  return new;
end;
$$;
create trigger policies_preserve_history before update or delete on public.policies
  for each row execute function public.guard_policy_history();

-- Issues the policy of a completed assessment, or returns the one it already issued. Returns {created, policy}.
-- A transaction-scoped lock per assessment makes two simultaneous requests return the same row: the second never takes a
-- number from the sequence, so a double click leaves no gap. The unique assessment_id stands behind the lock.
-- The amounts are the caller's (the API recomputes them from the assessment's frozen config); the number, never.
create function public.issue_policy(p_policy jsonb) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  stored public.policies%rowtype;
  assessment public.assessments%rowtype;
  state text := p_policy ->> 'number_state';
  issued timestamptz := coalesce((p_policy ->> 'issued_at')::timestamptz, now());
begin
  if jsonb_typeof(p_policy) is distinct from 'object' then raise exception 'Policy must be an object'; end if;
  perform pg_advisory_xact_lock(hashtextextended('policy:' || (p_policy ->> 'assessment_id'), 0));
  select * into stored from public.policies where assessment_id = p_policy ->> 'assessment_id';
  if found then return jsonb_build_object('created', false, 'policy', to_jsonb(stored)); end if;
  select * into assessment from public.assessments where id = p_policy ->> 'assessment_id';
  if not found then raise exception 'Unknown assessment'; end if;
  if assessment.status <> 'COMPLETED' then raise exception 'Only a completed assessment issues a policy'; end if;
  if assessment.scan_id is distinct from p_policy ->> 'scan_id' then raise exception 'Policy scan does not match its assessment'; end if;
  if state is null or state !~ '^[A-Z]{2}$' then raise exception 'Invalid policy number state'; end if;
  insert into public.policies(policy_number, assessment_id, scan_id, limit_amount, annual_premium, payment_option,
    total_amount, installment_count, installment_amount, first_installment_amount, effective_from, effective_to,
    config_version, bank_version, issued_at)
  values (
    format('ARCA-%s-%s-%s', state, to_char(issued at time zone 'America/New_York', 'YYYY'),
      lpad(nextval('public.policy_number_seq')::text, 6, '0')),
    p_policy ->> 'assessment_id', p_policy ->> 'scan_id', (p_policy ->> 'limit_amount')::integer,
    (p_policy ->> 'annual_premium')::integer, p_policy ->> 'payment_option', (p_policy ->> 'total_amount')::integer,
    (p_policy ->> 'installment_count')::integer, (p_policy ->> 'installment_amount')::integer,
    (p_policy ->> 'first_installment_amount')::integer, (p_policy ->> 'effective_from')::date,
    (p_policy ->> 'effective_to')::date, p_policy ->> 'config_version', p_policy ->> 'bank_version', issued)
  returning * into stored;
  return jsonb_build_object('created', true, 'policy', to_jsonb(stored));
end;
$$;

alter table public.policies enable row level security;
revoke all on public.policies from public, anon, authenticated, service_role;
revoke all on sequence public.policy_number_seq from public, anon, authenticated, service_role;
grant select on public.policies to service_role;
revoke all on function public.guard_policy_history() from public, anon, authenticated;
revoke all on function public.issue_policy(jsonb) from public, anon, authenticated;
grant execute on function public.issue_policy(jsonb) to service_role;

commit;
