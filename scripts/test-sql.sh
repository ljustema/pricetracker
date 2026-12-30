#!/usr/bin/env bash
# Run only disposable, offline clusters. No project credentials are needed.
set -euo pipefail
cd "$(dirname "$0")/.."
cluster=
cleanup_cluster() {
  if [[ -n "$cluster" ]]; then docker rm -fv "$cluster" >/dev/null; cluster=; fi
}
trap cleanup_cluster EXIT
run_sql_suite() {
  cluster=$(docker run --rm --network none -d -e POSTGRES_HOST_AUTH_METHOD=trust \
    -v "$PWD/tests/sql:/tests/sql:ro" -v "$PWD/supabase/migrations:/supabase/migrations:ro" postgres:17-alpine)
  for attempt in {1..60}; do
    if docker exec "$cluster" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
    sleep 0.5
  done
  local args=()
  for file in "$@"; do args+=(-f "/$file"); done
  docker exec "$cluster" psql -X -q -U postgres -v ON_ERROR_STOP=1 "${args[@]}"
  cleanup_cluster
}
run_sql_suite tests/sql/competitor-price-freshness.fixture.sql \
  supabase/migrations/20261112150000_require_fresh_competitor_prices.sql \
  tests/sql/competitor-price-freshness.test.sql
run_sql_suite tests/sql/competitor-price-freshness.fixture.sql \
  supabase/migrations/20261112150000_require_fresh_competitor_prices.sql \
  tests/sql/competitor-catalog.fixture.sql \
  supabase/migrations/20261112170000_lampan_catalog_and_safe_matching.sql \
  tests/sql/competitor-catalog.test.sql tests/sql/own-import-matching.test.sql tests/sql/google-feed-package.test.sql
run_sql_suite tests/sql/google-feed-finalize.test.sql
run_sql_suite tests/sql/google-feed-matched-product.test.sql tests/sql/price-identity-export.test.sql \
  tests/sql/competitor-identifier-conflicts.test.sql tests/sql/verified-zero-sku.test.sql \
  tests/sql/competitor-price-holds.test.sql \
  tests/sql/held-price-views.test.sql tests/sql/protect-verified-variant-identity.test.sql
run_sql_suite tests/sql/scraper-run-lifecycle.test.sql
run_sql_suite tests/sql/morning.fixture.sql supabase/migrations/20261223122000_price_matching_morning_status.sql tests/sql/morning.test.sql \
  tests/sql/partial-morning.fixture.sql supabase/migrations/20261223130000_partial_morning_export.sql \
  supabase/migrations/20261223132000_guard_partial_morning_inputs.sql tests/sql/bright123-morning.fixture.sql \
  supabase/migrations/20261230090000_bright123_collection_state.sql \
  supabase/migrations/20261230091000_bright123_morning.sql \
  tests/sql/partial-morning.test.sql tests/sql/bright123-morning.test.sql
run_sql_suite tests/sql/bright123-collection-state.test.sql
run_sql_suite tests/sql/earlier-schedule.test.sql
run_sql_suite tests/sql/verified-insights.test.sql
run_sql_suite tests/sql/product-insights.test.sql
run_sql_suite tests/sql/insights-refresh.test.sql
run_sql_suite tests/sql/stock-insights.test.sql
run_sql_suite tests/sql/negative-stock.test.sql
