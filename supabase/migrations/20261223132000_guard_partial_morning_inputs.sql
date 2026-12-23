-- A discovery-only hourly run may reuse earlier successful prices from
-- today. Wait for any unprocessed observations before including the source.
BEGIN;
DO $guard$
DECLARE
  definition text;
  anchor text;
BEGIN
  definition := pg_get_functiondef('public.price_matching_morning_selection(uuid)'::regprocedure);
  anchor := 'OR (r.status = ''completed'' AND r.product_count > 0 AND EXISTS (';
  IF cardinality(string_to_array(definition, anchor)) <> 2 THEN
    RAISE EXCEPTION 'Unexpected morning selection definition';
  END IF;
  EXECUTE replace(definition, anchor,
    'OR (r.status = ''completed'' AND (r.product_count > 0 OR s.frequency = ''hourly'') AND EXISTS (');

  -- Match the shop importer: no candidate without a product identifier.
  definition := pg_get_functiondef('public.price_matching_morning_offers(uuid,jsonb)'::regprocedure);
  anchor := 'AND c.is_active AND p.is_active';
  IF cardinality(string_to_array(definition, anchor)) <> 2 THEN
    RAISE EXCEPTION 'Unexpected morning offer definition';
  END IF;
  EXECUTE replace(definition, anchor, anchor || $condition$
    AND (trim(p.sku) NOT IN ('','0') OR trim(p.ean) NOT IN ('','0'))$condition$);
END;
$guard$;
NOTIFY pgrst, 'reload schema';
COMMIT;
