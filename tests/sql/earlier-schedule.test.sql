-- Standalone in an empty disposable Postgres database.
\set ON_ERROR_STOP on
\ir morning.fixture.sql
ALTER TABLE integrations
  ADD COLUMN name text UNIQUE, ADD COLUMN api_url text, ADD COLUMN sync_frequency text,
  ADD COLUMN last_sync_at timestamptz, ADD COLUMN last_sync_status text,
  ADD COLUMN next_run_time timestamptz DEFAULT '2026-03-29 05:00+00', ADD COLUMN updated_at timestamptz;
ALTER TABLE scrapers
  ADD COLUMN name text UNIQUE, ADD COLUMN last_run timestamptz, ADD COLUMN next_run_time timestamptz DEFAULT '2026-03-29 02:00+00',
  ADD COLUMN updated_at timestamptz;

-- Distinct owners, including lookalike domains, shops and non-daily feeds.
WITH sample AS (
  SELECT 'https://www.ljustema.se/gmerchantcenter' || repeat('a',32) || '.sv.se.SEK.shop1.xml' AS url
)
INSERT INTO integrations(id,user_id,name,is_active,status,platform,sync_frequency,api_url)
SELECT gen_random_uuid(),gen_random_uuid(),name,enabled,'active',platform,frequency,api_url
FROM sample CROSS JOIN LATERAL (VALUES
  ('shop1',    true, 'google-feed','daily', url || '?v=1'),
  ('shop2',    true, 'google-feed','daily', replace(url,'shop1','shop2')),
  ('elsewhere',true, 'google-feed','daily', replace(url,'ljustema.se','ljustema.se.example.org')),
  ('inactive', false,'google-feed','daily', url),
  ('hourly',   true, 'google-feed','hourly',url),
  ('other',    true, 'prestashop', 'daily', url)
) feeds(name,enabled,platform,frequency,api_url);

INSERT INTO competitors SELECT id,user_id,true FROM integrations;
INSERT INTO scrapers(id,name,user_id,competitor_id,schedule)
SELECT gen_random_uuid(),name,user_id,id,'{"frequency":"daily","keep":1}' FROM integrations;
INSERT INTO competitors SELECT gen_random_uuid(),user_id,false FROM integrations WHERE name='shop1';
INSERT INTO scrapers(id,name,user_id,competitor_id,supplier_id,is_active,schedule)
SELECT gen_random_uuid(),kind,i.user_id,
  CASE kind WHEN 'disabled competitor' THEN (SELECT id FROM competitors WHERE NOT is_active)
            WHEN 'wrong tenant' THEN (SELECT id FROM integrations WHERE name='elsewhere')
            ELSE i.id END,
  CASE WHEN kind='supplier' THEN gen_random_uuid() END, kind <> 'disabled scraper',
  jsonb_build_object('frequency',CASE WHEN kind='frequent' THEN 'hourly' ELSE 'daily' END,'time','02:00')
FROM integrations i CROSS JOIN unnest(ARRAY['disabled scraper','disabled competitor','wrong tenant','supplier','frequent']) kind
WHERE i.name='shop1';

CREATE TEMP TABLE unchanged_scrapers AS SELECT * FROM scrapers WHERE name <> 'shop1';
CREATE TEMP TABLE unchanged_feeds AS SELECT * FROM integrations WHERE name <> 'shop1';
SET TIME ZONE 'America/New_York';
\ir ../../supabase/migrations/20261223131000_earlier_ljustema_schedule.sql
CREATE TRIGGER trigger_update_scraper_next_run AFTER UPDATE ON scraper_runs
  FOR EACH ROW EXECUTE FUNCTION update_scraper_next_run_on_completion();
CREATE TRIGGER trigger_update_integration_next_run AFTER UPDATE ON integration_runs
  FOR EACH ROW EXECUTE FUNCTION update_integration_next_run_on_completion();

DO $$
DECLARE
  feed uuid := (SELECT id FROM integrations WHERE name='shop1');
  original integrations;
  job uuid;
  zone text;
  finish text;
BEGIN
  ASSERT NOT EXISTS (TABLE unchanged_scrapers EXCEPT TABLE scrapers), 'Unexpected competitor changes';
  ASSERT NOT EXISTS (TABLE unchanged_feeds EXCEPT TABLE integrations), 'Unexpected integration changes';
  ASSERT (SELECT schedule = '{"frequency":"daily","time":"00:00","keep":1}'::jsonb
    AND next_run_time = '2026-03-29 00:00+00' FROM scrapers WHERE name='shop1');
  SELECT * INTO STRICT original FROM integrations WHERE id=feed;
  ASSERT original.next_run_time = '2026-03-29 03:00+00';

  FOREACH finish IN ARRAY ARRAY['completed','failed'] LOOP
    INSERT INTO integration_runs(integration_id,status,configuration)
      VALUES(feed,'running','{"is_test_run":true}') RETURNING id INTO job;
    UPDATE integration_runs SET status=finish,completed_at='2026-03-29 03:15+00' WHERE id=job;
    ASSERT (SELECT i = original FROM integrations i WHERE id=feed), 'Preview affected live schedule or status';
  END LOOP;

  FOREACH zone IN ARRAY ARRAY['UTC','Europe/Stockholm','America/New_York'] LOOP
    PERFORM set_config('TimeZone',zone,true);
    ASSERT update_integration_next_run_time(feed,'2026-03-29 02:59:59+00') = '2026-03-29 03:00+00';
    ASSERT update_integration_next_run_time(feed,'2026-03-29 03:00+00') = '2026-03-30 03:00+00';
    ASSERT update_integration_next_run_time(feed,'2026-10-24 23:59+00') = '2026-10-25 03:00+00';
    ASSERT update_integration_next_run_time(feed,'2026-03-28 03:01+00') = '2026-03-29 03:00+00';
  END LOOP;

  INSERT INTO integration_runs(integration_id,status,configuration)
    VALUES(feed,'running','{"is_test_run":false}') RETURNING id INTO job;
  UPDATE integration_runs SET status='failed',completed_at='2026-03-29 03:15+00' WHERE id=job;
  ASSERT (SELECT next_run_time='2026-03-30 03:00+00' AND last_sync_status='failed'
    AND last_sync_at='2026-03-29 03:15+00' FROM integrations WHERE id=feed);
  INSERT INTO integration_runs(integration_id,status) VALUES(feed,'running') RETURNING id INTO job;
  UPDATE integration_runs SET status='completed',completed_at='2026-03-30 03:10+00' WHERE id=job;
  ASSERT (SELECT next_run_time='2026-03-31 03:00+00' AND last_sync_status='success'
    AND last_sync_at='2026-03-30 03:10+00' FROM integrations WHERE id=feed);

  PERFORM set_config('TimeZone','UTC',true);
  ASSERT update_integration_next_run_time((SELECT id FROM integrations WHERE name='shop2'),
    '2026-03-29 05:01+00') = '2026-03-30 05:00+00';
  ASSERT update_integration_next_run_time((SELECT id FROM integrations WHERE name='hourly'),
    '2026-03-29 05:01+00') = '2026-03-29 06:01+00';
  INSERT INTO integration_runs(integration_id,status,created_at)
    VALUES(feed,'running','2026-03-30 02:58+00') RETURNING id INTO job;
  UPDATE integration_runs SET status='completed',completed_at='2026-03-30 03:10+00' WHERE id=job;
  ASSERT (SELECT next_run_time='2026-03-30 03:00+00' FROM integrations WHERE id=feed);
  PERFORM set_config('TimeZone','America/New_York',true);
  INSERT INTO scraper_runs(scraper_id,status,created_at)
    SELECT id,'running','2026-03-28 23:55+00' FROM scrapers WHERE name='shop1' RETURNING id INTO job;
  UPDATE scraper_runs SET status='completed',completed_at='2026-03-29 00:01+00' WHERE id=job;
  ASSERT (SELECT next_run_time='2026-03-29 00:00+00' FROM scrapers WHERE name='shop1');
  INSERT INTO scraper_runs(scraper_id,status,created_at)
    SELECT id,'running','2026-03-29 00:05+00' FROM scrapers WHERE name='shop1' RETURNING id INTO job;
  UPDATE scraper_runs SET status='failed',completed_at='2026-03-29 02:01+00' WHERE id=job;
  ASSERT (SELECT next_run_time='2026-03-30 00:00+00' FROM scrapers WHERE name='shop1');
  INSERT INTO scraper_runs(scraper_id,status,created_at,is_test_run)
    SELECT id,'running','2026-03-30 00:01+00',true FROM scrapers WHERE name='shop1' RETURNING id INTO job;
  UPDATE scraper_runs SET status='completed',completed_at='2026-03-30 02:01+00' WHERE id=job;
  ASSERT (SELECT next_run_time='2026-03-30 00:00+00' FROM scrapers WHERE name='shop1');
  RAISE NOTICE 'PASS: scoped UTC schedule, DST boundaries, previews and terminal import status';
END $$;
