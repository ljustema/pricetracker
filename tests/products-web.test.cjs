const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');

function load(path, imports = {}, globals = {}) {
  const source = fs.readFileSync('src/' + path, 'utf8');
  const compiled = ts.transpileModule(source, {
    fileName: path,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const context = {
    exports: {}, URLSearchParams, Headers, console: { log() {}, error() {} },
    require(name) {
      if (name === 'react' || name === 'react/jsx-runtime') return require(name);
      if (name in imports) return imports[name];
      throw new Error('Unexpected import: ' + name);
    },
    ...globals,
  };
  vm.runInNewContext(compiled, context, { filename: path });
  return context.exports;
}

const filters = load('app/app-routes/products/product-filters.ts');
const offers = load('components/products/competitor-price.tsx');
const { refreshState } = load('components/products/price-refresh.ts');
const observations = load('app/api/products/price-observations.ts');

function api(route, database, session = { user: { id: 'owner' } }) {
  const { POST } = load('app/api/products/' + route, {
    'next/server': { NextResponse: Response },
    'next-auth': { getServerSession: async () => session },
    '@/lib/auth/options': {},
    '@/lib/supabase/server': { createSupabaseAdminClient: () => database },
    '@/lib/utils/uuid': { ensureUUID: id => id },
    './price-observations': observations,
  });
  return body => POST({ json: async () => body });
}

const product = { id: 'item', name: 'Light, "a"', our_retail_price: 199.5, is_active: true };

test('combined matching filters reset pagination and list/export preserve the same selections', async () => {
  for (const selection of ['our_products_with_competitor_prices', 'our_products_with_supplier_prices']) {
    const query = filters.updateProductFilters(
      'page=5&view=table&brand=Lights&competitor=a,b&competitor=c&supplier=s&itemsPerPage=64',
      { [selection]: true },
    );
    const params = new URLSearchParams(query);
    assert.equal(params.has('page'), false);
    assert.equal(params.get('view'), 'table');
    const chosen = filters.readProductFilters(params, [{ name: 'Lights', id: 'brand-id' }]);
    assert.equal(chosen.itemsPerPage, 64);
    assert.equal(chosen.brand, 'brand-id');
    const calls = [];
    const db = { rpc: async (name, args) => {
      if (name === 'get_products_filtered') calls.push(JSON.parse(JSON.stringify(args)));
      return { data: { data: [], totalCount: 0 } };
    }};
    assert.equal((await api('route.ts', db)(filters.productRequest(chosen))).status, 200);
    assert.equal((await api('csv-export/route.ts', db)(filters.exportRequest(chosen))).status, 200);
    assert.equal(calls[0].p_page_size, 64);
    assert.equal(calls[0].p_is_active, null);
    assert.equal(calls[0]['p_' + selection], true);
    assert.deepEqual(calls[0].p_competitor_ids, ['a', 'b', 'c']);
    assert.deepEqual(calls[0].p_supplier_ids, ['s']);
    assert.deepEqual(calls[0], { ...calls[1], p_page_size: 64 });
  }
});

test('API verifies the exact displayed price per product and store, never using change dates', async () => {
  let query;
  const db = {
    rpc: async (name, args) => {
      if (name === 'get_products_filtered') query = args;
      return { data: { data: [{
        ...product,
        competitor_prices: [
          { competitor_id: 'a', new_competitor_price: '100.00' },
          { competitor_id: 'b', new_competitor_price: 90 },
          { competitor_id: 'b', new_competitor_price: 95, changed_at: '2026-12-22' },
          { competitor_id: 'c', new_competitor_price: 0 },
        ],
        source_prices: [{ supplier_id: 's', supplier_price: 22, supplier_name: 'Supplier' }],
      }], totalCount: 1 } };
    },
    from: table => {
      assert.equal(table, 'competitor_price_observations');
      return {
        select() { return this; },
        eq(name, value) { assert.equal(name, 'user_id'); assert.equal(value, 'owner'); return this; },
        in(name, ids) { assert.equal(name, 'product_id'); assert.deepEqual([...ids], ['item']); return this; },
        order() { return this; },
        range: async () => ({ data: [
          { product_id: 'item', competitor_id: 'a', price: 100, verified_at: 'verified' },
          { product_id: 'item', competitor_id: 'b', price: 90, verified_at: 'wrong-price' },
        ] }),
      };
    },
  };
  const post = api('route.ts', db);
  assert.equal((await post({ page: 0 })).status, 400);
  const response = await post({ isActive: true });
  assert.equal(query.p_is_active, true);
  const { data: [item] } = await response.json();
  assert.deepEqual(item.competitor_prices, { a: 100, b: 95 });
  assert.deepEqual(item.competitor_verified_at, { a: 'verified' });
  assert.equal(offers.getCompetitorPrice(item, 's'), undefined);
  assert.equal(offers.getCompetitorPrice(item, 'a-extra'), undefined);
  assert.equal(offers.getCompetitorPrice(item, 'a'), 100);
});

test('price badges accept the exact 72-hour boundary and flag old, absent and future observations', () => {
  const now = Date.parse('2026-12-23T12:00:00Z');
  assert.equal(offers.priceAge('2026-12-20T12:00:00Z', now), 'fresh');
  assert.equal(offers.priceAge('2026-12-20T11:59:59Z', now), 'stale');
  for (const value of [undefined, 'invalid', '2026-12-23T12:00:01Z']) {
    assert.equal(offers.priceAge(value, now), 'unverified');
  }
});

test('manual export splits truncated batches and never fills in a competitor price with our price', async () => {
  const pages = [];
  const db = { rpc: async (name, args) => {
    if (name === 'get_products_filtered') return { data: { totalCount: 2, data: [product, { ...product, id: 'other' }] } };
    assert.equal(name, 'get_latest_competitor_prices_batch');
    const ids = args.p_product_ids;
    pages.push(ids.join(','));
    if (ids.length > 1) return { count: 4, data: [] };
    const base = { product_id: ids[0] };
    return { data: [
      { ...base, competitor_id: 'a', source_name: 'A-B', new_competitor_price: null, new_our_retail_price: 399 },
      { ...base, competitor_id: 'b', source_name: 'A B', new_competitor_price: 120.5 },
      { ...base, integration_id: 'our', source_name: 'Us', new_our_retail_price: 399 },
    ] };
  }};
  const response = await api('csv-export/route.ts', db)({ includeCompetitorPrices: true });
  assert.equal(response.status, 200);
  assert.deepEqual(pages, ['item,other', 'item', 'other']);
  const csv = await response.text();
  assert.doesNotMatch(csv, /399|competitor_price_Us/);
  const [header, first, second] = csv.trim().split('\n');
  assert.match(header, /competitor_price_A_B,competitor_price_A_B_b$/);
  for (const row of [first, second]) {
    assert.match(row, /^"Light, ""a"""/);
    assert.match(row, /,,"120,5"$/);
  }
});

test('manual CSV rejects missing pages, duplicate products and failed supplemental queries', async () => {
  for (const rows of [[product], [product, product]]) {
    const db = { rpc: async () => ({ data: { data: rows, totalCount: 2 } }) };
    assert.equal((await api('csv-export/route.ts', db)({})).status, 500);
  }
  for (const option of ['includeCompetitorPrices', 'includeSupplierPrices', 'includeCompetitorStock', 'includeSupplierStock']) {
    const db = { rpc: async name => name === 'get_products_filtered'
      ? { data: { data: [product], totalCount: 1 } } : { error: { message: 'RPC failed' } } };
    assert.equal((await api('csv-export/route.ts', db)({ [option]: true })).status, 500);
  }
});

test('refresh waits for DB acknowledgement and ignores previous completions, including during queue delays', async () => {
  const previous = { last_refresh_completed_at: 'old', updated_at: 'before' };
  const db = {
    from: () => ({ select() { return this; }, eq() { return this; }, maybeSingle: async () => ({ data: previous }) }),
    rpc: async () => ({ error: { message: 'not accepted' } }),
  };
  const post = api('refresh-prices/route.ts', db);
  assert.equal((await post()).status, 500);
  db.rpc = async () => ({ data: [{ success: true }] });
  const result = await post();
  assert.equal(result.status, 202);
  const baseline = await result.json();
  const idle = { ...previous, is_refreshing: false };
  assert.equal(refreshState(baseline, idle), 'pending');
  assert.equal(refreshState(baseline, { ...idle, is_refreshing: true }), 'pending');
  assert.equal(refreshState(baseline, { ...idle, last_error: 'error', updated_at: 'after' }), 'failed');
  assert.equal(refreshState(baseline, { ...idle, last_refresh_completed_at: 'new' }), 'complete');
  assert.throws(() => refreshState(baseline, null));
});

test('all product list routes require an authenticated user ID', async () => {
  for (const route of ['route.ts', 'csv-export/route.ts', 'refresh-prices/route.ts']) {
    assert.equal((await api(route, {}, { user: {} })({})).status, 401);
  }
});

async function mount(t) {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<div id="app"></div>', { url: 'https://example.test/app-routes/products' });
  global.window = dom.window;
  global.document = window.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.getElementById('app');
  const root = require('react-dom/client').createRoot(container);
  t.after(async () => {
    await React.act(async () => root.unmount());
    dom.window.close();
    delete global.window;
    delete global.document;
    delete global.IS_REACT_ACT_ENVIRONMENT;
  });
  return { root, container };
}

test('scraper widget schedules one poll per update, exposes queue cancellation and stops polling after stop', async t => {
  const { root, container } = await mount(t);
  let requests = 0;
  let stops = 0;
  const timers = new Set();
  const statuses = [];
  const completed = [];
  const { default: Progress } = load('components/scrapers/scraper-run-progress.tsx', {
    'next/dynamic': { default: () => () => null },
    '../ui/dialog': { Dialog: () => null, DialogContent: 'div', DialogHeader: 'div', DialogTitle: 'div', DialogTrigger: 'div' },
    '../ui/button': { Button: 'button' },
    'lucide-react': require('lucide-react'),
    '@/lib/services/scraper-client-service': { ScraperClientService: {
      async getScraperRunStatus() {
        requests++;
        return { status: stops ? 'stopped' : 'pending', productCount: 0, progressMessages: [], elapsedTime: 0, isComplete: false };
      },
      async stopScraperRun() { stops++; },
    } },
  }, {
    setTimeout(callback) { timers.add(callback); return callback; },
    clearTimeout(callback) { timers.delete(callback); },
  });
  await React.act(async () => root.render(React.createElement(Progress, {
    scraperId: 's', runId: 'r', onStatus: status => statuses.push(status), onComplete: ok => completed.push(ok),
  })));
  assert.match(container.textContent, /Scrape queued/);
  assert.equal(requests, 1);
  assert.equal(timers.size, 1);
  await React.act(async () => container.querySelector('button').click());
  assert.equal(stops, 1);
  assert.equal(requests, 2);
  assert.match(container.textContent, /Scrape stopped/);
  assert.deepEqual(completed, [false]);
  assert.deepEqual(statuses, ['pending', 'stopped']);
  assert.equal(timers.size, 0);
});

test('scraper progress keeps page counts separate from products and confirms completion only after success', async t => {
  const { root, container } = await mount(t);
  const timers = new Set();
  const completed = [];
  let snapshot;
  const { default: Progress } = load('components/scrapers/scraper-run-progress.tsx', {
    'next/dynamic': { default: () => () => null },
    '../ui/dialog': { Dialog: () => null, DialogContent: 'div', DialogHeader: 'div', DialogTitle: 'div', DialogTrigger: 'div' },
    '../ui/button': { Button: 'button' },
    'lucide-react': require('lucide-react'),
    '@/lib/services/scraper-client-service': { ScraperClientService: { async getScraperRunStatus() { return snapshot; } } },
  }, {
    setTimeout(callback) { timers.add(callback); return callback; },
    clearTimeout(callback) { timers.delete(callback); },
  });
  const render = async (status, overrides = {}) => {
    snapshot = {
      status, productCount: 5571, currentPhase: 2, currentBatch: 14642, totalBatches: 14642,
      progressMessages: [], elapsedTime: 900000, isComplete: false, errorMessage: null, ...overrides,
    };
    await React.act(async () => root.render(React.createElement(Progress, {
      scraperId: 's', runId: 'r', onComplete: (ok, count) => completed.push([ok, count]),
    })));
    return container.textContent;
  };
  const percentage = () => container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow');
  assert.match(await render('running', { currentBatch: 7321 }), /7321 of 14642/);
  assert.equal(percentage(), '50');
  assert.match(container.textContent, /Products found:\s*5571/);
  assert.doesNotMatch(container.textContent, /5571 of 14642/);
  await render('running', { currentBatch: 2, totalBatches: 8, productCount: 30 });
  assert.equal(percentage(), '25');
  await render('running', { currentBatch: 14641 });
  assert.equal(percentage(), '99');
  assert.match(await render('running'), /Waiting for the final result/);
  assert.equal(percentage(), undefined);
  assert.equal(timers.size, 1);
  assert.deepEqual(completed, []);

  assert.match(await render('completed'), /Scrape completed successfully/);
  assert.equal(percentage(), '100');
  assert.match(container.textContent, /Pages or items processed:\s*14642 of 14642/);
  assert.match(container.textContent, /Products found:\s*5571/);
  assert.equal(timers.size, 0);
  assert.deepEqual(completed, [[true, 5571]]);

  // The final sample can be missing on scrapers that report every tenth page.
  assert.match(await render('success', { currentBatch: 14640 }), /Last reported progress:\s*14640 of 14642/);
  assert.equal(percentage(), undefined);
  assert.match(await render('completed', { totalBatches: null, productCount: 0 }), /Scrape completed successfully/);
  assert.doesNotMatch(container.textContent, / of |NaN/);
  for (const status of ['partial', 'failed', 'stopped', 'cancelled']) {
    assert.doesNotMatch(await render(status), /100%|completed successfully/);
    assert.equal(percentage(), undefined);
    assert.equal(timers.size, 0);
    assert.deepEqual(completed.at(-1), [false, 5571]);
  }
});

test('changing filters cancels old responses, preserves new products and does not reload prices for a view change', async t => {
  const { root, container } = await mount(t);
  const pending = [];
  const params = new URLSearchParams();
  const empty = { default: () => null };
  const { default: Products } = load('app/app-routes/products/products-content.tsx', {
    'next/navigation': { useSearchParams: () => params },
    '@/hooks/useCurrencyFormatter': { useCurrencyFormatter: () => ({ formatPrice: String, isLoading: false }) },
    './product-filters': filters,
    '@/components/products/product-card': { default: ({ product }) => product.name },
    '@/components/products/products-table': { default: ({ products }) => products[0].name },
    './products-filter': empty,
    './view-toggle': empty,
    '@/components/ui/pagination': empty,
    '@/components/ui/pagination-size-selector': empty,
  }, {
    AbortController, setTimeout, clearTimeout,
    fetch: (url, init) => url.endsWith('/stock/batch') ? Promise.resolve(Response.json([])) :
      new Promise(resolve => pending.push({ resolve, signal: init.signal })),
  });
  const render = () => React.act(async () => root.render(React.createElement(Products, {
    complexFilters: filters.readProductFilters(params, []), initialCompetitors: [], initialBrands: [], initialSuppliers: [],
  })));
  const response = name => Response.json({ totalCount: 1, data: [{ id: 'item', name }] });
  await render();
  params.set('search', 'Second');
  await render();
  assert.equal(pending[0].signal.aborted, true);
  await React.act(async () => pending[1].resolve(response('Second')));
  await React.act(async () => pending[0].resolve(response('First')));
  assert.match(container.textContent, /Second/);
  assert.doesNotMatch(container.textContent, /First/);
  params.set('view', 'table');
  await render();
  assert.equal(pending.length, 2);
  assert.match(container.textContent, /Second/);
});

test('latest price fallback respects owner and product holds without filtering history or rechecking RPC results', async () => {
  const first = { product_id: 'item', competitor_id: 'a', new_competitor_price: 499 };
  const visible = { product_id: 'item', competitor_id: 'b', new_competitor_price: 590 };
  const own = { product_id: 'item', integration_id: 'integration', new_our_retail_price: 620 };
  const history = [first, visible, own, { ...first, new_competitor_price: 599 }];
  let holds = { data: [{ competitor_id: 'a' }], count: 1 };
  let holdQueries = 0;
  const db = {
    from(table) {
      if (table === 'price_changes_competitors') return {
        select() { return this; }, eq() { return this; }, order: async () => ({ data: history }),
      };
      assert.equal(table, 'competitor_price_holds');
      holdQueries++;
      return {
        select(column, options) {
          assert.equal(column, 'competitor_id');
          assert.equal(options.count, 'exact');
          return this;
        },
        eq(key, value) {
          if (key === 'user_id') { assert.equal(value, 'owner'); return this; }
          assert.equal(key, 'product_id');
          assert.equal(value, 'item');
          return holds;
        },
      };
    },
    rpc: async name => ({ data: name === 'get_product_price_history' ? history : [visible, own] }),
  };
  const { getLatestCompetitorPrices, getProductPriceHistory } = load('lib/services/product-service.ts', {
    '@/lib/supabase/server': { createSupabaseAdminClient: () => db },
    '@/lib/utils/uuid': { ensureUUID: id => id },
    './brand-service': {},
  });
  const latest = async () => Array.from(await getLatestCompetitorPrices('owner', 'item'));
  assert.deepEqual(await latest(), [visible, own]);
  assert.deepEqual(Array.from(await getProductPriceHistory('owner', 'item')), history);
  assert.equal(holdQueries, 0);
  db.rpc = async () => ({ error: { message: 'fallback' } });
  assert.deepEqual(await latest(), [visible, own]);
  holds = { data: [], count: 0 };
  assert.deepEqual(await latest(), [first, visible, own]);
  holds = { data: [], count: 1 };
  assert.deepEqual(await latest(), [own]);
  holds = { error: { message: 'unavailable' } };
  assert.deepEqual(await latest(), [own]);
});
