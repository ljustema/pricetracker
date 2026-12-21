-- Run with psql -X -f tests/sql/google-feed-finalize.test.sql in a fresh,
-- disposable PostgreSQL cluster. Both real migrations are loaded below.
\set ON_ERROR_STOP on
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA cron;
CREATE TABLE cron.job(jobname text);
CREATE FUNCTION cron.schedule(text,text,text) RETURNS int LANGUAGE sql AS 'SELECT 1';
CREATE TABLE integrations(id uuid PRIMARY KEY, user_id uuid, platform text, is_active boolean);
CREATE TABLE integration_runs(id uuid PRIMARY KEY, integration_id uuid, user_id uuid, status text,
  started_at timestamptz, products_processed int, completed_at timestamptz);
CREATE TABLE brands(id uuid, name text);
CREATE TABLE products(id uuid DEFAULT gen_random_uuid() PRIMARY KEY, user_id uuid, ean text, sku text,
  brand_id uuid, last_integration_sync_at timestamptz DEFAULT now() - interval '1 day',
  our_retail_price numeric DEFAULT 10, our_wholesale_price numeric, our_url text, image_url text, updated_at timestamptz);
CREATE TABLE temp_integrations_scraped_data(integration_run_id uuid, integration_id uuid, user_id uuid,
  status text, ean text, sku text, brand text, created_at timestamptz DEFAULT now());
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO service_role;
\ir ../../supabase/migrations/20260610162000_cleanup_temp_integrations_scraped_data.sql
\ir ../../supabase/migrations/20261221090000_finalize_google_feed.sql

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
  owner_id uuid := gen_random_uuid();
  other_id uuid := gen_random_uuid();
  feed uuid := gen_random_uuid();
  job uuid := gen_random_uuid();
  unrelated uuid := gen_random_uuid();
  invalid text := 'Missing or incomplete active Google Feed job';
  incomplete text := 'Incomplete Google Feed staging';
  unsafe text := 'Incomplete Google Feed finalization';
  sig text := 'public.finalize_google_feed(uuid,integer)';
  result record;
BEGIN
  ASSERT NOT has_function_privilege('anon', sig, 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', sig, 'EXECUTE');
  ASSERT has_function_privilege('service_role', sig, 'EXECUTE');
  ASSERT (SELECT 'statement_timeout=45s' = ANY(proconfig) FROM pg_proc WHERE oid=sig::regprocedure);

  INSERT INTO integrations VALUES (feed, owner_id, 'google-feed', true);
  INSERT INTO integration_runs VALUES (job, feed, owner_id, 'processing', now(), 100, NULL);
  PERFORM pg_temp.must_fail(unrelated, 100, invalid);
  PERFORM pg_temp.must_fail(job, 0, invalid);
  PERFORM pg_temp.must_fail(job, 99, invalid);
  PERFORM pg_temp.must_fail(job, 100, incomplete);
  UPDATE integrations SET platform='prestashop';
  PERFORM pg_temp.must_fail(job, 100, invalid);
  UPDATE integrations SET platform='google-feed', is_active=false;
  PERFORM pg_temp.must_fail(job, 100, invalid);
  UPDATE integrations SET is_active=true;
  UPDATE integration_runs SET status='completed';
  PERFORM pg_temp.must_fail(job, 100, invalid);
  UPDATE integration_runs SET status='processing';

  INSERT INTO products(user_id,ean) SELECT owner_id, i::text FROM generate_series(1,100) i;
  INSERT INTO products(user_id,ean) VALUES (other_id,'removed'), (owner_id,'removed');
  INSERT INTO temp_integrations_scraped_data(integration_run_id,integration_id,user_id,status,ean)
    SELECT job, feed, owner_id, CASE WHEN i<=95 THEN 'processed' ELSE 'error' END, i::text
    FROM generate_series(1,100) i;
  INSERT INTO temp_integrations_scraped_data(integration_run_id,integration_id,user_id,status,ean)
    VALUES (unrelated,feed,owner_id,'processed','removed');

  UPDATE temp_integrations_scraped_data SET status='error' WHERE ean='1';
  PERFORM pg_temp.must_fail(job, 100, incomplete);
  UPDATE temp_integrations_scraped_data SET status='processed',user_id=other_id WHERE ean='1';
  PERFORM pg_temp.must_fail(job, 100, incomplete);
  UPDATE temp_integrations_scraped_data SET user_id=owner_id,integration_id=unrelated WHERE ean='1';
  PERFORM pg_temp.must_fail(job, 100, incomplete);
  UPDATE temp_integrations_scraped_data SET integration_id=feed,ean='unknown' WHERE ean='1';

  -- 95 processed but just 94 matched. The real cleanup has already updated
  -- prices, timestamps and deleted the staged rows when this guard fires.
  PERFORM pg_temp.must_fail(job, 100, unsafe);
  ASSERT (SELECT count(*)=100 FROM temp_integrations_scraped_data WHERE integration_run_id=job);
  ASSERT (SELECT bool_and(our_retail_price IS NOT DISTINCT FROM 10 AND last_integration_sync_at<now()) FROM products);
  UPDATE temp_integrations_scraped_data SET ean='1' WHERE ean='unknown';

  SELECT * INTO STRICT result FROM finalize_google_feed(job,100);
  ASSERT result.updated_timestamps=95 AND result.deleted_temp_records=100 AND result.cleaned_count=6;
  ASSERT (SELECT count(*)=95 FROM products WHERE user_id=owner_id AND last_integration_sync_at=now());
  ASSERT (SELECT our_retail_price IS NULL FROM products WHERE user_id=owner_id AND ean='removed');
  ASSERT (SELECT our_retail_price=10 FROM products WHERE user_id=other_id);
  ASSERT (SELECT count(*)=1 AND bool_and(integration_run_id=unrelated) FROM temp_integrations_scraped_data);
  PERFORM pg_temp.must_fail(job,100,incomplete);
  RAISE NOTICE 'PASS: Google Feed permissions, job identity, completeness, rollback, scoped cleanup and replay';
END $$;
ROLLBACK;
