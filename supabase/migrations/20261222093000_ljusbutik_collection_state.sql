-- Persist the bounded discovery queue and rate feedback separately from prices.
BEGIN;
CREATE TABLE public.ljusbutik_collection_state (
  scraper_id uuid PRIMARY KEY REFERENCES public.scrapers(id) ON DELETE CASCADE,
  progress jsonb NOT NULL DEFAULT '{"version":1}'::jsonb
    CHECK (jsonb_typeof(progress) = 'object'),
  blocked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.ljusbutik_collection_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ljusbutik_collection_state FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.ljusbutik_collection_state TO service_role;

-- The existing completion trigger already calculates the hourly schedule.
-- Keep it from bringing a paused run forward, even after a manual start.
CREATE FUNCTION public.respect_ljusbutik_cooldown() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE resume_at timestamptz;
BEGIN
  SELECT blocked_until INTO resume_at FROM public.ljusbutik_collection_state WHERE scraper_id = NEW.id;
  IF resume_at > NEW.next_run_time THEN NEW.next_run_time := resume_at; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.respect_ljusbutik_cooldown() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER respect_ljusbutik_cooldown BEFORE UPDATE OF next_run_time ON public.scrapers
  FOR EACH ROW WHEN (NEW.next_run_time IS NOT NULL AND NEW.script_metadata->>'catalog_plan' = 'ljusbutik_v1'
    AND NEW.script_metadata->>'adaptive_pacing' = 'true')
  EXECUTE FUNCTION public.respect_ljusbutik_cooldown();
INSERT INTO public.ljusbutik_collection_state(scraper_id)
  SELECT id FROM public.scrapers WHERE script_metadata->>'catalog_plan'='ljusbutik_v1'
  AND url IN ('https://www.ljusbutik.se','https://www.ljusbutik.se/');
NOTIFY pgrst, 'reload schema';
COMMIT;
