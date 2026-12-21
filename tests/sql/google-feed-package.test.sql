-- Run after the catalog fixtures, migrations and own-import-matching.test.sql
-- in a disposable database. Use the actual integration trigger.
\set ON_ERROR_STOP on
BEGIN;
ALTER TABLE integrations ADD COLUMN IF NOT EXISTS user_id uuid;
ALTER TABLE integrations ADD COLUMN IF NOT EXISTS platform text;
CREATE TABLE IF NOT EXISTS product_custom_fields(id uuid PRIMARY KEY,user_id uuid,field_name text);
CREATE TABLE IF NOT EXISTS product_custom_field_values(product_id uuid,custom_field_id uuid,value text,source_type text,source_id uuid);
\ir ../../supabase/migrations/20261221095000_guard_feed_package_skus.sql
DO $test$
DECLARE
  owner_id uuid := '10000000-0000-0000-0000-000000000001';
  feed uuid := gen_random_uuid();
  brand uuid := gen_random_uuid();
  field uuid := gen_random_uuid();
  pack uuid := gen_random_uuid();
  unit uuid := gen_random_uuid();
  second uuid := gen_random_uuid();
  r record;
  attempt integer;
BEGIN
  INSERT INTO integrations(id,user_id,platform,configuration) VALUES(feed,owner_id,'google-feed','{}');
  INSERT INTO brands(id,user_id,name) VALUES(brand,owner_id,'Sample');
  INSERT INTO products(id,user_id,name,sku,ean,brand_id,our_retail_price) VALUES
    (pack,owner_id,'100 units','1440907','4050821808435',brand,1289),
    (unit,owner_id,'Single','1440907*',NULL,brand,NULL);
  INSERT INTO product_custom_fields VALUES(field,owner_id,'g:id');
  INSERT INTO product_custom_field_values VALUES(pack,field,'42487','integration',feed),
    (unit,field,'37385','integration',feed);
  FOR attempt IN 1..5 LOOP
    IF attempt=3 THEN
      UPDATE product_custom_field_values SET source_id=gen_random_uuid() WHERE product_id=unit;
    ELSIF attempt=4 THEN
      UPDATE product_custom_field_values SET source_id=feed WHERE product_id=unit;
      INSERT INTO products(id,user_id,name,sku,brand_id) VALUES(second,owner_id,'Ambiguous','1440907*',brand);
      INSERT INTO product_custom_field_values VALUES(second,field,'37385','integration',feed);
    ELSIF attempt=5 THEN
      DELETE FROM product_custom_field_values WHERE product_id=second;
      DELETE FROM products WHERE id=second;
    END IF;
    INSERT INTO temp_integrations_scraped_data(user_id,integration_id,integration_run_id,name,sku,brand,
      our_retail_price,currency_code,status,raw_data)
    VALUES(owner_id,feed,gen_random_uuid(),'Single','1440907*','Sample',15,'SEK','pending',
      CASE attempt WHEN 1 THEN '{}'::jsonb WHEN 2 THEN '{"g:id":"42487"}'::jsonb ELSE '{"g:id":"37385"}'::jsonb END)
    RETURNING * INTO r;
    IF attempt < 5 THEN
      PERFORM assert_true(r.status='error' AND r.error_message='ambiguous_feed_package_sku','reject missing or ambiguous identity');
      PERFORM assert_true((SELECT our_retail_price IS NULL FROM products WHERE id=unit),'no uncertain updates');
    ELSE
      PERFORM assert_true(r.status='processed','corroborated starred SKU');
      PERFORM assert_true((SELECT our_retail_price=15 FROM products WHERE id=unit),'correct unit price');
    END IF;
    PERFORM assert_true((SELECT our_retail_price=1289 AND sku='1440907' FROM products WHERE id=pack),'pack unchanged');
  END LOOP;
  PERFORM assert_true(NOT EXISTS(SELECT FROM price_changes_competitors WHERE product_id=pack),'no false price history');
  RAISE NOTICE 'PASS: packaging, stable source ID, duplicate, price and history guards';
END
$test$;
ROLLBACK;
