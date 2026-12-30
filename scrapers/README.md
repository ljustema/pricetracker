# Database-backed scrapers

`elstore.ts` is the versioned source of the active **Elstore TypeScript Scraper 1**. The TypeScript worker loads `scrapers.typescript_script` from Supabase for each job; deploying the web application does not publish this file. Update the existing scraper's script when changing this source, checking that the stored version has not changed concurrently.

The September 12, 2026 fix reads each API variant's `primary_gtin`. HTML structured-data GTIN is a fallback only for its exact SKU, and a SKU is never interpreted as a GTIN. An EAN shared by different SKUs on the same page is omitted so matching can use SKU and brand. Prices and stock remain associated with the individual API variant.

Regression fixtures contain public product API fields captured on September 12, 2026. They cover the Willow Boughs Mineral and Matrix Flamingo size families. The tests execute the discovery callback and product parser from the actual scraper source.

```sh
node --test tests/elstore-variants.test.cjs
npx tsc --noEmit --skipLibCheck --esModuleInterop --target ES2020 --module commonjs --strict scrapers/elstore.ts
```

Current observations were re-fetched separately for products that received conflicting Elstore prices during the September 12 run. Corrections append verified prices rather than rewriting historical observations. Earlier Elstore price history can therefore still contain incorrect variant prices.

## September 26, 2026 operations fixes

`bright123.ts`, `stockholms-ljusbutik.ts`, and `lampan.ts` are also database-backed
sources. Changes were published to their existing `scrapers.typescript_script`
records with optimistic checks against the previously read script.

Bright123 and Stockholms Ljusbutik now skip products without either an EAN accepted
by the database's identifier checks or a nonempty brand and supplier SKU. This
check runs even when optional catalog/brand filters are disabled. It prevents
expected missing-identifier rows from generating rejection warnings without
changing matching rules or suppressing actual execution failures. Existing
rejection records expire from the daily report's 24-hour window normally.

Lampan's production worker received HTTP 403 for the sitemap and homepage, while
the same URLs worked from the web service. The scraper now uses concurrency 2
and a 300 requests/minute ceiling (previously 10 and 2000), aborts sitemap requests
after 30 seconds, and propagates exhausted discovery failures instead of exiting
successfully with an empty result. These code changes do not themselves remove
an existing IP block; worker recovery must be verified separately.

Validation:

```sh
node --test tests/scraper-identifiers.test.cjs
npx tsc --noEmit --skipLibCheck --esModuleInterop --target ES2020 --module commonjs scrapers/lampan.ts scrapers/stockholms-ljusbutik.ts
```

Bright123 retains four existing type-check errors involving Crawlee storage options
and unknown exception types; the same errors are present in the original stored
script. The worker transpiles scripts without full TypeScript type checking.

Production verification on 2026-09-26:

- Railway worker redeployment `ba9e8654-ad21-4e31-a93a-34585dfb0099`
  reached SUCCESS; sitemap returned HTTP 200 from the new worker.
- Lampan test `7eaf9eab-807b-4926-9b4c-06ff30a09096`: completed,
  20 requests succeeded, zero failed, 12 product rows saved.
- Bright123 test `4c31d362-8098-403f-ba1a-64e31183c950`: completed,
  20 product rows saved.
- Stockholms Ljusbutik test `8d7588f0-e14c-42f0-bc6f-4097ff3dff09`:
  completed, 14 product rows saved.
- No new rejection records during these checks. These were bounded test runs;
  the next scheduled full runs exercise the complete catalogs.
- Original database scripts are backed up under
  `~/.local/state/pricetracker/backups/scraper-fixes-20260926/`.

Later on September 26, the live full Lampan run was progressing without ERROR-level logs, but 300 requests/minute was unnecessarily slow for 15,060 URLs. At user request, adjusted the stored script to concurrency 4 and 600 requests/minute for subsequent runs. The running process retains its loaded 2/300 configuration and was left uninterrupted. No evidence established that the previous 2,000/minute ceiling caused the earlier IP-specific block.

## October 5, 2026 heap exhaustion

Bright123 and Norrmalms El failed around the default 2 GB Node heap limit.
The worker had Crawlee 3.16.0 and `@apify/timeout` 0.3.5 installed from its
lockfile, but the script compiler ran `npm install --no-package-lock` for every
job. This fetched Crawlee 3.18.1 and `@apify/timeout` 0.4.14 in the scraper's
temporary directory, bypassing the deployment lockfile.

A controlled Bright123 reproduction with the freshly installed dependencies
reached 1,411 MB heap after 500 products; its heap snapshot retained millions
of parsed HTML elements. Changing only `@apify/timeout` to the deployment's
0.3.5 version allowed the same 2,500-URL workload to finish without increasing
the 2 GB heap limit (2,496 products, sampled RSS below 600 MB).

The compiler now links each isolated temporary script directory to the worker's
`npm ci` dependencies and invokes its installed Babel CLI directly. No package
installation happens during a scraper run. This applies to all TypeScript
scrapers; database-backed scripts and their concurrency settings need no edits.
Regression tests execute a compiled script, check deployment dependency identity,
exercise static and dynamic fetch imports, and verify compilation cleanup.

```sh
cd src/workers/ts-worker
npm ci
npm test
```

## Stockholms Ljusbutik · December 22, 2026

Apply `20261222093000_ljusbutik_collection_state.sql` and deploy the TypeScript
worker before updating the stored scraper. Ensure the scraper has a row in
`ljusbutik_collection_state`. Publish the script, `catalog_plan: "ljusbutik_v1"`,
`adaptive_pacing: true` and an hourly schedule together after checking updated_at.
The completion trigger schedules the next run one hour after completion.
The database and worker both enforce any longer cooldown.

The catalog RPC supplies current Ljustema product identifiers, brand aliases,
known URLs and previously checked pages. Each pass refreshes the oldest offers
first, spreading them over about 20 runs and prioritizing prices over 36 hours
old. The total budget is 38 detail pages per run. A daily sitemap cache,
rotating brand pages and related product cards help select new URLs. Only
matching detail pages with positive SEK prices qualify. Known URLs also require
the expected product ID. URL checks do not refresh prices. The 72-hour export
rule remains in effect.

Discovery starts at 100 new detail pages per rolling 24 hours, up to 5 per
pass. After at least 24 hours and 18 clean runs per level the ceiling can
rise to 200, 300 and then 400. Each request waits at least six seconds after
the previous response. On server pressure, double the gap for 24 hours and
reduce the ceiling. HTTP 429 pauses collection for at least six hours and
401/403 for at least a day. Honor longer Retry-After intervals. The worker
stores the queue, usage and cooldown separately from price observations.

Inspect LJUSBUTIK_COVERAGE in scraper_runs.progress_messages. Require at least
one checked page, 90% of planned pages checked and 90% of planned known offers
matched. A discovery-only pass with no matches needs persisted URL checks and
a completed checkpoint. Verify saved prices against competitor_price_observations
and the fresh matching export.

Run `node --test tests/ljusbutik-recovery.test.cjs` from the repository root
and `npm test` in src/workers/ts-worker.

## December 23, 2026

The database-backed sources for Ljus och Miljö (1.8.2), Lampan (2.0.3)
and Bright123 (1.1.1) are in `ljus-och-miljo.ts`, `lampan.ts` and
`bright123.ts`. Preserve the existing schedule, activation, catalog plan and
filter settings when replacing the scripts. Check the original script and
updated_at, update only the script and version, then compare the stored source
with the local file. Deploy the worker changes before running any previews.

Ljus och Miljö reads the sitemap XML directly and validates every product
sitemap before collecting details. Progress tracks completed page requests.
The final Collection summary records duplicate requests, rejected pages by
reason and accepted rows. Database matching can reject conflicting identifiers
or collapse multiple listings into one verified offer. An empty index, exhausted retry or missing
detail list fails the job. The preview shares the real discovery path and
limits product requests to 20. Discovery-only runs with no prices are allowed
only for the existing verified Ljusbutik checkpoint case.

## December 24, 2026

Homeroom 1.0.1 uses the retailer's internal SKU only for deduplication.
Products without an identifier accepted by public.is_valid_ean are counted
and skipped before writing JSONL. The worker must still fail any short save.
The API returns cumulative item offsets in pageupper. Check that the offset
advances by the number of items on each page, including the final short page.
Run `python3 -m unittest discover -s tests -p test_homeroom.py` offline.

Bright123 1.2.0 reads the complete product sitemap in full runs. It sends
one request at a time, spaces starts by at least 220 ms, and stops on a rate
limit or other failed request. Incomplete runs exit with failure, so the
morning store export omits the source even if the worker has saved observations.
The first 20 live pages passed a preview. Full live coverage remains unconfirmed.
Run `node --test tests/bright123-coverage.test.cjs` to check error handling.

Both scripts are stored on the matching Supabase scraper records. Compare
script checksums after publishing. Preserve job history and scheduling.

### Stockholms Ljusbutik 2.1.1 and daily report

An unselected group of variants can display a starting price. Count it as
a checked page only with the explicit variant selector, stock prompt,
matching offer URL and currency, valid starting amount, brand and no
supplier SKU or EAN. Such pages increment `variantGroups` in
`LJUSBUTIK_COVERAGE`. They never emit a price, count as matched known
products or renew a price timestamp. Failed parsing logs the product URL.
Both 90% thresholds still apply. Exercise the 12 known / 5 discovery
regression with `node --test tests/ljusbutik-recovery.test.cjs`.

The daily report annotates failures with the status of later runs of the
same source. It can show counts by rejection reason within the existing
Elstore warning groups if all necessary rows are available.

### Actionable warning emails

The utility worker checks the `issues_only` preference every 15 minutes.
Deploy the `actionable_operational_alerts` migration before the worker.
The worker reads only active sources and their two newest non-test runs.
It emails once per source and issue type. A running retry holds the incident
open. Recovery allows another alert if the same issue recurs.

- Daily failures and zero-product results require review. The hourly
  Ljusbutik discovery plan may legitimately finish without new products.
  Allow one hourly failure for automatic retry, up to seven hours including
  the overnight queue. Alert on a second consecutive failure.
- Review jobs still waiting or running after two hours, accounting for
  integration progress. Daily sources are overdue after 30 hours.
- Count rejections within the latest finished run, using its start and
  completion timestamps because rejection rows lack a run ID. Warn at 25
  or more identity and brand safeguards combined when they exceed 2% of
  products. Other reasons trigger separately at 25 rows.

The optional daily summary keeps its 24-hour history. Neither notification
mode changes product validation, holds, or price matching.

### Bright123 2.0.0

The hourly plan supersedes the December 24 collection settings. Follow the
[deployment and verification instructions](../docs/competitor-price-freshness.md#bright123-collection)
for the database migrations, worker, pacing and morning export.
