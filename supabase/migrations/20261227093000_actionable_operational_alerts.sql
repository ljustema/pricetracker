-- Keep delivery history and allow the same problem to recur after recovery.
ALTER TABLE public.operational_report_deliveries
  ADD COLUMN IF NOT EXISTS resolved_at timestamptz;

DROP INDEX IF EXISTS public.operational_report_deliveries_issue_unique;
CREATE UNIQUE INDEX operational_report_deliveries_issue_unique
  ON public.operational_report_deliveries (user_id, report_type, issue_signature)
  WHERE report_type = 'issues' AND resolved_at IS NULL;

-- Take a single snapshot. Never include a test run, credentials, raw errors
-- or sample product data in the alert inputs.
CREATE OR REPLACE FUNCTION public.operational_alert_sources(p_user_id uuid)
RETURNS TABLE (
  source_id uuid, kind text, name text, frequency text, catalog_plan text,
  created_at timestamptz, runs jsonb, rejections jsonb
)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $$
  SELECT s.id, 'scraper'::text, s.name::text, s.schedule->>'frequency',
         s.script_metadata->>'catalog_plan', s.created_at,
         COALESCE(history.runs, '[]'::jsonb), COALESCE(rejected.reasons, '{}'::jsonb)
  FROM public.scrapers s
  CROSS JOIN LATERAL (
    SELECT jsonb_agg(r ORDER BY r.created_at DESC, r.id DESC) AS runs
    FROM (
      SELECT sr.id, sr.status, sr.created_at, sr.started_at, sr.completed_at,
             sr.product_count AS products, substring(sr.error_message FROM 'HTTP [45][0-9]{2}') AS http_status
      FROM public.scraper_runs sr
      WHERE sr.user_id = p_user_id AND sr.scraper_id = s.id AND sr.is_test_run IS NOT TRUE
      ORDER BY sr.created_at DESC, sr.id DESC LIMIT 2
    ) r
  ) history
  -- Rejections have no run ID. Use the exact interval of the latest finished
  -- job for both numerator and denominator, even across a day boundary.
  CROSS JOIN LATERAL (
    SELECT jsonb_object_agg(groups.reason, groups.n) AS reasons
    FROM (
      SELECT COALESCE(rr.reason, 'unknown') AS reason, count(*) AS n
      FROM public.scraper_run_rejections rr
      WHERE rr.user_id = p_user_id AND rr.scraper_id = s.id
        AND history.runs->0->>'status' = 'completed'
        AND rr.rejected_at >= COALESCE(history.runs->0->>'started_at', history.runs->0->>'created_at')::timestamptz
        AND rr.rejected_at <= (history.runs->0->>'completed_at')::timestamptz
      GROUP BY 1
    ) groups
  ) rejected
  WHERE s.user_id = p_user_id AND s.is_active
  UNION ALL
  SELECT i.id, 'integration'::text, i.name::text, i.sync_frequency::text,
         NULL::text, i.created_at, COALESCE(history.runs, '[]'::jsonb), '{}'::jsonb
  FROM public.integrations i
  CROSS JOIN LATERAL (
    SELECT jsonb_agg(r ORDER BY r.created_at DESC, r.id DESC) AS runs
    FROM (
      SELECT ir.id, ir.status, ir.created_at, ir.started_at, ir.completed_at,
             ir.last_progress_update, ir.products_processed AS products,
             substring(ir.error_message FROM 'HTTP [45][0-9]{2}') AS http_status
      FROM public.integration_runs ir
      WHERE ir.user_id = p_user_id AND ir.integration_id = i.id
        AND (ir.configuration->>'is_test_run') IS DISTINCT FROM 'true'
      ORDER BY ir.created_at DESC, ir.id DESC LIMIT 2
    ) r
  ) history
  WHERE i.user_id = p_user_id AND i.is_active;
$$;

REVOKE ALL ON FUNCTION public.operational_alert_sources(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.operational_alert_sources(uuid) TO service_role;
