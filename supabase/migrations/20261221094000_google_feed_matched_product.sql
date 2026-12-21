-- Preserve the exact product selected by the existing import trigger.
-- Only newly staged Google runs use this for finalization. No backfill.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE public.temp_integrations_scraped_data ADD COLUMN matched_product_id uuid;

DO $patch$
DECLARE
  definition text := pg_get_functiondef('public.process_temp_integrations_scraped_data()'::regprocedure);
  entry_anchor constant text := 'IF NEW.status IS NULL OR NEW.status != ''pending'' THEN';
  success_anchor constant text := 'NEW.status := ''processed'';';
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.integration_runs r JOIN public.integrations i ON i.id=r.integration_id
    WHERE i.platform='google-feed' AND r.status='processing'
  ) THEN
    RAISE EXCEPTION 'Finish the current Google Feed run before installing this migration';
  END IF;

  -- Clear any caller-provided value, including on early exits. Keep existing
  -- matching and conflict handling intact. Abort on an unexpected definition.
  IF cardinality(string_to_array(definition, entry_anchor)) <> 2
     OR cardinality(string_to_array(definition, success_anchor)) <> 2
     OR position('RETURNING id INTO existing_product_id' IN definition) = 0
     OR position('WHERE id = existing_product_id' IN definition) = 0
     OR position('NEW.matched_product_id' IN definition) <> 0 THEN
    RAISE EXCEPTION 'Unexpected integration staging trigger definition';
  END IF;
  definition := replace(definition, entry_anchor, E'NEW.matched_product_id := NULL;\n    ' || entry_anchor);
  definition := replace(definition, success_anchor, E'NEW.matched_product_id := existing_product_id;\n    ' || success_anchor);
  EXECUTE definition;
END;
$patch$;

-- Keep the generic cleanup for non-Google integrations unchanged. Neither EAN
-- nor the raw feed's brand spelling can reliably reconstruct an earlier match.
CREATE OR REPLACE FUNCTION public.finalize_google_feed(p_integration_run_id uuid, p_expected_rows integer)
RETURNS TABLE(cleaned_count integer, cleaned_product_ids uuid[], deleted_temp_records integer, updated_timestamps integer)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
SET statement_timeout = '45s'
SET lock_timeout = '10s'
AS $function$
DECLARE
  job record;
  staged integer;
  processed integer;
  matched integer;
BEGIN
  SELECT r.user_id, r.integration_id, r.started_at INTO job
  FROM public.integration_runs r JOIN public.integrations i
    ON i.id = r.integration_id AND i.user_id = r.user_id
  WHERE r.id = p_integration_run_id AND r.status = 'processing'
    AND r.started_at IS NOT NULL AND i.is_active AND i.platform = 'google-feed'
    AND r.products_processed = p_expected_rows AND p_expected_rows > 0
  FOR UPDATE OF r;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Missing or incomplete active Google Feed job';
  END IF;

  SELECT count(*), count(*) FILTER (WHERE t.status = 'processed'),
         count(DISTINCT t.matched_product_id) FILTER (WHERE t.status = 'processed')
    INTO staged, processed, matched
  FROM public.temp_integrations_scraped_data t
  WHERE t.integration_run_id = p_integration_run_id AND t.user_id = job.user_id
    AND t.integration_id = job.integration_id
    AND (t.status = 'error' OR (t.status = 'processed' AND t.matched_product_id IS NOT NULL));
  IF staged <> p_expected_rows OR processed < 0.95 * staged OR matched < 0.95 * staged THEN
    RAISE EXCEPTION 'Incomplete Google Feed staging: % of % rows processed, % expected',
      processed, staged, p_expected_rows;
  END IF;

  UPDATE public.products p SET last_integration_sync_at = job.started_at
  FROM public.temp_integrations_scraped_data t
  WHERE t.integration_run_id = p_integration_run_id AND t.integration_id = job.integration_id
    AND t.user_id = job.user_id AND t.status = 'processed'
    AND p.user_id = job.user_id AND p.id = t.matched_product_id
    AND (p.last_integration_sync_at IS NULL OR p.last_integration_sync_at <= job.started_at);
  GET DIAGNOSTICS updated_timestamps = ROW_COUNT;
  IF updated_timestamps <> matched THEN
    RAISE EXCEPTION 'Incomplete Google Feed finalization: % timestamps for % product IDs', updated_timestamps, matched;
  END IF;

  -- Retain the previous removal rule. Never clear manual or untracked prices.
  WITH cleaned AS (
    UPDATE public.products p
    SET our_retail_price = NULL, our_wholesale_price = NULL, our_url = NULL,
        image_url = CASE WHEN p.image_url LIKE '%ljustema%' OR p.image_url LIKE '%prestashop%'
                         THEN NULL ELSE p.image_url END,
        updated_at = now()
    WHERE p.user_id = job.user_id AND p.last_integration_sync_at IS NOT NULL
      AND p.last_integration_sync_at < job.started_at
      AND (p.our_retail_price IS NOT NULL OR p.our_wholesale_price IS NOT NULL)
    RETURNING p.id
  )
  SELECT count(*), coalesce(array_agg(id), ARRAY[]::uuid[])
    INTO cleaned_count, cleaned_product_ids FROM cleaned;

  -- As before, compare the whole run with the validated scope. Any extra
  -- rows cause a rollback of all three operations, including the deletion.
  DELETE FROM public.temp_integrations_scraped_data WHERE integration_run_id = p_integration_run_id;
  GET DIAGNOSTICS deleted_temp_records = ROW_COUNT;
  IF deleted_temp_records <> staged THEN
    RAISE EXCEPTION 'Incomplete Google Feed finalization: % rows removed, % staged', deleted_temp_records, staged;
  END IF;
  RETURN NEXT;
END;
$function$;
REVOKE ALL ON FUNCTION public.finalize_google_feed(uuid,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_google_feed(uuid,integer) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
