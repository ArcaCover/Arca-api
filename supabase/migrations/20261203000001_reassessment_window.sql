-- The reassessment window of a declined assessment (bank 4.0). A declined result tells the firm it can run a new assessment in
-- `reassessAfterDays` days; POST /scan holds the domain to that until the window ends. The window is measured from the
-- assessment's completion with the days its own frozen result carries, and is unrelated to the scan cache.
--
-- Production: this migration is NOT applied by any deploy. Run `npm run db:push` against Supabase "Arca-base" by hand.
-- Pilot applies it on its next deploy (deploy/pilot/db/migrate.sh).
begin;

-- Only declined assessments are ever looked up here, by the domain their Layer 1 snapshot was scored for.
create index assessments_declined_domain_idx on public.assessments ((layer1_snapshot ->> 'domain'))
  where status = 'COMPLETED' and result -> 'outcome' ->> 'type' = 'declined';

-- The instant until which the domain cannot start a new scan, or null when no declined assessment holds it.
create function public.declined_until(p_domain text) returns timestamptz
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select max(completed_at + make_interval(days => (result -> 'outcome' -> 'declined' ->> 'reassessAfterDays')::integer))
  from public.assessments
  where layer1_snapshot ->> 'domain' = p_domain
    and status = 'COMPLETED'
    and result -> 'outcome' ->> 'type' = 'declined'
    and completed_at is not null;
$$;

revoke all on function public.declined_until(text) from public, anon, authenticated;
grant execute on function public.declined_until(text) to service_role;

commit;
