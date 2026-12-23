-- Costs are estimates. Only use direct costs or one unambiguous active supplier.
-- Treat a newer withdrawn, invalid or differently denominated quote as missing.
BEGIN;
CREATE FUNCTION public.insights_margin_inputs(p_user_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $inputs$
WITH account AS (
  SELECT public.get_user_primary_currency(p_user_id) AS currency
), catalog AS (
  SELECT p.id, p.name, b.name AS brand, p.ean, p.sku, p.our_retail_price AS price,
    CASE WHEN p.our_wholesale_price > 0 AND p.our_wholesale_price < 'Infinity'::numeric
      THEN p.our_wholesale_price END AS own_cost,
    p.last_integration_sync_at AS imported
  FROM public.products p LEFT JOIN public.brands b ON b.id=p.brand_id AND b.user_id=p.user_id
  WHERE p.user_id=p_user_id AND p.is_active AND p.our_retail_price>0 AND p.our_retail_price<'Infinity'::numeric
    AND (p.currency_code IS NULL OR p.currency_code=(SELECT currency FROM account))
), latest AS (
  SELECT DISTINCT ON (h.product_id,h.supplier_id) h.product_id,s.name AS supplier,
    h.new_supplier_price AS cost,h.currency_code,h.changed_at
  FROM public.price_changes_suppliers h
  JOIN public.suppliers s ON s.id=h.supplier_id AND s.user_id=h.user_id AND s.is_active
  WHERE h.user_id=p_user_id AND h.changed_at <= statement_timestamp()
  ORDER BY h.product_id,h.supplier_id,h.changed_at DESC,h.id DESC
), quotes AS (
  SELECT product_id, max(supplier) AS supplier, max(cost) AS cost, max(changed_at) AS changed
  FROM latest GROUP BY product_id
  HAVING count(*)=1 AND max(currency_code)=(SELECT currency FROM account)
    AND max(cost)>0 AND max(cost)<'Infinity'::numeric
), priced AS (
  SELECT c.id,c.name,c.brand,c.ean,c.sku,c.price,coalesce(c.own_cost,q.cost) AS cost,c.imported,
    CASE WHEN c.own_cost IS NULL THEN q.supplier END AS supplier,
    CASE WHEN c.own_cost IS NULL THEN q.changed END AS quote_date
  FROM catalog c LEFT JOIN quotes q ON q.product_id=c.id
  WHERE c.own_cost IS NOT NULL OR q.cost IS NOT NULL
), competition AS (
  SELECT o.product_id, min(o.price) AS lowest
  FROM public.competitor_price_observations o JOIN priced p ON p.id=o.product_id
  JOIN public.competitors c ON c.id=o.competitor_id AND c.user_id=o.user_id AND c.is_active
  WHERE o.user_id=p_user_id AND o.price > 0 AND o.price < 'Infinity'::numeric
    AND o.verified_at BETWEEN statement_timestamp()-interval '72 hours' AND statement_timestamp()
  GROUP BY o.product_id
)
SELECT jsonb_build_object('total',(SELECT count(*) FROM catalog),'currency',(SELECT currency FROM account),
  'products',coalesce(jsonb_agg(to_jsonb(p) || jsonb_build_object('lowest',m.lowest) ORDER BY p.id),'[]'::jsonb))
FROM priced p LEFT JOIN competition m ON m.product_id=p.id;
$inputs$;
REVOKE ALL ON FUNCTION public.insights_margin_inputs(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.insights_margin_inputs(uuid) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
