CREATE OR REPLACE FUNCTION public.standardize_stock_status(raw_status text)
 RETURNS text
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    numeric_value INTEGER;
BEGIN
    IF raw_status IS NULL OR raw_status = '' THEN
        RETURN 'unknown';
    END IF;

    -- Convert to lowercase for comparison
    raw_status := lower(trim(raw_status));

    -- A negative Swedish availability message can carry extra delivery notes.
    IF raw_status ~ '^(ej|inte|slut) i lager([^[:alpha:]]|$)' THEN
        RETURN 'out_of_stock';
    END IF;

    -- Handle numeric stock values (e.g., '1 st', '10 st', '0 st')
    IF raw_status ~ '^[0-9]+ st$' THEN
        BEGIN
            numeric_value := CAST(regexp_replace(raw_status, ' st$', '') AS INTEGER);
            IF numeric_value > 0 THEN
                RETURN 'in_stock';
            ELSE
                RETURN 'out_of_stock';
            END IF;
        EXCEPTION WHEN OTHERS THEN
            -- If conversion fails, continue with text matching
            NULL;
        END;
    END IF;

    -- In stock variations (Swedish and English) - but check for delivery timeframes first
    IF (raw_status IN ('i lager', 'finns i lager', 'in stock', 'available', 'tillgänglig', 'på lager')
       OR raw_status LIKE '%i lager%')
       AND NOT (raw_status LIKE '%leveranstid%' OR raw_status LIKE '%arbetsdagar%' OR raw_status LIKE '%leverans%') THEN
        RETURN 'in_stock';
    END IF;

    -- Out of stock variations
    IF raw_status IN ('ej i lager', 'slut i lager', 'utgången produkt', 'out of stock', 'sold out', 'slutsåld') THEN
        RETURN 'out_of_stock';
    END IF;

    -- Limited stock
    IF raw_status LIKE '%få kvar%' OR raw_status LIKE '%limited%' OR raw_status LIKE '%begränsad%' OR raw_status LIKE '%få st%' THEN
        RETURN 'limited_stock';
    END IF;

    -- Coming soon / future availability
    IF raw_status LIKE '%snart%' OR raw_status LIKE '%kommer%' OR raw_status LIKE '%coming soon%' OR raw_status LIKE '%inkommer%' THEN
        RETURN 'coming_soon';
    END IF;

    -- Back order / restocking / pre-order / delivery timeframes
    IF raw_status LIKE '%beställningsvara%' OR raw_status LIKE '%back order%' OR raw_status LIKE '%restocking%'
       OR raw_status LIKE '%pre-order%' OR raw_status LIKE '%beräknas från%'
       OR raw_status LIKE '%leverans %' OR raw_status LIKE '%leveranstid%' OR raw_status LIKE '%arbetsdagar%'
       OR raw_status ~ 'leverans [0-9]+-[0-9]+ ?dag' OR raw_status ~ 'leverans [0-9]+-[0-9]+dgr'
       OR raw_status LIKE '%få hos leverantör%' THEN
        RETURN 'back_order';
    END IF;

    -- Discontinued
    IF raw_status LIKE '%utgången%' OR raw_status LIKE '%discontinued%' OR raw_status LIKE '%upphörd%' THEN
        RETURN 'discontinued';
    END IF;

    -- Physical store only
    IF raw_status LIKE '%endast för köp i fysisk butik%' OR raw_status LIKE '%only in store%' THEN
        RETURN 'limited_stock';
    END IF;

    -- Default to original status if no match
    RETURN raw_status;
END;
$function$;

-- Repair only the standardization of explicit negative availability observations.
-- The original evidence and timestamps are retained.
UPDATE public.stock_changes_competitors
SET new_stock_status = 'out_of_stock'
WHERE new_stock_status = 'in_stock'
  AND new_stock_quantity IS NULL
  AND lower(btrim(raw_stock_data->>'original_status')) ~ '^(ej|inte|slut) i lager([^[:alpha:]]|$)';
