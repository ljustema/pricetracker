\set ON_ERROR_STOP on
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE FUNCTION get_user_primary_currency(uuid) RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'SEK'::text $$;
CREATE TABLE brands(id uuid PRIMARY KEY,user_id uuid,name text,is_active bool DEFAULT true);
CREATE TABLE competitors(LIKE brands INCLUDING ALL);
CREATE TABLE integrations(LIKE brands INCLUDING ALL);
CREATE TABLE suppliers(LIKE brands INCLUDING ALL);
CREATE TABLE products(id uuid PRIMARY KEY,user_id uuid,name text,brand_id uuid,our_retail_price numeric,
  currency_code text DEFAULT 'SEK',is_active bool DEFAULT true,sku text,ean text,brand text,created_at timestamptz DEFAULT now());
CREATE TABLE competitor_price_observations(user_id uuid,product_id uuid,competitor_id uuid,price numeric,verified_at timestamptz);
CREATE TABLE price_changes_competitors(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid,product_id uuid,
  competitor_id uuid,integration_id uuid,old_competitor_price numeric,new_competitor_price numeric,
  old_our_retail_price numeric,new_our_retail_price numeric,changed_at timestamptz DEFAULT now(),currency_code text DEFAULT 'SEK');
CREATE TABLE price_changes_suppliers(id uuid PRIMARY KEY,user_id uuid,product_id uuid,supplier_id uuid,integration_id uuid,
  old_supplier_price numeric,new_supplier_price numeric,old_our_wholesale_price numeric,new_our_wholesale_price numeric,
  changed_at timestamptz,currency_code text);
CREATE TABLE stock_changes_competitors(id uuid PRIMARY KEY,user_id uuid,product_id uuid,competitor_id uuid,
  old_stock_quantity int,new_stock_quantity int,old_stock_status text,new_stock_status text,changed_at timestamptz);
\ir ../../supabase/migrations/20261223141000_product_insights.sql
DO $$
DECLARE
  owner_id uuid := gen_random_uuid(); other_id uuid := gen_random_uuid();
  item uuid := gen_random_uuid(); other_item uuid := gen_random_uuid(); label uuid := gen_random_uuid();
  a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); disabled uuid := gen_random_uuid();
  feed uuid := gen_random_uuid(); result jsonb;
BEGIN
  ASSERT NOT has_function_privilege('authenticated','public.insights_catalog(uuid,boolean)','EXECUTE');
  ASSERT NOT has_function_privilege('anon','public.insights_product_changes(uuid,int,int)','EXECUTE');
  ASSERT has_function_privilege('service_role','public.insights_dashboard_activity(uuid,int)','EXECUTE');
  INSERT INTO brands VALUES(label,owner_id,'Brand',true),(gen_random_uuid(),owner_id,'Empty',true);
  INSERT INTO competitors VALUES(a,owner_id,'A',true),(b,owner_id,'B',true),(disabled,owner_id,'Off',false);
  INSERT INTO integrations VALUES(feed,owner_id,'Feed',true);
  INSERT INTO products(id,user_id,name,brand_id,our_retail_price)
    SELECT gen_random_uuid(),owner_id,'Product',label,100 FROM generate_series(1,1200);
  INSERT INTO products(id,user_id,name,brand_id,our_retail_price) VALUES
    (item,owner_id,'Light',label,120),(other_item,owner_id,'Unbranded',null,70),
    (gen_random_uuid(),owner_id,'Competitor only',label,null),(gen_random_uuid(),other_id,'Someone else',label,95);
  INSERT INTO competitor_price_observations VALUES
    (owner_id,item,a,100,now()),(owner_id,item,b,90,now()),
    (owner_id,other_item,a,65,now()-interval '73 hours'),(owner_id,other_item,b,60,now()+interval '1 minute'),
    (owner_id,other_item,disabled,50,now()),(other_id,other_item,a,110,now());
  ASSERT insights_catalog(owner_id,false) = '{"productsCount":1202,"competitorsCount":2,"brandsCount":1}';
  result := insights_catalog(owner_id,true);
  ASSERT result @> '{"total_products":1202,"matched_products":1,"unmatched_products":1201}', result::text;
  ASSERT result->'brand_matching' @> '[{"brand_name":"Brand","total_products":1201,"matched_products":1}]';
  ASSERT insights_catalog(gen_random_uuid(),true) @> '{"total_products":0,"brand_matching":[]}';
  INSERT INTO price_changes_competitors(user_id,product_id,competitor_id,old_competitor_price,new_competitor_price,changed_at)
    SELECT owner_id,item,a,n,n+1,now()-interval '1 second'*(2201-n) FROM generate_series(1000,2200) n;
  INSERT INTO price_changes_competitors(user_id,product_id,competitor_id,old_competitor_price,new_competitor_price) VALUES
    (owner_id,item,b,10,11),(owner_id,item,b,null,300),(owner_id,item,b,200,200),
    (owner_id,item,b,0,350),(owner_id,item,disabled,1,550),(other_id,item,b,1,340);
  INSERT INTO price_changes_competitors(user_id,product_id,integration_id,old_our_retail_price,new_our_retail_price)
    VALUES(owner_id,item,feed,100,120);
  INSERT INTO stock_changes_competitors VALUES (gen_random_uuid(),owner_id,item,null,100,150,null,null,now()),
    (gen_random_uuid(),owner_id,item,a,12,0,null,null,now());
  result := insights_product_changes(owner_id,30,10);
  ASSERT jsonb_array_length(result->'trends')=1 AND result->'trends'->0 @>
    '{"first_price":1000,"last_price":2201,"overall_change_percentage":120.1,"total_changes":1201,"competitor_name":"A","competitor_count":2}', result::text;
  ASSERT result->'products' @> '[{"count":1202,"our_price":120}]';
  result := insights_dashboard_activity(owner_id,5);
  ASSERT jsonb_array_length(result->'latestCompetitorPriceChanges')=5;
  ASSERT result->'latestCompetitorPriceChanges'->0 @> '{"price_change_percentage":10}';
  ASSERT result->'latestOurRetailPriceChanges' @> '[{"price_change_percentage":20}]';
  ASSERT result->'latestSupplierPriceChanges'='[]'::jsonb;
  ASSERT jsonb_array_length(result->'latestStockChanges')=1 AND result->'latestStockChanges'->0 @> '{"stock_change_quantity":-12}';
END $$;
