-- Update one owner's trend points in a single transaction using the same
-- observations as the live comparison cards. No changes to previous days.
BEGIN;
CREATE FUNCTION public.insights_refresh_today(p_user_id uuid)
RETURNS TABLE(snapshot_day date, rows_written integer, matched_products integer)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $body$
DECLARE
  day_se date := (statement_timestamp() AT TIME ZONE 'Europe/Stockholm')::date;
BEGIN
  RETURN QUERY
  WITH catalog AS (
    SELECT p.id, p.our_retail_price AS ours, b.name AS brand
    FROM public.products p
    LEFT JOIN public.brands b ON b.id = p.brand_id AND b.user_id = p.user_id
    WHERE p.user_id = p_user_id AND p.is_active
      AND p.our_retail_price > 0 AND p.our_retail_price < 'Infinity'::numeric
      AND (p.currency_code IS NULL OR p.currency_code = (SELECT public.get_user_primary_currency(p_user_id)))
  ), competitors AS (
    SELECT id FROM public.competitors WHERE user_id = p_user_id AND is_active
  ), offers AS (
    SELECT p.id, p.ours, p.brand, o.competitor_id, o.price
    FROM catalog p JOIN public.competitor_price_observations o ON o.product_id = p.id
    JOIN competitors c ON c.id = o.competitor_id
    WHERE o.user_id = p_user_id AND o.price > 0 AND o.price < 'Infinity'::numeric
      AND o.verified_at BETWEEN statement_timestamp() - interval '72 hours' AND statement_timestamp()
  ), best AS (
    SELECT id, ours, brand, min(price) AS price FROM offers GROUP BY id, ours, brand
  ), dimensions AS (
    SELECT NULL::uuid AS competitor, NULL::text AS label
    UNION ALL SELECT id, NULL FROM competitors
    -- ALL is the index's reserved sentinel for the unfiltered data.
    UNION ALL SELECT DISTINCT NULL::uuid, brand FROM catalog WHERE brand NOT IN ('','ALL')
  ), comparisons AS (
    SELECT NULL::uuid AS competitor, NULL::text AS label, ours, price FROM best
    UNION ALL SELECT competitor_id, NULL, ours, price FROM offers
    UNION ALL SELECT NULL, brand, ours, price FROM best WHERE brand NOT IN ('','ALL')
  ), totals AS (
    SELECT competitor, label, count(*)::int AS n,
      (count(*) FILTER (WHERE ours < price))::int AS cheaper,
      (count(*) FILTER (WHERE ours = price))::int AS equal_price,
      (count(*) FILTER (WHERE ours > price))::int AS higher,
      round(avg(ours-price) FILTER (WHERE ours > price),2) AS avg_diff,
      round(avg((ours-price)*100/ours) FILTER (WHERE ours > price),2) AS avg_pct,
      round(sum(greatest(ours-price,0)),2) AS gap
    FROM comparisons GROUP BY competitor,label
  ), written AS (
    INSERT INTO public.daily_price_competitiveness_snapshots (
      user_id,snapshot_date,competitor_id,brand_filter,total_products_analyzed,
      products_we_are_cheapest,products_we_are_same_price,products_we_are_more_expensive,
      cheapest_percentage,same_price_percentage,more_expensive_percentage,
      avg_price_difference_when_higher,avg_price_difference_percentage_when_higher,total_potential_savings
    )
    SELECT p_user_id,day_se,d.competitor,d.label,coalesce(t.n,0),
      coalesce(t.cheaper,0),coalesce(t.equal_price,0),coalesce(t.higher,0),
      coalesce(round(t.cheaper*100.0/t.n,2),0),coalesce(round(t.equal_price*100.0/t.n,2),0),
      coalesce(round(t.higher*100.0/t.n,2),0), t.avg_diff,t.avg_pct,coalesce(t.gap,0)
    FROM dimensions d LEFT JOIN totals t ON d.competitor IS NOT DISTINCT FROM t.competitor
      AND d.label IS NOT DISTINCT FROM t.label
    ORDER BY d.competitor NULLS FIRST, d.label NULLS FIRST
    ON CONFLICT (user_id,snapshot_date,coalesce(competitor_id::text,'ALL'),coalesce(brand_filter,'ALL'))
    DO UPDATE SET
      total_products_analyzed = excluded.total_products_analyzed,
      products_we_are_cheapest = excluded.products_we_are_cheapest,
      products_we_are_same_price = excluded.products_we_are_same_price,
      products_we_are_more_expensive = excluded.products_we_are_more_expensive,
      cheapest_percentage = excluded.cheapest_percentage,
      same_price_percentage = excluded.same_price_percentage,
      more_expensive_percentage = excluded.more_expensive_percentage,
      avg_price_difference_when_higher = excluded.avg_price_difference_when_higher,
      avg_price_difference_percentage_when_higher = excluded.avg_price_difference_percentage_when_higher,
      total_potential_savings = excluded.total_potential_savings, updated_at = clock_timestamp()
    RETURNING competitor_id,brand_filter,total_products_analyzed
  )
  SELECT day_se, count(*)::int, max(total_products_analyzed) FILTER (WHERE competitor_id IS NULL AND brand_filter IS NULL)
    FROM written;
END;
$body$;
REVOKE ALL ON FUNCTION public.insights_refresh_today(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.insights_refresh_today(uuid) TO service_role;

-- Preserve the existing daily job, schedule and logging. Use the same
-- population for each midnight-to-midnight series as for a manual refresh.
DO $cron$
DECLARE
  source text;
  anchor constant text := 'SELECT COUNT(*) INTO result_record
            FROM calculate_all_daily_snapshots(user_record.user_id, CURRENT_DATE);';
BEGIN
  IF to_regprocedure('public.run_daily_price_snapshots()') IS NOT NULL THEN
    source := replace(pg_get_functiondef('public.run_daily_price_snapshots()'::regprocedure), chr(13),'');
    IF cardinality(string_to_array(source, anchor)) <> 2 THEN
      RAISE EXCEPTION 'Unexpected daily snapshot job definition';
    END IF;
    EXECUTE replace(source, anchor,
      'SELECT rows_written AS count INTO result_record FROM public.insights_refresh_today(user_record.user_id);');
  END IF;
END;
$cron$;
NOTIFY pgrst, 'reload schema';
COMMIT;
