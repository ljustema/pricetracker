-- Apply morning.fixture.sql and the migration first. Override the database
-- clock in a temporary copy only, so the same checks work before 05:00 UTC.
BEGIN;
DO $$
DECLARE fn regprocedure := 'public.price_matching_morning_status(uuid)'::regprocedure;
BEGIN
  ASSERT has_function_privilege('service_role', fn, 'EXECUTE');
  ASSERT NOT has_function_privilege('anon', fn, 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', fn, 'EXECUTE');
  ASSERT (SELECT NOT prosecdef AND provolatile = 's' FROM pg_proc WHERE oid = fn);
  EXECUTE replace(replace(pg_get_functiondef(fn), 'public.price_matching_morning_status(',
    'pg_temp.check_morning('), 'statement_timestamp()', 'current_setting(''fixture.instant'')::timestamptz');
END $$;
SET LOCAL TIME ZONE 'America/New_York';
SET LOCAL fixture.instant = '2026-12-22 07:15:00+01';
DO $$
DECLARE
  owner_id uuid := gen_random_uuid(); other_id uuid := gen_random_uuid();
  feed uuid := gen_random_uuid(); run_id uuid := gen_random_uuid();
  hourly uuid := gen_random_uuid(); source uuid; last_source uuid;
  start_at timestamptz := '2026-12-22 02:00:00+00';
  import_at timestamptz := '2026-12-22 05:00:29+00';
  checked timestamptz := '2026-12-22 06:12:20+00';
  outcome jsonb;
BEGIN
  ASSERT pg_temp.check_morning(owner_id)->>'reason' = 'daily_sources_missing';
  -- A historical success pattern: six daily competitors, final job at 07:07 CET.
  FOR n IN 1..6 LOOP
    source := gen_random_uuid();
    INSERT INTO competitors VALUES(source,owner_id,true);
    INSERT INTO scrapers VALUES(source,owner_id,source,NULL,'{"frequency":"daily"}',NULL,true);
    INSERT INTO scraper_runs(scraper_id,user_id,created_at,started_at,completed_at,product_count,status)
      VALUES(source,owner_id,start_at,start_at,'2026-12-22 06:07:00+00',100,'completed');
    INSERT INTO competitor_price_observations VALUES(owner_id,source,start_at + interval '30 minutes', 210);
  END LOOP;
  last_source := source;
  -- Supplier, deactivated competitor, and another tenant must not block.
  INSERT INTO competitors VALUES(gen_random_uuid(),owner_id,false),(gen_random_uuid(),other_id,true);
  INSERT INTO scrapers SELECT id,user_id,id,NULL,'{"frequency":"daily"}',NULL,true FROM competitors
    WHERE NOT is_active OR user_id = other_id;
  INSERT INTO scrapers VALUES(gen_random_uuid(),owner_id,NULL,gen_random_uuid(),'{"frequency":"daily"}',NULL,true);
  INSERT INTO competitors VALUES(hourly,owner_id,true);
  INSERT INTO scrapers VALUES(hourly,owner_id,hourly,NULL,'{"frequency":"hourly"}','{"catalog_plan":"ljusbutik_v1"}',true);
  INSERT INTO scraper_runs(scraper_id,user_id,created_at,started_at,completed_at,product_count,status)
    VALUES(hourly,owner_id,checked-interval '60 seconds',checked-interval '60 seconds',checked,4,'completed');
  INSERT INTO competitor_price_observations VALUES(owner_id,hourly,checked-interval '5 seconds',199);
  INSERT INTO ljusbutik_collection_state VALUES(hourly,checked,NULL,
    '{"report":{"status":"completed","checked":6,"knownPlanned":4,"prices":4}}');
  INSERT INTO integrations VALUES(feed,owner_id,true,'active','google-feed');
  INSERT INTO integration_runs VALUES(run_id,feed,owner_id,import_at,import_at,import_at+interval '5 minutes',100,'completed',NULL);
  INSERT INTO products SELECT owner_id,import_at FROM generate_series(1,94);
  INSERT INTO products VALUES(other_id,import_at),(owner_id,import_at-interval '1 second');
  ASSERT pg_temp.check_morning(owner_id)->>'reason' = 'import_incomplete';
  INSERT INTO products VALUES(owner_id,import_at);
  outcome := pg_temp.check_morning(owner_id);
  ASSERT outcome @> '{"ready":true,"day":"2026-12-22","daily_count":6,"daily_ready":6,"hourly_count":1,"hourly_ready":true,"import_ready":true}', outcome::text;
  ASSERT pg_temp.check_morning(other_id)->>'ready' = 'false';
  UPDATE scrapers SET is_active=false WHERE id=last_source;
  ASSERT pg_temp.check_morning(owner_id) @> '{"daily_count":5,"ready":true}';
  UPDATE scrapers SET is_active=true WHERE id=last_source;
  UPDATE scraper_runs SET product_count=0 WHERE scraper_id=last_source;
  ASSERT pg_temp.check_morning(owner_id) @> '{"daily_ready":5,"reason":"daily_incomplete"}';
  UPDATE scraper_runs SET product_count=100 WHERE scraper_id=last_source;
  UPDATE competitor_price_observations SET verified_at=start_at-interval '1 second' WHERE competitor_id=last_source;
  INSERT INTO competitor_price_observations VALUES(other_id,last_source,start_at,90);
  ASSERT pg_temp.check_morning(owner_id)->>'ready' = 'false';
  UPDATE competitor_price_observations SET verified_at=start_at WHERE competitor_id=last_source AND user_id=owner_id;
  UPDATE scraper_runs SET created_at=start_at-interval '1 second' WHERE scraper_id=last_source;
  ASSERT pg_temp.check_morning(owner_id)->>'ready' = 'false';
  UPDATE scraper_runs SET created_at=start_at WHERE scraper_id=last_source;
  INSERT INTO temp_competitors_scraped_data VALUES(owner_id,last_source,false);
  ASSERT pg_temp.check_morning(owner_id)->>'ready' = 'false';
  UPDATE temp_competitors_scraped_data SET processed=true;
  INSERT INTO scraper_runs(scraper_id,user_id,created_at,status) VALUES(last_source,owner_id,checked,'running');
  ASSERT pg_temp.check_morning(owner_id)->>'ready' = 'false';
  UPDATE scraper_runs SET status='failed' WHERE status='running';
  ASSERT pg_temp.check_morning(owner_id)->>'ready' = 'false';
  UPDATE scraper_runs SET is_test_run=true WHERE status='failed';
  ASSERT pg_temp.check_morning(owner_id)->>'ready' = 'true';

  INSERT INTO temp_integrations_scraped_data VALUES(owner_id,run_id);
  ASSERT pg_temp.check_morning(owner_id)->>'import_ready' = 'false';
  DELETE FROM temp_integrations_scraped_data;
  UPDATE integration_runs SET created_at=import_at-interval '1 minute';
  ASSERT pg_temp.check_morning(owner_id)->>'import_ready' = 'false';
  UPDATE integration_runs SET created_at=import_at;
  INSERT INTO integration_runs(integration_id,user_id,created_at,status)
    VALUES(feed,owner_id,checked,'processing');
  ASSERT pg_temp.check_morning(owner_id)->>'import_ready' = 'false';
  UPDATE integration_runs SET status='failed' WHERE status='processing';
  ASSERT pg_temp.check_morning(owner_id)->>'import_ready' = 'false';
  UPDATE integration_runs SET configuration='{"is_test_run":true}' WHERE status='failed';
  ASSERT pg_temp.check_morning(owner_id)->>'ready' = 'true';

  -- A discovery-only pass needs evidence of completed, persisted URL checks.
  UPDATE scraper_runs SET product_count=0 WHERE scraper_id=hourly;
  UPDATE ljusbutik_collection_state SET progress='{"report":{"status":"completed","checked":1,"knownPlanned":0,"prices":0}}';
  ASSERT pg_temp.check_morning(owner_id)->>'reason' = 'hourly_incomplete';
  INSERT INTO competitor_url_checks VALUES(owner_id,hourly,checked);
  ASSERT pg_temp.check_morning(owner_id)->>'ready' = 'true';
  UPDATE ljusbutik_collection_state SET blocked_until=checked+interval '1 hour';
  ASSERT pg_temp.check_morning(owner_id)->>'ready' = 'false';
  UPDATE ljusbutik_collection_state SET blocked_until=NULL,updated_at=checked-interval '1 hour';
  ASSERT pg_temp.check_morning(owner_id)->>'ready' = 'false';
  UPDATE ljusbutik_collection_state SET updated_at=checked;
  PERFORM set_config('fixture.instant','2026-12-22 07:42:20+00',true);
  ASSERT pg_temp.check_morning(owner_id)->>'ready' = 'true';
  PERFORM set_config('fixture.instant','2026-12-22 07:42:21+00',true);
  ASSERT pg_temp.check_morning(owner_id)->>'hourly_ready' = 'false';
  PERFORM set_config('fixture.instant','2026-12-22 23:01:00+00',true);
  ASSERT pg_temp.check_morning(owner_id) @> '{"day":"2026-12-23","ready":false,"daily_ready":0}';
  PERFORM set_config('fixture.instant','2026-06-22 22:01:00+00',true);
  ASSERT pg_temp.check_morning(owner_id)->>'day' = '2026-06-23';
END $$;
SET LOCAL ROLE service_role;
SELECT public.price_matching_morning_status(gen_random_uuid())->>'ready' AS should_be_false;
ROLLBACK;
