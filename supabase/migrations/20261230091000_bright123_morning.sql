-- Keep today's readiness gate. Only the opted-in Bright123 hourly source
-- can add older, fully bounded and unambiguous successful runs to the scope.
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $patch$
DECLARE
  definition text := pg_get_functiondef('public.price_matching_morning_selection(uuid)'::regprocedure);
  source_marker constant text := $s$s.script_metadata->>'catalog_plan' = 'ljusbutik_v1' AS ljusbutik$s$;
  window_marker constant text := $w$FROM jobs j JOIN sources s ON s.id = j.scraper_id CROSS JOIN limits l
  WHERE j.is_test_run IS FALSE AND j.status = 'completed' AND j.product_count > 0
    AND j.started_at >= l.scrape_from AND j.completed_at BETWEEN j.started_at AND l.checked_at$w$;
  check_marker constant text := 'AND (s.ljusbutik IS NOT TRUE OR (';
  marker text;
BEGIN
  FOREACH marker IN ARRAY ARRAY[source_marker, window_marker, check_marker] LOOP
    IF cardinality(string_to_array(definition, marker)) <> 2 THEN
      RAISE EXCEPTION 'Unexpected morning selection definition';
    END IF;
  END LOOP;

  definition := replace(definition, source_marker, source_marker || $s$,
         (s.schedule->>'frequency' = 'hourly'
          AND s.url IN ('https://www.bright123.se', 'https://www.bright123.se/')
          AND s.script_metadata->>'catalog_plan' = 'bright123_v2'
          AND s.script_metadata->'adaptive_pacing' = 'true'::jsonb) IS TRUE AS bright123$s$);

  -- The jobs and latest CTEs remain restricted to today. Widen only the
  -- observation windows. Use immutable run bounds so a moving 72-hour cutoff
  -- cannot continuously invalidate the selection ID during CSV pagination.
  definition := replace(definition, window_marker, $w$FROM (
    SELECT t.id, t.scraper_id, t.competitor_id, t.started_at, t.completed_at,
           t.is_test_run, t.status, t.product_count
    FROM jobs t CROSS JOIN limits l WHERE t.started_at >= l.scrape_from
    UNION ALL
    SELECT h.id, h.scraper_id, src.competitor_id, h.started_at, h.completed_at,
           h.is_test_run, h.status, h.product_count
    FROM sources src JOIN public.scraper_runs h ON h.scraper_id = src.id CROSS JOIN limits l
    WHERE src.bright123 AND h.user_id = p_user_id
      AND h.created_at < l.scrape_from AND h.started_at < l.scrape_from
      AND h.started_at >= l.checked_at - interval '72 hours'
  ) j JOIN sources s ON s.id = j.scraper_id CROSS JOIN limits l
  WHERE j.is_test_run IS FALSE AND j.status = 'completed' AND j.product_count > 0
    AND j.completed_at BETWEEN j.started_at AND l.checked_at
    -- Also catch overlaps across midnight, including tests and failed runs
    -- on other scrapers for this competitor, even those since deactivated.
    AND (NOT s.bright123 OR NOT EXISTS (
      SELECT FROM public.scrapers src JOIN public.scraper_runs other ON other.scraper_id = src.id
      WHERE src.user_id = p_user_id AND other.user_id = p_user_id
        AND src.competitor_id = j.competitor_id AND other.id <> j.id
        AND other.started_at <= j.completed_at
        AND coalesce(other.completed_at, l.checked_at) >= j.started_at))$w$);

  -- The worker supplies the run ID, so no client/database clock comparison
  -- is needed. A discovery-only pass cannot independently approve Bright123.
  definition := replace(definition, check_marker, $c$AND (NOT s.bright123 OR EXISTS (
       SELECT FROM public.bright123_collection_state b
       WHERE b.scraper_id = s.id AND (b.blocked_until IS NULL OR b.blocked_until <= l.checked_at)
         AND b.progress->>'runId' = r.id::text
         AND b.progress->'report'->>'status' = 'completed'
         AND b.progress->'report'->>'checked' ~ '^[1-9][0-9]*$'
         AND r.product_count > 0 AND b.progress->'report'->>'prices' = r.product_count::text))
     $c$ || check_marker);
  EXECUTE definition;
END;
$patch$;
NOTIFY pgrst, 'reload schema';
COMMIT;
