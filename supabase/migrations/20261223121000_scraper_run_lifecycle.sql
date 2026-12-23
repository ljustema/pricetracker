-- Previews have their own run history. Do not let them replace the live
-- scraper's last_run, status or schedule. Serialize timeout decisions with
-- a concurrent stop or worker completion, without waiting on active writes.
BEGIN;
DO $lifecycle$
DECLARE
  routine text;
  definition text;
  anchor constant text := 'BEGIN';
  timeout_anchor constant text := 'AND sr.started_at < now() - interval ''2 hours'' LOOP';
BEGIN
  FOREACH routine IN ARRAY ARRAY['public.update_scraper_next_run_on_completion()',
                                'public.update_scraper_status_from_run()'] LOOP
    definition := pg_get_functiondef(routine::regprocedure);
    IF cardinality(string_to_array(definition,anchor)) <> 2
       OR position('last_run' IN definition) = 0
       OR position('IF NEW.is_test_run IS TRUE' IN definition) > 0 THEN
      RAISE EXCEPTION 'Unexpected scraper trigger: %', routine;
    END IF;
    EXECUTE replace(definition,anchor,E'BEGIN\n  IF NEW.is_test_run IS TRUE THEN RETURN NEW; END IF;');
  END LOOP;
  definition := pg_get_functiondef('public.process_scraper_timeouts()'::regprocedure);
  IF cardinality(string_to_array(definition,timeout_anchor)) <> 2 THEN
    RAISE EXCEPTION 'Unexpected scraper timeout function';
  END IF;
  EXECUTE replace(definition,timeout_anchor,
    'AND sr.started_at < now() - interval ''2 hours'' FOR UPDATE OF sr SKIP LOCKED LOOP');
END;
$lifecycle$;
COMMIT;
