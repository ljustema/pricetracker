-- Aggregate before applying any display limits. PostgREST caps table responses at 1,000 rows.
BEGIN;
CREATE FUNCTION public.insights_catalog(p_user_id uuid, p_include_matches boolean)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
WITH catalog AS (
  SELECT b.id AS brand_id, coalesce(b.name, 'No brand') AS brand_name, b.is_active,
    p_include_matches AND EXISTS (
      SELECT FROM public.competitor_price_observations o
      JOIN public.competitors c ON c.id=o.competitor_id AND c.user_id=o.user_id AND c.is_active
      WHERE o.user_id=p_user_id AND o.product_id=p.id
        AND o.price > 0 AND o.price < 'Infinity'::numeric
        AND o.verified_at BETWEEN statement_timestamp() - interval '72 hours' AND statement_timestamp()
    ) AS matched
  FROM public.products p
  LEFT JOIN public.brands b ON b.id=p.brand_id AND b.user_id=p.user_id
  WHERE p.user_id=p_user_id AND p.is_active
    AND p.our_retail_price > 0 AND p.our_retail_price < 'Infinity'::numeric
    AND (p.currency_code IS NULL OR p.currency_code=(SELECT public.get_user_primary_currency(p_user_id)))
), by_brand AS (
  SELECT brand_id, brand_name, is_active, count(*) AS total_products,
    count(*) FILTER (WHERE matched) AS matched_products,
    count(*) FILTER (WHERE NOT matched) AS unmatched_products,
    round(100.0 * count(*) FILTER (WHERE matched) / count(*), 2) AS matching_percentage
  FROM catalog GROUP BY brand_id, brand_name, is_active
)
SELECT CASE WHEN p_include_matches THEN jsonb_build_object(
  'total_products', coalesce(sum(total_products),0),
  'matched_products', coalesce(sum(matched_products),0),
  'unmatched_products', coalesce(sum(unmatched_products),0),
  'matching_percentage', coalesce(round(100.0 * sum(matched_products) / nullif(sum(total_products),0),2),0),
  'brand_matching', coalesce(jsonb_agg(to_jsonb(b) - 'is_active' ORDER BY matching_percentage DESC,
    total_products DESC, brand_name, brand_id),'[]'::jsonb)
) ELSE jsonb_build_object(
  'productsCount', coalesce(sum(total_products),0),
  'brandsCount', count(*) FILTER (WHERE is_active),
  'competitorsCount', (SELECT count(*) FROM public.competitors WHERE user_id=p_user_id AND is_active)
) END FROM by_brand b;
$$;

-- Only measure actual changes at the same store. Rank a product by its largest
-- absolute net movement at any one store. Frequency counts all its stores.
CREATE FUNCTION public.insights_product_changes(p_user_id uuid, p_days int, p_limit int)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
WITH changes AS (
  SELECT h.id, h.product_id, h.competitor_id, h.changed_at, h.old_competitor_price AS previous,
    h.new_competitor_price AS current_price
  FROM public.price_changes_competitors h
  JOIN public.products p ON p.id=h.product_id AND p.user_id=h.user_id AND p.is_active
  JOIN public.competitors c ON c.id=h.competitor_id AND c.user_id=h.user_id AND c.is_active
  WHERE h.user_id=p_user_id AND h.integration_id IS NULL
    AND h.changed_at BETWEEN statement_timestamp() - interval '24 hours' * p_days AND statement_timestamp()
    AND h.old_competitor_price > 0 AND h.old_competitor_price < 'Infinity'::numeric
    AND h.new_competitor_price > 0 AND h.new_competitor_price < 'Infinity'::numeric
    AND h.old_competitor_price <> h.new_competitor_price
    AND p.our_retail_price > 0 AND p.our_retail_price < 'Infinity'::numeric
    AND (p.currency_code IS NULL OR p.currency_code=(SELECT public.get_user_primary_currency(p_user_id)))
    AND (h.currency_code IS NULL OR h.currency_code=(SELECT public.get_user_primary_currency(p_user_id)))
), stores AS (
  SELECT product_id, competitor_id, count(*) total_changes, max(changed_at) last_changed_at,
    (array_agg(previous ORDER BY changed_at,id))[1] first_price,
    (array_agg(current_price ORDER BY changed_at DESC,id DESC))[1] last_price,
    sum(100.0*(current_price-previous)/previous) total_percentage_change,
    avg(100.0*(current_price-previous)/previous) avg_percentage_change
  FROM changes GROUP BY product_id, competitor_id
), ranked AS (
  SELECT s.*, 100.0*(last_price-first_price)/first_price AS overall_change_percentage,
    row_number() OVER (PARTITION BY product_id ORDER BY abs((last_price-first_price)/first_price) DESC,
      last_changed_at DESC, competitor_id) AS position,
    count(*) OVER (PARTITION BY product_id) AS competitor_count,
    sum(total_changes) OVER (PARTITION BY product_id) AS change_count
  FROM stores s
), products AS MATERIALIZED (
  SELECT r.*, p.name AS product_name, p.our_retail_price AS our_price,
    c.name AS competitor_name, (SELECT public.get_user_primary_currency(p_user_id)) AS currency_code
  FROM ranked r JOIN public.products p ON p.id=r.product_id AND p.user_id=p_user_id
  JOIN public.competitors c ON c.id=r.competitor_id AND c.user_id=p_user_id
  WHERE r.position=1
), trends AS (
  SELECT * FROM products WHERE last_price<>first_price
  ORDER BY abs(overall_change_percentage) DESC, product_id LIMIT p_limit
), frequent AS (
  SELECT product_id, product_name, our_price, our_price AS our_retail_price, currency_code, change_count AS count
  FROM products ORDER BY change_count DESC, product_id LIMIT p_limit
)
SELECT jsonb_build_object('days', p_days,
  'trends', coalesce((SELECT jsonb_agg(to_jsonb(t)-'position'-'change_count'
    ORDER BY abs(overall_change_percentage) DESC,product_id) FROM trends t),'[]'::jsonb),
  'products', coalesce((SELECT jsonb_agg(f ORDER BY count DESC,product_id) FROM frequent f),'[]'::jsonb));
$$;
REVOKE ALL ON FUNCTION public.insights_catalog(uuid,boolean), public.insights_product_changes(uuid,int,int)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.insights_catalog(uuid,boolean), public.insights_product_changes(uuid,int,int)
  TO service_role;

-- Use actual price pairs for each source and exclude first observations.
-- Limit each card independently and break timestamp ties deterministically.
CREATE FUNCTION public.insights_dashboard_activity(p_user_id uuid, p_limit int)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
WITH catalog AS NOT MATERIALIZED (
  SELECT id, user_id, name, our_retail_price, currency_code, brand_id, brand, sku, ean, created_at
  FROM public.products
  WHERE user_id=p_user_id AND is_active AND our_retail_price > 0 AND our_retail_price < 'Infinity'::numeric
    AND (currency_code IS NULL OR currency_code=(SELECT public.get_user_primary_currency(p_user_id)))
), recent AS (
  SELECT p.id,p.name,p.sku,p.ean,p.brand,p.brand_id,p.our_retail_price,p.currency_code,p.created_at,
    jsonb_build_object('name',b.name) brands
  FROM catalog p LEFT JOIN public.brands b ON b.id=p.brand_id AND b.user_id=p.user_id
  ORDER BY p.created_at DESC NULLS LAST,p.id LIMIT p_limit
), stock AS (
  SELECT h.id,h.product_id,h.competitor_id,h.old_stock_quantity,h.new_stock_quantity,
    h.old_stock_status,h.new_stock_status,h.new_stock_quantity - h.old_stock_quantity stock_change_quantity,
    h.changed_at,jsonb_build_object('name',p.name) products,jsonb_build_object('name',c.name) competitors
  FROM public.stock_changes_competitors h
  JOIN catalog p ON p.id=h.product_id AND p.user_id=h.user_id
  JOIN public.competitors c ON c.id=h.competitor_id AND c.user_id=h.user_id AND c.is_active
  WHERE h.user_id=p_user_id AND h.old_stock_quantity <> h.new_stock_quantity
    AND h.changed_at <= statement_timestamp()
  ORDER BY h.changed_at DESC,h.id LIMIT p_limit
), competitor AS (
  SELECT h.id,h.product_id,h.competitor_id,h.old_competitor_price,h.new_competitor_price,
    round(100.0*(h.new_competitor_price-h.old_competitor_price)/nullif(h.old_competitor_price,0),2)
      AS price_change_percentage,h.currency_code,h.changed_at,
    jsonb_build_object('name',p.name) products,jsonb_build_object('name',s.name) competitors
  FROM public.price_changes_competitors h
  JOIN catalog p ON p.id=h.product_id AND p.user_id=h.user_id
  JOIN public.competitors s ON s.id=h.competitor_id AND s.user_id=h.user_id AND s.is_active
  WHERE h.user_id=p_user_id AND h.changed_at <= statement_timestamp()
    AND h.old_competitor_price > 0 AND h.old_competitor_price < 'Infinity'::numeric
    AND h.new_competitor_price > 0 AND h.new_competitor_price < 'Infinity'::numeric
    AND h.old_competitor_price <> h.new_competitor_price
  ORDER BY h.changed_at DESC,h.id LIMIT p_limit
), retail AS (
  SELECT h.id,h.product_id,h.integration_id,h.old_our_retail_price,h.new_our_retail_price,
    round(100.0*(h.new_our_retail_price-h.old_our_retail_price)/nullif(h.old_our_retail_price,0),2)
      AS price_change_percentage,h.currency_code,h.changed_at,
    jsonb_build_object('name',p.name) products,jsonb_build_object('name',s.name) integrations
  FROM public.price_changes_competitors h
  JOIN catalog p ON p.id=h.product_id AND p.user_id=h.user_id
  JOIN public.integrations s ON s.id=h.integration_id AND s.user_id=h.user_id
  WHERE h.user_id=p_user_id AND h.changed_at <= statement_timestamp()
    AND h.old_our_retail_price > 0 AND h.old_our_retail_price < 'Infinity'::numeric
    AND h.new_our_retail_price > 0 AND h.new_our_retail_price < 'Infinity'::numeric
    AND h.old_our_retail_price <> h.new_our_retail_price
  ORDER BY h.changed_at DESC,h.id LIMIT p_limit
), supplier AS (
  SELECT h.id,h.product_id,h.supplier_id,h.old_supplier_price,h.new_supplier_price,
    round(100.0*(h.new_supplier_price-h.old_supplier_price)/nullif(h.old_supplier_price,0),2)
      AS price_change_percentage,h.currency_code,h.changed_at,
    jsonb_build_object('name',p.name) products,jsonb_build_object('name',s.name) suppliers
  FROM public.price_changes_suppliers h
  JOIN catalog p ON p.id=h.product_id AND p.user_id=h.user_id
  JOIN public.suppliers s ON s.id=h.supplier_id AND s.user_id=h.user_id
  WHERE h.user_id=p_user_id AND h.changed_at <= statement_timestamp()
    AND h.old_supplier_price > 0 AND h.old_supplier_price < 'Infinity'::numeric
    AND h.new_supplier_price > 0 AND h.new_supplier_price < 'Infinity'::numeric
    AND h.old_supplier_price <> h.new_supplier_price
  ORDER BY h.changed_at DESC,h.id LIMIT p_limit
), wholesale AS (
  SELECT h.id,h.product_id,h.integration_id,h.old_our_wholesale_price,h.new_our_wholesale_price,
    round(100.0*(h.new_our_wholesale_price-h.old_our_wholesale_price)/nullif(h.old_our_wholesale_price,0),2)
      AS price_change_percentage,h.currency_code,h.changed_at,
    jsonb_build_object('name',p.name) products,jsonb_build_object('name',s.name) integrations
  FROM public.price_changes_suppliers h
  JOIN catalog p ON p.id=h.product_id AND p.user_id=h.user_id
  JOIN public.integrations s ON s.id=h.integration_id AND s.user_id=h.user_id
  WHERE h.user_id=p_user_id AND h.changed_at <= statement_timestamp()
    AND h.old_our_wholesale_price > 0 AND h.old_our_wholesale_price < 'Infinity'::numeric
    AND h.new_our_wholesale_price > 0 AND h.new_our_wholesale_price < 'Infinity'::numeric
    AND h.old_our_wholesale_price <> h.new_our_wholesale_price
  ORDER BY h.changed_at DESC,h.id LIMIT p_limit
)
SELECT jsonb_build_object(
  'latestProducts', (SELECT coalesce(jsonb_agg(r ORDER BY created_at DESC NULLS LAST,id),'[]') FROM recent r),
  'latestStockChanges', (SELECT coalesce(jsonb_agg(r ORDER BY changed_at DESC,id),'[]') FROM stock r),
  'latestCompetitorPriceChanges', (SELECT coalesce(jsonb_agg(r ORDER BY changed_at DESC,id),'[]') FROM competitor r),
  'latestOurRetailPriceChanges', (SELECT coalesce(jsonb_agg(r ORDER BY changed_at DESC,id),'[]') FROM retail r),
  'latestSupplierPriceChanges', (SELECT coalesce(jsonb_agg(r ORDER BY changed_at DESC,id),'[]') FROM supplier r),
  'latestOurWholesalePriceChanges', (SELECT coalesce(jsonb_agg(r ORDER BY changed_at DESC,id),'[]') FROM wholesale r)
);
$$;
REVOKE ALL ON FUNCTION public.insights_dashboard_activity(uuid,int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.insights_dashboard_activity(uuid,int) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
