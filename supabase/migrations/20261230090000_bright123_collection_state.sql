-- Persist Bright123's work queue and cooldown independently of verified prices.
-- Install before publishing the adaptive scraper. Reapplying preserves progress.
BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS public.bright123_collection_state (
  scraper_id uuid PRIMARY KEY REFERENCES public.scrapers(id) ON DELETE CASCADE,
  progress jsonb NOT NULL DEFAULT '{"version":1}'::jsonb
    CHECK (jsonb_typeof(progress) = 'object'),
  blocked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.bright123_collection_state ENABLE ROW LEVEL SECURITY;
-- Supabase's service role bypasses RLS. Clear any default table privileges first.
REVOKE ALL ON public.bright123_collection_state FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.bright123_collection_state TO service_role;

-- The existing completion trigger calculates next_run_time. A manual run or
-- schedule edit must never bring the next automatic start ahead of a cooldown.
CREATE OR REPLACE FUNCTION public.respect_bright123_cooldown() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE resume_at timestamptz;
BEGIN
  SELECT blocked_until INTO resume_at
  FROM public.bright123_collection_state WHERE scraper_id = NEW.id;
  IF resume_at > NEW.next_run_time THEN NEW.next_run_time := resume_at; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.respect_bright123_cooldown() FROM PUBLIC, anon, authenticated, service_role;
CREATE OR REPLACE TRIGGER respect_bright123_cooldown
  BEFORE UPDATE OF next_run_time, script_metadata ON public.scrapers
  FOR EACH ROW WHEN (NEW.next_run_time IS NOT NULL
    AND NEW.script_metadata->>'catalog_plan' = 'bright123_v2'
    AND NEW.script_metadata->>'adaptive_pacing' = 'true')
  EXECUTE FUNCTION public.respect_bright123_cooldown();

INSERT INTO public.bright123_collection_state(scraper_id)
SELECT id FROM public.scrapers
WHERE script_metadata->>'catalog_plan' IN ('bright123_v1', 'bright123_v2')
  AND url IN ('https://www.bright123.se', 'https://www.bright123.se/')
ON CONFLICT (scraper_id) DO NOTHING;
NOTIFY pgrst, 'reload schema';
COMMIT;
