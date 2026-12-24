-- Follow competitor-price-holds.test.sql in the disposable test cluster.
\set ON_ERROR_STOP on

-- Remove the zero-argument stub from price-identity-export.test.sql.
DROP FUNCTION public.get_products_filtered();

-- Keep the product snapshot deliberately unaware of holds, as in production.
CREATE VIEW public.latest_product_data_mv AS
SELECT p.id, p.user_id, p.name, p.sku, p.ean, p.brand_id, b.name AS brand_name,
       p.category, p.our_retail_price, p.our_wholesale_price, p.image_url,
       p.our_url, p.is_active, p.created_at, p.updated_at, true AS has_stock,
       1 AS stock_quantity, prices.competitor_count, prices.competitor_prices
FROM products p LEFT JOIN brands b ON b.id = p.brand_id
CROSS JOIN LATERAL (
    SELECT count(*) AS competitor_count, COALESCE(json_agg(latest), '[]'::json) AS competitor_prices
    FROM (
        SELECT DISTINCT ON (pc.competitor_id)
            pc.competitor_id, pc.new_competitor_price, pc.competitor_url,
            c.name AS competitor_name, pc.changed_at
        FROM price_changes_competitors pc JOIN competitors c ON c.id = pc.competitor_id
        WHERE pc.user_id = p.user_id AND pc.product_id = p.id AND pc.new_competitor_price IS NOT NULL
        ORDER BY pc.competitor_id, pc.changed_at DESC
    ) latest
) prices;

-- Exercise the upgrade using the installed signatures and SQL replacement anchors.
-- The old one-argument RPC refers to a view that no longer exists.
CREATE OR REPLACE FUNCTION public.get_latest_competitor_prices(p_user_id uuid)
 RETURNS TABLE(product_id uuid, competitor_id uuid, integration_id uuid, new_competitor_price numeric, competitor_url text, changed_at timestamp without time zone)
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
BEGIN
    RETURN QUERY
    SELECT
        lcd.product_id,
        lcd.competitor_id,
        lcd.integration_id,
        lcd.new_competitor_price,
        lcd.competitor_url,
        lcd.price_changed_at
    FROM latest_competitor_data_mv lcd
    WHERE lcd.user_id = p_user_id
    AND lcd.new_competitor_price IS NOT NULL;
END;
$function$;

-- The detail and two batch RPCs share their output shape and ranking.
DO $fixture$
DECLARE sig text; body text;
BEGIN
  FOR sig, body IN SELECT * FROM (VALUES
    ('get_latest_competitor_prices(p_user_id uuid, p_product_id uuid)',
     'pc.product_id = p_product_id'),
    ('get_latest_competitor_prices_batch(p_user_id uuid, p_product_ids uuid[])',
     'pc.product_id = ANY(p_product_ids)'),
    ('get_latest_competitor_prices_batch_filtered(p_user_id uuid, p_product_ids uuid[], p_competitor_ids uuid[] DEFAULT NULL)',
     'pc.product_id = ANY(p_product_ids) AND (p_competitor_ids IS NULL OR pc.competitor_id = ANY(p_competitor_ids) OR pc.integration_id = ANY(p_competitor_ids))')
  ) s(signature, condition) LOOP
    EXECUTE format($def$
CREATE FUNCTION public.%s
RETURNS TABLE(id uuid, product_id uuid, competitor_id uuid, integration_id uuid,
 old_competitor_price numeric, new_competitor_price numeric, old_our_retail_price numeric,
 new_our_retail_price numeric, price_change_percentage numeric, currency_code text,
 changed_at timestamptz, source_type text, source_name text, source_website text,
 source_platform text, source_id uuid, url text)
LANGUAGE plpgsql SET search_path TO 'public', 'pg_temp' AS $function$
BEGIN
    RETURN QUERY
    WITH AllPrices AS (
        SELECT pc.*, row_number() OVER (PARTITION BY pc.product_id, pc.competitor_id, pc.integration_id
                                        ORDER BY pc.changed_at DESC) AS rn
        FROM price_changes_competitors pc
        WHERE pc.user_id = p_user_id
          AND %s
    )
    SELECT ap.id, ap.product_id, ap.competitor_id, ap.integration_id, ap.old_competitor_price,
           ap.new_competitor_price, ap.old_our_retail_price, ap.new_our_retail_price,
           ap.price_change_percentage, ap.currency_code, ap.changed_at,
           CASE WHEN ap.competitor_id IS NULL THEN 'integration' ELSE 'competitor' END,
           NULL::text, NULL::text, NULL::text, COALESCE(ap.competitor_id, ap.integration_id),
           COALESCE(ap.competitor_url, ap.our_url)
    FROM AllPrices ap
    WHERE ap.rn = 1
    ORDER BY COALESCE(ap.new_competitor_price, ap.new_our_retail_price) ASC;
END;
$function$
$def$,sig,body);
  END LOOP;
END $fixture$;

CREATE FUNCTION public.get_products_filtered(
 p_user_id uuid, p_page integer DEFAULT 1, p_page_size integer DEFAULT 12,
 p_sort_by text DEFAULT 'created_at', p_sort_order text DEFAULT 'desc',
 p_brand text DEFAULT NULL, p_category text DEFAULT NULL, p_search text DEFAULT NULL,
 p_is_active boolean DEFAULT NULL, p_competitor_ids uuid[] DEFAULT NULL, p_has_price boolean DEFAULT NULL,
 p_in_stock_only boolean DEFAULT NULL, p_price_lower_than_competitors boolean DEFAULT NULL,
 p_price_higher_than_competitors boolean DEFAULT NULL, p_not_our_products boolean DEFAULT NULL,
 p_supplier_ids uuid[] DEFAULT NULL, p_our_products_with_competitor_prices boolean DEFAULT NULL,
 p_our_products_with_supplier_prices boolean DEFAULT NULL)
RETURNS json LANGUAGE plpgsql SET search_path TO 'public' AS $function$
DECLARE
    _total_count integer;
    _products_data json;
BEGIN
    WITH filtered_products AS (
        SELECT lpdm.id
        FROM latest_product_data_mv lpdm
        LEFT JOIN brands b ON lpdm.brand_id = b.id
        WHERE lpdm.user_id = p_user_id
        AND (p_competitor_ids IS NULL OR EXISTS (SELECT FROM json_array_elements(lpdm.competitor_prices) cp
                                                WHERE (cp->>'competitor_id')::uuid = ANY(p_competitor_ids)))
        AND (p_our_products_with_competitor_prices IS NULL OR
             (lpdm.our_retail_price IS NOT NULL AND json_array_length(lpdm.competitor_prices) > 0))
        AND (p_price_lower_than_competitors IS NULL OR (json_array_length(lpdm.competitor_prices) > 0
             AND lpdm.our_retail_price < ALL(SELECT (cp->>'new_competitor_price')::numeric
                                              FROM json_array_elements(lpdm.competitor_prices) cp)))
    )
    SELECT COUNT(*) INTO _total_count FROM filtered_products;

    WITH products_with_prices AS (
        SELECT lpdm.id, lpdm.name, lpdm.competitor_count, lpdm.competitor_prices
        FROM latest_product_data_mv lpdm
        LEFT JOIN brands b ON lpdm.brand_id = b.id
        WHERE lpdm.user_id = p_user_id
        AND (p_competitor_ids IS NULL OR EXISTS (SELECT FROM json_array_elements(lpdm.competitor_prices) cp
                                                WHERE (cp->>'competitor_id')::uuid = ANY(p_competitor_ids)))
        AND (p_our_products_with_competitor_prices IS NULL OR
             (lpdm.our_retail_price IS NOT NULL AND json_array_length(lpdm.competitor_prices) > 0))
        AND (p_price_lower_than_competitors IS NULL OR (json_array_length(lpdm.competitor_prices) > 0
             AND lpdm.our_retail_price < ALL(SELECT (cp->>'new_competitor_price')::numeric
                                              FROM json_array_elements(lpdm.competitor_prices) cp)))
        ORDER BY CASE WHEN p_sort_by = 'competitor_count' THEN NULLIF(lpdm.competitor_count, 0) END DESC NULLS LAST, lpdm.id ASC
        LIMIT p_page_size OFFSET (p_page-1)*p_page_size
    )
    SELECT COALESCE(json_agg(pwp), '[]'::json) INTO _products_data FROM products_with_prices pwp;
    RETURN json_build_object('data', _products_data, 'totalCount', _total_count);
END;
$function$;

\ir ../../supabase/migrations/20261224102100_exclude_held_competitor_prices.sql

BEGIN;
SET LOCAL plpgsql.check_asserts = on;
DO $test$
DECLARE
    u uuid := gen_random_uuid(); b uuid := gen_random_uuid(); feed uuid := gen_random_uuid();
    rival uuid := gen_random_uuid(); other_store uuid := gen_random_uuid();
    blocked uuid := '00000000-0000-0000-0000-000000000001';
    clean uuid := '00000000-0000-0000-0000-000000000002';
    mixed uuid := '00000000-0000-0000-0000-000000000003';
    ids uuid[] := ARRAY[blocked,clean,mixed];
    t timestamptz := now() - interval '20 minutes';
    result json;
BEGIN
    INSERT INTO user_profiles VALUES (u);
    INSERT INTO brands(id,user_id,name) VALUES (b,u,'Brand');
    INSERT INTO competitors VALUES (rival,u,'Store',true),(other_store,u,'Other',true);
    INSERT INTO integrations(id,user_id,configuration,platform,is_active) VALUES (feed,u,'{}','google-feed',true);
    INSERT INTO products(id,user_id,brand_id,name,sku,our_retail_price) VALUES
        (blocked,u,b,'All held','A',100),(clean,u,b,'Unaffected','B',200),(mixed,u,b,'One held','C',100);
    INSERT INTO price_changes_competitors(user_id,product_id,competitor_id,new_competitor_price,competitor_url,changed_at)
    VALUES (u,mixed,rival,60,'/old',t-interval '1 hour'), (u,mixed,rival,70,'/bad',t),
           (u,mixed,other_store,120,'/valid',t), (u,blocked,rival,130,'/other-bad',t),
           (u,clean,rival,150,'/previous',t-interval '1 hour'), (u,clean,rival,160,'/clean',t);
    INSERT INTO price_changes_competitors(user_id,product_id,integration_id,new_our_retail_price,changed_at)
    VALUES (u,mixed,feed,100,t);

    result := get_products_filtered(u,p_competitor_ids=>ARRAY[rival]);
    ASSERT (result->>'totalCount')::int=3 AND json_array_length(result->'data')=3;
    INSERT INTO competitor_price_holds
        (user_id,product_id,competitor_id,price,verified_at,competitor_url,conflicting_sku,conflicting_ean,rejected_at)
    VALUES (u,mixed,rival,70,t,'/bad','wrong','7319500044524',now()),
           (u,blocked,rival,130,t,'/other-bad','wrong','7319500044500',now());

    result := get_products_filtered(u,p_sort_by=>'competitor_count');
    ASSERT (result->>'totalCount')::int=3 AND json_array_length(result->'data')=3;
    ASSERT (result#>>'{data,0,id}')::uuid=clean AND (result#>>'{data,1,id}')::uuid=mixed
       AND (result#>>'{data,2,id}')::uuid=blocked, 'sort must use visible store counts';
    ASSERT (result#>>'{data,2,competitor_count}')::int=0
       AND (result#>'{data,2,competitor_prices}')::jsonb='[]'::jsonb, 'all held must yield an empty array';
    ASSERT (result#>>'{data,1,competitor_count}')::int=1
       AND json_array_length(result#>'{data,1,competitor_prices}')=1
       AND (result#>>'{data,1,competitor_prices,0,competitor_id}')::uuid=other_store
       AND result#>>'{data,1,competitor_prices,0,competitor_url}'='/valid'
       AND (result#>>'{data,1,competitor_prices,0,new_competitor_price}')::numeric=120;
    result := get_products_filtered(u,p_competitor_ids=>ARRAY[rival]);
    ASSERT (result->>'totalCount')::int=1 AND json_array_length(result->'data')=1
       AND (result#>>'{data,0,id}')::uuid=clean;
    result := get_products_filtered(u,p_page=>2,p_page_size=>1,p_sort_by=>'competitor_count',
                                   p_our_products_with_competitor_prices=>true);
    ASSERT (result->>'totalCount')::int=2 AND json_array_length(result->'data')=1
       AND (result#>>'{data,0,id}')::uuid=mixed, 'holds must apply before paging';
    result := get_products_filtered(u,p_price_lower_than_competitors=>true);
    ASSERT (result->>'totalCount')::int=1 AND json_array_length(result->'data')=1
       AND (result#>>'{data,0,id}')::uuid=mixed, 'compare only to visible prices';

    ASSERT (SELECT count(*)=2 AND bool_or(competitor_id=other_store AND new_competitor_price=120)
            AND bool_or(integration_id=feed AND new_our_retail_price=100)
            FROM get_latest_competitor_prices(u,mixed));
    ASSERT NOT EXISTS (SELECT FROM get_latest_competitor_prices(u,blocked));
    ASSERT (SELECT count(*)=3 AND count(*) FILTER (WHERE competitor_id=rival AND product_id=clean)=1
            AND count(*) FILTER (WHERE competitor_id=other_store AND product_id=mixed)=1
            AND count(*) FILTER (WHERE integration_id=feed)=1 FROM get_latest_competitor_prices_batch(u,ids));
    ASSERT (SELECT count(*)=1 AND bool_and(product_id=clean AND new_competitor_price=160)
            FROM get_latest_competitor_prices_batch_filtered(u,ids,ARRAY[rival]));
    ASSERT (SELECT count(*)=2 AND bool_and(changed_at=t AT TIME ZONE 'UTC')
            AND bool_or(competitor_id=rival AND competitor_url='/clean' AND new_competitor_price=160)
            AND bool_or(competitor_id=other_store AND competitor_url='/valid' AND new_competitor_price=120)
            FROM get_latest_competitor_prices(u));
    ASSERT (SELECT count(*)=7 FROM price_changes_competitors WHERE user_id=u), 'do not alter history';
    RAISE NOTICE 'PASS: held prices excluded before product sorting, paging, filters and all four latest RPCs';
END $test$;
ROLLBACK;
