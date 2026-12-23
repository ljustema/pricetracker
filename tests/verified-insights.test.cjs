const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const ts = require('typescript');

function loadRoute(endpoint, rpc, authenticated = true) {
  function compile(path) {
    const source = fs.readFileSync('src/app/api/insights/' + path + '.ts', 'utf8');
    const js = ts.transpileModule(source, {compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }}).outputText;
    const context = {
      exports: {}, URL, console: { time() {}, timeEnd() {}, error() {} },
      require(name) {
        if (name.endsWith('/trends')) return compile('brand-analysis/trends');
        if (name.endsWith('/csv')) return compile('brand-analysis/csv');
        if (name === 'next/server') return { NextResponse: Response };
        if (name === 'next-auth') return { getServerSession: async () => authenticated ? {user: {id: 'owner'}} : null };
        if (name.endsWith('/uuid')) return { ensureUUID: id => id };
        if (name.endsWith('/server')) return { createSupabaseAdminClient: () => ({rpc}) };
        if (name.endsWith('/options')) return {};
        throw new Error('Unexpected dependency ' + name);
      }
    };
    vm.runInNewContext(js, context);
    return context.exports;
  }
  return compile(endpoint + '/route');
}
const post = (body) => new Request('https://example.test/', {method: 'POST', body: JSON.stringify(body)});
test('price matching CSV includes the complete verified list, EAN, escaped fields and verification times', async () => {
  const calls = [];
  const route = loadRoute('competitor-analysis/priority-products', (name, args) => {
    assert.equal(name, 'get_fresh_price_matching_export');
    assert.equal(args.p_user_id, 'owner');
    assert.equal(args.p_mode, 'priority');
    calls.push(args.p_offset);
    return { data: Array.from({length: Math.min(args.p_limit, 1002 - args.p_offset)}, (_, i) => ({
      product_id: String(i + args.p_offset), product_name: 'Desk "Lamp"\nWhite', product_ean: '00123',
      product_sku: '=formula', competitor_price_verified_at: '2026-12-23T05:30:20Z'
    })) };
  });
  const result = await route.POST(post({limit: 'all', format:'csv', user_id: 'other'}));
  assert.equal(result.status, 200);
  assert.deepEqual(calls, [0,1000]);
  const lines = (await result.text()).split('\n');
  assert.equal(lines.length, 1003);
  assert.match(lines[0], /Brand,EAN,Our Price/);
  assert.match(lines[1], /"Desk ""Lamp"" White","'=formula","","00123"/);
  assert.match(lines[1002], /2026-12-23T05:30:20Z/);
});
test('a concurrent reorder or an unauthenticated request cannot download a partial file', async () => {
  const duplicate = () => ({data:[{product_id:'a'}, {product_id:'a'}]});
  const route = loadRoute('competitor-analysis/priority-products', duplicate);
  assert.equal((await route.POST(post({}))).status, 409);
  const unauthorized = loadRoute('competitor-analysis/priority-products', duplicate, false);
  assert.equal((await unauthorized.POST(post({}))).status, 401);
});
test('brand dropdown and competitiveness use full aggregated counts and keep the original ranking', async () => {
  const market = { brands: [{name:'One',product_count:1100}], brand_comparison: [
    {brand_name:'One', total_products_with_prices:1100, market_dominance_percentage:90},
    {brand_name:'Two', total_products_with_prices:5, market_dominance_percentage:20}
  ] };
  const rpc = (name, args) => {
    assert.equal(name, 'insight_current_market');
    assert.equal(args.p_user_id, 'owner');
    if (args.p_competitor_ids) assert.equal(args.p_competitor_ids[0], 'shop');
    return {data: market};
  };
  const req = new Request('https://example.test/?competitor_id=shop');
  const list = await loadRoute('brand-analysis/brands', rpc).GET(req);
  assert.equal((await list.json()).data[0].product_count, 1100);
  const comparison = await loadRoute('brand-analysis/competitiveness', rpc).GET(req);
  const result = await comparison.json();
  assert.equal(result.data[0].brand_name, 'One');
  assert.equal(result.summary.top_performing_brand, 'One');
  assert.equal(result.summary.worst_performing_brand, 'Two');
});
test('brand export uses the displayed competitor and threshold, escaping CSV text', async () => {
  const rpc = (name, args) => {
    assert.equal(name, 'insight_brand_opportunities');
    assert.equal(args.p_competitor_id, 'shop');
    assert.equal(args.p_min_products, 50);
    return {data: {opportunities:[{brand_name:'Light, "Plus"',competitor_product_count:65}]}};
  };
  const route = loadRoute('brand-analysis/brands-without-prices', rpc);
  const get = await route.GET(new Request('https://example.test/?competitor_id=shop'));
  assert.equal((await get.json()).data[0].competitor_product_count, 65);
  const result = await route.POST(post({competitor_id:'shop'}));
  assert.match(await result.text(), /"Light, ""Plus""",65/);
});
test('price trends exclude zero-coverage snapshots and reject reversed dates', async () => {
  for (const endpoint of ['competitor-analysis/price-trends','brand-analysis/price-trends']) {
    const route = loadRoute(endpoint, () => ({data:[{total_products:0},{total_products:12, cheapest_percentage:25}]}));
    const valid = await route.GET(new Request('https://example.test/'));
    assert.equal((await valid.json()).data.length, 1);
    const invalid = await route.GET(new Request('https://example.test/?start_date=2026-06-02&end_date=2026-06-01'));
    assert.equal(invalid.status, 400);
  }
});

test('trend pagination continues after 1,000 days and reuses the filter', async () => {
  const date = i => new Date(Date.UTC(2020,0,1+i)).toISOString().slice(0,10);
  const rows = Array.from({length:1001}, (_, i) => ({snapshot_date:date(i),total_products:10}));
  const route = loadRoute('brand-analysis/price-trends', (name,args) => {
    assert.equal(args.p_brand_filter, 'Desk');
    return {data: rows.filter(row => row.snapshot_date >= args.p_start_date).slice(0,1000)};
  });
  const result = await route.GET(new Request('https://example.test/?start_date=' + date(0) + '&end_date=' + date(1000) + '&brand_filter=Desk'));
  const all = await result.json();
  assert.equal(all.data.length, 1001);
  assert.equal(all.data[1000].snapshot_date, date(1000));
});
