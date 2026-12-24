-- Follow competitor-identifier-conflicts.test.sql in a disposable database.
\set ON_ERROR_STOP on
\ir ../../supabase/migrations/20261224102000_competitor_price_holds.sql
BEGIN;
SET LOCAL plpgsql.check_asserts=on;
DO $$
DECLARE
 u uuid:=gen_random_uuid(); b uuid:=gen_random_uuid(); rival uuid:=gen_random_uuid(); another uuid:=gen_random_uuid();
 correct uuid:=gen_random_uuid(); sibling uuid:=gen_random_uuid();
 t timestamptz:=date_trunc('day',now(),'UTC')-interval '1 day 2 minutes'; processor text; r record; sample record;
BEGIN
 ASSERT NOT has_table_privilege('anon','public.competitor_price_holds','SELECT');
 ASSERT NOT has_table_privilege('authenticated','public.competitor_price_holds','DELETE');
 ASSERT NOT has_function_privilege('authenticated','public.hold_competitor_price(uuid,uuid,uuid,text,text,text,timestamptz)','execute');
 INSERT INTO user_profiles VALUES (u);
 INSERT INTO competitors VALUES(rival,u,'Store',true),(another,u,'Other',true);
 INSERT INTO brands(id,user_id,name) VALUES(b,u,'Hallbergs');
 INSERT INTO products(id,user_id,brand_id,name,sku,ean,our_retail_price) VALUES
 (correct,u,b,'H65','6689-332','7319500044524',2494),
 (sibling,u,b,'H50','6688-332','7319500044500',1724);
 FOREACH processor IN ARRAY ARRAY['process_temp_competitors_batch','process_temp_competitors_batch_keep_temp','process_temp_competitors_batch_with_conflict_detection'] LOOP
  DELETE FROM temp_competitors_scraped_data;
  DELETE FROM competitor_price_observations;
  DELETE FROM price_changes_competitors;
  DELETE FROM scraper_run_rejections;
  INSERT INTO competitor_price_observations(user_id,product_id,competitor_id,price,verified_at,competitor_url)
   VALUES(u,correct,rival,1793.22,t,'/same'),(u,sibling,rival,1793.22,t,'/same'),(u,correct,another,2150,t,'/same');
  INSERT INTO price_changes_competitors(user_id,product_id,competitor_id,new_competitor_price,changed_at,competitor_url)
   VALUES(u,correct,rival,1793.22,t,'/same');
  -- Neither a different URL nor older evidence can revoke this observation.
  PERFORM hold_competitor_price(u,correct,rival,'/other','6688-332','7319500044524',t+interval '1 minute');
  PERFORM hold_competitor_price(u,correct,rival,'/same','6688-332','7319500044524',t-interval '1 minute');
  PERFORM hold_competitor_price(u,correct,rival,'/same','6689-332','7319500044524',t+interval '1 minute');
  PERFORM hold_competitor_price(u,correct,rival,'/same','6688-332','7319500044500',t+interval '1 minute');
  ASSERT (SELECT count(*)=3 FROM competitor_price_observations);
  FOR sample IN SELECT * FROM (VALUES
   ('6688-332',1,'conflicting_competitor_ean_sku'),
   ('6688-332',2,'conflicting_competitor_ean_sku'),
   ('6688-332',3,'conflicting_competitor_ean_sku'),
   ('6689-332',1,'held_competitor_identity'),
   ('other',4,'held_competitor_identity'),
   ('6689-332',5,NULL::text)
  ) AS s(sku,mins,reason) LOOP
   INSERT INTO temp_competitors_scraped_data(user_id,competitor_id,name,brand,sku,ean,competitor_price,competitor_url,scraped_at)
   VALUES(u,rival,'Monterey','Hallbergs',sample.sku,'7319500044524',CASE WHEN sample.sku='6688-332' AND sample.mins<>2 THEN 1793.22 ELSE 2939.82 END,'/same',t+make_interval(mins=>sample.mins));
   EXECUTE format('SELECT * FROM public.%I($1,10)',processor) INTO r USING rival;
   IF sample.reason IS NOT NULL THEN
    ASSERT r.errors=1 AND r.processed=0,processor;
    ASSERT EXISTS(SELECT FROM scraper_run_rejections WHERE reason=sample.reason);
    IF sample.sku='6688-332' AND sample.mins<3 THEN
     ASSERT NOT EXISTS(SELECT FROM competitor_price_holds);
     ASSERT (SELECT count(*)=3 FROM competitor_price_observations);
     CONTINUE;
    END IF;
    ASSERT (SELECT count(*)=1 AND bool_and(product_id=correct AND price=1793.22 AND competitor_id=rival)
     FROM competitor_price_holds);
    ASSERT (SELECT count(*)=2 AND bool_and(product_id<>correct OR competitor_id<>rival) FROM competitor_price_observations);
    ASSERT (SELECT count(*)=1 FROM price_changes_competitors);
   ELSE
    ASSERT r.errors=0 AND r.processed=1;
    ASSERT NOT EXISTS(SELECT FROM competitor_price_holds);
    ASSERT (SELECT count(*)=3 FROM competitor_price_observations);
    ASSERT EXISTS(SELECT FROM competitor_price_observations WHERE product_id=correct AND competitor_id=rival AND price=2939.82);
    ASSERT (SELECT count(*)=2 FROM price_changes_competitors);
   END IF;
  END LOOP;
 END LOOP;
 RAISE NOTICE 'PASS: scoped price holds, history, stale replays and recovery in all processors';
END $$;
ROLLBACK;
