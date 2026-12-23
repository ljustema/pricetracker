-- Only in an empty disposable Postgres database.
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE TABLE competitors(id uuid PRIMARY KEY, user_id uuid, is_active boolean DEFAULT true);
CREATE TABLE scrapers(id uuid PRIMARY KEY, user_id uuid, competitor_id uuid, supplier_id uuid,
  schedule jsonb, script_metadata jsonb, is_active boolean DEFAULT true);
CREATE TABLE scraper_runs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scraper_id uuid, user_id uuid,
  created_at timestamptz, started_at timestamptz, completed_at timestamptz, product_count integer,
  status text, is_test_run boolean DEFAULT false);
CREATE TABLE competitor_price_observations(user_id uuid, competitor_id uuid, verified_at timestamptz, price numeric);
CREATE TABLE competitor_url_checks(user_id uuid, competitor_id uuid, last_checked_at timestamptz);
CREATE TABLE temp_competitors_scraped_data(user_id uuid, competitor_id uuid, processed boolean);
CREATE TABLE ljusbutik_collection_state(scraper_id uuid, updated_at timestamptz, blocked_until timestamptz, progress jsonb);
CREATE TABLE integrations(id uuid PRIMARY KEY, user_id uuid, is_active boolean, status text, platform text);
CREATE TABLE integration_runs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), integration_id uuid, user_id uuid,
  created_at timestamptz, started_at timestamptz, completed_at timestamptz,
  products_processed integer, status text, configuration jsonb);
CREATE TABLE temp_integrations_scraped_data(user_id uuid, integration_run_id uuid);
CREATE TABLE products(user_id uuid, last_integration_sync_at timestamptz);
GRANT SELECT ON ALL TABLES IN SCHEMA public TO service_role;
