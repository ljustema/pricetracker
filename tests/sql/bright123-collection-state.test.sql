-- Run standalone in a disposable, empty PostgreSQL database.
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
CREATE TABLE public.scrapers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), url text, script_metadata jsonb, next_run_time timestamptz
);
INSERT INTO public.scrapers (url, script_metadata) VALUES
  ('https://www.bright123.se', '{"catalog_plan":"bright123_v1"}'),
  ('https://www.bright123.se/', '{"catalog_plan":"bright123_v2","adaptive_pacing":true}'),
  ('https://example.com/', '{"catalog_plan":"bright123_v2","adaptive_pacing":true}'),
  ('https://www.bright123.se', '{"catalog_plan":"other"}');
\ir ../../supabase/migrations/20261230090000_bright123_collection_state.sql

DO $$
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='public.bright123_collection_state'::regclass)
    OR has_table_privilege('anon','public.bright123_collection_state','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    OR has_table_privilege('authenticated','public.bright123_collection_state','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    OR has_table_privilege('service_role','public.bright123_collection_state','DELETE,TRUNCATE')
    OR has_function_privilege('authenticated','public.respect_bright123_cooldown()','EXECUTE')
    THEN RAISE EXCEPTION 'Unexpected state privileges'; END IF;
END;
$$;
SET ROLE service_role;
DO $$
BEGIN
  IF (SELECT count(*) FROM public.bright123_collection_state) <> 2
    OR EXISTS (SELECT FROM public.bright123_collection_state WHERE progress <> '{"version":1}'::jsonb)
    THEN RAISE EXCEPTION 'Unexpected Bright123 seeds'; END IF;
  BEGIN
    UPDATE public.bright123_collection_state SET progress='[]';
    RAISE EXCEPTION 'Progress must be a JSON object';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE public.bright123_collection_state SET blocked_until='2031-02-01 10:00Z', progress='{"version":1,"cursor":37}';
END;
$$;
RESET ROLE;
\ir ../../supabase/migrations/20261230090000_bright123_collection_state.sql

DO $$
BEGIN
  IF EXISTS (SELECT FROM public.bright123_collection_state WHERE progress->>'cursor' IS DISTINCT FROM '37')
    THEN RAISE EXCEPTION 'Migration reset an existing queue'; END IF;
  UPDATE public.scrapers SET next_run_time = '2031-02-01 08:00Z';
  IF (SELECT count(*) FROM public.scrapers WHERE next_run_time='2031-02-01 10:00Z') <> 1
    OR NOT EXISTS (SELECT FROM public.scrapers WHERE url='https://www.bright123.se/' AND next_run_time='2031-02-01 10:00Z')
    THEN RAISE EXCEPTION 'Cooldown was lost or applied to an unrelated scraper'; END IF;
  UPDATE public.scrapers SET script_metadata='{"catalog_plan":"bright123_v2","adaptive_pacing":true}'
    WHERE script_metadata->>'catalog_plan'='bright123_v1';
  IF (SELECT count(*) FROM public.scrapers WHERE next_run_time='2031-02-01 10:00Z') <> 2
    THEN RAISE EXCEPTION 'Activation missed the cooldown'; END IF;
  UPDATE public.scrapers SET next_run_time='2031-02-01 11:00Z';
  IF EXISTS (SELECT FROM public.scrapers WHERE next_run_time<>'2031-02-01 11:00Z')
    THEN RAISE EXCEPTION 'Later schedule was shortened'; END IF;
  UPDATE public.scrapers SET next_run_time=NULL;
  IF EXISTS (SELECT FROM public.scrapers WHERE next_run_time IS NOT NULL)
    THEN RAISE EXCEPTION 'Unscheduled scraper was rescheduled'; END IF;
  DELETE FROM public.scrapers;
  IF EXISTS (SELECT FROM public.bright123_collection_state)
    THEN RAISE EXCEPTION 'Orphaned state after deletion'; END IF;
END;
$$;
