-- Read-only. The variants of disciplineHistory10Year that the Florida Bar actor returned on real scans, before changing the
-- Bar parser (apps/api/src/pipeline/directories.ts, parseBar). Run in the Supabase SQL editor of "Arca-base".
-- scan_raw_data.raw_content (source = 'bar') is JSON: {"queries":[{"target":..,"items":[..]|null,"error":..}], ...}
with items as (
  select r.scan_id, item
  from public.scan_raw_data r
  cross join lateral jsonb_array_elements((r.raw_content::jsonb) -> 'queries') q
  cross join lateral jsonb_array_elements(
    case when jsonb_typeof(q -> 'items') = 'array' then q -> 'items' else '[]'::jsonb end) item
  where r.source = 'bar'
)
select
  case when not (item ? 'disciplineHistory10Year') then '<key absent>'
       when jsonb_typeof(item -> 'disciplineHistory10Year') <> 'string'
         then '<' || jsonb_typeof(item -> 'disciplineHistory10Year') || '>'
       else item ->> 'disciplineHistory10Year' end as value,
  count(*)                as records,
  count(distinct scan_id) as scans
from items
group by 1
order by records desc;
