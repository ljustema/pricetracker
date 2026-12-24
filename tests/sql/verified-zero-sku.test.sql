-- Run after competitor-identifier-conflicts.test.sql in a disposable database.
\set ON_ERROR_STOP on
ALTER TABLE integrations ADD COLUMN api_url text;
\ir ../../supabase/migrations/20261224074500_verified_zero_sku.sql
BEGIN;
SET LOCAL plpgsql.check_asserts = on;

CREATE FUNCTION pg_temp.feed_row(owner_id uuid, feed uuid, shop text DEFAULT '53776',
  barcode text DEFAULT '4002541179067', article text DEFAULT '017906', label text DEFAULT 'Leonardo',
  price numeric DEFAULT 318) RETURNS temp_integrations_scraped_data LANGUAGE sql AS $$
  INSERT INTO temp_integrations_scraped_data(integration_run_id,integration_id,user_id,name,brand,sku,ean,our_retail_price,raw_data)
  VALUES(gen_random_uuid(),feed,owner_id,'Glass',label,article,barcode,price,
    jsonb_build_object('g:id',shop,'g:gtin',barcode,'g:mpn',article)) RETURNING *
$$;

DO $$
DECLARE
  u uuid := gen_random_uuid(); b uuid := gen_random_uuid(); f uuid := gen_random_uuid();
  feed uuid := gen_random_uuid(); second_feed uuid := gen_random_uuid();
  own uuid := gen_random_uuid(); orphan uuid := gen_random_uuid(); rival uuid := gen_random_uuid();
  extra uuid := gen_random_uuid(); other_owner uuid := gen_random_uuid();
  r record; prior timestamptz := now()-interval '1 day'; t timestamptz := statement_timestamp();
  url text := 'https://www.ljustema.se/gmerchantcenter'||repeat('a',32)||'.sv.se.SEK.shop1.xml';
BEGIN
  INSERT INTO user_profiles VALUES (u);
  INSERT INTO integrations(id,user_id,configuration,platform,is_active,api_url)
    VALUES(feed,u,'{}','google-feed',true,url),(second_feed,u,'{}','google-feed',true,url);
  INSERT INTO brands(id,user_id,name) VALUES(b,u,'Leonardo');
  INSERT INTO competitors VALUES(rival,u,'Store',true);
  INSERT INTO products(id,user_id,brand_id,name,sku,ean,our_retail_price,last_integration_sync_at)
    VALUES (own,u,b,'Glass','17906','4002541179067',NULL,prior),
           (orphan,u,b,'Original competitor row','017906',NULL,NULL,NULL),
           (gen_random_uuid(),other_owner,b,'Other tenant','017906','4002541179067',100,prior),
           (gen_random_uuid(),u,b,'Other packaging','017906*','4002541179069',52,prior);
  INSERT INTO product_custom_fields VALUES (f,u,'g:id');
  INSERT INTO product_custom_field_values VALUES (own,f,'53776','integration',feed);
  PERFORM record_competitor_price_observation(u,orphan,rival,250,prior);

  -- Invalid or incomplete evidence must not use the ordinary SKU fallback.
  ASSERT (pg_temp.feed_row(u,feed,NULL)).status='error';
  ASSERT (pg_temp.feed_row(u,feed,'53777')).status='error';
  ASSERT (pg_temp.feed_row(u,second_feed)).status='error';
  ASSERT (pg_temp.feed_row(u,feed,barcode=>NULL)).status='error';
  ASSERT (pg_temp.feed_row(u,feed,barcode=>'4002541179068')).status='error';
  ASSERT (pg_temp.feed_row(u,feed,label=>'Other')).status='error';
  UPDATE integrations SET api_url=replace(url,'ljustema.se','example.org') WHERE id=feed;
  ASSERT (pg_temp.feed_row(u,feed)).status='error';
  UPDATE integrations SET api_url=url WHERE id=feed;
  UPDATE products SET our_retail_price=100 WHERE id=orphan;
  ASSERT (pg_temp.feed_row(u,feed)).status='error';
  UPDATE products SET our_retail_price=NULL,ean='4002541179068' WHERE id=orphan;
  ASSERT (pg_temp.feed_row(u,feed)).status='error';
  UPDATE products SET ean=NULL,last_integration_sync_at=prior WHERE id=orphan;
  ASSERT (pg_temp.feed_row(u,feed)).status='error';
  UPDATE products SET last_integration_sync_at=NULL,our_url='https://example.org/shop' WHERE id=orphan;
  ASSERT (pg_temp.feed_row(u,feed)).status='error';
  UPDATE products SET our_url=NULL WHERE id=orphan;
  INSERT INTO product_custom_field_values VALUES (orphan,f,'99','integration',second_feed);
  ASSERT (pg_temp.feed_row(u,feed)).status='error';
  DELETE FROM product_custom_field_values WHERE product_id=orphan;
  INSERT INTO products(id,user_id,brand_id,name,sku) VALUES (extra,u,b,'Ambiguous','017-906');
  ASSERT (pg_temp.feed_row(u,feed)).status='error';
  UPDATE products SET sku='Elsewhere',ean='4002541179067' WHERE id=extra;
  ASSERT (pg_temp.feed_row(u,feed)).status='error';
  UPDATE products SET ean=NULL WHERE id=extra;
  INSERT INTO product_custom_field_values VALUES (extra,f,'53776','integration',feed);
  ASSERT (pg_temp.feed_row(u,feed)).status='error';
  DELETE FROM product_custom_field_values WHERE product_id=extra;
  ASSERT (SELECT sku='17906' AND our_retail_price IS NULL FROM products WHERE id=own);
  ASSERT NOT EXISTS (SELECT FROM price_changes_competitors);

  SELECT * INTO r FROM pg_temp.feed_row(u,feed);
  ASSERT r.status='processed' AND r.matched_product_id=own, row_to_json(r);
  ASSERT (SELECT sku='017906' AND our_retail_price=318 FROM products WHERE id=own);
  ASSERT resolve_competitor_product(u,NULL,'Leonardo','017906',b)=own;
  ASSERT (pg_temp.feed_row(u,feed,barcode=>NULL)).status='error';
  ASSERT (pg_temp.feed_row(u,feed,'53777')).status='error';
  ASSERT (pg_temp.feed_row(u,feed)).matched_product_id=own;
  ASSERT (SELECT count(*)=1 FROM price_changes_competitors WHERE product_id=own);
  ASSERT (SELECT count(*)=1 FROM products WHERE user_id=u AND sku='017906' AND our_retail_price IS NOT NULL);
  ASSERT (SELECT sku='017906' AND ean IS NULL AND our_retail_price IS NULL AND name='Original competitor row'
          FROM products WHERE id=orphan);
  ASSERT (SELECT our_retail_price=100 FROM products WHERE user_id=other_owner);

  -- Later competitor data attaches to the single active own item. Earlier
  -- observations stay on the original ID and cannot enter the price export.
  INSERT INTO temp_competitors_scraped_data(user_id,competitor_id,name,brand,sku,competitor_price,currency_code,scraped_at)
    VALUES(u,rival,'Glass','Leonardo','017906',260,'SEK',t);
  SELECT * INTO r FROM process_temp_competitors_batch(rival,10);
  ASSERT r.errors=0 AND r.processed=1 AND r.new_products=0;
  ASSERT (SELECT price=250 AND verified_at=prior FROM competitor_price_observations WHERE product_id=orphan);
  ASSERT (SELECT price=260 FROM competitor_price_observations WHERE product_id=own);
  SELECT * INTO STRICT r FROM get_fresh_price_matching_export(u);
  ASSERT r.product_id=own AND r.product_sku='017906' AND r.lowest_competitor_price=260;

  -- A correctly padded own item may have a stale, unpriced variant with a
  -- different EAN but the same historical shop ID. Keep the exact match.
  UPDATE products SET sku='17906',ean='4002541179068',last_integration_sync_at=prior WHERE id=orphan;
  INSERT INTO product_custom_field_values VALUES (orphan,f,'53776','integration',feed);
  ASSERT (pg_temp.feed_row(u,feed,price=>325)).matched_product_id=own;
  ASSERT (SELECT our_retail_price=325 FROM products WHERE id=own);
  ASSERT (SELECT our_retail_price IS NULL AND sku='17906' FROM products WHERE id=orphan);
  RAISE NOTICE 'PASS: verified padded SKU, repeat import, owner isolation, conflicting variants, subsequent competitor match and export';
END $$;
ROLLBACK;
