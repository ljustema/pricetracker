-- A historical XML parser removed leading zeroes. A competitor-only row
-- can already have the correct spelling. Keep both IDs and their histories,
-- and let the normal import update only the verified shop product. No backfill.
BEGIN;
SET LOCAL lock_timeout = '3s';

DO $import$
DECLARE
  definition text := pg_get_functiondef('public.process_temp_integrations_scraped_data()'::regprocedure);
  anchor constant text := 'IF (NEW.ean ~ ''^0[0-9]{7,12}$'' OR NEW.sku ~ ''^0[0-9]+$'')';
  guard constant text := $body$IF NEW.sku ~ '^0[0-9]+$' AND ltrim(NEW.sku,'0') <> ''
           AND EXISTS (
             SELECT FROM public.integrations i
             WHERE i.id = NEW.integration_id AND i.user_id = NEW.user_id AND i.is_active
               AND i.platform = 'google-feed'
               AND i.api_url ~* '^https?://(www[.])?ljustema[.]se/gmerchantcenter[a-f0-9]{32}[.]sv[.]se[.]SEK[.]shop1[.]xml([?].*)?$'
           ) AND (
             -- Include the next import, when BOTH records have the padded SKU.
             -- Do not let a missing EAN or shop ID fall through to SKU matching.
             (SELECT count(*) > 1 AND bool_or(public.normalize_sku_for_matching(q.sku) = NEW.sku)
              FROM public.products q
              WHERE q.user_id = NEW.user_id AND q.brand_id = v_brand_id
                AND public.normalize_sku_for_matching(q.sku) IN (NEW.sku,ltrim(NEW.sku,'0'))
                AND right(btrim(q.sku),1) <> '*')
             OR EXISTS (
               -- A mismatched brand must not bypass a collision on the EAN's original brand.
               SELECT FROM public.products q JOIN public.products s
                 ON s.user_id = q.user_id AND s.brand_id = q.brand_id AND s.id <> q.id
                 AND public.normalize_sku_for_matching(s.sku) = NEW.sku AND right(btrim(s.sku),1) <> '*'
               WHERE q.user_id = NEW.user_id AND q.ean = NEW.ean
                 AND q.sku IN (NEW.sku,ltrim(NEW.sku,'0')) AND q.brand_id IS DISTINCT FROM v_brand_id
             )
           ) THEN
          BEGIN
            SELECT p.id INTO STRICT existing_product_id
            FROM public.products p
            JOIN public.products other ON other.user_id = p.user_id AND other.brand_id = p.brand_id
              AND other.id <> p.id AND other.sku IN (NEW.sku,ltrim(NEW.sku,'0'))
            WHERE p.user_id = NEW.user_id AND p.brand_id = v_brand_id
              AND p.is_active AND p.last_integration_sync_at IS NOT NULL
              AND p.sku IN (NEW.sku,ltrim(NEW.sku,'0'))
              AND public.is_valid_ean(NEW.ean) AND p.ean = NEW.ean
              AND btrim(NEW.raw_data->>'g:gtin') = NEW.ean
              AND btrim(NEW.raw_data->>'g:mpn') = NEW.sku
              AND other.our_retail_price IS NULL AND other.our_wholesale_price IS NULL
              AND NOT EXISTS (
                SELECT FROM public.products q WHERE q.user_id = NEW.user_id AND q.ean = NEW.ean AND q.id <> p.id
              )
              AND NOT EXISTS (
                SELECT FROM public.products q WHERE q.user_id = NEW.user_id AND q.brand_id = v_brand_id
                  AND public.normalize_sku_for_matching(q.sku) IN (NEW.sku,ltrim(NEW.sku,'0'))
                  AND right(btrim(q.sku),1) <> '*' AND q.id NOT IN (p.id, other.id)
              )
              AND EXISTS (
                SELECT FROM public.product_custom_fields f
                JOIN public.product_custom_field_values v ON v.custom_field_id = f.id
                WHERE f.user_id = NEW.user_id AND f.field_name = 'g:id'
                  AND v.product_id = p.id AND v.source_type = 'integration'
                  AND v.source_id = NEW.integration_id AND v.value = nullif(btrim(NEW.raw_data->>'g:id'),'')
              )
              -- A correctly padded own row may have an obsolete UNPADDED
              -- variant. It already matches exactly; never touch that variant.
              AND ((p.sku = NEW.sku AND other.sku <> NEW.sku) OR (
                other.sku = NEW.sku AND other.ean IS NULL
                AND other.last_integration_sync_at IS NULL AND nullif(btrim(other.our_url),'') IS NULL
                AND NOT EXISTS (
                  SELECT FROM public.product_custom_field_values v
                  WHERE v.product_id = other.id AND v.source_type = 'integration'
                )
                AND NOT EXISTS (
                  SELECT FROM public.product_custom_fields f
                  JOIN public.product_custom_field_values v ON v.custom_field_id = f.id
                  WHERE f.user_id = NEW.user_id AND f.field_name = 'g:id'
                    AND v.source_type = 'integration' AND v.source_id = NEW.integration_id
                    AND v.product_id <> p.id AND md5(v.value) = md5(btrim(NEW.raw_data->>'g:id'))
                    AND v.value = btrim(NEW.raw_data->>'g:id')
                )
              ))
            FOR UPDATE OF p, other;
          EXCEPTION WHEN no_data_found OR too_many_rows THEN
            RAISE EXCEPTION USING ERRCODE='PT001',MESSAGE='ambiguous_feed_padded_identifier';
          END;
        ELSIF (NEW.ean ~ '^0[0-9]{7,12}$' OR NEW.sku ~ '^0[0-9]+$')$body$;
BEGIN
  IF cardinality(string_to_array(definition,anchor)) <> 2
     OR position('ambiguous_feed_padded_identifier' IN definition) = 0
     OR position('NEW.matched_product_id := existing_product_id' IN definition) = 0
     OR position('FOR UPDATE OF p, other' IN definition) > 0 THEN
    RAISE EXCEPTION 'Unexpected Google feed trigger definition';
  END IF;
  EXECUTE replace(definition,anchor,guard);
END;
$import$;
COMMIT;
