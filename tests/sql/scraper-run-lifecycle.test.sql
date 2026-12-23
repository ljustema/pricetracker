\set ON_ERROR_STOP on
CREATE TABLE scrapers(id int PRIMARY KEY,last_run timestamptz,status text);
CREATE TABLE scraper_runs(id int PRIMARY KEY,scraper_id int,status text,started_at timestamptz,is_test_run boolean);
CREATE FUNCTION update_scraper_next_run_on_completion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE scrapers SET last_run=now() WHERE id=NEW.scraper_id;
  RETURN NEW;
END $$;
CREATE FUNCTION update_scraper_status_from_run() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE scrapers SET last_run=now(),status=NEW.status WHERE id=NEW.scraper_id;
  RETURN NEW;
END $$;
CREATE TRIGGER status AFTER UPDATE ON scraper_runs FOR EACH ROW EXECUTE FUNCTION update_scraper_status_from_run();
CREATE TRIGGER schedule AFTER UPDATE ON scraper_runs FOR EACH ROW EXECUTE FUNCTION update_scraper_next_run_on_completion();
CREATE FUNCTION process_scraper_timeouts() RETURNS int LANGUAGE plpgsql AS $$
DECLARE r record; n int := 0;
BEGIN
  FOR r IN SELECT sr.id FROM public.scraper_runs sr WHERE sr.status = 'running' AND sr.started_at < now() - interval '2 hours' LOOP
    UPDATE scraper_runs SET status='failed' WHERE id=r.id;
    n:=n+1;
  END LOOP;
  RETURN n;
END $$;
\ir ../../supabase/migrations/20261223121000_scraper_run_lifecycle.sql
INSERT INTO scrapers VALUES(1,NULL,'idle');
INSERT INTO scraper_runs VALUES (1,1,'running',now(),true),(2,1,'running',now()-interval '3 hours',false),
  (3,1,'stopped',now()-interval '4 hours',false),(4,1,'pending',now()-interval '4 hours',false);
UPDATE scraper_runs SET status='completed' WHERE id=1;
DO $$ BEGIN
  ASSERT (SELECT last_run IS NULL AND status='idle' FROM scrapers);
  ASSERT process_scraper_timeouts()=1;
  ASSERT (SELECT status='failed' AND last_run IS NOT NULL FROM scrapers);
  ASSERT (SELECT status='stopped' FROM scraper_runs WHERE id=3);
  ASSERT (SELECT status='pending' FROM scraper_runs WHERE id=4);
  RAISE NOTICE 'PASS: previews preserve schedule and live status, only overdue running jobs time out';
END $$;
