-- Run via psql -X -f tests/sql/google-feed-matched-product.test.sql in a fresh
-- disposable database. Use the existing fixtures and the real import trigger.
\set ON_ERROR_STOP on
\ir competitor-price-freshness.fixture.sql
\ir ../../supabase/migrations/20261112150000_require_fresh_competitor_prices.sql
\ir competitor-catalog.fixture.sql
\ir ../../supabase/migrations/20261112170000_lampan_catalog_and_safe_matching.sql
CREATE ROLE anon;
CREATE SCHEMA cron;
CREATE TABLE cron.job(jobname text);
CREATE FUNCTION cron.schedule(text,text,text) RETURNS int LANGUAGE sql AS 'SELECT 1';
ALTER TABLE integrations ADD COLUMN user_id uuid, ADD COLUMN platform text, ADD COLUMN is_active boolean;
CREATE TABLE integration_runs(id uuid PRIMARY KEY, integration_id uuid, user_id uuid, status text,
  started_at timestamptz, products_processed int, completed_at timestamptz);
CREATE TRIGGER integration_fixture_process BEFORE INSERT ON public.temp_integrations_scraped_data
FOR EACH ROW EXECUTE FUNCTION public.process_temp_integrations_scraped_data();
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO service_role;
\ir ../../supabase/migrations/20260610162000_cleanup_temp_integrations_scraped_data.sql
\ir ../../supabase/migrations/20261221090000_finalize_google_feed.sql
\ir ../../supabase/migrations/20261221094000_google_feed_matched_product.sql

BEGIN;
SET LOCAL plpgsql.check_asserts = on;
CREATE FUNCTION pg_temp.must_fail(job uuid, expected int, reason text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    PERFORM finalize_google_feed(job, expected);
  EXCEPTION WHEN raise_exception THEN
    ASSERT SQLERRM LIKE reason || '%', SQLERRM;
    RETURN;
  END;
  RAISE EXCEPTION 'Expected rejection: %', reason;
END $$;
SET LOCAL ROLE service_role;
DO $$
DECLARE
  u uuid := gen_random_uuid(); other_u uuid := gen_random_uuid();
  feed uuid := gen_random_uuid(); job uuid := gen_random_uuid(); other_job uuid := gen_random_uuid();
  ry uuid := gen_random_uuid(); star uuid := gen_random_uuid();
  glass uuid := gen_random_uuid(); lamp uuid := gen_random_uuid(); removed uuid := gen_random_uuid();
  manual uuid := gen_random_uuid(); other_product uuid := gen_random_uuid();
  sig text := 'public.finalize_google_feed(uuid,integer)';
  previous timestamptz := now() - interval '1 day';
  result record;
BEGIN
  ASSERT NOT has_function_privilege('anon',sig,'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated',sig,'EXECUTE');
  ASSERT has_function_privilege('service_role',sig,'EXECUTE');
  ASSERT (SELECT 'statement_timeout=45s'=ANY(proconfig) AND NOT prosecdef FROM pg_proc WHERE oid=sig::regprocedure);
  INSERT INTO integrations(id,user_id,configuration,platform,is_active) VALUES(feed,u,'{}','google-feed',true);
  INSERT INTO integration_runs VALUES(job,feed,u,'processing',now(),20,NULL);
  INSERT INTO brands(id,user_id,name) VALUES(ry,u,'By Rydéns'),(star,u,'Startrading');
  INSERT INTO brand_aliases(user_id,brand_id,alias_name) VALUES (u,ry,'By Rydens'),(u,star,'Star Trading');
  INSERT INTO products(id,user_id,brand_id,name,sku,ean,our_retail_price,last_integration_sync_at)
    VALUES (glass,u,ry,'Glass','4001671-0500','7391741016706',300,previous),
           (lamp,u,star,'Lamp','067-99-58*',NULL,50,NULL),
           (removed,u,star,'Gone','old',NULL,80,previous),
           (manual,u,star,'Manual','untouched',NULL,70,NULL),
           (other_product,other_u,star,'Other tenant','other',NULL,60,previous);

  INSERT INTO temp_integrations_scraped_data(integration_run_id,integration_id,user_id,name,brand,sku,our_retail_price,matched_product_id)
    VALUES (job,feed,u,'Glass','By Rydens','4001671-0500',479,manual),
           (job,feed,u,'Lamp','Star Trading','067-99-58*',63,NULL),
           (job,feed,u,'Invalid',NULL,NULL,25,manual);
  INSERT INTO temp_integrations_scraped_data(integration_run_id,integration_id,user_id,name,brand,sku,ean,our_retail_price)
    SELECT job,feed,u,'New','Star Trading','NEW-'||n,(7111111111100+n)::text,11 FROM generate_series(1,17) n;
  ASSERT (SELECT matched_product_id=glass AND status='processed' FROM temp_integrations_scraped_data WHERE name='Glass');
  ASSERT (SELECT matched_product_id=lamp FROM temp_integrations_scraped_data WHERE name='Lamp');
  ASSERT (SELECT matched_product_id IS NULL AND status='error' FROM temp_integrations_scraped_data WHERE name='Invalid');
  ASSERT (SELECT count(*)=17 FROM temp_integrations_scraped_data t JOIN products p ON p.id=t.matched_product_id WHERE t.name='New' AND p.sku=t.sku);
  PERFORM pg_temp.must_fail(job,19,'Missing or incomplete active Google');
  UPDATE temp_integrations_scraped_data SET matched_product_id=NULL WHERE name='Glass';
  PERFORM pg_temp.must_fail(job,20,'Incomplete Google Feed staging');
  UPDATE temp_integrations_scraped_data SET matched_product_id=other_product WHERE name='Glass';
  PERFORM pg_temp.must_fail(job,20,'Incomplete Google Feed finalization');
  UPDATE temp_integrations_scraped_data SET matched_product_id=glass WHERE name='Glass';

  -- An unexpected row must roll back stamping, clearing and deletion together.
  INSERT INTO temp_integrations_scraped_data(integration_run_id,integration_id,user_id,name,status)
    VALUES(job,feed,other_u,'Unexpected','error'),(other_job,feed,u,'Unrelated','error');
  PERFORM pg_temp.must_fail(job,20,'Incomplete Google Feed finalization');
  ASSERT (SELECT last_integration_sync_at=previous FROM products WHERE id=glass);
  ASSERT (SELECT our_retail_price=80 FROM products WHERE id=removed);
  ASSERT (SELECT count(*)=21 FROM temp_integrations_scraped_data WHERE integration_run_id=job);
  DELETE FROM temp_integrations_scraped_data WHERE name='Unexpected';

  SELECT * INTO STRICT result FROM finalize_google_feed(job,20);
  ASSERT result.updated_timestamps=19 AND result.deleted_temp_records=20 AND result.cleaned_product_ids=ARRAY[removed];
  ASSERT (SELECT last_integration_sync_at=now() AND our_retail_price=479 FROM products WHERE id=glass);
  ASSERT (SELECT last_integration_sync_at=now() AND our_retail_price=63 FROM products WHERE id=lamp);
  ASSERT (SELECT last_integration_sync_at IS NULL AND our_retail_price=70 FROM products WHERE id=manual);
  ASSERT (SELECT last_integration_sync_at=previous AND our_retail_price=60 FROM products WHERE id=other_product);
  ASSERT (SELECT our_retail_price IS NULL FROM products WHERE id=removed);
  ASSERT (SELECT count(*)=1 AND bool_and(integration_run_id=other_job) FROM temp_integrations_scraped_data);
  PERFORM pg_temp.must_fail(job,20,'Incomplete Google Feed staging');
  RAISE NOTICE 'PASS: aliases, existing/new products, exact IDs, rejected rows, rollback, replay, permissions and tenant/manual isolation';
END $$;
ROLLBACK;
