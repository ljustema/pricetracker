const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function loadRoute(rows = [], error = null, morning = null) {
  const calls = [];
  const client = { rpc: async (name, params) => {
    calls.push({ name, params });
    if (name === 'validate_api_key') return { data: [{ is_valid: true, user_id: 'owner' }] };
    if (name === 'price_matching_morning_status_v2') return { data: morning };
    if (name === 'get_fresh_price_matching_export' || name === 'get_morning_price_matching_export') {
      if (typeof error === 'function') return error(name, params);
      return error ? { error } : { data: rows.slice(params.p_offset, params.p_offset + params.p_limit) };
    }
    return { data: null };
  }};
  class NextResponse extends Response {
    static json(value, options) { return new Response(JSON.stringify(value), { ...options, headers: { ...options?.headers, 'content-type': 'application/json' } }); }
  }
  const source = fs.readFileSync('src/app/api/external/price-matching-csv/route.ts', 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = { exports: {}, Headers, URL, console: { log() {}, error() {} }, require(name) {
    if (name === 'next/server') return { NextResponse };
    if (name === '@/lib/supabase/server') return { createSupabaseAdminClient: () => client };
    if (name === '@/lib/utils/uuid') return { ensureUUID: value => value };
    throw new Error(`Unexpected import: ${name}`);
  }};
  vm.runInNewContext(compiled, context);
  return { get: context.exports.GET, calls };
}
function request(query = '', authenticated = true) {
  return new Request(`https://example.test/api/external/price-matching-csv${query}`, { headers: authenticated ? { authorization: 'Bearer test-key' } : {} });
}
const product = {
  product_id: 'p1', product_name: 'Fixture', product_sku: 'ABC', product_ean: '123', product_brand: 'Brand',
  our_price: 200, lowest_competitor_price: 150, competitor_count: 1,
  most_competitive_competitor_name: 'Competitor', competitor_price_verified_at: '2026-11-12T10:00:00+00:00',
};

test('both modes use only the freshness RPC and export acquisition time', async () => {
  for (const mode of ['priority', 'coverage']) {
    const route = loadRoute([product]);
    const response = await route.get(request(`?mode=${mode}`));
    assert.equal(response.status, 200);
    const csv = await response.text();
    assert.match(csv, /Competitor Price Verified At/);
    assert.match(csv, /"2026-11-12T10:00:00\+00:00"/);
    const calls = route.calls.filter(call => call.name === 'get_fresh_price_matching_export');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].params.p_mode, mode);
    assert.equal(route.calls.some(call => /get_priority_products|get_price_matching_coverage/.test(call.name)), false);
  }
});
test('all expired prices produce a valid empty CSV snapshot', async () => {
  const route = loadRoute();
  const response = await route.get(request());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-total-rows'), '0');
  assert.equal((await response.text()).split('\n').length, 1);
});
test('a missing migration fails closed without legacy fallback', async () => {
  const route = loadRoute([], { code: 'PGRST202' });
  const response = await route.get(request());
  assert.equal(response.status, 501);
  assert.match((await response.json()).error, /Fresh-price export/);
  assert.equal(route.calls.filter(call => call.name === 'get_fresh_price_matching_export').length, 1);
});
test('pagination preserves freshness RPC and mode for every batch', async () => {
  const route = loadRoute(Array.from({ length: 1001 }, (_, index) => ({ ...product, product_id: String(index), product_sku: String(index) })));
  const response = await route.get(request('?mode=coverage'));
  assert.equal(response.headers.get('x-total-rows'), '1001');
  const calls = route.calls.filter(call => call.name === 'get_fresh_price_matching_export');
  assert.deepEqual(calls.map(call => call.params.p_offset), [0, 1000]);
  assert.equal(calls.every(call => call.params.p_mode === 'coverage'), true);
});
test('unauthenticated requests remain unauthorized', async () => {
  const route = loadRoute([product]);
  assert.equal((await route.get(request('', false))).status, 401);
  assert.equal(route.calls.length, 0);
});
test('coverage preserves zero differences and quotes all text columns', async () => {
  const route = loadRoute([{ ...product, product_sku: '01"AB,4', product_ean: '000"44',
    lowest_competitor_price: 200, price_difference: 0, price_difference_percentage: 0 }]);
  const response = await route.get(request('?mode=coverage'));
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.match(await response.text(), /"01""AB,4","Brand","000""44",200,200,0,0,1,/);
});
test('a concurrent reorder producing duplicate product IDs fails without sending partial CSV', async () => {
  const rows = Array.from({length: 1000}, (_, i) => ({...product, product_id: 'p' + i}));
  const route = loadRoute([...rows, product]);
  const response = await route.get(request('?mode=coverage'));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).retryable, true);
});

const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' }).format(new Date());
test('morning status uses the key owner and never downloads product data', async () => {
  const state = { ready: false, day, reason: 'scraping' };
  const route = loadRoute([product], null, state);
  const response = await route.get(request('?morning=status&user_id=someone'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), state);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(route.calls.at(-1).name, 'price_matching_morning_status_v2');
  assert.equal(route.calls.at(-1).params.p_user_id, 'owner');
  assert.equal((await route.get(request('?morning=status', false))).status, 401);
});
test('scheduled downloads fail closed while waiting or when status is missing or stale', async () => {
  for (const state of [null, { ready: false, day }, { ready: true, day: '2000-01-01' }, { ready: 'true', day }, { ready: true, day }, { ready: true, day, selection_id: ' ' }]) {
    const route = loadRoute([product], null, state);
    const response = await route.get(request('?morning=required'));
    assert.equal(response.status, 503);
    assert.equal(route.calls.some(c => c.name.endsWith('price_matching_export')), false);
  }
  assert.equal((await loadRoute().get(request('?morning=skip'))).status, 400);
});
test('only approved nonempty morning exports carry the shop date', async () => {
  const route = loadRoute([product], null, { ready: true, day, selection_id: "server-selection" });
  const result = await route.get(request('?mode=coverage&morning=required'));
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('x-price-matching-day'), day);
  assert.equal(result.headers.get('x-total-rows'), '1');
  assert.equal((await route.get(request())).headers.get('x-price-matching-day'), null);
  const empty = loadRoute([], null, { ready: true, day, selection_id: "server-selection" });
  assert.equal((await empty.get(request('?morning=required'))).status, 503);
});
test('line breaks in a title cannot create additional physical CSV rows', async () => {
  const route = loadRoute([{ ...product, product_name: 'Desk\r\nLamp' }], null, { ready: true, day, selection_id: "server-selection" });
  const result = await route.get(request('?mode=coverage&morning=required'));
  const csv = await result.text();
  assert.equal(csv.split('\n').length, 2);
  assert.match(csv, /"Desk Lamp"/);
});
test('partial morning uses only server-approved sources on all pages', async () => {
  const rows = Array.from({length: 1001}, (_, i) => ({...product, product_id: 'p' + i}));
  const route = loadRoute(rows, null, { ready: true, day, daily_ready: 5, daily_count: 6, selection_id: 'accepted' });
  const result = await route.get(request('?mode=coverage&morning=required&selection_id=unknown'));
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('x-total-rows'), '1001');
  const pages = route.calls.filter(c => c.name.endsWith('price_matching_export'));
  assert.deepEqual(pages.map(c => c.params.p_offset), [0,1000]);
  assert.ok(pages.every(c => c.name === 'get_morning_price_matching_export'
    && c.params.p_selection_id === 'accepted' && c.params.p_user_id === 'owner'));
});
test('a different selection on the second page invalidates the entire file', async () => {
  const rows = Array.from({length: 1000}, (_, i) => ({...product, product_id: 'p' + i}));
  const route = loadRoute([], (_, params) => params.p_offset ? { error: { code: 'PT409' } } : { data: rows },
    { ready: true, day, selection_id: 'accepted' });
  const result = await route.get(request('?morning=required'));
  assert.equal(result.status, 503);
  assert.equal(result.headers.get('x-price-matching-day'), null);
  assert.equal((await result.json()).retryable, true);
  assert.equal(route.calls.some(c => c.name === 'get_fresh_price_matching_export'), false);
});
