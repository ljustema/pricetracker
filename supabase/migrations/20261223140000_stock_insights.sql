-- An owner-scoped scalar result avoids the PostgREST table row limit. The API
-- computes totals and export from this same snapshot before paging the browser.
-- Plan only the selected report, especially for turnover. A generic plan
-- can combine the entire history with the latest listing using a nested loop.
create or replace function public.get_stock_insights(
  p_user_id uuid, p_view text, p_competitor_id uuid, p_brand text,
  p_start_date date, p_end_date date, p_dead_stock_days integer default 30
) returns json
language plpgsql stable security invoker set search_path = pg_catalog, public
set jit=off set plan_cache_mode=force_custom_plan
as $$
begin
return (with bounds as (
  select p_start_date::timestamp at time zone 'Europe/Stockholm' as starts,
    least((p_end_date + 1)::timestamp at time zone 'Europe/Stockholm',now()) as ends
), catalog as not materialized (
  select p.id, p.name, p.sku, p.image_url, coalesce(nullif(btrim(b.name),''),nullif(btrim(p.brand),''),'Unknown brand') as brand
  from public.products p left join public.brands b on b.id=p.brand_id and b.user_id=p_user_id
  where p.user_id=p_user_id
), events as not materialized (
  select sc.id, sc.product_id, sc.competitor_id, sc.changed_at, sc.competitor_url,
    sc.new_stock_status, sc.new_stock_quantity,
    -- Back orders and future deliveries sometimes contain wrapped unsigned
    -- quantities. A missing measurement must never become a sale of all units.
    case when sc.new_stock_quantity >= 0 and
      (coalesce(sc.new_stock_status,'') in ('','in_stock','limited_stock')
        or sc.new_stock_quantity=0) then sc.new_stock_quantity end as qty,
    case when sc.old_stock_quantity > sc.new_stock_quantity and sc.new_stock_quantity>=0
         and coalesce(sc.old_stock_status,'') in ('','in_stock','limited_stock')
         and (coalesce(sc.new_stock_status,'') in ('','in_stock','limited_stock')
           or (sc.new_stock_quantity=0 and sc.new_stock_status in ('out_of_stock','discontinued')))
         then sc.old_stock_quantity::bigint - sc.new_stock_quantity end as units
  from public.stock_changes_competitors sc
  join public.competitors c on c.id=sc.competitor_id and c.user_id=p_user_id and c.is_active
  where sc.user_id=p_user_id and (p_competitor_id is null or sc.competitor_id=p_competitor_id)
), declines as (
  select e.*, pr.price
  from events e cross join bounds t
  left join lateral (
    select case when pc.currency_code='SEK' and pc.new_competitor_price>0 then pc.new_competitor_price end as price
    from public.price_changes_competitors pc where pc.user_id=p_user_id and pc.product_id=e.product_id
      and pc.competitor_id=e.competitor_id and pc.changed_at<=e.changed_at and pc.new_competitor_price is not null
    order by pc.changed_at desc, pc.id desc limit 1
  ) pr on true
  where e.units is not null and e.changed_at>=t.starts and e.changed_at<t.ends
), sales as (
  select d.product_id, case when p_view='sales-detail' then d.competitor_id end as competitor_id,
    case when p_view='price-ranges' then
      case when d.price is null then 0 when d.price<=500 then 1 when d.price<=1000 then 2
        when d.price<=1500 then 3 when d.price<=2000 then 4 when d.price<=3000 then 5 else 6 end
    end as bucket,
    sum(d.units) as total_sold, coalesce(sum(d.units) filter(where d.price is not null),0) as priced_units,
    sum(d.units*d.price) as total_revenue, max(d.changed_at) as last_sale_date,
    case when p_view='sales-detail' then (array_agg(d.competitor_url order by d.changed_at desc,d.id desc))[1] end as competitor_url
  from declines d group by 1,2,3
), history as (
  select e.product_id,e.competitor_id, min(e.changed_at) filter(where e.qty is not null) as first_measurement,
    avg(e.qty) filter(where e.changed_at>=t.starts) as avg_stock_level,
    coalesce(sum(e.units) filter(where e.changed_at>=t.starts),0) as total_sales,
    max(e.changed_at) filter(where e.units is not null) as last_decline
  from events e cross join bounds t where e.changed_at<t.ends and p_view='turnover'
  group by 1,2
), latest as (
  select distinct on (e.product_id,e.competitor_id) e.*,
    case when e.new_stock_status in ('back_order','coming_soon') then 'Pre-order'
      when e.new_stock_status in ('out_of_stock','discontinued','tillfälligt slut') or e.new_stock_quantity=0 then 'Out of stock'
      when e.new_stock_status in ('in_stock','limited_stock') or e.qty>0 then 'In stock'
      else 'Unknown' end as availability
  from events e cross join bounds t
  where e.changed_at < case when p_view='turnover' then t.ends else now() end
  order by e.product_id,e.competitor_id,e.changed_at desc,e.id desc
)
select case
  when p_view='summary' then (
    select json_build_object('brands', coalesce(json_agg(distinct p.brand order by p.brand),'[]'::json),
      'competitors', (select coalesce(json_agg(json_build_object('id',id,'name',name) order by name),'[]'::json)
        from public.competitors where user_id=p_user_id and is_active),
      'summary',json_build_object('totalProducts',count(distinct e.product_id),'totalStockChanges',count(*),
        'firstChange',min(e.changed_at),'lastChange',max(e.changed_at)))
    from events e join catalog p on p.id=e.product_id where p_brand is null or p.brand=p_brand
  )
  when p_view in ('sales','brands','price-ranges','sales-detail') then (
    select coalesce(json_agg(x),'[]'::json) from (
      select s.product_id,p.name as product_name,p.sku,p.brand,s.total_sold,s.priced_units,s.total_revenue,
        s.bucket,s.last_sale_date,s.competitor_id,c.name as competitor_name,s.competitor_url,
        case when p_view='sales-detail' then p.image_url end as image_url
      from sales s join catalog p on p.id=s.product_id
      left join public.competitors c on c.user_id=p_user_id and c.id=s.competitor_id
      where p_brand is null or p.brand=p_brand
    ) x
  )
  when p_view='availability' then (
    select coalesce(json_agg(x),'[]'::json) from (
      select p.brand,count(*) as total_products,
        count(*) filter(where e.availability='In stock') as in_stock_products,
        count(*) filter(where e.availability='Out of stock') as out_of_stock_products,
        count(*) filter(where e.availability='Pre-order') as preorder_products,
        count(*) filter(where e.availability='Unknown') as unknown_products
      from latest e join catalog p on p.id=e.product_id
      where p_brand is null or p.brand=p_brand group by p.brand
    ) x
  )
  when p_view in ('current-stock','brand-products','turnover') then (
    -- Encode column names once for the two large per-listing reports.
    select json_build_object(
      'fields', case when p_view='turnover' then
        array['product_id','product_name','sku','brand','competitor_id','competitor_name','current_stock',
              'total_sales','avg_stock_level','stock_turnover_ratio','days_since_last_sale','stock_status']
        else array['product_id','product_name','sku','brand','competitor_id','competitor_name','current_stock',
                   'availability','last_updated','current_price'] end,
      'rows', coalesce(json_agg(case when p_view='turnover' then
        json_build_array(x.product_id,x.product_name,x.sku,x.brand,x.competitor_id,x.competitor_name,x.current_stock,
                         x.total_sales,x.avg_stock_level,x.stock_turnover_ratio,x.days_since_last_sale,x.stock_status)
        else json_build_array(x.product_id,x.product_name,x.sku,x.brand,x.competitor_id,x.competitor_name,x.current_stock,
                              x.availability,x.last_updated,x.current_price) end),'[]'::json))
    from (
      select e.product_id,p.name as product_name,p.sku,p.brand,e.competitor_id,c.name as competitor_name,
        e.availability,e.qty as current_stock,e.changed_at as last_updated,
        case when o.price>0 and o.verified_at between now()-interval '72 hours' and now() then o.price end as current_price,
        h.total_sales,round(h.avg_stock_level,3) as avg_stock_level,
        case when h.avg_stock_level>0 then round(h.total_sales/h.avg_stock_level,4) end as stock_turnover_ratio,
        p_end_date-(h.last_decline at time zone 'Europe/Stockholm')::date as days_since_last_sale,
        case when e.availability<>'In stock' then e.availability
          when e.qty is null or h.first_measurement is null then 'Unknown quantity'
          when h.last_decline >= t.ends-make_interval(days=>p_dead_stock_days) then 'Active'
          when h.first_measurement <= t.ends-make_interval(days=>p_dead_stock_days) then 'Dead Stock'
          else 'Short history' end as stock_status
      from latest e join catalog p on p.id=e.product_id cross join bounds t
      join public.competitors c on c.id=e.competitor_id and c.user_id=p_user_id
      left join history h on h.product_id=e.product_id and h.competitor_id=e.competitor_id
      left join public.competitor_price_observations o on o.user_id=p_user_id and o.product_id=e.product_id
        and o.competitor_id=e.competitor_id and p_view<>'turnover'
      where p_brand is null or p.brand=p_brand
    ) x
  ) end);
end;
$$;
revoke all on function public.get_stock_insights(uuid,text,uuid,text,date,date,integer) from public,anon,authenticated;
grant execute on function public.get_stock_insights(uuid,text,uuid,text,date,date,integer) to service_role;
