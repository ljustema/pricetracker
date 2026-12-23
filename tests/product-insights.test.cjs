const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

function load(path, imports, globals = {}) {
  const script = ts.transpileModule(fs.readFileSync('src/' + path, 'utf8'), {
    fileName: path,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const context = {
    console: { error() {} }, URL, Response, exports: {},
    require(name) {
      if (name === 'react/jsx-runtime') return require(name);
      if (name === 'next/server') return { NextResponse: Response };
      if (name in imports) return imports[name];
      throw new Error('Unexpected import: ' + name);
    },
    ...globals,
  };
  vm.runInNewContext(script, context);
  return context.exports;
}

function request(db, session = { user: { id: 'owner' } }) {
  const report = load('app/api/insights/products/report.ts', {
    'next-auth': { getServerSession: async () => session },
    '@/lib/auth/options': {},
    '@/lib/supabase/server': { createSupabaseAdminClient: () => db },
    '@/lib/utils/uuid': { ensureUUID: id => id },
  });
  return (route, query = '', params = {}) => {
    const { GET } = load('app/api/insights/' + route + '/route.ts', {
      '../report': report, '../../report': report, '../../products/report': report,
    });
    return GET({ url: 'https://test.invalid/' + route + query }, { params: Promise.resolve(params) });
  };
}

test('insight reports are session-scoped, private and use explicit parameters', async () => {
  const calls = [];
  const get = request({ rpc: async (name, args) => {
    calls.push([name, JSON.parse(JSON.stringify(args))]);
    return { data: { trends: [], products: [{ count: 53 }] } };
  } });
  for (const route of ['dashboard/kpis', 'products/matching-status', 'dashboard/activity', 'products/trends', 'products/sensitivity']) {
    assert.equal((await request({}, null)(route)).status, 401);
    const response = await get(route, '?user_id=someone-else&days=14&limit=50');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    if (route === 'products/sensitivity') assert.deepEqual(await response.json(), { days: 14, products: [{ count: 53 }] });
  }
  assert.deepEqual(calls, [
    ['insights_catalog', { p_user_id: 'owner', p_include_matches: false }],
    ['insights_catalog', { p_user_id: 'owner', p_include_matches: true }],
    ['insights_dashboard_activity', { p_user_id: 'owner', p_limit: 50 }],
    ['insights_product_changes', { p_user_id: 'owner', p_days: 14, p_limit: 50 }],
    ['insights_product_changes', { p_user_id: 'owner', p_days: 14, p_limit: 50 }],
  ]);
});

test('bad filters, missing reports and failed queries cannot look like empty successes', async () => {
  const get = request({});
  for (const query of ['?limit=0', '?days=-1', '?days=30abc', '?days=366', '?limit=100000']) {
    assert.equal((await get('products/trends', query)).status, 400);
  }
  assert.equal((await get('dashboard/activity', '?limit=51')).status, 400);
  assert.equal((await request({ rpc: async () => ({ data: null }) })('dashboard/kpis')).status, 500);
  const failure = await request({ rpc: async () => ({ error: 'internal message' }) })('products/trends');
  assert.equal(failure.status, 500);
  assert.doesNotMatch(await failure.text(), /internal message/);
});

test('product history includes integration prices and fetches past the first 1000 records', async () => {
  const productId = '12345678-9abc-4def-8123-456789abcdef';
  const ranges = [];
  const get = request({ from: () => ({
    select() { return this; }, eq() { return this; }, gte() { return this; }, lte() { return this; },
    order() { return this; }, maybeSingle: async () => ({ data: { id: productId } }),
    range: async (from, to) => {
      ranges.push([from, to]);
      return { data: Array.from({ length: Math.min(to + 1, 1001) - from }, (_, i) =>
        i + from === 1000 ? { integration_id: 'feed', integrations: { name: 'Feed' },
          old_our_retail_price: 50, new_our_retail_price: 60 } : { competitors: { name: 'Shop' },
          old_competitor_price: 1, new_competitor_price: 2 }) };
    },
  }) });
  const result = await get('products/price-history/[productId]', '', { productId });
  const { priceChanges } = await result.json();
  assert.deepEqual(ranges, [[0, 499], [500, 999], [1000, 1499]]);
  assert.equal(priceChanges.length, 1001);
  assert.equal(priceChanges[0].new_price, 2);
  assert.equal(priceChanges[1000].old_price, 50);
  assert.equal(priceChanges[1000].source_name, 'Feed');
});

function tab(name, state, imports, globals) {
  return load('components/insights/tabs/' + name + 'Tab.tsx', {
    react: { useState: () => [state.shift()], useEffect() {} },
    '@/components/ui/card': { Card: 'section', CardTitle: 'h2', CardDescription: 'p', CardHeader: 'header', CardContent: 'div' },
    '@/components/ui/button': { Button: 'button' },
    '@/lib/utils/format': { formatNumber: String, formatCurrency: (value, currency) => value + ' ' + currency },
    ...imports,
  }, globals).default;
}

test('dashboard renders actual retail price and a zero balance with no supplier data', () => {
  const activity = {
    latestCompetitorPriceChanges: [], latestOurRetailPriceChanges: [],
    latestSupplierPriceChanges: [], latestOurWholesalePriceChanges: [],
    latestProducts: [{ id: '1', name: 'Sample', brands: { name: 'Brand' }, our_retail_price: 92, currency_code: 'SEK' }],
    latestStockChanges: [{ id: '2', product_id: '1', products: { name: 'Sample' }, competitors: { name: 'Shop' },
      old_stock_quantity: 4, new_stock_quantity: 0, stock_change_quantity: -4 }],
  };
  const Dashboard = tab('Dashboard', [null, activity], {
    'next/link': { default: 'a' }, '@/components/ui/dialog': {}, '@/components/ui/stock-badge': { StockBadgeCompact: () => null },
  });
  const markup = renderToStaticMarkup(React.createElement(Dashboard));
  assert.match(markup, /Could not load catalog totals/);
  assert.match(markup, /92 SEK/);
  assert.match(markup, /4 → 0/);
  assert.match(markup, /No recent supplier price changes/);
});

test('brand export includes all rows, zeroes, quotes and formula-like text even if prices failed', async () => {
  const rows = Array.from({ length: 1031 }, () => ({
    brand_name: ' =Formula, "Light"', total_products: 1, matched_products: 0, unmatched_products: 1, matching_percentage: 0,
  }));
  let csv;
  let exportRows;
  const Analysis = tab('ProductAnalysis', [null, { total_products: 1031, brand_matching: rows }], {
    recharts: { ResponsiveContainer: () => null, PieChart: 'div', Pie: 'div', Cell: 'div', Tooltip: 'div', Legend: 'div' },
    '@/components/ui/button': { Button: props => { exportRows = props.onClick; return null; } },
  }, {
    Blob, URL: { createObjectURL: blob => { csv = blob; }, revokeObjectURL() {} },
    document: { createElement: () => ({ click() {} }) }, setTimeout: callback => callback(),
  });
  assert.match(renderToStaticMarkup(React.createElement(Analysis)), /Could not load price trends/);
  exportRows();
  const lines = (await csv.text()).split('\r\n');
  assert.equal(lines.length, 1032);
  assert.equal(lines.at(-1), '"\' =Formula, ""Light""",1,0,1,0');
});
