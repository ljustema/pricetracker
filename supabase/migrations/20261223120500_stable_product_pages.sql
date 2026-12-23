-- The same timestamp, price or competitor count can apply to thousands of
-- products. With LIMIT/OFFSET each ordering needs a final unique key.
DO $pages$
DECLARE
  definition text := pg_get_functiondef('public.get_products_filtered'::regproc);
  anchor constant text := 'THEN NULLIF(lpdm.competitor_count, 0) END DESC NULLS LAST';
BEGIN
  IF cardinality(string_to_array(definition,anchor)) <> 2
     OR position(anchor || ',' IN definition) <> 0 THEN
    RAISE EXCEPTION 'Unexpected product pagination definition';
  END IF;
  EXECUTE replace(definition,anchor,anchor || ', lpdm.id ASC');
END;
$pages$;
