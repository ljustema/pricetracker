-- Patch only known function bodies. No synthetic observations or catalog backfill.
BEGIN;
SET LOCAL lock_timeout = '3s';

-- Earlier XML parsing converted numeric GTINs and SKUs to numbers. Reuse an
-- unpadded identity only on the next verified import from its original shop,
-- with an exact shop ID, brand, and agreement on both supplier identifiers.
DO $import$
DECLARE
  definition text := pg_get_functiondef('public.process_temp_integrations_scraped_data()'::regprocedure);
  anchor constant text := 'existing_product_id := public.resolve_competitor_product(NEW.user_id,NEW.ean,NEW.brand,NEW.sku,v_brand_id);';
  replacement constant text := $body$existing_product_id := NULL;
        IF (NEW.ean ~ '^0[0-9]{7,12}$' OR NEW.sku ~ '^0[0-9]+$')
           AND NULLIF(btrim(NEW.raw_data->>'g:id'), '') IS NOT NULL
           AND EXISTS (SELECT FROM public.integrations i WHERE i.id = NEW.integration_id
                       AND i.user_id = NEW.user_id AND i.platform = 'google-feed') THEN
          BEGIN
            SELECT p.id INTO STRICT existing_product_id
            FROM public.products p
            WHERE p.user_id = NEW.user_id AND p.brand_id = v_brand_id
              AND p.sku IN (NEW.sku, CASE WHEN NEW.sku ~ '^0[0-9]+$' THEN ltrim(NEW.sku,'0') END)
              AND (NULLIF(p.ean,'') IS NOT DISTINCT FROM NULLIF(NEW.ean,'')
                   OR (NEW.ean ~ '^0[0-9]{7,12}$' AND p.ean = ltrim(NEW.ean,'0')))
              AND (p.sku <> NEW.sku OR p.ean <> NEW.ean)
              AND EXISTS (
                SELECT FROM public.product_custom_fields f
                JOIN public.product_custom_field_values v ON v.custom_field_id = f.id
                WHERE f.user_id = NEW.user_id AND f.field_name = 'g:id'
                  AND v.product_id = p.id AND v.source_type = 'integration'
                  AND v.source_id = NEW.integration_id AND v.value = btrim(NEW.raw_data->>'g:id')
              );
            IF EXISTS (
              SELECT FROM public.products p WHERE p.user_id = NEW.user_id AND p.id <> existing_product_id
              AND ((public.is_valid_ean(NEW.ean) AND p.ean = NEW.ean)
                   OR (p.brand_id = v_brand_id AND p.sku = NEW.sku AND p.sku ~ '^0[0-9]+$'))
            ) THEN
              RAISE EXCEPTION USING ERRCODE='PT001',MESSAGE='ambiguous_feed_padded_identifier';
            END IF;
          EXCEPTION
            WHEN no_data_found THEN existing_product_id := NULL;
            WHEN too_many_rows THEN RAISE EXCEPTION USING ERRCODE='PT001',MESSAGE='ambiguous_feed_padded_identifier';
          END;
        END IF;
        IF existing_product_id IS NULL THEN
          existing_product_id := public.resolve_competitor_product(NEW.user_id,NEW.ean,NEW.brand,NEW.sku,v_brand_id);
        END IF;$body$;
BEGIN
  IF cardinality(string_to_array(definition,anchor)) <> 2
     OR position('ambiguous_feed_package_sku' IN definition) = 0
     OR position('ambiguous_feed_padded_identifier' IN definition) > 0 THEN
    RAISE EXCEPTION 'Unexpected Google feed trigger definition';
  END IF;
  EXECUTE replace(definition,anchor,replacement);
END;
$import$;

-- A trailing * marks separate unit packaging, not interchangeable punctuation.
-- Preserve the existing unique EAN priority and all other SKU normalization.
DO $match$
DECLARE
  definition text := pg_get_functiondef('public.resolve_competitor_product(uuid,text,text,text,uuid)'::regprocedure);
  anchor constant text := 'AND public.normalize_sku_for_matching(sku)=normalized;';
BEGIN
  IF cardinality(string_to_array(definition,anchor)) <> 2 THEN
    RAISE EXCEPTION 'Unexpected product resolver definition';
  END IF;
  EXECUTE replace(definition,anchor,$body$AND public.normalize_sku_for_matching(sku)=normalized
 AND (right(btrim(sku),1)='*') = (right(btrim(p_sku),1)='*');$body$);
END;
$match$;

-- Reject mixed currencies before creating a verified price. A one-öre
-- movement must also update the history used in the product view.
DO $batch$
DECLARE
  signature text;
  definition text;
  anchor constant text := '-- STEP 2: Deterministic identifier matching';
  price_check constant text := 'ABS(current_competitor_price - temp_record.competitor_price) > 0.01';
BEGIN
  FOREACH signature IN ARRAY ARRAY['public.process_temp_competitors_batch(uuid,integer)',
    'public.process_temp_competitors_batch_keep_temp(uuid,integer)',
    'public.process_temp_competitors_batch_with_conflict_detection(uuid,integer)'] LOOP
    definition := pg_get_functiondef(signature::regprocedure);
    IF cardinality(string_to_array(definition,anchor)) <> 2
       OR cardinality(string_to_array(definition,price_check)) <> 2
       OR position('unexpected_competitor_currency' IN definition) > 0 THEN
      RAISE EXCEPTION 'Unexpected competitor processor: %',signature;
    END IF;
    definition := replace(definition,anchor,$body$IF temp_record.currency_code IS NOT NULL
               AND temp_record.currency_code IS DISTINCT FROM public.get_user_primary_currency(temp_record.user_id) THEN
              RAISE EXCEPTION USING ERRCODE='PT002',MESSAGE='unexpected_competitor_currency';
            END IF;
            IF temp_record.competitor_price <= 0 OR temp_record.competitor_price = 'NaN'::numeric THEN
              RAISE EXCEPTION USING ERRCODE='PT002',MESSAGE='invalid_competitor_price';
            END IF;
            $body$ || anchor);
    EXECUTE replace(definition,price_check,'current_competitor_price <> temp_record.competitor_price');
  END LOOP;
END;
$batch$;

DO $export$
DECLARE
  definition text := pg_get_functiondef('public.get_fresh_price_matching_export(uuid,uuid,text,integer,integer,text)'::regprocedure);
  active constant text := 'WHERE o.user_id = p_user_id';
  own_price constant text := 'AND p.our_retail_price IS NOT NULL';
BEGIN
  IF cardinality(string_to_array(definition,active)) <> 2
     OR cardinality(string_to_array(definition,own_price)) <> 2
     OR position('72 hours' IN definition) = 0 THEN
    RAISE EXCEPTION 'Unexpected price matching export definition';
  END IF;
  definition := replace(definition,active,active || ' AND c.is_active = true AND o.price < ''Infinity''::numeric');
  EXECUTE replace(definition,own_price,$body$AND p.our_retail_price > 0 AND p.our_retail_price < 'Infinity'::numeric
    AND (p.currency_code IS NULL OR p.currency_code = (SELECT public.get_user_primary_currency(p_user_id)))$body$);
END;
$export$;
NOTIFY pgrst, 'reload schema';
COMMIT;
