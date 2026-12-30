# Competitor price freshness: 72 hours

Automatic repricing uses only prices acquired within the preceding 72 hours,
for every competitor. Exactly 72 hours is accepted; older timestamps, missing
timestamps and future timestamps are excluded. Existing discounts retain their
normal end dates; this change prevents creation and renewal from stale inputs.

`competitor_price_observations` stores the latest successfully processed price
and its original `temp_competitors_scraped_data.scraped_at` per user/product/
competitor. All three competitor batch processors update the observation inside
their row transaction, including unchanged prices. A failed row rolls it back.
An older arrival cannot replace a newer observation. Scraper run completion,
import time and `price_changes_competitors.changed_at` are not freshness evidence.

The migration patches the installed processor definitions at one checked,
unique price-change condition. An unexpected definition aborts the entire
migration. It preserves installed matching/conflict logic rather than restoring
an old function snapshot.

The fresh export reads observations directly, independently of the materialized
view. It excludes stale competitors before selecting the minimum and count.
Existing priority/coverage RPC signatures delegate to the fresh query. The CSV
API uses `get_fresh_price_matching_export` for both modes and appends
`Competitor Price Verified At` with an explicit timezone. No fresh rows returns
a successful header-only CSV. Missing migration returns 501 without fallback.

Ljustema persists this source timestamp as UTC in
`art_pricematcher_candidates.competitor_verified_at`. Its importer rejects
unverified/stale/future rows and replaces the previous product snapshot, including
a previously cheaper price retained by candidate retention. Candidate selection
and the actual insert/extension methods enforce the age again. Legacy candidates
with NULL verification time cannot create or renew discounts. An old CSV import
cannot reset freshness to the import time.

## Deployment order

1. Back up current RPC/processor definitions and the affected Ljustema module
   files. Check production definitions before applying the migration.
2. Add the nullable Ljustema column using `sql/upgrade-freshness.php`, then install
   `price_freshness.php`, the import class and the creation class. This fails
   closed until the new CSV export is available; ensure the sync worker is idle
   while replacing files. `sql/install.php` covers new installations.
3. Apply `20261112150000_require_fresh_competitor_prices.sql` in Supabase.
4. Deploy the Next.js CSV endpoint through the normal GitHub/Railway flow.
5. Verify a bounded competitor fetch, unchanged-price observation, CSV timestamp
   and Ljustema import before resuming the ordinary schedules.

There is deliberately no historical backfill: old data must not become fresh
merely because this feature is installed. Competitors become eligible as each
product is fetched successfully again. Blocked competitors remain excluded.
The initial export can therefore be empty until new observations arrive.

## Local regression tests

No production database is used by these tests.

```powershell
node --test tests/price-matching-freshness-api.test.cjs
docker run -d --name pricetracker-freshness-tests -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17
docker cp tests/sql/competitor-price-freshness.fixture.sql pricetracker-freshness-tests:/tmp/fixture.sql
docker cp supabase/migrations/20261112150000_require_fresh_competitor_prices.sql pricetracker-freshness-tests:/tmp/migration.sql
docker cp tests/sql/competitor-price-freshness.test.sql pricetracker-freshness-tests:/tmp/tests.sql
docker exec pricetracker-freshness-tests psql -U postgres -v ON_ERROR_STOP=1 -f /tmp/fixture.sql -f /tmp/migration.sql -f /tmp/tests.sql
docker rm -f -v pricetracker-freshness-tests
```

Wait for PostgreSQL readiness before the psql command. The SQL fixture uses
existing processor bodies and narrow matching helper stubs. Assertions exercise
all three processors, unchanged prices, rollback, delayed arrivals, invalid
observations, the exact age boundary, competitor fallback/count, tenant filters,
priority/coverage modes and inactive products.

Ljustema's `tests/freshness-native.php` requires an explicitly supplied isolated
local bootstrap via `ART_PRICEMATCHER_TEST_BOOTSTRAP`, checks the local Docker DB
host and shadows all mutable tables with connection-local temporary tables.
It exercises native import, native price calculation and actual discount writes.

## Verification on 2026-11-12

- PostgreSQL 17 fixture/migration/business assertions passed, including changed
  prices and delayed acquisitions; incompatible-processor migration aborted
  with complete rollback as intended.
- 5 CSV API tests and the targeted API TypeScript check passed.
- 39 native PrestaShop/PHP/MariaDB checks and PHP syntax checks passed.
- The five module/schema files are installed and hash-verified in local Docker;
  the nullable verification column is installed locally. No discount run was
  executed against permanent local catalog tables.
- The full Next.js production build passes after fixing Bright123's invalid
  storage-client object and two unknown-error handlers. TypeScript target is
  ES2018 to match the existing dotAll expressions in the Node scraper sources.
- Bright123's memory-storage regression uses the actual Crawlee client and
  verifies queue write/read without disk persistence.
- Production rollout includes an optimistic-concurrency/read-back-verified
  update of Bright123's database-backed script; Git deployment alone does not
  publish scraper source. Live verification is recorded in the workspace report.

## Collection and import checks (2026-12-23)

The external matching CSV retains its eleven columns and the 72-hour rule.
Inactive competitors, invalid own prices and mismatched currencies are excluded.
The product list shows historical data from the catalog view. It only labels a
price as verified when the product, competitor and amount match an observation.
A manual catalog CSV can contain history. Use the external matching endpoint
for the automatic Ljustema import.

Google Feed IDs and supplier references are strings. An earlier unpadded
identifier may be restored during a normal import when the source integration,
shop ID, brand and identifiers agree, without rewriting the catalog in bulk.
A trailing asterisk distinguishes a single unit in SKU fallback. Unique EAN
matches keep precedence. The worker rejects malformed XML, invalid prices and
feeds below 95% of the previous successful full import before staging.
Investigate a legitimate large assortment reduction before retrying.

Test runs record diagnostics without saving prices or resetting the last
scheduled run. A stop prevents further writes once the worker observes it.
Completed batches remain in the database. TypeScript rows use worker receipt
time. Python buffers the response, so the launch time is the conservative
earliest possible observation time.

Run the following checks after installing the application and worker dependencies.
The SQL tests use isolated PostgreSQL 17 Docker containers with networking off.
The Python tests require psycopg2 and python-dotenv.

```sh
npm test
npm run test:sql
npm test --prefix src/workers/ts-worker
npm test --prefix src/workers/ts-util-worker
python3 -m unittest discover -s src/workers/py-worker
npm run lint
npm run build
```

For rollout, wait for an idle interval and back up the affected database
functions and stored scripts. Apply the three 20261223 migrations in order,
deploy the web app and workers, then update the three scripts listed in
`scrapers/README.md`. Verify coverage against a direct count of eligible
distinct products and compare stored script text with the committed sources.

## Ljustema morning processing

The six daily competitors enter the queue at 00.00 UTC. The shop generates
its Swedish shop 1 Merchant XML at 03.00 Europe/Stockholm. The catalog sync
is scheduled for 03.00 UTC. Full syncs require a current Last-Modified header
at or after the 03.00 local file generation. Previews do not reschedule a job.
Keep the UTC slots in the scheduler and the SQL selection in sync.

FastCron polls the shop every 15 minutes from 05.00 through 07.45 Stockholm.
The last scheduled start is 07.30, with a five-minute allowance for delivery.
07.45 is a status check. At 07.55 the automatic price worker stops and rolls
back the current transaction. Earlier completed batches stay in effect.
Manual actions and existing discount validity are independent of this window.

The authenticated CSV route with `morning=status` calls
`price_matching_morning_status_v2` for the validated key owner. A completed
catalog import with valid product timestamps is required. Failed competitors
are skipped. Pending competitors hold the selection until 07.00 Stockholm.
After that, only complete sources are included. A valid hourly discovery
pass can retain verified prices from today's earlier successful runs.
Observations must be timed within successful, unambiguous collection windows.
The selection excludes products absent from the current catalog import and
requires at least one usable price. Price ranking is applied after filtering.

The shop downloads `morning=required`. This checks the status again and
passes the server-issued selection ID to `get_morning_price_matching_export`
for every page. An input change aborts the export so the shop can retry.
Only complete files carry X-Price-Matching-Day. The general-purpose manual
CSV keeps the 72-hour observation limit.

The second Google export runs at 08.00 local and Meta at 08.10. Verify the
08.35 Meta and 08.40 Google checks. They report missing or late matching.
Both external feeds are scheduled for 09.00. Verify actual import history
in Merchant Center and Commerce Manager separately.

## Contradictory variants

A hold applies to one account, product and competitor. It removes the
verified observation from both matching windows and keeps the original
price, verification time, URL and contradictory identifiers in
`competitor_price_holds`. Price change history remains available for audit.
The product listing, latest-price queries and raw-history fallback exclude
the held source, including older prices for the same product and competitor.

A rejected EAN/SKU conflict automatically holds a prior UTC day's observation
only when the EAN target, URL and price agree with the rejected row. This
avoids revoking a price just verified for a sibling on a shared page.
For other cases, compare the live variant, EAN, SKU, price, URL and time
against the stored observation before applying a reviewed hold.

An accepted scrape with a later timestamp, matching EAN, brand, normalized
SKU and package marker, URL and positive price releases the hold in the
same transaction as the new observation. Other attempts remain excluded
and can be logged as `held_competitor_identity`. A hold does not rewrite
discounts already applied in the shop. Test all three processors and the
read paths with `bash scripts/test-sql.sh`.

## Bright123 collection

Version 2 uses the hourly schedule, catalog_plan "bright123_v2" and
adaptive_pacing true. Install both Bright123 migrations and deploy the
worker before activating the script and metadata together. Set next_run_time
explicitly on conversion. Seed usage with recent discovery attempts.
A completed production run sets the next start one hour after completion.
The scheduler can add queue time. The cooldown trigger may delay that start.

Every pass loads current own products, active brands and aliases, known
links and URL checks. A daily snapshot of the product and brand sitemaps
supplies allowed URLs. Rotate through brand listings and their next pages.
A matching supplier reference moves a candidate forward in the queue.
New matches and price changes require the canonical detail page. Only emit
rows that resolve uniquely to an own product. The database still applies
its own identity checks and holds. Revisit unmatched links older than
30 days after the unseen queue is exhausted.

For a known URL a current in-stock listing can confirm an unchanged offer
when its exact article reference, SKU, brand, price and product agree with
a detail check from the last seven days. The current catalog must still
match its EAN. Never emit a cached price or attach an EAN to a card.
The collector also reserves detail requests for the oldest links, aiming
to cover them in 36 passes with extra capacity after 48 hours.

The rolling discovery cap starts at 100 new details per 24 hours. Count
attempts including failures. Allow up to one twentieth of the cap per pass,
rounded up. Require 24 hours and at least 18 successful passes per increase
through 200, 300 and 400. Each request starts at least six seconds after
the previous start. The recovery tier uses 50 per day and 12 seconds.
A 429 pauses collection for at least six hours. Access denials pause it
for at least 24 hours. Honor longer Retry-After delays. Keep the report
and cooldown even if a run fails. A 404 or 410 without Retry-After defers
that URL. No blocked page is retried in the same pass.

Inspect bright123_collection_state.progress.report for the page counts,
filtered rows, new prices and listing confirmations. Compare runId and
prices with the completed run and inspect competitor_price_observations.
A successful hourly pass covers its planned portion. The morning export
requires a successful latest run today with a matching checkpoint and
verified prices. It may also use successful non-overlapping Bright123
runs started within the last 72 hours. The shop checks freshness again.

Run node --test tests/bright123-*.test.cjs, npm test in src/workers/ts-worker
and bash scripts/test-sql.sh for offline coverage.
