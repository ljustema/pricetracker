\ir competitor-price-freshness.fixture.sql
\ir ../../supabase/migrations/20261112150000_require_fresh_competitor_prices.sql
CREATE ROLE anon;
ALTER TABLE public.competitors ADD COLUMN is_active boolean DEFAULT true;
CREATE TABLE public.suppliers (id uuid, user_id uuid, name text, is_active boolean DEFAULT true);
CREATE TABLE public.price_changes_suppliers (
  id uuid DEFAULT gen_random_uuid(), product_id uuid, supplier_id uuid, user_id uuid,
  new_supplier_price numeric, currency_code text, changed_at timestamptz DEFAULT now()
);
CREATE TABLE public.daily_price_competitiveness_snapshots (
  user_id uuid NOT NULL, snapshot_date date NOT NULL, competitor_id uuid, brand_filter text,
  total_products_analyzed integer, products_we_are_cheapest integer, products_we_are_same_price integer,
  products_we_are_more_expensive integer, cheapest_percentage numeric(5,2), same_price_percentage numeric(5,2),
  more_expensive_percentage numeric(5,2), avg_price_difference_when_higher numeric,
  avg_price_difference_percentage_when_higher numeric(5,2), total_potential_savings numeric, updated_at timestamptz
);
CREATE UNIQUE INDEX one_day ON public.daily_price_competitiveness_snapshots
(user_id,snapshot_date,coalesce(competitor_id::text,'ALL'),coalesce(brand_filter,'ALL'));
\ir ../../supabase/migrations/20261223141500_insights_refresh.sql
\ir ../../supabase/migrations/20261223142000_margin_inputs.sql
DO $test$
DECLARE
  owner_id uuid:=gen_random_uuid(); other_id uuid:=gen_random_uuid();
  br uuid:=gen_random_uuid(); br2 uuid:=gen_random_uuid();
  one uuid:=gen_random_uuid(); two uuid:=gen_random_uuid(); inactive uuid:=gen_random_uuid();
  a uuid:=gen_random_uuid(); b uuid:=gen_random_uuid(); c uuid:=gen_random_uuid();
  output jsonb; metric record; fn regprocedure;
BEGIN
  FOREACH fn IN ARRAY ARRAY['public.insights_margin_inputs(uuid)'::regprocedure,'public.insights_refresh_today(uuid)'::regprocedure] LOOP
    ASSERT has_function_privilege('service_role',fn,'execute');
    ASSERT NOT has_function_privilege('authenticated',fn,'execute');
    ASSERT NOT has_function_privilege('anon',fn,'execute');
  END LOOP;
  INSERT INTO user_profiles VALUES (owner_id),(other_id);
  INSERT INTO brands VALUES (br,owner_id,'Light'),(br2,owner_id,'Light brand');
  INSERT INTO competitors VALUES (one,owner_id,'One',true),(two,owner_id,'Two',true),(inactive,owner_id,'Inactive',false);
  INSERT INTO products(id,user_id,name,brand_id,our_retail_price,our_wholesale_price,currency_code)
    VALUES (a,owner_id,'A',br,100,NULL,'SEK'),(b,owner_id,'B',br2,100,49,'SEK'),(c,owner_id,'C',br,150,NULL,'SEK');
  INSERT INTO competitor_price_observations VALUES
    (owner_id,a,one,100,now()),(owner_id,a,two,102,now()),(owner_id,a,inactive,10,now()),
    (owner_id,b,one,180,now()),(owner_id,c,one,80,now()),(owner_id,c,two,10,now()-interval '73 hours');
  INSERT INTO daily_price_competitiveness_snapshots(user_id,snapshot_date,total_products_analyzed)
    VALUES(owner_id,current_date-2,50),(other_id,current_date,100);
  SELECT * INTO STRICT metric FROM insights_refresh_today(owner_id);
  ASSERT metric.rows_written=5 AND metric.matched_products=3;
  PERFORM insights_refresh_today(owner_id);
  ASSERT (SELECT count(*) FROM daily_price_competitiveness_snapshots)=7;
  ASSERT EXISTS(SELECT FROM daily_price_competitiveness_snapshots WHERE user_id=other_id AND total_products_analyzed=100);
  ASSERT EXISTS(SELECT FROM daily_price_competitiveness_snapshots WHERE user_id=owner_id AND total_products_analyzed=50);
  ASSERT EXISTS(SELECT FROM daily_price_competitiveness_snapshots WHERE user_id=owner_id AND competitor_id IS NULL
    AND brand_filter IS NULL AND products_we_are_cheapest=1 AND products_we_are_same_price=1 AND products_we_are_more_expensive=1
    AND avg_price_difference_when_higher=70 AND total_potential_savings=70);
  ASSERT EXISTS(SELECT FROM daily_price_competitiveness_snapshots WHERE brand_filter='Light' AND total_products_analyzed=2);
  ASSERT EXISTS(SELECT FROM daily_price_competitiveness_snapshots WHERE competitor_id=two AND total_products_analyzed=1);
  INSERT INTO suppliers VALUES(one,owner_id,'First',true),(two,owner_id,'Second',true),(inactive,owner_id,'Off',false);
  INSERT INTO price_changes_suppliers(product_id,supplier_id,user_id,new_supplier_price,currency_code,changed_at)
    VALUES (a,one,owner_id,100,'SEK',now()-interval '1 day'),(a,one,owner_id,50,'SEK',now()),
      (b,one,owner_id,65,'SEK',now()),(c,one,owner_id,55,'EUR',now()),(c,inactive,owner_id,100,'SEK',now());
  output:=insights_margin_inputs(owner_id);
  ASSERT output @> '{"total":3,"products":[{"name":"A","cost":50,"supplier":"First","lowest":100},{"name":"B","cost":49,"supplier":null}]}',output::text;
  ASSERT jsonb_array_length(output->'products')=2;
  INSERT INTO price_changes_suppliers(product_id,supplier_id,user_id,new_supplier_price,currency_code)
    VALUES(a,two,owner_id,60,'SEK');
  ASSERT jsonb_array_length(insights_margin_inputs(owner_id)->'products')=1;
  ASSERT insights_margin_inputs(other_id) @> '{"total":0,"products":[]}';
  RAISE NOTICE 'PASS: owner-scoped refresh, exact brands, latest net cost, missing and ambiguous supplier prices';
END;
$test$;
