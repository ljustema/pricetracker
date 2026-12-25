-- After the hold migrations in the disposable Google feed catalog.
\set ON_ERROR_STOP on
ALTER TABLE public.competitors ADD COLUMN website text;
\ir ../../supabase/migrations/20261225094000_protect_verified_variant_identity.sql

BEGIN;
SET LOCAL plpgsql.check_asserts = on;
DO $$
DECLARE
  u uuid := gen_random_uuid(); b uuid := gen_random_uuid(); rival uuid := gen_random_uuid();
  feed uuid := gen_random_uuid(); shop uuid := gen_random_uuid(); mpn uuid := gen_random_uuid();
  aurora uuid := gen_random_uuid(); myra uuid := gen_random_uuid(); duplicate uuid := gen_random_uuid();
  code text := '7319503058917';
  good_url text := 'https://elstore.se/sv/products/aurora-skarmar-sage-oval-ashley-wild';
  bad_url text := 'https://elstore.se/sv/products/myra-skarmar-olive-oval-ashley-wild';
  t timestamptz := statement_timestamp() - interval '1 hour';
  processor text; r record; step int; good boolean; good_first boolean; batches int; candidate text;
BEGIN
  INSERT INTO user_profiles VALUES (u);
  INSERT INTO competitors(id,user_id,name,is_active,website) VALUES(rival,u,'Store',true,'https://elstore.se/');
  INSERT INTO brands(id,user_id,name) VALUES(b,u,'Hallbergs');
  INSERT INTO brand_aliases VALUES(u,b,'Hallbergs Belysning');
  INSERT INTO integrations(id,user_id,configuration,platform,is_active) VALUES(feed,u,'{}','google-feed',true);
  INSERT INTO products(id,user_id,brand_id,name,sku,ean,our_retail_price,last_integration_sync_at) VALUES
    (aurora,u,b,'Aurora','305130-30-140',code,511,t),
    (myra,u,b,'Myra','305129-30-140',NULL,514,t);
  INSERT INTO product_custom_fields VALUES (shop,u,'g:id'),(mpn,u,'g:mpn');
  INSERT INTO product_custom_field_values VALUES
    (aurora,shop,'74919','integration',feed),(myra,shop,'74935','integration',feed),
    (myra,mpn,'305129-30-140','integration',feed);

  FOREACH processor IN ARRAY ARRAY['process_temp_competitors_batch','process_temp_competitors_batch_keep_temp',
      'process_temp_competitors_batch_with_conflict_detection'] LOOP
    FOREACH good_first IN ARRAY ARRAY[true,false] LOOP
      FOREACH batches IN ARRAY ARRAY[1,2] LOOP
        DELETE FROM temp_competitors_scraped_data;
        DELETE FROM price_changes_competitors;
        DELETE FROM competitor_price_observations;
        DELETE FROM scraper_run_rejections;
        INSERT INTO competitor_price_holds VALUES
          (u,aurora,rival,510.90,t-interval '2 days',bad_url,'305129-30-140',code,t-interval '1 day');
        FOR step IN 1..2 LOOP
          good := (step=1) = good_first;
          INSERT INTO temp_competitors_scraped_data
            (user_id,competitor_id,name,brand,sku,ean,competitor_price,competitor_url,scraped_at)
          VALUES (u,rival,CASE WHEN good THEN 'Aurora' ELSE 'Myra' END,'Hallbergs Belysning',
            CASE WHEN good THEN '305130-30-140' ELSE '305129-30-140' END,code,
            CASE WHEN good OR batches=1 THEN 510.90 ELSE 401 END,
            CASE WHEN good THEN good_url ELSE bad_url END,t+step*interval '1 second');
          IF batches=2 OR step=2 THEN
            EXECUTE format('SELECT * FROM public.%I($1,10)',processor) INTO r USING rival;
            ASSERT r.new_products=0 AND r.errors=CASE WHEN batches=1 OR NOT good THEN 1 ELSE 0 END
              AND r.processed=CASE WHEN batches=1 OR good THEN 1 ELSE 0 END, processor||': '||row_to_json(r);
            IF batches=2 AND step=1 THEN
              ASSERT (EXISTS (SELECT FROM competitor_price_holds)) = NOT good;
              ASSERT (EXISTS (SELECT FROM competitor_price_observations)) = good;
            END IF;
          END IF;
        END LOOP;
        ASSERT NOT EXISTS (SELECT FROM competitor_price_holds);
        ASSERT (SELECT count(*)=1 AND bool_and(reason='conflicting_competitor_ean_sku'
          AND sample_url=bad_url) FROM scraper_run_rejections);
        ASSERT (SELECT count(*)=1 AND bool_and(product_id=aurora AND competitor_url=good_url
          AND price=510.90 AND verified_at=t+CASE WHEN good_first THEN 1 ELSE 2 END*interval '1 second')
          FROM competitor_price_observations);
        ASSERT (SELECT count(*)=1 AND bool_and(product_id=aurora AND new_competitor_price=510.90
          AND competitor_url=good_url) FROM price_changes_competitors);
      END LOOP;
    END LOOP;

    -- A repeated contradiction can also quarantine an older, misassigned
    -- offer without touching history. A later exact match restores the offer.
    DELETE FROM temp_competitors_scraped_data;
    DELETE FROM scraper_run_rejections;
    UPDATE competitor_price_observations SET competitor_url=bad_url,verified_at=t-interval '2 days';
    INSERT INTO temp_competitors_scraped_data(user_id,competitor_id,name,brand,sku,ean,competitor_price,competitor_url,scraped_at)
      VALUES(u,rival,'Myra','Hallbergs','305129-30-140',code,510.90,bad_url,t);
    EXECUTE format('SELECT * FROM public.%I($1,10)',processor) INTO r USING rival;
    ASSERT r.errors=1 AND r.processed=0;
    ASSERT (SELECT count(*)=1 AND bool_and(product_id=aurora AND competitor_url=bad_url) FROM competitor_price_holds);
    ASSERT NOT EXISTS (SELECT FROM competitor_price_observations);
    ASSERT (SELECT count(*)=1 FROM price_changes_competitors);
    INSERT INTO temp_competitors_scraped_data(user_id,competitor_id,name,brand,sku,ean,competitor_price,competitor_url,scraped_at)
      VALUES(u,rival,'Aurora','Hallbergs','305130-30-140',code,510.90,good_url,t+interval '1 second');
    EXECUTE format('SELECT * FROM public.%I($1,10)',processor) INTO r USING rival;
    ASSERT r.errors=0 AND r.processed=1;
    ASSERT NOT EXISTS (SELECT FROM competitor_price_holds);
    ASSERT (SELECT count(*)=1 AND bool_and(product_id=aurora AND competitor_url=good_url) FROM competitor_price_observations);

    -- Missing proof, a different source or an ambiguous normalized SKU
    -- must not override ordinary EAN priority.
    FOREACH candidate IN ARRAY ARRAY['retailer','normalized','package','different_site','other_competitor',
        'missing_mpn','same_shop_id','other_sync','ambiguous'] LOOP
      DELETE FROM temp_competitors_scraped_data;
      DELETE FROM scraper_run_rejections;
      UPDATE competitors SET website=CASE WHEN candidate='other_competitor' THEN 'https://example.org'
        ELSE 'https://elstore.se/' END WHERE id=rival;
      UPDATE product_custom_field_values SET value=CASE WHEN candidate='same_shop_id' THEN '74919' ELSE '74935' END
        WHERE product_id=myra AND custom_field_id=shop;
      UPDATE product_custom_field_values SET source_id=CASE WHEN candidate='missing_mpn' THEN gen_random_uuid() ELSE feed END
        WHERE product_id=myra AND custom_field_id=mpn;
      UPDATE products SET last_integration_sync_at=CASE WHEN candidate='other_sync' THEN t-interval '1 day' ELSE t END WHERE id=myra;
      IF candidate='ambiguous' THEN
        INSERT INTO products(id,user_id,brand_id,name,sku,our_retail_price) VALUES(duplicate,u,b,'Other','30512930140',520);
      END IF;
      INSERT INTO temp_competitors_scraped_data(user_id,competitor_id,name,brand,sku,ean,competitor_price,competitor_url,scraped_at)
      VALUES(u,rival,'Ordinary','Hallbergs',CASE candidate WHEN 'retailer' THEN 'STORE-ID'
        WHEN 'normalized' THEN '30512930140' WHEN 'package' THEN '305129-30-140*' ELSE '305129-30-140' END,
        code,512,CASE WHEN candidate='different_site' THEN 'https://elstore.se.example.org/sv/products/other'
          ELSE bad_url END,t+interval '1 minute');
      EXECUTE format('SELECT * FROM public.%I($1,10)',processor) INTO r USING rival;
      ASSERT r.errors=0 AND r.processed=1 AND r.new_products=0,processor||': '||candidate;
      ASSERT (SELECT count(*)=1 AND bool_and(product_id=aurora AND price=512) FROM competitor_price_observations);
      DELETE FROM products WHERE id=duplicate;
    END LOOP;
  END LOOP;
  RAISE NOTICE 'PASS: Elstore variant identity, hold recovery, both orders within and across batches, ordinary EAN priority';
END $$;
ROLLBACK;
