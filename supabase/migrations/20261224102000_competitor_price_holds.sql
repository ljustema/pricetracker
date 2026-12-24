-- A contradictory barcode must not leave the previous price for the wrong
-- variant in the verified set. Preserve price history and the evidence.
BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TABLE public.competitor_price_holds (
    user_id uuid NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
    product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
    competitor_id uuid NOT NULL REFERENCES public.competitors(id) ON DELETE CASCADE,
    price numeric(10,2) NOT NULL CHECK (price > 0),
    verified_at timestamptz NOT NULL,
    competitor_url text NOT NULL CHECK (btrim(competitor_url) <> ''),
    conflicting_sku text NOT NULL,
    conflicting_ean text NOT NULL,
    rejected_at timestamptz NOT NULL CHECK (rejected_at > verified_at),
    PRIMARY KEY (user_id, product_id, competitor_id)
);
ALTER TABLE public.competitor_price_holds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.competitor_price_holds FROM PUBLIC, anon, authenticated;
CREATE POLICY competitor_price_holds_owner ON public.competitor_price_holds
    FOR SELECT TO authenticated USING (user_id = (SELECT auth.uid()));
GRANT SELECT ON public.competitor_price_holds TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.competitor_price_holds TO service_role;

-- Called after the rejected row's subtransaction rolls back. The URL alone
-- would also match legitimate sizes and colours. Require the exact EAN target.
CREATE FUNCTION public.hold_competitor_price(
    u uuid, product uuid, rival uuid, url text, incoming_sku text, barcode text, seen_at timestamptz
) RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
    IF seen_at IS NULL OR seen_at > statement_timestamp() OR NULLIF(btrim(url),'') IS NULL
       OR NULLIF(public.normalize_sku_for_matching(incoming_sku),'') IS NULL
       OR NOT EXISTS (
         SELECT FROM public.products p
         WHERE p.id = product AND p.user_id = u AND p.ean = btrim(barcode)
           AND public.is_valid_ean(p.ean)
           AND NULLIF(public.normalize_sku_for_matching(p.sku),'') IS NOT NULL
           AND (public.normalize_sku_for_matching(p.sku), right(btrim(p.sku),1)='*')
                IS DISTINCT FROM
               (public.normalize_sku_for_matching(incoming_sku), right(btrim(incoming_sku),1)='*')
       ) THEN RETURN; END IF;

    WITH previous AS (
        DELETE FROM public.competitor_price_observations o
        WHERE o.user_id = u AND o.product_id = product AND o.competitor_id = rival
          AND o.competitor_url = url AND o.verified_at < seen_at
        RETURNING o.*
    )
    INSERT INTO public.competitor_price_holds
        (user_id,product_id,competitor_id,price,verified_at,competitor_url,conflicting_sku,conflicting_ean,rejected_at)
    SELECT user_id,product_id,competitor_id,price,verified_at,competitor_url,incoming_sku,btrim(barcode),seen_at
    FROM previous;

    UPDATE public.competitor_price_holds h
       SET rejected_at=seen_at, conflicting_sku=incoming_sku, conflicting_ean=btrim(barcode)
     WHERE h.user_id=u AND h.product_id=product AND h.competitor_id=rival
       AND h.competitor_url=url AND h.rejected_at < seen_at;
END;
$$;
REVOKE ALL ON FUNCTION public.hold_competitor_price(uuid,uuid,uuid,text,text,text,timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hold_competitor_price(uuid,uuid,uuid,text,text,text,timestamptz) TO service_role;

-- Do not restore a withheld offer from an old batch or from EAN alone.
-- An accepted row must identify the same variant by EAN, brand AND SKU.
-- Clearing and recording the price are part of the same subtransaction.
DO $patch$
DECLARE
    signature text;
    definition text;
    before_save constant text := 'PERFORM public.record_competitor_price_observation_v2(';
    on_reject constant text := 'INSERT INTO public.scraper_run_rejections(scraper_id,user_id,competitor_id,reason,had_ean,had_brand,had_sku,had_name,sample_name,sample_url)';
    verify constant text := $sql$IF EXISTS (
                SELECT FROM public.competitor_price_holds h WHERE h.user_id=temp_record.user_id
                  AND h.competitor_id=temp_record.competitor_id AND h.product_id=matched_product_id
            ) THEN
                DELETE FROM public.competitor_price_holds h USING public.products p
                WHERE h.user_id=temp_record.user_id AND h.competitor_id=temp_record.competitor_id
                  AND h.product_id=matched_product_id AND p.id=h.product_id AND p.user_id=h.user_id
                  AND temp_record.scraped_at > h.rejected_at AND temp_record.scraped_at <= statement_timestamp()
                  AND p.brand_id=v_brand_id AND public.is_valid_ean(p.ean) AND p.ean=btrim(temp_record.ean)
                  AND nullif(public.normalize_sku_for_matching(p.sku),'')=public.normalize_sku_for_matching(temp_record.sku)
                  AND (right(btrim(p.sku),1)='*')=(right(btrim(temp_record.sku),1)='*')
                  AND nullif(btrim(temp_record.competitor_url),'') IS NOT NULL
                  AND temp_record.competitor_price>0;
                IF NOT FOUND THEN
                    RAISE EXCEPTION USING ERRCODE='PT002', MESSAGE='held_competitor_identity';
                END IF;
            END IF;

            $sql$;
    quarantine constant text := $sql$IF SQLSTATE='PT002' AND SQLERRM='conflicting_competitor_ean_sku'
                   -- Variants can share URLs and prices. Do not remove a price
                   -- verified earlier in today's run when a sibling is rejected.
                   AND EXISTS (
                       SELECT FROM public.competitor_price_observations prior
                       WHERE prior.user_id=temp_record.user_id AND prior.competitor_id=temp_record.competitor_id
                         AND prior.product_id=matched_product_id AND prior.price=temp_record.competitor_price
                         AND prior.competitor_url=temp_record.competitor_url
                         AND prior.verified_at < date_trunc('day',temp_record.scraped_at,'UTC')
                   ) THEN
                    PERFORM public.hold_competitor_price(temp_record.user_id, matched_product_id,
                        temp_record.competitor_id, temp_record.competitor_url, temp_record.sku,
                        temp_record.ean, temp_record.scraped_at);
                END IF;
                $sql$;
BEGIN
    FOREACH signature IN ARRAY ARRAY[
        'public.process_temp_competitors_batch(uuid,integer)',
        'public.process_temp_competitors_batch_keep_temp(uuid,integer)',
        'public.process_temp_competitors_batch_with_conflict_detection(uuid,integer)'
    ] LOOP
        definition := pg_get_functiondef(signature::regprocedure);
        IF cardinality(string_to_array(definition,before_save)) <> 2
           OR cardinality(string_to_array(definition,on_reject)) <> 2
           OR position('conflicting_competitor_ean_sku' IN definition) = 0
           OR position('held_competitor_identity' IN definition) > 0 THEN
            RAISE EXCEPTION 'Unexpected processor %', signature;
        END IF;
        EXECUTE replace(replace(definition,before_save,verify||before_save),on_reject,quarantine||on_reject);
    END LOOP;
END;
$patch$;
COMMIT;
