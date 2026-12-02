-- The exact attorney count of the pre-checkout (2026-12-02, contracts 0.6.2). The form asked for a band (1, 2-5, 6-20, 21-50, 50+);
-- it now asks for the number, with the bounds of the assessment's B1 (1 to 500), so the form and the premium count attorneys the
-- same way. Additive: one nullable column, and create_organization_with_profile writes it. attorney_range stays, derived from the
-- count by the back, so every reader of the band keeps working and a profile written before this migration keeps its band alone.
-- No scan table changes.
begin;

alter table public.org_profiles
  add column attorney_count integer check (attorney_count between 1 and 500);

create or replace function public.create_organization_with_profile(p_org jsonb, p_owner jsonb, p_analysis jsonb, p_profile jsonb) returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org_id uuid := (p_org->>'id')::uuid;
  v_profile jsonb := nullif(p_profile, 'null'::jsonb);
begin
  if v_profile is not null and (v_profile->>'org_id')::uuid is distinct from v_org_id then
    raise exception 'webapp_invalid:organization' using errcode = 'P0001';
  end if;
  perform public.create_organization(p_org, p_owner, p_analysis);
  if v_profile is not null then
    insert into public.org_profiles (org_id, contact_name, contact_role, contact_phone, legal_name, ein, address_line1, address_city,
      address_state, address_postal_code, address_country, attorney_range, attorney_count, practice_states, created_by, created_at,
      updated_at)
    values (v_org_id, v_profile->>'contact_name', v_profile->>'contact_role', v_profile->>'contact_phone', v_profile->>'legal_name',
      v_profile->>'ein', v_profile->>'address_line1', v_profile->>'address_city', v_profile->>'address_state',
      v_profile->>'address_postal_code', coalesce(v_profile->>'address_country', 'US'), v_profile->>'attorney_range',
      (v_profile->>'attorney_count')::integer,
      array(select jsonb_array_elements_text(v_profile->'practice_states')), (v_profile->>'created_by')::uuid,
      (v_profile->>'created_at')::timestamptz, (v_profile->>'updated_at')::timestamptz);
  end if;
end;
$$;

-- create or replace keeps the function's privileges; stated again so this file reads complete on its own (DN-13 §5.5).
revoke all on function public.create_organization_with_profile(jsonb, jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.create_organization_with_profile(jsonb, jsonb, jsonb, jsonb) to service_role;

commit;
