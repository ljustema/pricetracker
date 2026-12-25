-- Elstore can publish the same EAN on two different product pages. An exact
-- match may release a hold before a later page overwrites the correct URL.
-- Protect distinct shop variants even if the second one has no barcode.
-- Keep ordinary retailer SKU differences and all store imports unchanged.
BEGIN;
SET LOCAL lock_timeout = '3s';

DO $patch$
DECLARE
  signature text;
  definition text;
  anchor constant text := 's.id <> e.id AND public.is_valid_ean(s.ean) AND btrim(s.ean) <> e.ean';
  replacement constant text := $sql$s.id <> e.id AND (
                         (public.is_valid_ean(s.ean) AND btrim(s.ean) <> e.ean)
                         OR (
                           -- The enclosing query already requires a single active own
                           -- SKU in this brand, including the packaging boundary.
                           nullif(btrim(s.ean),'') IS NULL AND s.sku = temp_record.sku
                           AND s.last_integration_sync_at = e.last_integration_sync_at
                           AND temp_record.competitor_url ~* '^https?://(www[.])?elstore[.]se/sv/products/'
                           AND EXISTS (
                             SELECT FROM public.competitors c
                             WHERE c.id = temp_record.competitor_id AND c.user_id = e.user_id
                               AND c.website ~* '^https?://(www[.])?elstore[.]se/?$'
                           )
                           -- Distinct, nonempty shop IDs from the same feed, and
                           -- the exact manufacturer part number on the second item.
                           AND EXISTS (
                             SELECT FROM public.product_custom_field_values v
                             JOIN public.product_custom_fields f ON f.id = v.custom_field_id
                               AND f.user_id = s.user_id AND f.field_name = 'g:id'
                             JOIN public.integrations i ON i.id = v.source_id AND i.user_id = s.user_id
                               AND i.is_active AND i.platform = 'google-feed'
                             JOIN public.product_custom_field_values original
                               ON original.product_id = e.id AND original.custom_field_id = f.id
                               AND original.source_type = 'integration' AND original.source_id = i.id
                             WHERE v.product_id = s.id AND v.source_type = 'integration'
                               AND nullif(btrim(v.value),'') <> nullif(btrim(original.value),'')
                               AND EXISTS (
                                 SELECT FROM public.product_custom_field_values part
                                 JOIN public.product_custom_fields pf ON pf.id = part.custom_field_id
                                   AND pf.user_id = s.user_id AND pf.field_name = 'g:mpn'
                                 WHERE part.product_id = s.id AND part.source_type = 'integration'
                                   AND part.source_id = i.id AND part.value = s.sku
                               )
                           )
                         )
                       )$sql$;
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'public.process_temp_competitors_batch(uuid,integer)',
    'public.process_temp_competitors_batch_keep_temp(uuid,integer)',
    'public.process_temp_competitors_batch_with_conflict_detection(uuid,integer)'
  ] LOOP
    definition := pg_get_functiondef(signature::regprocedure);
    IF cardinality(string_to_array(definition,anchor)) <> 2
       OR position('SELECT count(*) = 1 AND bool_and(' IN definition) = 0
       OR position('conflicting_competitor_ean_sku' IN definition) = 0
       OR position('held_competitor_identity' IN definition) = 0
       OR position('public.hold_competitor_price(' IN definition) = 0
       OR position('part.source_id = i.id AND part.value = s.sku' IN definition) > 0 THEN
      RAISE EXCEPTION 'Unexpected competitor processor definition: %',signature;
    END IF;
    EXECUTE replace(definition,anchor,replacement);
  END LOOP;
END;
$patch$;
COMMIT;
