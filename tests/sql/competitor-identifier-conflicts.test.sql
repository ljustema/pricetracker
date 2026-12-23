-- Run after price-identity-export.test.sql in a disposable database.
\set ON_ERROR_STOP on
\ir ../../supabase/migrations/20261221093500_index_product_sku_lookup.sql
\ir ../../supabase/migrations/20261223144000_competitor_identifier_conflicts.sql
BEGIN;
SET LOCAL plpgsql.check_asserts = on;
DO $$
DECLARE
  u uuid := gen_random_uuid(); b uuid := gen_random_uuid(); other_brand uuid := gen_random_uuid();
  first_id uuid := gen_random_uuid(); second_id uuid := gen_random_uuid(); rival uuid := gen_random_uuid();
  first_ean text := '7330566402486'; second_ean text := '7391741016706';
  t timestamptz := statement_timestamp(); processor text; r record; test_sku text;
BEGIN
  INSERT INTO user_profiles VALUES (u);
  INSERT INTO competitors VALUES(rival,u,'Store',true);
  INSERT INTO brands(id,user_id,name) VALUES(b,u,'LightsOn'),(other_brand,u,'Other');
  INSERT INTO brand_aliases VALUES(u,b,'Lights On');
  INSERT INTO products(id,user_id,brand_id,name,sku,ean,our_retail_price) VALUES
    (first_id,u,b,'Correct','5072',first_ean,120),
    (second_id,u,b,'Other article','5073',second_ean,200);
  INSERT INTO products(user_id,brand_id,name,sku,ean,our_retail_price,is_active) VALUES
    (u,b,'No EAN','no-ean',NULL,50,true),
    (u,b,'Invalid EAN','invalid','1111111111111',50,true),
    (u,b,'Ambiguous one','d-up','1234567890123',50,true),
    (u,b,'Ambiguous two','dup',NULL,50,true),
    (u,b,'Disabled','disabled','1234567890124',50,false),
    (u,b,'No own price','unpriced','1234567890125',NULL,true),
    (u,other_brand,'Different brand','different','1234567890126',50,true),
    (gen_random_uuid(),b,'Different tenant','tenant','1234567890127',50,true);

  -- The shared matcher and store imports must still prefer a known exact EAN.
  ASSERT resolve_competitor_product(u,first_ean,'LightsOn','5073',b) = first_id;
  FOREACH processor IN ARRAY ARRAY['process_temp_competitors_batch','process_temp_competitors_batch_keep_temp',
    'process_temp_competitors_batch_with_conflict_detection'] LOOP
    DELETE FROM temp_competitors_scraped_data;
    DELETE FROM price_changes_competitors;
    DELETE FROM competitor_price_observations;
    DELETE FROM scraper_run_rejections;
    INSERT INTO temp_competitors_scraped_data(user_id,competitor_id,name,brand,sku,ean,competitor_price,competitor_url,scraped_at)
      VALUES(u,rival,'Correct','LightsOn','5072',first_ean,120,'/5072',t-interval '4 minutes'),
            (u,rival,'Wrong','LightsOn','5073',first_ean,200,'/5073',t-interval '3 minutes'),
            (u,rival,'Normalized','Lights On','50-73',first_ean,300,'/normalized',t-interval '2 minutes'),
            (u,rival,'Unknown',NULL,'unknown','3219876540123',400,'/unknown',t-interval '1 minute');
    EXECUTE format('SELECT * FROM public.%I($1,10)',processor) INTO r USING rival;
    ASSERT r.processed=1 AND r.errors=3 AND r.new_products=0, processor || ': ' || row_to_json(r);
    ASSERT (SELECT count(*)=2 FROM scraper_run_rejections WHERE reason='conflicting_competitor_ean_sku'
            AND user_id=u AND competitor_id=rival AND had_ean AND had_brand AND had_sku);
    ASSERT (SELECT count(*)=1 FROM scraper_run_rejections WHERE reason='missing_competitor_brand' AND NOT had_brand);
    ASSERT (SELECT count(*)=1 AND bool_and(product_id=first_id AND price=120 AND competitor_url='/5072'
            AND verified_at=t-interval '4 minutes') FROM competitor_price_observations);
    ASSERT (SELECT count(*)=1 AND bool_and(product_id=first_id AND new_competitor_price=120) FROM price_changes_competitors);

    -- Different store SKUs, package suffixes, ambiguous or non-own candidates
    -- are insufficient to overturn an exact EAN. A missing brand is also fine here.
    FOREACH test_sku IN ARRAY ARRAY['store-code','5073*','no-ean','invalid','dup','disabled',
                                    'unpriced','different','tenant',NULL] LOOP
      INSERT INTO temp_competitors_scraped_data(user_id,competitor_id,name,brand,sku,ean,competitor_price,scraped_at)
        VALUES(u,rival,'Correct',CASE WHEN test_sku IS NOT NULL THEN 'LightsOn' END,test_sku,first_ean,125,t);
      EXECUTE format('SELECT * FROM public.%I($1,10)',processor) INTO r USING rival;
      ASSERT r.processed=1 AND r.errors=0 AND r.new_products=0, processor || ': ' || coalesce(test_sku,'no brand');
    END LOOP;
    ASSERT (SELECT count(*)=1 AND bool_and(product_id=first_id AND price=125) FROM competitor_price_observations);
    ASSERT (SELECT count(*)=3 FROM scraper_run_rejections);
  END LOOP;
  RAISE NOTICE 'PASS: contradictory own identifiers and missing brands rejected, EAN priority preserved';
END $$;
ROLLBACK;
