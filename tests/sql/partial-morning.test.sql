-- Only in the disposable cluster. Pin the selection clock transactionally,
-- then exercise the public status and export functions together.
BEGIN;
DO $$
DECLARE fn regprocedure;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.price_matching_morning_offers(uuid,jsonb)'::regprocedure,
    'public.price_matching_morning_selection(uuid)'::regprocedure,
    'public.price_matching_morning_status_v2(uuid)'::regprocedure,
    'public.get_morning_price_matching_export(uuid,uuid,text,integer,integer,text,text)'::regprocedure]
  LOOP
    ASSERT has_function_privilege('service_role', fn, 'EXECUTE');
    ASSERT NOT has_function_privilege('anon', fn, 'EXECUTE');
    ASSERT NOT has_function_privilege('authenticated', fn, 'EXECUTE');
    ASSERT (SELECT NOT prosecdef AND provolatile = 's' FROM pg_proc WHERE oid = fn);
  END LOOP;
  EXECUTE replace(pg_get_functiondef('public.price_matching_morning_selection(uuid)'::regprocedure),
    'statement_timestamp()', 'current_setting(''fixture.instant'')::timestamptz');
END $$;

SET LOCAL TIME ZONE 'Asia/Tokyo';
DO $$
DECLARE
  owner_id uuid := gen_random_uuid(); other_id uuid := gen_random_uuid();
  feed uuid := gen_random_uuid(); run_id uuid := gen_random_uuid(); brand uuid := gen_random_uuid();
  first_shop uuid := gen_random_uuid(); second_shop uuid := gen_random_uuid();
  failed_shop uuid := gen_random_uuid(); hourly uuid := gen_random_uuid(); missing uuid := gen_random_uuid();
  item uuid := gen_random_uuid(); second_item uuid := gen_random_uuid(); stale_item uuid := gen_random_uuid();
  unimported uuid := gen_random_uuid(); foreign_currency uuid := gen_random_uuid();
  start_at timestamptz; import_at timestamptz; deadline timestamptz; discovery timestamptz;
  state jsonb; token text; offer record;
BEGIN
  PERFORM set_config('fixture.owner', owner_id::text, true);
  FOREACH start_at IN ARRAY ARRAY['2026-06-22 00:00+00'::timestamptz,'2026-12-22 00:00+00'::timestamptz] LOOP
    TRUNCATE public.brands, public.competitors, public.scrapers, public.scraper_runs, public.products,
      public.competitor_price_observations, public.integration_runs, public.integrations,
      public.competitor_url_checks, public.ljusbutik_collection_state, public.bright123_collection_state;
    import_at := start_at + interval '3 hours';
    deadline := start_at + CASE WHEN extract(month FROM start_at) = 6 THEN interval '5 hours' ELSE interval '6 hours' END;
    PERFORM set_config('fixture.instant', (deadline - interval '1 second')::text, true);
    INSERT INTO competitors VALUES(first_shop,owner_id,true,'First'),(second_shop,owner_id,true,'Second'),
      (failed_shop,owner_id,true,'Failed'),(gen_random_uuid(),owner_id,false,'Inactive'),
      (gen_random_uuid(),other_id,true,'Other');
    INSERT INTO scrapers SELECT id,user_id,id,NULL,'{"frequency":"daily"}',NULL,true FROM competitors;
    INSERT INTO scrapers VALUES(gen_random_uuid(),owner_id,NULL,gen_random_uuid(),'{"frequency":"daily"}',NULL,true);
    INSERT INTO scraper_runs(scraper_id,user_id,created_at,started_at,completed_at,product_count,status) VALUES
      (first_shop,owner_id,start_at,start_at,start_at + interval '10 min',3,'completed'),
      (first_shop,owner_id,start_at + interval '20 min',start_at + interval '20 min',start_at + interval '60 min',4,'completed'),
      (second_shop,owner_id,start_at,start_at,start_at + interval '60 min',2,'completed'),
      (failed_shop,owner_id,start_at,start_at,start_at + interval '90 min',1,'failed');
    INSERT INTO scraper_runs(scraper_id,user_id,created_at,status,is_test_run) VALUES
      (first_shop,owner_id,import_at,'running',true),(second_shop,other_id,import_at,'running',false);
    INSERT INTO brands VALUES(brand,owner_id,'Light');
    INSERT INTO products(user_id,last_integration_sync_at,id,brand_id,name,sku,ean,our_retail_price,currency_code) VALUES
      (owner_id,import_at,item,brand,'One','123','00123',200,'SEK'),
      (owner_id,import_at,second_item,brand,'Two','234','00234',170,NULL),
      (owner_id,import_at,stale_item,brand,'Old','345','00345',150,'SEK'),
      (owner_id,import_at,foreign_currency,brand,'Foreign','567','00567',100,'EUR'),
      (owner_id,import_at - interval '1 day',unimported,brand,'Removed','456','00456',160,'SEK');
    INSERT INTO products(user_id,last_integration_sync_at) SELECT owner_id,import_at FROM generate_series(1,14);
    INSERT INTO products(user_id,last_integration_sync_at) VALUES(other_id,import_at);
    INSERT INTO competitor_price_observations VALUES
      (owner_id,first_shop,start_at + interval '30 min',120,item),
      (owner_id,first_shop,start_at + interval '35 min',30,unimported),
      (owner_id,first_shop,start_at + interval '45 min',30,foreign_currency),
      (owner_id,first_shop,start_at + interval '5 min',10,second_item),
      (owner_id,first_shop,start_at - interval '8 hours',10,stale_item),
      (owner_id,second_shop,start_at,130,item),
      (owner_id,second_shop,start_at + interval '60 min',190,second_item),
      (owner_id,second_shop,start_at + interval '61 min',20,stale_item),
      (owner_id,failed_shop,start_at + interval '25 min',5,item),
      (other_id,second_shop,start_at + interval '25 min',1,item);
    INSERT INTO integrations VALUES(feed,owner_id,true,'active','google-feed');
    INSERT INTO integration_runs VALUES(run_id,feed,owner_id,import_at,import_at,import_at+interval '5 min',20,'completed',NULL);
    ASSERT public.price_matching_morning_status_v2(owner_id)->>'reason' = 'import_incomplete';
    INSERT INTO products(user_id,last_integration_sync_at) VALUES(owner_id,import_at); -- 19/20
    state := public.price_matching_morning_status_v2(owner_id);
    ASSERT state @> '{"ready":true,"daily_count":3,"daily_ready":2,"excluded_count":1,"excluded_names":["Failed"],"import_ready":true}',state::text;
    ASSERT NOT state ? 'scope';
    token := state->>'selection_id';
    SELECT * INTO STRICT offer FROM public.get_morning_price_matching_export(owner_id,NULL,NULL,10,0,'priority',token);
    ASSERT offer.product_id = item AND offer.lowest_competitor_price = 120 AND offer.competitor_count = 2;
    ASSERT offer.product_ean = '00123' AND offer.price_difference = 80 AND offer.price_difference_percentage = 40;
    ASSERT (SELECT count(*) FROM public.get_morning_price_matching_export(owner_id,NULL,NULL,10,0,'coverage',token)) = 2;
    SELECT * INTO STRICT offer FROM public.get_morning_price_matching_export(owner_id,NULL,'igh',1,1,'coverage',token);
    ASSERT offer.product_id = second_item AND offer.lowest_competitor_price = 190 AND offer.competitor_count = 1;
    ASSERT NOT EXISTS(SELECT FROM public.get_morning_price_matching_export(owner_id,failed_shop,NULL,10,0,'coverage',token));
    ASSERT (SELECT lowest_competitor_price FROM public.get_morning_price_matching_export(owner_id,second_shop,NULL,10,0,'priority',token)) = 130;

    -- Even an in-place change with the same successful run IDs invalidates pagination.
    UPDATE products SET our_retail_price = 300 WHERE id = second_item;
    BEGIN
      PERFORM * FROM public.get_morning_price_matching_export(owner_id,NULL,NULL,1,1,'coverage',token);
      RAISE EXCEPTION 'Stale second page was accepted';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
    UPDATE products SET our_retail_price = 170 WHERE id = second_item;
    UPDATE scraper_runs SET product_count = 0 WHERE scraper_id = first_shop AND created_at > start_at;
    state := public.price_matching_morning_status_v2(owner_id);
    ASSERT state @> '{"ready":true,"daily_ready":1,"excluded_count":2}';
    ASSERT (SELECT lowest_competitor_price FROM public.get_morning_price_matching_export(
      owner_id,NULL,NULL,10,0,'priority',state->>'selection_id')) = 130;
    UPDATE scraper_runs SET status = 'stopped' WHERE scraper_id = second_shop;
    ASSERT public.price_matching_morning_status_v2(owner_id) @> '{"ready":false,"reason":"no_approved_competitors"}';
    UPDATE scraper_runs SET status = 'completed' WHERE scraper_id = second_shop;
    UPDATE products SET sku=' ',ean=NULL WHERE id=second_item;
    ASSERT NOT EXISTS(SELECT FROM public.get_morning_price_matching_export(owner_id,NULL,NULL,10,0,'coverage',
      public.price_matching_morning_status_v2(owner_id)->>'selection_id') WHERE product_id=second_item);
    UPDATE products SET sku='abc' WHERE id=second_item;
    UPDATE products SET is_active = false WHERE id IN (item,second_item);
    ASSERT public.price_matching_morning_status_v2(owner_id) @> '{"ready":false,"reason":"no_usable_prices"}';
    UPDATE products SET is_active = true WHERE id IN (item,second_item);
    UPDATE scraper_runs SET product_count = 4 WHERE scraper_id = first_shop AND created_at > start_at;

    -- A missing or still running source may be skipped from 07:00 Stockholm.
    INSERT INTO competitors VALUES(missing,owner_id,true,'Missing');
    INSERT INTO scrapers VALUES(missing,owner_id,missing,NULL,'{"frequency":"daily"}',NULL,true);
    ASSERT public.price_matching_morning_status_v2(owner_id)->>'reason' = 'collection_pending';
    INSERT INTO scraper_runs(scraper_id,user_id,created_at,status) VALUES(missing,owner_id,start_at,'running');
    INSERT INTO temp_competitors_scraped_data VALUES(owner_id,first_shop,false);
    ASSERT public.price_matching_morning_status_v2(owner_id) @> '{"ready":false,"waiting_count":2}';
    PERFORM set_config('fixture.instant', deadline::text, true);
    ASSERT public.price_matching_morning_status_v2(owner_id) @> '{"ready":true,"daily_ready":1,"excluded_names":["Failed","First","Missing"]}';
    DELETE FROM temp_competitors_scraped_data;
    DELETE FROM scraper_runs WHERE scraper_id = missing;
    ASSERT public.price_matching_morning_status_v2(owner_id) @> '{"ready":true,"waiting_count":1,"daily_ready":2}';
    INSERT INTO temp_integrations_scraped_data VALUES(owner_id,run_id);
    ASSERT public.price_matching_morning_status_v2(owner_id)->>'reason' = 'import_incomplete';
    DELETE FROM temp_integrations_scraped_data;
    INSERT INTO integration_runs(integration_id,user_id,created_at,status) VALUES(feed,owner_id,deadline,'failed');
    ASSERT public.price_matching_morning_status_v2(owner_id)->>'reason' = 'import_incomplete';
    UPDATE integration_runs SET configuration='{"is_test_run":true}' WHERE status = 'failed';
    ASSERT public.price_matching_morning_status_v2(owner_id)->>'ready' = 'true';

    -- A legitimate discovery pass can reuse today's successful hourly window.
    -- The intervening failed run must never feed the ranking.
    discovery := import_at + interval '32 minutes';
    INSERT INTO competitors VALUES(hourly,owner_id,true,'Hourly');
    INSERT INTO scrapers VALUES(hourly,owner_id,hourly,NULL,'{"frequency":"hourly"}','{"catalog_plan":"ljusbutik_v1"}',true);
    INSERT INTO scraper_runs(scraper_id,user_id,created_at,started_at,completed_at,product_count,status) VALUES
      (hourly,owner_id,start_at,start_at,start_at+interval '10 min',1,'completed'),
      (hourly,owner_id,import_at,import_at,import_at+interval '10 min',2,'failed'),
      (hourly,owner_id,discovery,discovery,discovery+interval '1 min',0,'completed');
    INSERT INTO competitor_price_observations VALUES
      (owner_id,hourly,start_at+interval '6 min',90,item),(owner_id,hourly,import_at+interval '6 min',5,second_item);
    INSERT INTO ljusbutik_collection_state VALUES(hourly,discovery,NULL,
      '{"report":{"status":"completed","checked":6,"knownPlanned":0,"prices":0}}');
    ASSERT public.price_matching_morning_status_v2(owner_id) @> '{"ready":true,"hourly_ready":false}';
    INSERT INTO competitor_url_checks VALUES(owner_id,hourly,discovery);
    state := public.price_matching_morning_status_v2(owner_id);
    ASSERT state @> '{"ready":true,"hourly_ready":true,"hourly_approved":1}',state::text;
    SELECT * INTO STRICT offer FROM public.get_morning_price_matching_export(owner_id,NULL,NULL,10,0,'priority',state->>'selection_id');
    ASSERT offer.lowest_competitor_price = 90 AND offer.most_competitive_competitor_name = 'Hourly';
    INSERT INTO temp_competitors_scraped_data VALUES(owner_id,hourly,false);
    ASSERT public.price_matching_morning_status_v2(owner_id) @> '{"ready":true,"hourly_approved":0}';
    DELETE FROM temp_competitors_scraped_data;
    UPDATE competitor_price_observations SET verified_at = start_at - interval '1 second'
      WHERE competitor_id = hourly AND product_id = item;
    ASSERT public.price_matching_morning_status_v2(owner_id)->>'hourly_ready' = 'false';
    BEGIN
      PERFORM * FROM public.get_morning_price_matching_export(other_id,NULL,NULL,10,0,'coverage',token);
      RAISE EXCEPTION 'Another owner was accepted';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  END LOOP;
END $$;
SET LOCAL ROLE service_role;
DO $$
DECLARE
  owner_id uuid := current_setting('fixture.owner')::uuid;
  state jsonb := public.price_matching_morning_status_v2(owner_id);
BEGIN
  ASSERT (SELECT count(*) FROM public.get_morning_price_matching_export(
    owner_id,NULL,NULL,10,0,'coverage',state->>'selection_id')) = 2;
END $$;
ROLLBACK;
