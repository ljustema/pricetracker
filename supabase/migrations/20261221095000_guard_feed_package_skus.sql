-- A supplier can use an asterisk for a single unit of a multipack. In a
-- Google feed without an EAN, never let a punctuation-insensitive match
-- to another SKU change the pack's price. An existing exact match must be
-- corroborated by the same shop ID from this very integration.
DO $guard$
DECLARE
  definition text := pg_get_functiondef('public.process_temp_integrations_scraped_data()'::regprocedure);
  original constant text := 'existing_product_id := public.resolve_competitor_product(NEW.user_id,NEW.ean,NEW.brand,NEW.sku,v_brand_id);';
  guarded constant text := $body$IF nullif(btrim(NEW.ean), '') IS NULL
         AND right(btrim(NEW.sku), 1) = '*'
         AND EXISTS (SELECT FROM public.integrations i WHERE i.id = NEW.integration_id
                     AND i.user_id = NEW.user_id AND i.platform = 'google-feed')
         AND EXISTS (
           SELECT FROM public.products p
           WHERE p.user_id = NEW.user_id AND p.brand_id = v_brand_id
             AND public.normalize_sku_for_matching(p.sku) = public.normalize_sku_for_matching(NEW.sku)
             AND p.sku <> NEW.sku
         ) THEN
        BEGIN
          SELECT p.id INTO STRICT existing_product_id
          FROM public.products p
          WHERE p.user_id = NEW.user_id AND p.brand_id = v_brand_id
            AND p.sku = NEW.sku AND nullif(btrim(p.ean), '') IS NULL
            AND EXISTS (
              SELECT FROM public.product_custom_fields f
              JOIN public.product_custom_field_values v ON v.custom_field_id = f.id
              WHERE f.user_id = NEW.user_id AND f.field_name = 'g:id'
                AND v.product_id = p.id AND v.source_type = 'integration'
                AND v.source_id = NEW.integration_id
                AND v.value = nullif(btrim(NEW.raw_data->>'g:id'), '')
            );
        EXCEPTION WHEN no_data_found OR too_many_rows THEN
          RAISE EXCEPTION USING ERRCODE='PT001', MESSAGE='ambiguous_feed_package_sku';
        END;
      ELSE
        existing_product_id := public.resolve_competitor_product(NEW.user_id,NEW.ean,NEW.brand,NEW.sku,v_brand_id);
      END IF;$body$;
BEGIN
  IF cardinality(string_to_array(definition,original)) <> 2
     OR position('ambiguous_feed_package_sku' IN definition)>0
     OR position('EXCEPTION WHEN SQLSTATE ''PT001''' IN definition)=0 THEN
    RAISE EXCEPTION 'Unexpected Google feed matching guard';
  END IF;
  EXECUTE replace(definition,original,guarded);
END;
$guard$;
