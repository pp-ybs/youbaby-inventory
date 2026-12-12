-- Owner, 12 Dec 2026: "I want house of flowers and carousel themes to be blocked
-- from taken to homeservice". The tag "Studio only" (static_tags) is the switch the
-- inventory app now shows on every shoot item; the booking platform stops a tagged
-- item being picked for a home-service / outdoor session. Idempotent.
-- Applied live with apply_migration (Supabase MCP) on 12 Dec 2026.
do $$
declare n int;
begin
  update inv_item
     set static_tags = array(select distinct x from unnest(coalesce(static_tags, '{}'::text[]) || array['Studio only']) x),
         updated_at = now()
   where code in ('CH-SET-018','CH-SET-056','CH-SET-064','CS-SET-097')
     and not ('Studio only' = any(coalesce(static_tags, '{}'::text[])));
  get diagnostics n = row_count;
  raise notice 'tagged % item(s)', n;
end $$;
