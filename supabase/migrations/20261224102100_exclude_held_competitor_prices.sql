-- History is retained for audit. Do not let a history-based latest-price
-- query or an already populated product cache reintroduce a held offer.
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $patch$
DECLARE
    signature text;
    definition text;
    alias_name text;
    anchor text;
    from_cache constant text := 'FROM latest_product_data_mv lpdm';
    -- Only unpack the JSON for products that have an active hold. Apply the
    -- same projection before filtering, counting, sorting and pagination.
    filtered_cache constant text := $sql$FROM (
            SELECT v.id, v.user_id, v.name, v.sku, v.ean, v.brand_id, v.category,
                v.our_retail_price, v.our_wholesale_price, v.image_url, v.our_url,
                v.is_active, v.created_at, v.updated_at, v.brand_name, v.has_stock, v.stock_quantity,
                CASE WHEN masked.product_id IS NULL THEN v.competitor_prices ELSE masked.prices END AS competitor_prices,
                CASE WHEN masked.product_id IS NULL THEN v.competitor_count ELSE masked.n END AS competitor_count
            FROM public.latest_product_data_mv v
            LEFT JOIN (
                SELECT m.user_id, m.id AS product_id,
                    COALESCE(json_agg(cp.item ORDER BY cp.ord) FILTER (WHERE cp.item IS NOT NULL), '[]'::json) AS prices,
                    count(DISTINCT cp.item->>'competitor_id') AS n
                FROM (
                    SELECT h.user_id, h.product_id, array_agg(h.competitor_id::text) AS blocked
                    FROM public.competitor_price_holds h
                    WHERE h.user_id = p_user_id
                    GROUP BY h.user_id, h.product_id
                ) holds
                JOIN public.latest_product_data_mv m ON m.user_id=holds.user_id AND m.id=holds.product_id
                LEFT JOIN LATERAL json_array_elements(m.competitor_prices) WITH ORDINALITY AS cp(item,ord)
                    ON cp.item->>'competitor_id' IS NULL OR (cp.item->>'competitor_id') <> ALL(holds.blocked)
                GROUP BY m.user_id, m.id
            ) masked ON masked.user_id=v.user_id AND masked.product_id=v.id
        ) lpdm$sql$;
BEGIN
    FOREACH signature IN ARRAY ARRAY[
        'public.get_latest_competitor_prices(uuid,uuid)',
        'public.get_latest_competitor_prices_batch(uuid,uuid[])',
        'public.get_latest_competitor_prices_batch_filtered(uuid,uuid[],uuid[])',
        'public.get_latest_competitor_prices(uuid)'
    ] LOOP
        definition := pg_get_functiondef(signature::regprocedure);
        alias_name := CASE WHEN signature='public.get_latest_competitor_prices(uuid)' THEN 'lcd' ELSE 'pc' END;
        anchor := 'WHERE '||alias_name||'.user_id = p_user_id';
        IF cardinality(string_to_array(definition,anchor)) <> 2
           OR position('competitor_price_holds' IN definition) > 0 THEN
            RAISE EXCEPTION 'Unexpected price function %', signature;
        END IF;
        -- Legacy installations can still have a function referencing a
        -- removed cache. Preserve its return type (UTC without timezone).
        IF alias_name='lcd' AND to_regclass('public.latest_competitor_data_mv') IS NULL THEN
            IF cardinality(string_to_array(definition,'FROM latest_competitor_data_mv lcd')) <> 2 THEN
                RAISE EXCEPTION 'Unexpected legacy price source';
            END IF;
            definition := replace(definition,'FROM latest_competitor_data_mv lcd',$sql$FROM (
                SELECT DISTINCT ON (pc.product_id, pc.competitor_id, pc.integration_id)
                    pc.user_id, pc.product_id, pc.competitor_id, pc.integration_id,
                    pc.new_competitor_price, pc.competitor_url::text AS competitor_url,
                    pc.changed_at AT TIME ZONE 'UTC' AS price_changed_at
                FROM public.price_changes_competitors pc
                WHERE pc.user_id=p_user_id
                ORDER BY pc.product_id, pc.competitor_id, pc.integration_id, pc.changed_at DESC
            ) lcd$sql$);
        END IF;
        EXECUTE replace(definition,anchor,anchor||format($sql$
            AND NOT EXISTS (
                SELECT FROM public.competitor_price_holds h
                WHERE h.user_id=%1$I.user_id AND h.product_id=%1$I.product_id AND h.competitor_id=%1$I.competitor_id
            )$sql$,alias_name));
    END LOOP;

    SELECT pg_get_functiondef(p.oid) INTO STRICT definition FROM pg_proc p
    WHERE p.pronamespace='public'::regnamespace AND p.proname='get_products_filtered';
    IF cardinality(string_to_array(definition,from_cache)) <> 3
       OR position('competitor_price_holds' IN definition) > 0 THEN
        RAISE EXCEPTION 'Unexpected product cache query';
    END IF;
    EXECUTE replace(definition,from_cache,filtered_cache);
END;
$patch$;
COMMIT;
