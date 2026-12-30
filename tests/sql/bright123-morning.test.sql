-- Disposable fixture. Retain the old checks, then test the new source through
-- the same status, offer selection, token and paginated export used by the shop.
BEGIN;
SET LOCAL TIME ZONE 'Asia/Tokyo';
DO $$
DECLARE
  owner_id uuid := gen_random_uuid(); source_id uuid := gen_random_uuid(); rival uuid := gen_random_uuid();
  feed uuid := gen_random_uuid(); newest uuid := gen_random_uuid(); oldest uuid := gen_random_uuid();
  next_job uuid := gen_random_uuid(); item uuid := gen_random_uuid(); historical uuid := gen_random_uuid();
  foreign_item uuid := gen_random_uuid(); rival_source uuid := gen_random_uuid();
  now_at timestamptz := '2026-12-30 05:30Z';
  latest_at timestamptz := '2026-12-30 05:00Z'; historical_at timestamptz := now_at - interval '72 hours';
  import_at timestamptz := '2026-12-30 03:00Z';
  metadata jsonb := '{"catalog_plan":"bright123_v2","adaptive_pacing":true}';
  checkpoint jsonb; state jsonb; token text; count_rows integer;
BEGIN
  EXECUTE replace(pg_get_functiondef('public.price_matching_morning_selection(uuid)'::regprocedure),
    'statement_timestamp()', 'current_setting(''fixture.instant'')::timestamptz');
  PERFORM set_config('fixture.owner', owner_id::text, true);
  PERFORM set_config('fixture.instant', now_at::text, true);
  INSERT INTO competitors VALUES(rival,owner_id,true,'Bright123');
  INSERT INTO scrapers(id,user_id,competitor_id,schedule,script_metadata,url) VALUES
    (source_id,owner_id,rival,'{"frequency":"hourly"}',metadata,'https://www.bright123.se');
  INSERT INTO integrations VALUES(feed,owner_id,true,'active','google-feed');
  INSERT INTO integration_runs(integration_id,user_id,created_at,started_at,completed_at,products_processed,status)
    VALUES(feed,owner_id,import_at,import_at,import_at+interval '1 minute',2,'completed');
  INSERT INTO products(user_id,last_integration_sync_at,id,name,sku,our_retail_price,currency_code) VALUES
    (owner_id,import_at,item,'Latest','1100',150,'SEK'),
    (owner_id,import_at,historical,'Older','2200',220,'SEK'),
    (owner_id,import_at-interval '1 day',foreign_item,'Not imported','3300',180,'SEK');
  INSERT INTO scraper_runs(id,scraper_id,user_id,created_at,started_at,completed_at,product_count,status) VALUES
    (oldest,source_id,owner_id,historical_at,historical_at,historical_at+interval '5 min',2,'completed');
  INSERT INTO competitor_price_observations VALUES
    (owner_id,rival,historical_at+interval '2 min',100,historical),
    (owner_id,rival,historical_at+interval '2 min',80,foreign_item);
  checkpoint := jsonb_build_object('version',1,'runId',newest,'report',
    jsonb_build_object('status','completed','checked',3,'prices',1));
  INSERT INTO bright123_collection_state(scraper_id,progress,updated_at) VALUES(source_id,checkpoint,latest_at);
  -- An earlier run never substitutes for today's latest successful pass.
  ASSERT public.price_matching_morning_status_v2(owner_id)->>'reason' = 'collection_pending';
  INSERT INTO scraper_runs(id,scraper_id,user_id,created_at,started_at,completed_at,product_count,status) VALUES
    (newest,source_id,owner_id,latest_at,latest_at,latest_at+interval '2 min',1,'completed');
  ASSERT public.price_matching_morning_status_v2(owner_id)->>'ready' = 'false';
  INSERT INTO competitor_price_observations VALUES(owner_id,rival,latest_at+interval '1 min',130,item);
  state := public.price_matching_morning_status_v2(owner_id);
  ASSERT state @> '{"ready":true,"hourly_approved":1}',state::text;
  token := state->>'selection_id';
  SELECT count(*) INTO count_rows FROM public.get_morning_price_matching_export(owner_id,NULL,NULL,10,0,'coverage',token);
  ASSERT count_rows=2, 'The exact 72h boundary must be inclusive and the stale own import excluded';
  ASSERT EXISTS (SELECT FROM public.get_morning_price_matching_export(owner_id,NULL,NULL,10,0,'priority',token)
    WHERE product_id=historical AND competitor_price_verified_at=historical_at+interval '2 min');
  PERFORM set_config('fixture.instant', (now_at-interval '1 minute')::text, true);
  ASSERT public.price_matching_morning_status_v2(owner_id)->>'selection_id'=token;
  PERFORM set_config('fixture.instant', (now_at+interval '1 second')::text, true);
  state := public.price_matching_morning_status_v2(owner_id);
  ASSERT (SELECT count(*) FROM public.get_morning_price_matching_export(
    owner_id,NULL,NULL,10,0,'coverage',state->>'selection_id'))=1;
  BEGIN
    PERFORM * FROM public.get_morning_price_matching_export(owner_id,NULL,NULL,10,0,'coverage',token);
    RAISE EXCEPTION 'Expired selection token was accepted';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  PERFORM set_config('fixture.instant', now_at::text, true);

  -- Opt-in is exact. Other sources retain their normal, today-only scope.
  UPDATE scrapers SET schedule='{"frequency":"daily"}' WHERE id=source_id;
  ASSERT jsonb_array_length(public.price_matching_morning_selection(owner_id)#>'{scope,windows}')=1;
  UPDATE scrapers SET schedule='{"frequency":"hourly"}',script_metadata='{"catalog_plan":"bright123_v1"}' WHERE id=source_id;
  ASSERT jsonb_array_length(public.price_matching_morning_selection(owner_id)#>'{scope,windows}')=1;
  UPDATE scrapers SET script_metadata=metadata - 'adaptive_pacing' WHERE id=source_id;
  ASSERT jsonb_array_length(public.price_matching_morning_selection(owner_id)#>'{scope,windows}')=1;
  UPDATE scrapers SET script_metadata=metadata,url='https://example.com' WHERE id=source_id;
  ASSERT jsonb_array_length(public.price_matching_morning_selection(owner_id)#>'{scope,windows}')=1;
  UPDATE scrapers SET url='https://www.bright123.se/' WHERE id=source_id;

  -- Test, failed, empty and ambiguous historical jobs must be ignored.
  UPDATE scraper_runs SET is_test_run=true WHERE id=oldest;
  ASSERT jsonb_array_length(public.price_matching_morning_selection(owner_id)#>'{scope,windows}')=1;
  UPDATE scraper_runs SET is_test_run=false,status='failed' WHERE id=oldest;
  ASSERT jsonb_array_length(public.price_matching_morning_selection(owner_id)#>'{scope,windows}')=1;
  UPDATE scraper_runs SET status='completed',product_count=0 WHERE id=oldest;
  ASSERT jsonb_array_length(public.price_matching_morning_selection(owner_id)#>'{scope,windows}')=1;
  UPDATE scraper_runs SET product_count=2 WHERE id=oldest;
  INSERT INTO scrapers(id,user_id,competitor_id,is_active) VALUES(rival_source,owner_id,rival,false);
  INSERT INTO scraper_runs(id,scraper_id,user_id,created_at,started_at,completed_at,product_count,status,is_test_run) VALUES
    (next_job,rival_source,owner_id,historical_at-interval '1 hour',historical_at-interval '1 hour',historical_at,1,'failed',true);
  ASSERT jsonb_array_length(public.price_matching_morning_selection(owner_id)#>'{scope,windows}')=1;
  DELETE FROM scraper_runs WHERE id=next_job;
  ASSERT jsonb_array_length(public.price_matching_morning_selection(owner_id)#>'{scope,windows}')=2;

  -- Reject stale checkpoints, inconsistent counts, blocked sources and newer failures.
  UPDATE bright123_collection_state SET progress=jsonb_set(checkpoint,'{runId}',to_jsonb(oldest));
  ASSERT public.price_matching_morning_status_v2(owner_id)->>'ready'='false';
  UPDATE bright123_collection_state SET progress=jsonb_set(checkpoint,'{report,checked}','0');
  ASSERT public.price_matching_morning_status_v2(owner_id)->>'ready'='false';
  UPDATE bright123_collection_state SET progress=jsonb_set(checkpoint,'{report,prices}','2');
  ASSERT public.price_matching_morning_status_v2(owner_id)->>'ready'='false';
  UPDATE bright123_collection_state SET progress=jsonb_set(checkpoint,'{report,status}','"failed"');
  ASSERT public.price_matching_morning_status_v2(owner_id)->>'ready'='false';
  UPDATE bright123_collection_state SET progress=checkpoint,blocked_until=now_at+interval '1 second';
  ASSERT public.price_matching_morning_status_v2(owner_id)->>'ready'='false';
  UPDATE bright123_collection_state SET blocked_until=NULL;
  INSERT INTO temp_competitors_scraped_data VALUES(owner_id,rival,false);
  ASSERT public.price_matching_morning_status_v2(owner_id)->>'reason'='collection_pending';
  DELETE FROM temp_competitors_scraped_data;
  INSERT INTO scraper_runs(id,scraper_id,user_id,created_at,started_at,completed_at,product_count,status) VALUES
    (next_job,source_id,owner_id,now_at,now_at,now_at,1,'failed');
  ASSERT public.price_matching_morning_status_v2(owner_id)->>'ready'='false';
  UPDATE scraper_runs SET status='completed',product_count=0 WHERE id=next_job;
  UPDATE bright123_collection_state SET progress=jsonb_set(jsonb_set(checkpoint,'{runId}',to_jsonb(next_job)),'{report,prices}','0');
  ASSERT public.price_matching_morning_status_v2(owner_id)->>'ready'='false';
  DELETE FROM scraper_runs WHERE id=next_job;
  UPDATE bright123_collection_state SET progress=checkpoint;
END $$;
SET LOCAL ROLE service_role;
DO $$
DECLARE
  owner_id uuid := current_setting('fixture.owner')::uuid;
  state jsonb := public.price_matching_morning_status_v2(owner_id);
BEGIN
  ASSERT (SELECT count(*) FROM public.get_morning_price_matching_export(
    owner_id,NULL,NULL,10,0,'coverage',state->>'selection_id'))=2;
END $$;
ROLLBACK;
