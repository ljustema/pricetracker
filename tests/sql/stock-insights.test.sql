-- Disposable empty cluster only. The migration is part of this fixture.
begin;
create role anon;
create role authenticated;
create role service_role;
create table public.brands(id uuid primary key,user_id uuid,name text);
create table public.products(id uuid primary key,user_id uuid,name text,sku text,brand text,brand_id uuid,image_url text);
create table public.competitors(id uuid primary key,user_id uuid,name text,is_active boolean);
create table public.stock_changes_competitors(id serial primary key,user_id uuid,product_id uuid,competitor_id uuid,
  changed_at timestamptz,competitor_url text,new_stock_status text,old_stock_status text,new_stock_quantity int,old_stock_quantity int);
create table public.price_changes_competitors(id serial primary key,user_id uuid,product_id uuid,competitor_id uuid,changed_at timestamptz,new_competitor_price numeric,currency_code text);
create table public.competitor_price_observations(user_id uuid,product_id uuid,competitor_id uuid,verified_at timestamptz,price numeric);
\ir ../../supabase/migrations/20261223140000_stock_insights.sql

do $$
declare
  owner_id uuid:=gen_random_uuid(); stranger uuid:=gen_random_uuid();
  a uuid:=gen_random_uuid(); b uuid:=gen_random_uuid(); other uuid:=gen_random_uuid();
  item uuid:=gen_random_uuid(); extra uuid:=gen_random_uuid(); brand_id uuid:=gen_random_uuid();
  day date:='2025-03-30'; result json;
begin
  assert not has_function_privilege('authenticated','public.get_stock_insights(uuid,text,uuid,text,date,date,integer)','execute');
  insert into brands values(brand_id,owner_id,'Light %');
  insert into products values(item,owner_id,'Lamp','ABC','old',brand_id,null),(extra,owner_id,'Other','DEF','Lights',null,null);
  insert into competitors values(a,owner_id,'Store A',true),(b,owner_id,'Store B',true),(other,stranger,'Other tenant',true);
  insert into price_changes_competitors(user_id,product_id,competitor_id,changed_at,new_competitor_price,currency_code) values
    (owner_id,item,a,'2025-03-28',100,'SEK'),(owner_id,item,b,'2025-03-28',700,'SEK'),
    (owner_id,item,a,'2025-03-30 20:00Z',3000,'SEK'),(stranger,item,b,'2025-03-30 21:00Z',50,'SEK');
  insert into competitor_price_observations values(owner_id,item,a,now()-interval '73 hours',500),(owner_id,item,b,now(),800);
  insert into stock_changes_competitors(user_id,product_id,competitor_id,changed_at,new_stock_status,old_stock_status,new_stock_quantity,old_stock_quantity) values
    (owner_id,item,a,'2025-03-29 22:59:59Z','in_stock','in_stock',9,14),
    (owner_id,item,a,'2025-03-29 23:00:00Z','in_stock','in_stock',7,9),
    (owner_id,item,b,'2025-03-30 21:59:59Z','in_stock','in_stock',8,9),
    (owner_id,item,a,'2025-03-30 22:00:00Z','in_stock','in_stock',6,7),
    (owner_id,item,b,'2025-03-31 00:01Z','in_stock','in_stock',null,8),
    (owner_id,extra,a,'2025-03-30 10:00Z','back_order','back_order',1,65535),
    (owner_id,extra,b,'2025-03-30 10:00Z','unknown','in_stock',null,100),
    (owner_id,item,other,'2025-03-30 10:00Z','in_stock','in_stock',2,100),
    (stranger,item,a,'2025-03-30 10:00Z','in_stock','in_stock',2,100);
  result:=get_stock_insights(owner_id,'sales',null,null,day,day);
  assert json_array_length(result)=1 and result->0->>'total_sold'='3' and result->0->>'total_revenue'='900','DST boundaries and pair prices';
  result:=get_stock_insights(owner_id,'sales-detail',null,'Light %',day,day);
  assert json_array_length(result)=2, 'brand sales detail per listing';
  assert json_array_length(get_stock_insights(owner_id,'sales',null,'Light',day,day))=0,'literal brand';
  assert json_array_length(get_stock_insights(owner_id,'price-ranges',null,null,day,day))=2,'two true price intervals';
  result:=get_stock_insights(owner_id,'availability',null,'Light %',day,day);
  assert result->0->>'in_stock_products'='2','status-only in stock';
  result:=get_stock_insights(owner_id,'availability',null,'Lights',day,day);
  assert result->0->>'unknown_products'='1' and result->0->>'preorder_products'='1','unmeasured != zero';
  result:=get_stock_insights(owner_id,'turnover',a,'Light %',day,day);
  assert result->'rows'->0->>7='2' and result->'rows'->0->>6='7','no future stock or duplicate sales in turnover';
  result:=get_stock_insights(owner_id,'current-stock',a,'Light %',day,day);
  assert result->'rows'->0->>9 is null,'stale stock price excluded';
  result:=get_stock_insights(owner_id,'brand-products',b,'Light %',day,day);
  assert result->'rows'->0->>9='800' and result->'rows'->0->>6 is null,'matching current competitor';
  assert json_array_length(get_stock_insights(owner_id,'current-stock',other,null,day,day)->'rows')=0,'tenant isolation';
  insert into products select gen_random_uuid(),owner_id,'Extra',n::text,'Big',null,null from generate_series(1,1051)n;
  insert into stock_changes_competitors(user_id,product_id,competitor_id,changed_at,new_stock_status,old_stock_status,new_stock_quantity,old_stock_quantity)
    select owner_id,id,a,'2025-03-30 10:00Z','in_stock','in_stock',3,4 from products where brand='Big';
  assert json_array_length(get_stock_insights(owner_id,'current-stock',a,'Big',day,day)->'rows')=1051,'all rows over PostgREST limit';
  result:=get_stock_insights(owner_id,'summary',null,null,day,day);
  assert json_array_length(result->'brands')=3 and json_array_length(result->'competitors')=2,'all filter choices';
end;
$$;
rollback;
