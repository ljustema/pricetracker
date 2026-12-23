-- Run after google-feed-matched-product.test.sql in a disposable database.
\set ON_ERROR_STOP on
ALTER TABLE competitors ADD COLUMN is_active boolean DEFAULT true;
CREATE TABLE product_custom_fields(id uuid PRIMARY KEY,user_id uuid,field_name text);
CREATE TABLE product_custom_field_values(product_id uuid,custom_field_id uuid,value text,source_type text,source_id uuid);
\ir ../../supabase/migrations/20261221095000_guard_feed_package_skus.sql
\ir ../../supabase/migrations/20261223120000_price_identity_and_export.sql

BEGIN;
SET LOCAL plpgsql.check_asserts = on;
DO $$
DECLARE
  u uuid := gen_random_uuid(); b uuid := gen_random_uuid(); f uuid := gen_random_uuid();
  feed uuid := gen_random_uuid(); pack uuid := gen_random_uuid(); unit uuid := gen_random_uuid();
  c uuid := gen_random_uuid(); rival uuid := gen_random_uuid(); old_id uuid := gen_random_uuid();
  r record; processor text; t timestamptz := statement_timestamp();
BEGIN
  INSERT INTO user_profiles VALUES (u);
  INSERT INTO integrations(id,user_id,configuration,platform,is_active) VALUES(feed,u,'{}','google-feed',true);
  INSERT INTO brands(id,user_id,name) VALUES(b,u,'Test');
  INSERT INTO competitors VALUES(c,u,'Off',false),(rival,u,'On',true);
  INSERT INTO products(id,user_id,brand_id,name,sku,ean,our_retail_price,currency_code)
    VALUES (pack,u,b,'Box','ABC-1','7351234567890',200,'SEK'),
           (unit,u,b,'Unit','ABC-1*',NULL,5,'SEK'),
           (old_id,u,b,'Old','001','51131272545',100,'SEK');
  ASSERT resolve_competitor_product(u,NULL,'Test','abc1',b)=pack;
  ASSERT resolve_competitor_product(u,NULL,'Test','abc1*',b)=unit;
  ASSERT resolve_competitor_product(u,'7351234567890','Test','abc1*',b)=pack;
  INSERT INTO product_custom_fields VALUES (f,u,'g:id');
  INSERT INTO product_custom_field_values VALUES (old_id,f,'11','integration',feed);
  INSERT INTO temp_integrations_scraped_data(integration_run_id,integration_id,user_id,name,brand,sku,ean,our_retail_price,raw_data)
    VALUES(gen_random_uuid(),feed,u,'GTIN','Test','001','0051131272545',99,'{"g:id":"12"}') RETURNING * INTO r;
  ASSERT r.status='error' AND r.matched_product_id IS NULL;
  INSERT INTO temp_integrations_scraped_data(integration_run_id,integration_id,user_id,name,brand,sku,ean,our_retail_price,raw_data)
    VALUES(gen_random_uuid(),feed,u,'GTIN','Test','001','0051131272545',99,'{"g:id":"11"}') RETURNING * INTO r;
  ASSERT r.status='processed' AND r.matched_product_id=old_id;
  ASSERT (SELECT ean='0051131272545' AND our_retail_price=99 FROM products WHERE id=old_id);
  UPDATE products SET ean=NULL, sku='123' WHERE id=old_id;
  INSERT INTO temp_integrations_scraped_data(integration_run_id,integration_id,user_id,name,brand,sku,our_retail_price,raw_data)
    VALUES(gen_random_uuid(),feed,u,'Padded SKU','Test','00123',78,'{"g:id":"11"}') RETURNING * INTO r;
  ASSERT r.status='processed' AND r.matched_product_id=old_id;
  ASSERT (SELECT sku='00123' FROM products WHERE id=old_id);
  INSERT INTO products(user_id,brand_id,name,sku) VALUES (u,b,'Other','0123');
  UPDATE products SET sku='123' WHERE id=old_id;
  INSERT INTO temp_integrations_scraped_data(integration_run_id,integration_id,user_id,name,brand,sku,our_retail_price,raw_data)
    VALUES(gen_random_uuid(),feed,u,'Ambiguous','Test','0123',26,'{"g:id":"11"}') RETURNING * INTO r;
  ASSERT r.status='error' AND r.error_message='ambiguous_feed_padded_identifier';

  PERFORM record_competitor_price_observation(u,pack,c,10,t);
  PERFORM record_competitor_price_observation(u,pack,rival,150,t-interval '72 hours');
  SELECT * INTO STRICT r FROM get_fresh_price_matching_export(u);
  ASSERT r.lowest_competitor_price=150 AND r.competitor_count=1;
  ASSERT NOT EXISTS(SELECT FROM get_fresh_price_matching_export(u,c,NULL,10,0,'coverage'));
  UPDATE products SET our_retail_price=0 WHERE id=pack;
  ASSERT NOT EXISTS(SELECT FROM get_fresh_price_matching_export(u,NULL,NULL,10,0,'coverage'));
  UPDATE products SET our_retail_price=100,currency_code='EUR' WHERE id=pack;
  ASSERT NOT EXISTS(SELECT FROM get_fresh_price_matching_export(u,NULL,NULL,10,0,'coverage'));
  UPDATE products SET currency_code='SEK' WHERE id=pack;

  FOREACH processor IN ARRAY ARRAY['process_temp_competitors_batch','process_temp_competitors_batch_keep_temp','process_temp_competitors_batch_with_conflict_detection'] LOOP
    DELETE FROM temp_competitors_scraped_data;
    DELETE FROM price_changes_competitors WHERE competitor_id=rival;
    INSERT INTO price_changes_competitors(user_id,product_id,competitor_id,new_competitor_price,changed_at)
      VALUES(u,pack,rival,150,t-interval '1 hour');
    INSERT INTO temp_competitors_scraped_data(user_id,competitor_id,name,brand,sku,competitor_price,currency_code,scraped_at)
      VALUES(u,rival,'Box','Test','abc1',9,'EUR',t), (u,rival,'Box','Test','abc1',0,'SEK',t),
            (u,rival,'Box','Test','abc1',149.99,'SEK',t);
    EXECUTE format('SELECT * FROM public.%I($1,10)',processor) INTO r USING rival;
    ASSERT r.errors=2 AND r.processed=1, processor || ': ' || row_to_json(r);
    ASSERT (SELECT price=149.99 FROM competitor_price_observations WHERE competitor_id=rival);
    ASSERT (SELECT count(*)=2 FROM price_changes_competitors WHERE competitor_id=rival);
  END LOOP;
  RAISE NOTICE 'PASS: padded IDs, SKU package boundaries, active competitors, currency and one-cent history';
END $$;
ROLLBACK;

CREATE FUNCTION get_products_filtered() RETURNS SETOF uuid LANGUAGE plpgsql AS $$
DECLARE _limit integer := 2; _offset integer := 0;
BEGIN
  RETURN QUERY SELECT lpdm.id FROM (VALUES
    ('10000000-0000-0000-0000-000000000003'::uuid,4),
    ('10000000-0000-0000-0000-000000000002'::uuid,4),
    ('10000000-0000-0000-0000-000000000001'::uuid,4)
  ) AS lpdm(id,competitor_count)
  ORDER BY CASE WHEN true THEN NULLIF(lpdm.competitor_count, 0) END DESC NULLS LAST
  LIMIT _limit OFFSET _offset;
END $$;
\ir ../../supabase/migrations/20261223120500_stable_product_pages.sql
DO $$ BEGIN
  ASSERT (SELECT array_agg(id) FROM get_products_filtered() id) =
    ARRAY['10000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000002']::uuid[];
  RAISE NOTICE 'PASS: stable pages with tied sort values';
END $$;
