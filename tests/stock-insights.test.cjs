const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

function load(file, imports = {}) {
  const source = fs.readFileSync('src/app/api/insights/stock-analysis/' + file + '.ts', 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const scope = { exports: {}, URL, Response, console: { error() {} }, require: (id) => imports[id] };
  vm.runInNewContext(js.outputText, scope, { filename: file });
  return scope.exports;
}
const reports = load('reports');
const period = { startDate: '2025-03-29', endDate: '2025-03-30', days: 2 };
const request = (query = '', body) =>
  new Request(
    'https://example.test/stock?' + query,
    body ? { method: 'POST', body: JSON.stringify(body) } : {},
  );
function api(rpc, session = { user: { id: 'owner' } }) {
  return load('stock-handler', {
    'next-auth': { getServerSession: async () => session },
    '@/lib/auth/options': {},
    '@/lib/utils/uuid': { ensureUUID: (s) => s },
    '@/lib/supabase/server': { createSupabaseAdminClient: () => ({ rpc }) },
    './reports': reports,
  }).stockRequest;
}

test('complete owner-scoped reports above row limits use stable paging and full protected CSV', async () => {
  const rows = Array.from({ length: 1051 }, (_, i) => [String(i), 'Product ' + i, 'A', i, 'In stock', 100]);
  rows[1050][1] = '=123, "x"';
  const handler = api(async (name, args) => {
    assert.equal(name, 'get_stock_insights');
    assert.equal(args.p_user_id, 'owner');
    assert.equal(args.p_competitor_id, null);
    assert.equal(args.p_brand, '100% A');
    return {
      data: {
        fields: ['product_id', 'product_name', 'brand', 'current_stock', 'availability', 'current_price'],
        rows,
      },
    };
  });
  const query = 'brand_filter=100%25+A&page=22&competitor_id=all';
  const response = await handler(request(query), 'current-stock');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /private, no-store/);
  const report = await response.json();
  assert.equal(report.data.length, 1);
  assert.equal(report.data[0].product_id, '0');
  assert.equal(report.summary.productsInStock, 1051);
  assert.equal(report.summary.avgStockLevel, 525);
  const file = await handler(request(query, { format: 'csv' }), 'current-stock');
  assert.equal(file.headers.get('x-total-rows'), '1051');
  const lines = (await file.text()).trim().split('\r\n');
  assert.equal(lines.length, 1052);
  assert.ok(lines[1].startsWith(`"'=123, ""x"""`));
});

test('missing stock and prices stay unknown and status filtering preserves all modal counts', () => {
  const listings = [
    { product_id: 'p', competitor_id: '1', availability: 'In stock', current_stock: null, current_price: 2 },
    { product_id: 'p', competitor_id: '2', availability: 'Pre-order', current_stock: null, current_price: 1 },
    {
      product_id: 'p',
      competitor_id: '3',
      availability: 'Unknown',
      current_stock: null,
      current_price: null,
    },
    {
      product_id: 'p',
      competitor_id: '4',
      availability: 'Out of stock',
      current_stock: 0,
      current_price: null,
    },
  ];
  const result = reports.report(
    'brand-products',
    listings,
    period,
    new URLSearchParams('stock_status=in_stock'),
  );
  assert.equal(result.total, 1);
  assert.equal(result.summary.totalProducts, 4);
  assert.equal(result.summary.productsOutOfStock, 1);
  assert.equal(result.summary.preorderProducts, 1);
  const future = reports.report('brand-products', listings, period, new URLSearchParams('stock_status=pre-order'));
  assert.equal(future.total, 1);
  assert.equal(future.data[0].availability, 'Lead time / upcoming');
  assert.equal(listings[1].availability, 'Pre-order');
  assert.equal(result.summary.unknownProducts, 1);
  assert.equal(result.summary.totalInventoryValue, null);
  assert.equal(result.data[0].current_stock, null);
});

test('daily averages include quiet days, price buckets use weighted units and distinct products', () => {
  const data = [
    { product_id: '1', brand: 'Lamp', total_sold: 2, total_revenue: 200, priced_units: 2, bucket: 1 },
    { product_id: '1', brand: 'Lamp', total_sold: 1, total_revenue: 800, priced_units: 1, bucket: 2 },
    { product_id: '2', brand: 'Light', total_sold: 5, total_revenue: null, priced_units: 0, bucket: 0 },
  ];
  const ranges = reports.report('price-ranges', data, period, new URLSearchParams());
  assert.equal(ranges.summary.totalProducts, 2);
  assert.equal(ranges.summary.totalSales, 8);
  assert.equal(ranges.summary.avgPriceOverall, 1000 / 3);
  assert.equal(ranges.summary.avgDailyRevenue, 500);
  assert.equal(ranges.summary.pricedUnits, 3);
  const sales = reports.report('sales-detail', data, period, new URLSearchParams());
  assert.equal(sales.data.find((x) => x.bucket === 2).avg_daily_sales, 0.5);
  assert.equal(sales.data.find((x) => x.bucket === 0).total_revenue, null);
});

test('invalid input, absent session and missing data sources fail explicitly, including on export', async () => {
  let reads = 0;
  const rpc = async () => {
    reads++;
    return { error: { code: 'timeout', message: 'private database details' } };
  };
  assert.equal((await api(rpc, null)(request(), 'sales')).status, 401);
  for (const query of [
    'start_date=2025-02-31',
    'end_date=2025-02-01&start_date=2025-02-02',
    'competitor_id=bad',
    'page=0',
    'dead_stock_days=0',
  ]) {
    assert.equal((await api(rpc)(request(query), 'sales')).status, 400);
  }
  assert.equal(reads, 0);
  const response = await api(rpc)(request('', { format: 'csv' }), 'turnover');
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /private database/);
});
