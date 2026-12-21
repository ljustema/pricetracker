-- PostgREST applies function-level statement_timeout before starting the RPC.
-- A set_config call inside the cleanup body is too late for that statement.
-- Only verified Google runs on the utility worker use this entry point.
BEGIN;
CREATE FUNCTION public.finalize_google_feed(p_integration_run_id uuid, p_expected_rows integer)
RETURNS TABLE(cleaned_count integer, cleaned_product_ids uuid[], deleted_temp_records integer, updated_timestamps integer)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
SET statement_timeout = '45s'
AS $function$
DECLARE
  job record;
  staged integer;
  processed integer;
  result record;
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

  -- Exclude a replay after cleanup and prevent a different tenant or job
  -- from contributing any rows to the verification.
  SELECT count(*), count(*) FILTER (WHERE t.status = 'processed')
    INTO staged, processed
  FROM public.temp_integrations_scraped_data t
  WHERE t.integration_run_id = p_integration_run_id AND t.user_id = job.user_id
    AND t.integration_id = job.integration_id;
  IF staged <> p_expected_rows OR processed < 0.95 * staged THEN
    RAISE EXCEPTION 'Incomplete Google Feed staging: % of % rows processed, % expected',
      processed, staged, p_expected_rows;
  END IF;

  SELECT * INTO STRICT result
    FROM public.cleanup_removed_integration_products(p_integration_run_id);
  -- Fail inside this transaction so even a failed postcondition rolls back
  -- both the price changes and deletion of staged rows.
  IF result.deleted_temp_records IS DISTINCT FROM staged
     OR coalesce(result.updated_timestamps, 0) < 0.95 * staged THEN
    RAISE EXCEPTION 'Incomplete Google Feed finalization: % timestamps, % rows removed, % staged',
      result.updated_timestamps, result.deleted_temp_records, staged;
  END IF;
  RETURN QUERY SELECT result.cleaned_count, result.cleaned_product_ids,
                      result.deleted_temp_records, result.updated_timestamps;
END;
$function$;
REVOKE ALL ON FUNCTION public.finalize_google_feed(uuid,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_google_feed(uuid,integer) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
