-- Disposable PostgreSQL only. Run this file with psql from the tests/sql directory.
\ir competitor-price-freshness.fixture.sql
\ir ../../supabase/migrations/20261112150000_require_fresh_competitor_prices.sql
CREATE ROLE anon;
CREATE TABLE public.integrations(id uuid PRIMARY KEY, user_id uuid, name text, is_active boolean);
ALTER TABLE public.competitors ADD COLUMN website text, ADD COLUMN is_active boolean DEFAULT true;
\ir ../../supabase/migrations/20261223140500_verified_insights.sql
BEGIN;
DO $$
DECLARE
  owner_id uuid := gen_random_uuid(); other_id uuid := gen_random_uuid();
  first_shop uuid := gen_random_uuid(); second_shop uuid := gen_random_uuid(); retired uuid := gen_random_uuid();
  brand uuid := gen_random_uuid(); new_brand uuid := gen_random_uuid();
  a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); c uuid := gen_random_uuid();
  result jsonb; fn regprocedure;
BEGIN
  FOREACH fn IN ARRAY ARRAY['public.insight_current_market(uuid,uuid[],text)'::regprocedure,
    'public.insight_brand_pressure(uuid,uuid,integer)'::regprocedure,
    'public.insight_price_change_frequency(uuid,integer,uuid[])'::regprocedure,
    'public.insight_brand_opportunities(uuid,uuid,integer,numeric,integer)'::regprocedure] LOOP
    ASSERT has_function_privilege('service_role', fn, 'EXECUTE');
    ASSERT NOT has_function_privilege('anon', fn, 'EXECUTE');
    ASSERT NOT has_function_privilege('authenticated', fn, 'EXECUTE');
  END LOOP;
  INSERT INTO user_profiles VALUES (owner_id),(other_id);
  INSERT INTO brands VALUES (brand,owner_id,'Light'),(new_brand,owner_id,'New');
  INSERT INTO competitors(id,user_id,name,is_active) VALUES
    (first_shop,owner_id,'First',true),(second_shop,owner_id,'Second',true),(retired,owner_id,'Retired',false);
  INSERT INTO products(id,user_id,name,brand_id,our_retail_price,currency_code) VALUES
    (a,owner_id,'A',brand,100,'SEK'),(b,owner_id,'B',brand,200,'SEK'),(c,owner_id,'C',brand,300,'SEK');
  INSERT INTO products(user_id,name,brand_id,our_retail_price) SELECT owner_id,'X',brand,150 FROM generate_series(1,1100);
  INSERT INTO competitor_price_observations VALUES
    (owner_id,a,first_shop,100,now()),(owner_id,a,second_shop,110,now()),(owner_id,b,first_shop,100,now()),
    (owner_id,b,retired,10,now()),(owner_id,c,first_shop,99,now()-interval '73 hours'),
    (owner_id,c,second_shop,330,now());
  result := public.insight_current_market(owner_id);
  ASSERT result @> '{"overview":{"total_our_products":1103,"products_with_competitor_data":3,"competitive_products":2,"overpriced_products":1,"competitive_percentage":66.67,"avg_price_premium_percentage":100,"most_competitive_against":"Second"},"brands":[{"name":"Light","product_count":1103}],"brand_comparison":[{"total_products_with_prices":3,"cheapest_percentage":33.33,"market_dominance_percentage":66.67}],"pressure":[{"is_integration":true,"products_where_lowest":2}]}',result::text;
  ASSERT public.insight_current_market(owner_id,ARRAY[second_shop]) @> '{"overview":{"products_with_competitor_data":2,"competitive_percentage":100}}';
  ASSERT public.insight_current_market(other_id) @> '{"overview":{"total_our_products":0},"comparison":[]}';
  INSERT INTO price_changes_competitors(user_id,product_id,competitor_id,new_competitor_price,old_competitor_price)
   SELECT owner_id,prod,first_shop,90,100 FROM unnest(ARRAY[a,b,c]) prod;
  INSERT INTO price_changes_competitors(user_id,product_id,competitor_id,new_competitor_price,old_competitor_price)
    VALUES(owner_id,a,first_shop,100,0);
  ASSERT public.insight_price_change_frequency(owner_id,30,NULL) @> '[{"competitor_name":"First","total_price_changes":3,"price_decreases":3,"avg_change_percentage":10}]';
  ASSERT public.insight_brand_pressure(owner_id,NULL,30) @> '[{"brand_name":"Light","total_price_changes":3,"price_decreases":3,"avg_price_change_percentage":10}]';
  ASSERT public.insight_brand_pressure(owner_id,second_shop,30) = '[]';
  INSERT INTO products(user_id,name,brand_id) SELECT owner_id,'Z',new_brand FROM generate_series(1,11);
  INSERT INTO competitor_price_observations SELECT owner_id,id,first_shop,200,now() FROM products WHERE brand_id=new_brand;
  INSERT INTO competitor_price_observations SELECT owner_id,id,second_shop,300,now() FROM products WHERE brand_id=new_brand;
  INSERT INTO stock_changes_competitors(user_id,product_id,competitor_id,new_stock_quantity)
    SELECT owner_id,id,first_shop,4 FROM products WHERE brand_id=new_brand;
  INSERT INTO price_changes_competitors(user_id,product_id,competitor_id,new_competitor_price,old_competitor_price)
    SELECT owner_id,id,first_shop,200,190 FROM products WHERE brand_id=new_brand;
  result := public.insight_brand_opportunities(owner_id,NULL,10);
  ASSERT result @> '{"opportunities":[{"competitor_product_count":11,"competitor_count":2,"avg_competitor_price":200,"products_in_stock":11}],"docking":[{"total_products":11,"low_stock_percentage":100}],"trending":[{"brand_name":"New","product_growth_rate":null}]}',result::text;
  ASSERT public.insight_brand_opportunities(owner_id,second_shop,10) @> '{"opportunities":[{"competitor_count":1,"avg_competitor_price":300}],"docking":[]}';
  UPDATE price_changes_competitors SET changed_at=now()-interval '100 days' WHERE product_id IN (SELECT id FROM products WHERE brand_id=new_brand LIMIT 1);
  ASSERT public.insight_brand_opportunities(owner_id,NULL,10)->'trending' = '[]';
END $$;
ROLLBACK;
