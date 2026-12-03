-- Policies bought from bank 4.0 quotes (config 1.3.0). One assessment holds at most one policy record, and it is only ever bought
-- by an organization: the pre-checkout (account, organization, claim) comes before the payment.
--
-- A policy is born `pending_payment`, with no number, when the firm opens the payment of its quote. It becomes `issued` only once
-- the payment is confirmed (Stripe's checkout.session.completed): only then does it take a number from the sequence, so an
-- abandoned checkout burns none. A payment that fails or a checkout that expires leaves the record pending, as the trace of an
-- attempt; it is never deleted. Every write goes through the service-role-only RPCs below, as assessments go through theirs.
--
-- Production: this migration is NOT applied by any deploy. Run `npm run db:push` against Supabase "Arca-base" by hand.
-- Pilot applies it on its next deploy (deploy/pilot/db/migrate.sh).
begin;

-- Global and never reset: the year in the number is the year of issue, not a counter boundary.
create sequence public.policy_number_seq as bigint start with 1 increment by 1 no cycle;

create table public.policies (
  id uuid primary key default gen_random_uuid(),
  policy_number text unique check (policy_number ~ '^ARCA-[A-Z]{2}-[0-9]{4}-[0-9]{6,}$'),
  assessment_id text not null unique references public.assessments(id) on delete restrict,
  scan_id text not null check (length(scan_id) > 0),
  -- The organization that buys it, and that the policy, once in force, lets into the platform.
  org_id uuid not null references public.organizations(id) on delete restrict,
  limit_amount integer not null check (limit_amount > 0),
  annual_premium integer not null check (annual_premium > 0),
  payment_option text not null check (payment_option in ('annual', 'monthly')),
  total_amount integer not null check (total_amount > 0),
  installment_count integer not null check (installment_count >= 1),
  installment_amount integer not null check (installment_amount > 0),
  first_installment_amount integer not null check (first_installment_amount >= installment_amount),
  status text not null default 'pending_payment' check (status in ('pending_payment', 'issued', 'cancelled')),
  config_version text not null check (length(config_version) > 0),
  bank_version text not null check (length(bank_version) > 0),
  -- Frozen from the assessment's config when the record is opened, so the issue never reads a config again.
  number_state text not null check (number_state ~ '^[A-Z]{2}$'),
  policy_term_days integer not null check (policy_term_days > 0),
  -- The payment in progress: the Checkout Session the firm is sent to, while the policy is pending.
  checkout_session_id text unique,
  checkout_url text,
  checkout_expires_at timestamptz,
  -- Set at issue: the payment that confirmed it, and the subscription of a monthly plan.
  paid_session_id text,
  subscription_id text,
  issued_at timestamptz,
  effective_from date,
  effective_to date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- The instalments add up to exactly what the firm pays, and the remainder of the split sits on the first one.
  constraint policy_installments_add_up check (first_installment_amount + installment_amount * (installment_count - 1) = total_amount),
  constraint policy_remainder_on_first check (first_installment_amount - installment_amount < installment_count),
  constraint policy_annual_single_installment check (payment_option <> 'annual' or installment_count = 1),
  -- A number, a date of issue and a period exist exactly when the policy was issued (or issued and then cancelled).
  constraint policy_issued_has_number check ((status = 'pending_payment') = (policy_number is null)
    and (status = 'pending_payment') = (issued_at is null) and (status = 'pending_payment') = (effective_from is null)
    and (status = 'pending_payment') = (effective_to is null)),
  constraint policy_effective_order check (effective_to is null or effective_to > effective_from)
);
create index policies_org_in_force_idx on public.policies (org_id, effective_from, effective_to) where status = 'issued';

-- A pending policy may change (another limit or plan before paying, a new checkout, its issue); an issued one can only be
-- cancelled; a cancelled one never changes; none is ever deleted.
create function public.guard_policy_history() returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if tg_op = 'DELETE' then raise exception 'Policies are never deleted; cancel them instead'; end if;
  if old.status = 'pending_payment' then
    if new.status not in ('pending_payment', 'issued') then raise exception 'A pending policy is issued, never cancelled before payment'; end if;
    if new.assessment_id is distinct from old.assessment_id or new.org_id is distinct from old.org_id or new.scan_id is distinct from old.scan_id then
      raise exception 'A policy keeps its assessment and organization';
    end if;
    return new;
  end if;
  if old.status = 'issued' and new.status = 'cancelled'
    and (to_jsonb(new) - 'status' - 'updated_at') = (to_jsonb(old) - 'status' - 'updated_at') then
    return new;
  end if;
  raise exception 'An issued policy can only be cancelled';
end;
$$;
create trigger policies_preserve_history before update or delete on public.policies
  for each row execute function public.guard_policy_history();

-- Opens (or reopens) the pending policy of a completed assessment for an organization, or returns the policy it already holds.
-- Returns {created, changed, policy}. One record per assessment ever: a transaction-scoped lock per assessment makes two
-- simultaneous requests meet on the same row, and the unique assessment_id stands behind it. An issued policy is returned as it is.
-- A pending one with other terms (another limit or plan before paying) takes the new terms and drops its checkout, which the
-- caller replaces. The amounts are the caller's (the API recomputes them from the assessment's frozen config); never a number.
create function public.open_pending_policy(p_policy jsonb) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  stored public.policies%rowtype;
  assessment public.assessments%rowtype;
  terms jsonb := jsonb_build_object('limit_amount', (p_policy ->> 'limit_amount')::integer, 'payment_option', p_policy ->> 'payment_option');
begin
  if jsonb_typeof(p_policy) is distinct from 'object' then raise exception 'Policy must be an object'; end if;
  perform pg_advisory_xact_lock(hashtextextended('policy:' || (p_policy ->> 'assessment_id'), 0));
  select * into stored from public.policies where assessment_id = p_policy ->> 'assessment_id';
  if found then
    if stored.status <> 'pending_payment'
      or (jsonb_build_object('limit_amount', stored.limit_amount, 'payment_option', stored.payment_option) = terms) then
      return jsonb_build_object('created', false, 'changed', false, 'policy', to_jsonb(stored));
    end if;
    update public.policies set limit_amount = (p_policy ->> 'limit_amount')::integer, annual_premium = (p_policy ->> 'annual_premium')::integer,
      payment_option = p_policy ->> 'payment_option', total_amount = (p_policy ->> 'total_amount')::integer,
      installment_count = (p_policy ->> 'installment_count')::integer, installment_amount = (p_policy ->> 'installment_amount')::integer,
      first_installment_amount = (p_policy ->> 'first_installment_amount')::integer, checkout_session_id = null, checkout_url = null,
      checkout_expires_at = null, updated_at = coalesce((p_policy ->> 'at')::timestamptz, now())
    where id = stored.id returning * into stored;
    return jsonb_build_object('created', false, 'changed', true, 'policy', to_jsonb(stored));
  end if;
  select * into assessment from public.assessments where id = p_policy ->> 'assessment_id';
  if not found then raise exception 'Unknown assessment'; end if;
  if assessment.status <> 'COMPLETED' then raise exception 'Only a completed assessment opens a policy'; end if;
  if assessment.scan_id is distinct from p_policy ->> 'scan_id' then raise exception 'Policy scan does not match its assessment'; end if;
  insert into public.policies(assessment_id, scan_id, org_id, limit_amount, annual_premium, payment_option, total_amount,
    installment_count, installment_amount, first_installment_amount, config_version, bank_version, number_state, policy_term_days,
    created_at, updated_at)
  values (p_policy ->> 'assessment_id', p_policy ->> 'scan_id', (p_policy ->> 'org_id')::uuid, (p_policy ->> 'limit_amount')::integer,
    (p_policy ->> 'annual_premium')::integer, p_policy ->> 'payment_option', (p_policy ->> 'total_amount')::integer,
    (p_policy ->> 'installment_count')::integer, (p_policy ->> 'installment_amount')::integer,
    (p_policy ->> 'first_installment_amount')::integer, p_policy ->> 'config_version', p_policy ->> 'bank_version',
    p_policy ->> 'number_state', (p_policy ->> 'policy_term_days')::integer,
    coalesce((p_policy ->> 'at')::timestamptz, now()), coalesce((p_policy ->> 'at')::timestamptz, now()))
  returning * into stored;
  return jsonb_build_object('created', true, 'changed', false, 'policy', to_jsonb(stored));
end;
$$;

-- Records the Checkout Session a pending policy is paid through. A policy no longer pending is returned unchanged.
create function public.set_policy_checkout(p_id uuid, p_session_id text, p_url text, p_expires_at timestamptz) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  stored public.policies%rowtype;
begin
  update public.policies set checkout_session_id = p_session_id, checkout_url = p_url, checkout_expires_at = p_expires_at, updated_at = now()
  where id = p_id and status = 'pending_payment' returning * into stored;
  if not found then select * into stored from public.policies where id = p_id; end if;
  if not found then raise exception 'Unknown policy'; end if;
  return to_jsonb(stored);
end;
$$;

-- Issues a pending policy whose payment was confirmed: it takes its number from the sequence now, its date of issue and its period
-- (from the day of issue in America/New_York, for the term frozen in the record). Returns {issued, policy}: `issued` is false when
-- the policy was already issued (Stripe retries webhooks), and then nothing changes and no number is taken. The row lock makes two
-- deliveries at once issue it once.
create function public.issue_paid_policy(p_id uuid, p_issued_at timestamptz, p_paid_session_id text, p_subscription_id text) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  stored public.policies%rowtype;
  day date := (p_issued_at at time zone 'America/New_York')::date;
begin
  select * into stored from public.policies where id = p_id for update;
  if not found then raise exception 'Unknown policy'; end if;
  if stored.status <> 'pending_payment' then return jsonb_build_object('issued', false, 'policy', to_jsonb(stored)); end if;
  update public.policies set status = 'issued', issued_at = p_issued_at, effective_from = day, effective_to = day + stored.policy_term_days,
    paid_session_id = p_paid_session_id, subscription_id = p_subscription_id, checkout_url = null, updated_at = p_issued_at,
    policy_number = format('ARCA-%s-%s-%s', stored.number_state, to_char(p_issued_at at time zone 'America/New_York', 'YYYY'),
      lpad(nextval('public.policy_number_seq')::text, 6, '0'))
  where id = p_id returning * into stored;
  return jsonb_build_object('issued', true, 'policy', to_jsonb(stored));
end;
$$;

-- Whether the organization holds a policy in force on that day: issued, from its first day up to (not including) its last.
create function public.policy_in_force(p_org_id uuid, p_day date) returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select exists (select 1 from public.policies where org_id = p_org_id and status = 'issued'
    and effective_from <= p_day and p_day < effective_to);
$$;

alter table public.policies enable row level security;
revoke all on public.policies from public, anon, authenticated, service_role;
revoke all on sequence public.policy_number_seq from public, anon, authenticated, service_role;
grant select on public.policies to service_role;
revoke all on function public.guard_policy_history() from public, anon, authenticated;
revoke all on function public.open_pending_policy(jsonb), public.set_policy_checkout(uuid, text, text, timestamptz),
  public.issue_paid_policy(uuid, timestamptz, text, text), public.policy_in_force(uuid, date) from public, anon, authenticated;
grant execute on function public.open_pending_policy(jsonb), public.set_policy_checkout(uuid, text, text, timestamptz),
  public.issue_paid_policy(uuid, timestamptz, text, text), public.policy_in_force(uuid, date) to service_role;

commit;
