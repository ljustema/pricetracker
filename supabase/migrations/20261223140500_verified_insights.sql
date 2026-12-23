-- Current comparisons share the manual export's 72-hour observation window.
-- A scalar JSON result avoids cutting the aggregate off at PostgREST's row cap.
BEGIN;
CREATE FUNCTION public.insight_current_market(
  p_user_id uuid, p_competitor_ids uuid[] DEFAULT NULL, p_brand_filter text DEFAULT NULL
) RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $market$
WITH catalog AS (
  SELECT p.id, p.our_retail_price AS ours, b.name AS brand
  FROM public.products p
  LEFT JOIN public.brands b ON b.id = p.brand_id AND b.user_id = p.user_id
  WHERE p.user_id = p_user_id AND p.is_active
    AND p.our_retail_price > 0 AND p.our_retail_price < 'Infinity'::numeric
    AND (p.currency_code IS NULL OR p.currency_code = (SELECT public.get_user_primary_currency(p_user_id)))
    AND (p_brand_filter IS NULL OR b.name ILIKE '%' || p_brand_filter || '%')
), offers AS (
  SELECT p.*, o.price, c.id AS competitor_id, c.name AS competitor_name, c.website AS competitor_website
  FROM catalog p JOIN public.competitor_price_observations o ON o.product_id = p.id
  JOIN public.competitors c ON c.user_id = o.user_id AND c.id = o.competitor_id
  WHERE o.user_id = p_user_id AND c.is_active AND o.price > 0 AND o.price < 'Infinity'::numeric
    AND o.verified_at BETWEEN statement_timestamp() - interval '72 hours' AND statement_timestamp()
    AND (p_competitor_ids IS NULL OR c.id = ANY(p_competitor_ids))
), matched AS (
  SELECT id, brand, ours, min(price) AS lowest FROM offers GROUP BY id, brand, ours
), totals AS (
  SELECT count(*) AS n FROM catalog
), comparison AS (
  SELECT competitor_id, competitor_name, competitor_website,
    count(*) AS total_matching_products,
    count(*) FILTER (WHERE ours < price) AS our_products_cheaper,
    count(*) FILTER (WHERE ours = price) AS our_products_same_price,
    count(*) FILTER (WHERE ours > price) AS our_products_more_expensive,
    round(avg((price - ours) * 100 / ours), 2) AS avg_price_difference_percentage,
    round(avg(ours), 2) AS avg_our_price, round(avg(price), 2) AS avg_competitor_price,
    round(count(*) * 100.0 / (SELECT n FROM totals), 2) AS market_coverage_percentage
  FROM offers GROUP BY competitor_id, competitor_name, competitor_website
), performance AS (
  SELECT *, (our_products_cheaper + our_products_same_price)::numeric / total_matching_products AS share
  FROM comparison
), overview AS (
  SELECT (SELECT n FROM totals) AS total_our_products, count(*) AS products_with_competitor_data,
    round(count(*) * 100.0 / nullif((SELECT n FROM totals), 0), 2) AS market_coverage_percentage,
    count(*) FILTER (WHERE ours <= lowest) AS competitive_products,
    count(*) FILTER (WHERE ours > lowest) AS overpriced_products,
    round(count(*) FILTER (WHERE ours <= lowest) * 100.0 / nullif(count(*), 0), 2) AS competitive_percentage,
    round(avg((ours - lowest) * 100 / lowest) FILTER (WHERE ours > lowest), 2) AS avg_price_premium_percentage,
    (SELECT count(*) FROM comparison) AS total_competitors,
    (SELECT competitor_name FROM performance ORDER BY share DESC, total_matching_products DESC, competitor_id LIMIT 1) AS most_competitive_against,
    (SELECT competitor_name FROM performance ORDER BY share, total_matching_products DESC, competitor_id LIMIT 1) AS least_competitive_against
  FROM matched
), prices AS (
  SELECT o.competitor_id, o.competitor_name, o.price, o.price = least(m.ours, m.lowest) AS best
  FROM offers o JOIN matched m ON m.id = o.id
  UNION ALL
  SELECT NULL, 'Our prices', ours, ours <= lowest FROM matched
), pressure AS (
  SELECT competitor_id, competitor_name, competitor_id IS NULL AS is_integration,
    count(*) FILTER (WHERE best) AS products_where_lowest, count(*) AS total_products_tracked,
    round(count(*) FILTER (WHERE best) * 100.0 / count(*), 2) AS lowest_price_percentage,
    round(avg(price) FILTER (WHERE best), 2) AS avg_price_when_lowest
  FROM prices GROUP BY competitor_id, competitor_name
), brands AS (
  SELECT brand AS name, count(*) AS product_count FROM catalog WHERE brand IS NOT NULL GROUP BY brand
), brand_comparison AS (
  SELECT brand AS brand_name, count(*) AS total_products_with_prices,
    count(*) FILTER (WHERE ours < lowest) AS products_we_are_cheapest,
    count(*) FILTER (WHERE ours = lowest) AS products_we_are_same_price,
    count(*) FILTER (WHERE ours > lowest) AS products_we_are_more_expensive,
    round(count(*) FILTER (WHERE ours < lowest) * 100.0 / count(*), 2) AS cheapest_percentage,
    round(count(*) FILTER (WHERE ours = lowest) * 100.0 / count(*), 2) AS same_price_percentage,
    round(count(*) FILTER (WHERE ours > lowest) * 100.0 / count(*), 2) AS more_expensive_percentage,
    round(avg(ours - lowest) FILTER (WHERE ours > lowest), 2) AS avg_price_difference_when_higher,
    round(avg((ours - lowest) * 100 / lowest) FILTER (WHERE ours > lowest), 2) AS avg_price_difference_percentage_when_higher,
    round(count(*) FILTER (WHERE ours <= lowest) * 100.0 / count(*), 2) AS market_dominance_percentage
  FROM matched WHERE brand IS NOT NULL GROUP BY brand
)
SELECT jsonb_build_object(
  'overview', (SELECT to_jsonb(o) FROM overview o),
  'comparison', coalesce((SELECT jsonb_agg(c ORDER BY total_matching_products DESC, competitor_name) FROM comparison c), '[]'),
  'pressure', coalesce((SELECT jsonb_agg(p ORDER BY products_where_lowest DESC, competitor_name) FROM pressure p), '[]'),
  'brands', coalesce((SELECT jsonb_agg(b ORDER BY product_count DESC, name) FROM brands b), '[]'),
  'brand_comparison', coalesce((SELECT jsonb_agg(b ORDER BY market_dominance_percentage DESC, total_products_with_prices DESC, brand_name) FROM brand_comparison b), '[]'));
$market$;

-- Recompute deltas from actual competing prices. The optional stored percentage
-- is not populated for every change. Neither first observations nor our own
-- integration updates constitute competitor price movements.
CREATE FUNCTION public.insight_brand_pressure(p_user_id uuid, p_competitor_id uuid, p_days_back integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $pressure$
WITH changes AS (
  SELECT b.name AS brand_name, p.id, p.name, (h.new_competitor_price - h.old_competitor_price) * 100 / h.old_competitor_price AS delta
  FROM public.price_changes_competitors h
  JOIN public.competitors c ON c.id = h.competitor_id AND c.user_id = h.user_id
  JOIN public.products p ON p.id = h.product_id AND p.user_id = h.user_id
  JOIN public.brands b ON b.id = p.brand_id AND b.user_id = p.user_id
  WHERE h.user_id = p_user_id AND c.is_active AND p.is_active
    AND (p_competitor_id IS NULL OR c.id = p_competitor_id)
    AND h.changed_at BETWEEN statement_timestamp() - make_interval(days => p_days_back) AND statement_timestamp()
    AND h.old_competitor_price > 0 AND h.old_competitor_price < 'Infinity'::numeric
    AND h.new_competitor_price > 0 AND h.new_competitor_price < 'Infinity'::numeric
    AND (h.currency_code IS NULL OR h.currency_code = (SELECT public.get_user_primary_currency(p_user_id)))
), items AS (
  SELECT brand_name, id, name, count(*) AS n, sum(abs(delta)) AS movement,
         count(*) FILTER (WHERE delta > 0) AS increases, count(*) FILTER (WHERE delta < 0) AS decreases
  FROM changes WHERE abs(delta) > 0.1 GROUP BY brand_name, id, name
), stats AS (
  SELECT brand_name, count(*) AS total_products, sum(n) AS total_price_changes,
    round(avg(n), 2) AS avg_price_changes_per_product,
    round(least(100, avg(n) * 300 / nullif(p_days_back, 0)), 2) AS price_change_frequency_score,
    round(sum(movement) / sum(n), 2) AS avg_price_change_percentage,
    sum(increases) AS price_increases, sum(decreases) AS price_decreases,
    (array_agg(name ORDER BY n DESC, movement DESC, id))[1] AS most_volatile_product_name,
    max(n) AS most_volatile_product_changes
  FROM items GROUP BY brand_name HAVING count(*) >= 3
), scored AS (
  SELECT *, CASE WHEN price_increases > price_decreases * 1.2 THEN 'Increasing'
                 WHEN price_decreases > price_increases * 1.2 THEN 'Decreasing' ELSE 'Mixed' END AS net_price_direction,
    CASE WHEN avg_price_changes_per_product >= 3 AND avg_price_change_percentage >= 5 THEN 'Very High'
         WHEN avg_price_changes_per_product >= 2 AND avg_price_change_percentage >= 3 THEN 'High'
         WHEN avg_price_change_percentage >= 2 THEN 'Moderate' ELSE 'Low' END AS pressure_level
  FROM stats
)
SELECT coalesce(jsonb_agg(s ORDER BY avg_price_changes_per_product DESC, avg_price_change_percentage DESC, brand_name), '[]')
FROM scored s;
$pressure$;

-- Count each product once, using current offers and the latest known stock per
-- shop. Missing quantities must not qualify a product for low-stock scoring.
CREATE FUNCTION public.insight_brand_opportunities(
  p_user_id uuid, p_competitor_id uuid DEFAULT NULL, p_min_products integer DEFAULT 50,
  p_max_avg_stock numeric DEFAULT 50, p_days_back integer DEFAULT 90
) RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $opportunities$
WITH excluded AS (
  SELECT DISTINCT brand_id FROM public.products
  WHERE user_id = p_user_id AND is_active AND (our_retail_price > 0 OR our_wholesale_price > 0)
), offers AS (
  SELECT b.name AS brand_name, o.product_id, o.competitor_id, o.price
  FROM public.competitor_price_observations o
  JOIN public.competitors c ON c.user_id = o.user_id AND c.id = o.competitor_id
  JOIN public.products p ON p.user_id = o.user_id AND p.id = o.product_id
  JOIN public.brands b ON b.user_id = p.user_id AND b.id = p.brand_id
  WHERE o.user_id = p_user_id AND c.is_active AND p.is_active
    AND NOT EXISTS (SELECT FROM excluded e WHERE e.brand_id = p.brand_id)
    AND (p_competitor_id IS NULL OR c.id = p_competitor_id)
    AND o.verified_at BETWEEN statement_timestamp() - interval '72 hours' AND statement_timestamp()
    AND o.price > 0 AND o.price < 'Infinity'::numeric
), stock AS (
  SELECT DISTINCT ON (s.product_id, s.competitor_id) s.product_id, s.competitor_id,
    s.new_stock_quantity AS qty, s.new_stock_status AS status,
    count(*) FILTER (WHERE s.stock_change_quantity <> 0) OVER (PARTITION BY s.product_id,s.competitor_id) AS events
  FROM public.stock_changes_competitors s
  WHERE s.user_id = p_user_id AND s.competitor_id IS NOT NULL
    AND s.changed_at BETWEEN statement_timestamp() - interval '30 days' AND statement_timestamp()
    AND (p_competitor_id IS NULL OR s.competitor_id = p_competitor_id)
  ORDER BY s.product_id, s.competitor_id, s.changed_at DESC, s.id DESC
), products AS (
  SELECT o.brand_name, o.product_id, min(o.price) AS price, max(s.qty) FILTER (WHERE s.qty >= 0) AS qty,
    bool_or(CASE WHEN s.qty >= 0 THEN s.qty > 0 WHEN s.status = 'in_stock' THEN true
                 WHEN s.status = 'out_of_stock' THEN false END) AS available,
    coalesce(sum(s.events),0) AS events
  FROM offers o LEFT JOIN stock s USING (product_id, competitor_id) GROUP BY o.brand_name, o.product_id
), stats AS (
  SELECT brand_name, count(*) AS product_count, round(avg(price), 2) AS avg_competitor_price,
    min(price) AS min_competitor_price, max(price) AS max_competitor_price,
    round(avg(qty), 2) AS avg_stock_level, count(qty) AS measured,
    count(*) FILTER (WHERE available) AS products_in_stock,
    count(*) FILTER (WHERE NOT available) AS products_out_of_stock,
    count(*) FILTER (WHERE qty <= 10) AS low, sum(events) AS events
  FROM products GROUP BY brand_name
), metrics AS (
  SELECT * FROM stats JOIN (SELECT brand_name, count(DISTINCT competitor_id) AS competitor_count
                           FROM offers GROUP BY brand_name) c USING (brand_name)
), opportunities AS (
  SELECT brand_name, product_count AS competitor_product_count, competitor_count, avg_competitor_price,
    min_competitor_price, max_competitor_price, avg_stock_level, products_in_stock, products_out_of_stock,
    round(least(100, product_count * 0.2) + least(5, competitor_count) * 10 +
          CASE WHEN avg_stock_level BETWEEN 1 AND 50 THEN 30 ELSE 0 END, 2) AS opportunity_score
  FROM metrics WHERE product_count >= p_min_products
), docking AS (
  SELECT brand_name, measured AS total_products, competitor_count, avg_stock_level,
    low AS products_with_low_stock, round(low * 100.0 / measured, 2) AS low_stock_percentage, avg_competitor_price,
    CASE WHEN events >= measured * 0.5 THEN 'High Turnover'
         WHEN events >= measured * 0.2 THEN 'Medium Turnover' ELSE 'Low Turnover' END AS stock_turnover_indicator,
    round(40 * (1 - avg_stock_level / nullif(p_max_avg_stock, 0)) + low * 30.0 / measured
          + least(20, competitor_count * 4) + least(10, events * 10.0 / measured), 2) AS cross_docking_suitability_score,
    CASE WHEN low >= measured * 0.6 THEN 'Low stock across most measured products'
         WHEN competitor_count >= 3 THEN 'Low stock and multiple competitors'
         ELSE 'Moderate cross-docking suitability' END AS suitability_reason
  FROM metrics WHERE measured >= greatest(1, p_min_products) AND p_max_avg_stock > 0 AND avg_stock_level <= p_max_avg_stock
), history AS (
  -- Find the first appearance before applying the date filter, so an old
  -- brand with a recent price change cannot appear as a newly added brand.
  SELECT b.name AS brand_name, min(h.changed_at)::date AS first_seen_date,
    count(DISTINCT h.product_id) FILTER (WHERE h.changed_at < current_date - p_days_back/2) AS previous_count,
    avg(h.new_competitor_price) FILTER (WHERE h.changed_at < current_date - p_days_back/2) AS previous_price
  FROM public.price_changes_competitors h
  JOIN public.products p ON p.user_id = h.user_id AND p.id = h.product_id
  JOIN public.brands b ON b.user_id = p.user_id AND b.id = p.brand_id
  WHERE h.user_id = p_user_id AND h.competitor_id IS NOT NULL AND h.new_competitor_price > 0
    AND (p_competitor_id IS NULL OR h.competitor_id = p_competitor_id)
    AND h.changed_at <= statement_timestamp() AND b.name IN (SELECT brand_name FROM metrics WHERE product_count >= 10)
  GROUP BY b.name HAVING min(h.changed_at)::date >= current_date - p_days_back
), growth AS (
  SELECT *, current_date - first_seen_date AS age,
    round((product_count - previous_count) * 100.0 / nullif(previous_count, 0), 2) AS growth_pct
  FROM metrics JOIN history USING (brand_name)
), trending AS (
  SELECT brand_name, first_seen_date, age AS days_since_first_seen, product_count AS current_product_count,
    competitor_count, growth_pct AS product_growth_rate, avg_competitor_price, avg_stock_level,
    CASE WHEN previous_price IS NULL THEN 'Insufficient Data' WHEN avg_competitor_price > previous_price * 1.05 THEN 'Increasing'
         WHEN avg_competitor_price < previous_price * 0.95 THEN 'Decreasing' ELSE 'Stable' END AS price_trend,
    round(CASE WHEN age <= 30 THEN 30 WHEN age <= 60 THEN 20 ELSE 10 END
      + least(25, product_count * 0.25) + least(25, greatest(0, growth_pct * 0.25)) + least(20, competitor_count * 5), 2) AS trending_score,
    CASE WHEN age <= 30 AND product_count >= 50 THEN 'Hot New Brand'
         WHEN age <= 60 AND product_count >= 100 AND growth_pct > 0 THEN 'Rapidly Growing'
         WHEN product_count >= 200 AND competitor_count >= 3 THEN 'Established Trending'
         WHEN growth_pct >= 50 THEN 'Fast Growing' ELSE 'Emerging' END AS trend_category
  FROM growth
)
SELECT jsonb_build_object(
  'opportunities', coalesce((SELECT jsonb_agg(o ORDER BY opportunity_score DESC, brand_name) FROM opportunities o), '[]'),
  'docking', coalesce((SELECT jsonb_agg(d ORDER BY cross_docking_suitability_score DESC, brand_name) FROM docking d), '[]'),
  'trending', coalesce((SELECT jsonb_agg(t ORDER BY trending_score DESC, brand_name) FROM trending t), '[]'));
$opportunities$;

-- Initial prices, missing values and zero-priced imports are not changes.
CREATE FUNCTION public.insight_price_change_frequency(p_user_id uuid, p_days integer, p_competitor_ids uuid[])
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $frequency$
WITH events AS (
  SELECT h.product_id, h.competitor_id, coalesce(c.name, i.name) AS competitor_name,
    h.integration_id IS NOT NULL AS is_integration,
    coalesce(h.old_competitor_price,h.old_our_retail_price) AS previous,
    coalesce(h.new_competitor_price,h.new_our_retail_price) AS current_price,
    extract(isodow FROM h.changed_at AT TIME ZONE 'Europe/Stockholm')::integer AS weekday
  FROM public.price_changes_competitors h
  LEFT JOIN public.competitors c ON c.id = h.competitor_id AND c.user_id = h.user_id AND c.is_active
  LEFT JOIN public.integrations i ON i.id = h.integration_id AND i.user_id = h.user_id AND i.is_active
  WHERE h.user_id = p_user_id AND (c.id IS NOT NULL OR i.id IS NOT NULL)
    AND (p_competitor_ids IS NULL OR c.id = ANY(p_competitor_ids))
    AND h.changed_at <= statement_timestamp()
    AND (p_days = 9999 OR h.changed_at >= statement_timestamp() - make_interval(days => p_days))
    AND (h.currency_code IS NULL OR h.currency_code = (SELECT public.get_user_primary_currency(p_user_id)))
), stats AS (
  SELECT competitor_id, competitor_name, is_integration, count(*) AS total_price_changes,
    count(DISTINCT product_id) AS products_with_changes,
    round(count(*)::numeric / count(DISTINCT product_id), 2) AS avg_changes_per_product,
    count(*) FILTER (WHERE current_price > previous) AS price_increases,
    count(*) FILTER (WHERE current_price < previous) AS price_decreases,
    round(avg(abs(current_price - previous) * 100 / previous), 2) AS avg_change_percentage,
    (ARRAY['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'])
      [mode() WITHIN GROUP (ORDER BY weekday)] AS most_active_day
  FROM events WHERE previous > 0 AND current_price > 0 AND current_price <> previous
    AND previous < 'Infinity'::numeric AND current_price < 'Infinity'::numeric
  GROUP BY competitor_id, competitor_name, is_integration
)
SELECT coalesce(jsonb_agg(s ORDER BY total_price_changes DESC, competitor_name), '[]') FROM stats s;
$frequency$;

REVOKE ALL ON FUNCTION public.insight_current_market(uuid,uuid[],text),
  public.insight_price_change_frequency(uuid,integer,uuid[]),
  public.insight_brand_pressure(uuid,uuid,integer), public.insight_brand_opportunities(uuid,uuid,integer,numeric,integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.insight_current_market(uuid,uuid[],text),
  public.insight_price_change_frequency(uuid,integer,uuid[]),
  public.insight_brand_pressure(uuid,uuid,integer), public.insight_brand_opportunities(uuid,uuid,integer,numeric,integer)
  TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
