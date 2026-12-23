-- A single snapshot of the owner's morning collection. Processing a scraper
-- INSERT records observations synchronously, without a materialized view.
BEGIN;
CREATE FUNCTION public.price_matching_morning_status(p_user_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $status$
WITH clock AS (
  SELECT statement_timestamp() AS checked_at,
         (statement_timestamp() AT TIME ZONE 'Europe/Stockholm')::date AS day
), limits AS (
  -- Schedulers use UTC. In Stockholm the local start shifts with DST.
  SELECT *, (day + time '02:00') AT TIME ZONE 'UTC' AS scrape_from,
            (day + time '05:00') AT TIME ZONE 'UTC' AS import_from
  FROM clock
), sources AS (
  SELECT s.id, s.competitor_id, s.schedule->>'frequency' AS frequency,
         s.script_metadata->>'catalog_plan' = 'ljusbutik_v1' AS ljusbutik
  FROM public.scrapers s
  JOIN public.competitors c ON c.id = s.competitor_id AND c.user_id = s.user_id
  WHERE s.user_id = p_user_id AND s.is_active AND c.is_active AND s.supplier_id IS NULL
    AND s.schedule->>'frequency' IN ('daily','hourly')
), checks AS (
  SELECT s.competitor_id, s.frequency,
    (r.status = 'completed' AND r.completed_at BETWEEN r.started_at AND l.checked_at
     AND NOT EXISTS (
       SELECT FROM public.scraper_runs busy
       WHERE busy.user_id = p_user_id AND busy.scraper_id = s.id AND busy.is_test_run IS FALSE
         AND busy.status IN ('pending','initializing','running','processing'))
     AND NOT EXISTS (
       SELECT FROM public.temp_competitors_scraped_data t
       WHERE t.user_id = p_user_id AND t.competitor_id = s.competitor_id AND t.processed IS NOT TRUE)
     AND CASE WHEN s.frequency = 'daily' THEN r.started_at >= l.scrape_from
              ELSE r.completed_at >= l.checked_at - interval '90 minutes' END
     AND (s.ljusbutik IS NOT TRUE OR (
       a.updated_at BETWEEN r.started_at AND r.completed_at
       AND (a.blocked_until IS NULL OR a.blocked_until <= l.checked_at)
       AND a.progress->'report'->>'status' = 'completed'
       AND a.progress->'report'->>'checked' ~ '^[1-9][0-9]*$'
       AND a.progress->'report'->>'prices' = r.product_count::text))
     AND ((r.product_count > 0 AND EXISTS (
       SELECT FROM public.competitor_price_observations o
       WHERE o.user_id = p_user_id AND o.competitor_id = s.competitor_id
         AND o.verified_at BETWEEN r.started_at AND r.completed_at
         AND o.price > 0 AND o.price < 'Infinity'::numeric))
       OR (s.frequency = 'hourly' AND s.ljusbutik AND r.product_count = 0
           AND a.progress->'report'->>'knownPlanned' = '0'
           AND EXISTS (
             SELECT FROM public.competitor_url_checks u
             WHERE u.user_id = p_user_id AND u.competitor_id = s.competitor_id
               AND u.last_checked_at BETWEEN r.started_at AND r.completed_at)))
    ) IS TRUE AS ok
  FROM sources s CROSS JOIN limits l
  LEFT JOIN LATERAL (
    SELECT status, started_at, completed_at, product_count
    FROM public.scraper_runs j
    WHERE j.scraper_id = s.id AND j.user_id = p_user_id AND j.is_test_run IS FALSE
      AND (s.frequency = 'hourly' OR j.created_at >= l.scrape_from)
    ORDER BY j.created_at DESC, j.id DESC LIMIT 1
  ) r ON true
  LEFT JOIN public.ljusbutik_collection_state a ON a.scraper_id = s.id
), competitors AS (
  SELECT competitor_id, frequency, bool_and(ok) AS ok
  FROM checks GROUP BY competitor_id, frequency
), totals AS (
  SELECT count(*) FILTER (WHERE frequency = 'daily') AS daily_count,
         count(*) FILTER (WHERE frequency = 'daily' AND ok) AS daily_ready,
         count(*) FILTER (WHERE frequency = 'hourly') AS hourly_count,
         NOT EXISTS (SELECT FROM competitors WHERE frequency = 'hourly' AND NOT ok) AS hourly_ready
  FROM competitors
), imports AS (
  SELECT count(*) AS import_count,
    bool_and((i.status = 'active' AND r.status = 'completed' AND r.started_at >= l.import_from
      AND r.completed_at BETWEEN r.started_at AND l.checked_at AND r.products_processed > 0
      AND NOT EXISTS (
        SELECT FROM public.integration_runs busy
        WHERE busy.user_id = p_user_id AND busy.integration_id = i.id
          AND coalesce(busy.configuration->>'is_test_run','false') = 'false'
          AND busy.status IN ('pending','initializing','running','processing'))
      AND NOT EXISTS (
        SELECT FROM public.temp_integrations_scraped_data t
        WHERE t.user_id = p_user_id AND t.integration_run_id = r.id)
      AND (SELECT count(*) FROM public.products p
           WHERE p.user_id = p_user_id AND p.last_integration_sync_at = r.started_at)
           >= r.products_processed * 0.95) IS TRUE) IS TRUE AS import_ready
  FROM public.integrations i CROSS JOIN limits l
  LEFT JOIN LATERAL (
    SELECT id, status, started_at, completed_at, products_processed
    FROM public.integration_runs j
    WHERE j.user_id = p_user_id AND j.integration_id = i.id AND j.created_at >= l.import_from
      AND coalesce(j.configuration->>'is_test_run','false') = 'false'
    ORDER BY j.created_at DESC, j.id DESC LIMIT 1
  ) r ON true
  WHERE i.user_id = p_user_id AND i.is_active AND i.platform = 'google-feed'
), result AS (
  SELECT day, t.*, i.*,
    CASE WHEN daily_count = 0 THEN 'daily_sources_missing'
         WHEN daily_ready <> daily_count THEN 'daily_incomplete'
         WHEN NOT import_ready THEN 'import_incomplete'
         WHEN NOT hourly_ready THEN 'hourly_incomplete'
         ELSE 'ready' END AS reason
  FROM limits CROSS JOIN totals t CROSS JOIN imports i
)
SELECT to_jsonb(result) || jsonb_build_object('ready', reason = 'ready') FROM result;
$status$;
REVOKE ALL ON FUNCTION public.price_matching_morning_status(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.price_matching_morning_status(uuid) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
