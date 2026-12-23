-- Production uses UTC for the database scheduler, including scraper.schedule.time.
-- Keep the existing frequency defaults for all other catalogs.
BEGIN;
CREATE OR REPLACE FUNCTION public.update_integration_next_run_time(
  integration_id uuid, completed_at timestamptz DEFAULT now()
) RETURNS timestamptz LANGUAGE plpgsql SET search_path TO 'public' AS $function$
DECLARE
  item record;
  next_run timestamptz;
  base_time timestamptz := coalesce(completed_at, now());
BEGIN
  SELECT i.sync_frequency, i.platform, i.api_url, i.is_active INTO item
  FROM public.integrations i WHERE i.id = integration_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Integration not found: %', integration_id; END IF;
  CASE
    WHEN item.sync_frequency = 'hourly' THEN next_run := base_time + interval '1 hour';
    WHEN item.sync_frequency = 'weekly' THEN next_run := base_time + interval '7 days';
    WHEN item.sync_frequency = 'monthly' THEN next_run := base_time + interval '1 month';
    WHEN item.is_active AND item.sync_frequency = 'daily' AND item.platform = 'google-feed'
      AND item.api_url ~* '^https?://(www[.])?ljustema[.]se/gmerchantcenter[a-f0-9]{32}[.]sv[.]se[.]SEK[.]shop1[.]xml([?].*)?$'
    THEN
      -- A manual sync before the scheduled hour must not skip this morning.
      next_run := ((base_time AT TIME ZONE 'UTC')::date + time '03:00') AT TIME ZONE 'UTC';
      IF next_run <= base_time THEN next_run := next_run + interval '24 hours'; END IF;
    ELSE next_run := date_trunc('day', base_time) + interval '1 day 5 hours';
  END CASE;
  UPDATE public.integrations SET next_run_time = next_run, updated_at = now() WHERE id = integration_id;
  RETURN next_run;
END;
$function$;

-- Previews cannot replace a production import or change its scheduled time.
CREATE OR REPLACE FUNCTION public.update_integration_next_run_on_completion()
RETURNS trigger LANGUAGE plpgsql SET search_path TO 'public' AS $function$
DECLARE
  finished timestamptz := coalesce(NEW.completed_at,now());
  slot timestamptz := date_trunc('day',finished,'UTC') + interval '3 hours';
BEGIN
  IF NEW.configuration->>'is_test_run' = 'true' THEN RETURN NEW; END IF;
  IF NEW.status IN ('completed','failed') AND OLD.status <> NEW.status THEN
    UPDATE public.integrations
      SET last_sync_at = coalesce(NEW.completed_at,now()),
          last_sync_status = CASE WHEN NEW.status = 'completed' THEN 'success' ELSE 'failed' END,
          status = 'active', updated_at = now()
      WHERE id = NEW.integration_id;
    -- A job created before the feed slot cannot count as today's import,
    -- even when the previous job finishes late.
    IF NEW.created_at < slot AND finished >= slot AND EXISTS (
      SELECT FROM public.integrations i WHERE i.id = NEW.integration_id AND i.is_active
        AND i.sync_frequency = 'daily' AND i.platform = 'google-feed'
        AND i.api_url ~* '^https?://(www[.])?ljustema[.]se/gmerchantcenter[a-f0-9]{32}[.]sv[.]se[.]SEK[.]shop1[.]xml([?].*)?$'
    ) THEN
      UPDATE public.integrations SET next_run_time = slot WHERE id = NEW.integration_id;
    ELSE
      PERFORM public.update_integration_next_run_time(NEW.integration_id, finished);
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

-- A daily collection created before midnight does not satisfy the new
-- UTC day. Keep a missed midnight due even if a late job just finished.
CREATE OR REPLACE FUNCTION public.update_scraper_next_run_on_completion()
RETURNS trigger LANGUAGE plpgsql SET search_path TO 'public' AS $function$
DECLARE
  finished timestamptz := coalesce(NEW.completed_at, now());
  midnight timestamptz := date_trunc('day',finished,'UTC');
BEGIN
  IF NEW.is_test_run IS TRUE THEN RETURN NEW; END IF;
  IF NEW.status IN ('completed','failed') AND OLD.status NOT IN ('completed','failed') THEN
    UPDATE public.scrapers SET last_run = finished, updated_at = now() WHERE id = NEW.scraper_id;
    IF NEW.is_test_run IS FALSE THEN
      UPDATE public.scrapers s SET next_run_time = CASE WHEN NEW.created_at < midnight
        THEN midnight ELSE midnight + interval '24 hours' END
      WHERE s.id = NEW.scraper_id AND s.supplier_id IS NULL AND s.competitor_id IS NOT NULL
        AND s.schedule->>'frequency' = 'daily' AND s.schedule->>'time' = '00:00';
      IF NOT FOUND THEN
        PERFORM public.update_scraper_next_run_time(NEW.scraper_id, finished);
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

-- Restrict the operational change to shop 1, its owner and active competitors.
-- Preserve the scheduled UTC date. Leave suppliers and hourly jobs untouched.
WITH owners AS (
  SELECT i.user_id FROM public.integrations i
  WHERE i.is_active AND i.platform = 'google-feed' AND i.sync_frequency = 'daily'
    AND i.api_url ~* '^https?://(www[.])?ljustema[.]se/gmerchantcenter[a-f0-9]{32}[.]sv[.]se[.]SEK[.]shop1[.]xml([?].*)?$'
)
UPDATE public.scrapers s SET
  schedule = jsonb_set(s.schedule, '{time}', '"00:00"'),
  next_run_time = date_trunc('day', s.next_run_time, 'UTC'),
  updated_at = now()
FROM public.competitors c
WHERE c.id = s.competitor_id AND c.user_id = s.user_id AND s.user_id IN (SELECT user_id FROM owners)
  AND s.is_active AND c.is_active AND s.supplier_id IS NULL AND s.schedule->>'frequency' = 'daily';

UPDATE public.integrations i SET
  next_run_time = date_trunc('day', i.next_run_time, 'UTC') + interval '3 hours',
  updated_at = now()
WHERE i.is_active AND i.platform = 'google-feed' AND i.sync_frequency = 'daily'
  AND i.api_url ~* '^https?://(www[.])?ljustema[.]se/gmerchantcenter[a-f0-9]{32}[.]sv[.]se[.]SEK[.]shop1[.]xml([?].*)?$';
COMMIT;
