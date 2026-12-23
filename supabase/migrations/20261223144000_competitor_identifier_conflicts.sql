-- Only the competitor processors reject contradictory identifiers. Store
-- imports and the shared resolver retain their existing exact-EAN priority.
BEGIN;
SET LOCAL lock_timeout = '3s';

DO $patch$
DECLARE
  signature text;
  definition text;
  lookup constant text := $lookup$matched_product_id := public.resolve_competitor_product(
                temp_record.user_id,temp_record.ean,temp_record.brand,temp_record.sku,v_brand_id
            );$lookup$;
  creation constant text := E'IF matched_product_id IS NULL THEN\n                INSERT INTO products';
  checks constant text := $checks$

            IF matched_product_id IS NULL AND v_brand_id IS NULL THEN
                RAISE EXCEPTION USING ERRCODE='PT002', MESSAGE='missing_competitor_brand';
            END IF;

            -- The resolver already guarantees a unique exact EAN. Check that
            -- product by primary key. Only look up the incoming SKU when it
            -- differs, using idx_products_user_brand_normalized_sku and the
            -- same packaging boundary as resolve_competitor_product.
            IF matched_product_id IS NOT NULL AND v_brand_id IS NOT NULL
               AND public.is_valid_ean(temp_record.ean)
               AND nullif(public.normalize_sku_for_matching(temp_record.sku),'') IS NOT NULL
               AND EXISTS (
                 SELECT FROM public.products e
                 WHERE e.id = matched_product_id AND e.user_id = temp_record.user_id
                   AND e.brand_id = v_brand_id AND e.is_active AND e.our_retail_price IS NOT NULL
                   AND e.ean = btrim(temp_record.ean)
                   AND (public.normalize_sku_for_matching(e.sku), right(btrim(e.sku),1)='*')
                     IS DISTINCT FROM
                       (public.normalize_sku_for_matching(temp_record.sku), right(btrim(temp_record.sku),1)='*')
                   AND (
                     -- Count all active own candidates before validating the
                     -- second EAN. An ambiguous SKU is not a contradiction.
                     SELECT count(*) = 1 AND bool_and(
                       s.id <> e.id AND public.is_valid_ean(s.ean) AND btrim(s.ean) <> e.ean
                     )
                     FROM public.products s
                     WHERE s.user_id = e.user_id AND s.brand_id = e.brand_id
                       AND s.is_active AND s.our_retail_price IS NOT NULL
                       AND public.normalize_sku_for_matching(s.sku) = public.normalize_sku_for_matching(temp_record.sku)
                       AND (right(btrim(s.sku),1)='*') = (right(btrim(temp_record.sku),1)='*')
                   )
               ) THEN
                RAISE EXCEPTION USING ERRCODE='PT002', MESSAGE='conflicting_competitor_ean_sku';
            END IF;$checks$;
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'public.process_temp_competitors_batch(uuid,integer)',
    'public.process_temp_competitors_batch_keep_temp(uuid,integer)',
    'public.process_temp_competitors_batch_with_conflict_detection(uuid,integer)'
  ] LOOP
    definition := pg_get_functiondef(signature::regprocedure);
    IF cardinality(string_to_array(definition,lookup)) <> 2
       OR position(lookup || E'\n\n            ' || creation IN definition) = 0
       OR position('unexpected_competitor_currency' IN definition) = 0
       OR position('IF SQLSTATE IN (''PT001'',''PT002'') THEN' IN definition) = 0
       OR position('INSERT INTO public.scraper_run_rejections' IN definition) = 0
       OR position('conflicting_competitor_ean_sku' IN definition) > 0 THEN
      RAISE EXCEPTION 'Unexpected competitor processor definition: %', signature;
    END IF;
    EXECUTE replace(definition, lookup, lookup || checks);
  END LOOP;
END;
$patch$;
COMMIT;
