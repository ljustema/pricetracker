-- The scheduled export uses only today's verified observations. Leave the
-- general-purpose 72-hour export and the previous readiness RPC untouched.
BEGIN;

-- Both the snapshot check and the ranking must use the exact same input.
CREATE FUNCTION public.price_matching_morning_offers(p_user_id uuid, p_selection jsonb)
RETURNS TABLE (
  product_id uuid, product_name text, product_sku text, product_brand text,
  product_ean text, our_price numeric, competitor_id uuid, competitor_name text,
  price numeric, verified_at timestamptz
) LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $offers$
  SELECT p.id, p.name, p.sku, b.name, p.ean, p.our_retail_price,
         c.id, c.name, o.price, o.verified_at
  FROM public.competitor_price_observations o
  JOIN public.competitors c ON c.id = o.competitor_id AND c.user_id = o.user_id
  JOIN public.products p ON p.id = o.product_id AND p.user_id = o.user_id
  LEFT JOIN public.brands b ON b.id = p.brand_id AND b.user_id = p.user_id
  WHERE o.user_id = p_user_id AND c.is_active AND p.is_active
    AND o.price > 0 AND o.price < 'Infinity'::numeric
    AND p.our_retail_price > 0 AND p.our_retail_price < 'Infinity'::numeric
    AND (p.currency_code IS NULL OR p.currency_code = (SELECT public.get_user_primary_currency(p_user_id)))
    AND p.last_integration_sync_at IN (
      SELECT started_at FROM jsonb_to_recordset(p_selection->'feeds') AS i(started_at timestamptz))
    AND EXISTS (
      SELECT FROM jsonb_to_recordset(p_selection->'windows') AS w(
        competitor_id uuid, started_at timestamptz, completed_at timestamptz)
      WHERE w.competitor_id = o.competitor_id AND o.verified_at BETWEEN w.started_at AND w.completed_at);
$offers$;

CREATE FUNCTION public.price_matching_morning_selection(p_user_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' SET timezone = 'UTC'
AS $selection$
WITH clock AS (
  SELECT statement_timestamp() AS checked_at,
         (statement_timestamp() AT TIME ZONE 'Europe/Stockholm')::date AS day
), limits AS (
  SELECT *, (day + time '00:00') AT TIME ZONE 'UTC' AS scrape_from,
            (day + time '03:00') AT TIME ZONE 'UTC' AS import_from,
            (day + time '07:00') AT TIME ZONE 'Europe/Stockholm' AS deadline
  FROM clock
), sources AS (
  SELECT s.id, s.competitor_id, c.name, s.schedule->>'frequency' AS frequency,
         s.script_metadata->>'catalog_plan' = 'ljusbutik_v1' AS ljusbutik
  FROM public.scrapers s
  JOIN public.competitors c ON c.id = s.competitor_id AND c.user_id = s.user_id
  WHERE s.user_id = p_user_id AND s.is_active AND c.is_active AND s.supplier_id IS NULL
    AND s.schedule->>'frequency' IN ('daily','hourly')
), jobs AS (
  SELECT j.id, j.scraper_id, s.competitor_id, j.created_at, j.started_at, j.completed_at,
         j.product_count, j.status, j.is_test_run
  FROM public.scraper_runs j JOIN sources s ON s.id = j.scraper_id CROSS JOIN limits l
  WHERE j.user_id = p_user_id AND j.created_at >= l.scrape_from
), latest AS (
  SELECT DISTINCT ON (scraper_id) * FROM jobs WHERE is_test_run IS FALSE
  ORDER BY scraper_id, created_at DESC, id DESC
), windows AS (
  -- Observations retain acquisition time but no run ID. Reject overlapping
  -- intervals for a competitor where attribution would be ambiguous.
  SELECT j.id, j.scraper_id, j.competitor_id, j.started_at, j.completed_at
  FROM jobs j JOIN sources s ON s.id = j.scraper_id CROSS JOIN limits l
  WHERE j.is_test_run IS FALSE AND j.status = 'completed' AND j.product_count > 0
    AND j.started_at >= l.scrape_from AND j.completed_at BETWEEN j.started_at AND l.checked_at
    AND (s.frequency = 'hourly' OR j.id IN (SELECT id FROM latest))
    AND NOT EXISTS (
      SELECT FROM jobs other WHERE other.competitor_id = j.competitor_id AND other.id <> j.id
        AND other.started_at <= j.completed_at AND coalesce(other.completed_at,l.checked_at) >= j.started_at)
    AND EXISTS (
      SELECT FROM public.competitor_price_observations o
      WHERE o.user_id = p_user_id AND o.competitor_id = j.competitor_id
        AND o.verified_at BETWEEN j.started_at AND j.completed_at
        AND o.price > 0 AND o.price < 'Infinity'::numeric)
), checks AS (
  SELECT s.competitor_id, s.name, s.frequency,
    (r.id IS NULL OR EXISTS (
       SELECT FROM public.scraper_runs busy
       WHERE busy.user_id = p_user_id AND busy.scraper_id = s.id AND busy.is_test_run IS FALSE
         AND busy.status IN ('pending','initializing','running','processing'))
     OR (r.status = 'completed' AND r.product_count > 0 AND EXISTS (
       SELECT FROM public.temp_competitors_scraped_data t
       WHERE t.user_id = p_user_id AND t.competitor_id = s.competitor_id AND t.processed IS NOT TRUE))
    ) IS TRUE AS waiting,
    (r.status = 'completed' AND r.started_at >= l.scrape_from
     AND r.completed_at BETWEEN r.started_at AND l.checked_at
     AND (s.ljusbutik IS NOT TRUE OR (
       a.updated_at BETWEEN r.started_at AND r.completed_at
       AND (a.blocked_until IS NULL OR a.blocked_until <= l.checked_at)
       AND a.progress->'report'->>'status' = 'completed'
       AND a.progress->'report'->>'checked' ~ '^[1-9][0-9]*$'
       AND a.progress->'report'->>'prices' = r.product_count::text))
     AND (EXISTS (SELECT FROM windows w WHERE w.id = r.id)
       OR (s.frequency = 'hourly' AND s.ljusbutik AND r.product_count = 0
           AND a.progress->'report'->>'knownPlanned' = '0'
           AND EXISTS (SELECT FROM windows w WHERE w.scraper_id = s.id)
           AND EXISTS (
             SELECT FROM public.competitor_url_checks u
             WHERE u.user_id = p_user_id AND u.competitor_id = s.competitor_id
               AND u.last_checked_at BETWEEN r.started_at AND r.completed_at)))
    ) IS TRUE AS valid
  FROM sources s CROSS JOIN limits l
  LEFT JOIN latest r ON r.scraper_id = s.id
  LEFT JOIN public.ljusbutik_collection_state a ON a.scraper_id = s.id
), competitors AS (
  SELECT competitor_id, name, bool_or(frequency = 'daily') AS daily, bool_or(frequency = 'hourly') AS hourly,
         bool_or(waiting) AS waiting, bool_and(valid AND NOT waiting) AS ok
  FROM checks GROUP BY competitor_id, name
), totals AS (
  SELECT count(*) FILTER (WHERE daily) AS daily_count, count(*) FILTER (WHERE daily AND ok) AS daily_ready,
         count(*) FILTER (WHERE hourly) AS hourly_count, count(*) FILTER (WHERE hourly AND ok) AS hourly_approved,
         count(*) FILTER (WHERE hourly AND NOT ok) = 0 AS hourly_ready,
         count(*) FILTER (WHERE waiting) AS waiting_count, count(*) FILTER (WHERE NOT ok) AS excluded_count,
         coalesce(array_agg(name ORDER BY name) FILTER (WHERE NOT ok), '{}') AS excluded_names
  FROM competitors
), imports AS (
  SELECT r.id, r.started_at,
    (i.status = 'active' AND r.status = 'completed' AND r.started_at >= l.import_from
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
           >= r.products_processed * 0.95) IS TRUE AS ok
  FROM public.integrations i CROSS JOIN limits l
  LEFT JOIN LATERAL (
    SELECT id, status, started_at, completed_at, products_processed
    FROM public.integration_runs j
    WHERE j.user_id = p_user_id AND j.integration_id = i.id AND j.created_at >= l.import_from
      AND coalesce(j.configuration->>'is_test_run','false') = 'false'
    ORDER BY j.created_at DESC, j.id DESC LIMIT 1
  ) r ON true
  WHERE i.user_id = p_user_id AND i.is_active AND i.platform = 'google-feed'
), assessment AS (
  SELECT day, t.*, i.*,
    CASE WHEN NOT import_ready THEN 'import_incomplete'
         WHEN waiting_count > 0 AND checked_at < deadline THEN 'collection_pending'
         WHEN daily_ready + hourly_approved = 0 THEN 'no_approved_competitors'
         ELSE 'ready' END AS reason
  FROM limits CROSS JOIN totals t CROSS JOIN (
    SELECT count(*) AS import_count, bool_and(ok) IS TRUE AS import_ready FROM imports
  ) i
), selection AS (
  SELECT a.*, CASE WHEN a.reason = 'ready' THEN jsonb_build_object(
    'feeds', (SELECT jsonb_agg(i ORDER BY id) FROM imports i),
    'windows', (SELECT jsonb_agg(w ORDER BY id) FROM windows w
                JOIN competitors c ON c.competitor_id = w.competitor_id WHERE c.ok)
  ) END AS scope
  FROM assessment a
), snapshot AS (
  -- Check every eligible offer, including own product details. A page racing
  -- a price change or a new import must not silently skip or duplicate rows.
  SELECT s.*, CASE WHEN s.scope IS NOT NULL THEN (
    SELECT md5(s.scope::text || string_agg(md5(o::text), '' ORDER BY o.product_id, o.competitor_id))
    FROM public.price_matching_morning_offers(p_user_id, s.scope) o
  ) END AS selection_id FROM selection s
)
SELECT to_jsonb(snapshot) || jsonb_build_object(
  'ready', selection_id IS NOT NULL,
  'reason', CASE WHEN reason = 'ready' AND selection_id IS NULL THEN 'no_usable_prices' ELSE reason END)
FROM snapshot;
$selection$;

CREATE FUNCTION public.price_matching_morning_status_v2(p_user_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $status$
  SELECT public.price_matching_morning_selection(p_user_id) - 'scope';
$status$;

CREATE FUNCTION public.get_morning_price_matching_export(
  p_user_id uuid, p_competitor_id uuid, p_brand_filter text, p_limit integer,
  p_offset integer, p_mode text, p_selection_id text
) RETURNS TABLE (
  product_id uuid, product_name text, product_sku text, product_brand text,
  product_ean text, our_price numeric, lowest_competitor_price numeric,
  price_difference numeric, price_difference_percentage numeric,
  potential_savings numeric, competitor_count integer,
  most_competitive_competitor_name text, competitor_price_verified_at timestamptz
) LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $export$
DECLARE
  snapshot jsonb := public.price_matching_morning_selection(p_user_id);
BEGIN
  IF snapshot->>'ready' IS DISTINCT FROM 'true' OR p_selection_id IS DISTINCT FROM snapshot->>'selection_id' THEN
    RAISE EXCEPTION USING ERRCODE = 'PT409', MESSAGE = 'Morning selection changed or not ready';
  END IF;
  RETURN QUERY
  WITH ranked AS (
    SELECT o.*,
      count(*) OVER (PARTITION BY o.product_id) AS competitors,
      row_number() OVER (PARTITION BY o.product_id
        ORDER BY o.price, o.verified_at DESC, o.competitor_id) AS position
    FROM public.price_matching_morning_offers(p_user_id, snapshot->'scope') o
    WHERE (p_competitor_id IS NULL OR o.competitor_id = p_competitor_id)
      AND (p_brand_filter IS NULL OR o.product_brand ILIKE '%' || p_brand_filter || '%')
  )
  SELECT r.product_id, r.product_name, r.product_sku, r.product_brand, r.product_ean,
    round(r.our_price, 2), round(r.price, 2), round(r.our_price - r.price, 2),
    round((r.our_price - r.price) / r.our_price * 100, 2),
    greatest(round(r.our_price - r.price, 2), 0),
    r.competitors::integer, coalesce(r.competitor_name, 'Unknown'), r.verified_at
  FROM ranked r
  WHERE r.position = 1 AND (p_mode = 'coverage' OR (p_mode = 'priority' AND r.our_price > r.price))
  ORDER BY CASE WHEN r.our_price > r.price THEN 0 ELSE 1 END,
    abs(r.our_price - r.price) DESC, r.product_id
  LIMIT p_limit OFFSET p_offset;
END;
$export$;

REVOKE ALL ON FUNCTION public.price_matching_morning_offers(uuid,jsonb),
  public.price_matching_morning_selection(uuid), public.price_matching_morning_status_v2(uuid),
  public.get_morning_price_matching_export(uuid,uuid,text,integer,integer,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.price_matching_morning_offers(uuid,jsonb),
  public.price_matching_morning_selection(uuid), public.price_matching_morning_status_v2(uuid),
  public.get_morning_price_matching_export(uuid,uuid,text,integer,integer,text,text) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
