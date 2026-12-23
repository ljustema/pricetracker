const test = require('node:test');
const assert = require('node:assert/strict');
const { IntegrationSyncService } = require('../dist/integration-sync-service');
const { fetchGoogleFeed } = require('../dist/google-feed');

const ljustema = `https://www.ljustema.se/gmerchantcenter${'a'.repeat(32)}.sv.se.SEK.shop1.xml?key=private`;

const timeout = { code: '57014', message: 'canceling statement due to statement timeout' };
const gateway = { code: '504', message: 'Gateway timeout' };
const startedAt = '2026-12-21T09:00:00.123456+00:00';
const item = id => `<item><title>Product ${id}</title><g:gtin>${id}</g:gtin><g:price>42 SEK</g:price></item>`;

async function run(t, { size = 100, extra = '', inserts = [], cleanup = [], missing = 0, rejected = 0, fetchError = false,
  matched = size - rejected, products = [], statsError = null, previous, previousError = null, currency = 'SEK',
  url = 'https://shop.invalid/feed?key=private', lastModified, currentTime = Date.now() } = {}) {
  const calls = [], updates = [], commits = new Set(), cleanups = [], deletes = [], productQueries = [];
  let now = currentTime;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(global, 'setTimeout', fn => queueMicrotask(fn));
  t.mock.method(console, 'log', () => {});
  const items = Array.from({ length: size }, (_, i) => item(i + 1000)).join('') + extra;
  t.mock.method(global, 'fetch', async input => {
    assert.equal(input, url);
    if (fetchError) throw new Error(`Cannot fetch ${url}`);
    return { ok: true, headers: new Headers(lastModified ? { 'Last-Modified': lastModified } : {}), text: async () => `<rss><channel>${items}</channel></rss>` };
  });
  const db = {
    from(table) {
      const filters = {}, or = [];
      let selectOptions, createdSince;
      return {
        select(_, options) { selectOptions = options; return this; },
        eq(key, value) { filters[key] = value; return this; },
        in(key, values) { filters[key] = values; return this; },
        gte(key, value) { if (key === 'created_at') createdSince = value; return this; },
        lt() { return this; },
        or(expression) { or.push(expression); return this; },
        order(key, options) { assert.equal(key, 'completed_at'); assert.equal(options.ascending, false); return this; },
        limit(n) { assert.equal(n, 1); return this; },
        async maybeSingle() {
          if (table === 'user_settings') {
            assert.deepEqual(filters, { user_id: 'user' });
            return { data: { primary_currency: currency } };
          }
          assert.equal(table, 'integration_runs');
          assert.deepEqual(filters, { user_id: 'user', integration_id: 'feed', status: 'completed' });
          assert.deepEqual(or, [
            'configuration->>is_test_run.is.null,configuration->>is_test_run.eq.false',
            'configuration->>manual_upload.is.null,configuration->>manual_upload.eq.false',
          ]);
          return { data: previous ? { products_processed: previous } : null, error: previousError };
        },
        single: async () => ({ data: { api_url: url, platform: 'google-feed' } }),
        update(values) { updates.push(structuredClone(values)); return this; },
        delete() { deletes.push(filters); return this; },
        async insert(rows) {
          assert.equal(table, 'temp_integrations_scraped_data');
          calls.push(rows);
          const { error = null, elapsed = 0, committed = !error } = inserts.shift() ?? {};
          now += elapsed;
          if (committed) rows.forEach(row => commits.add(row.id));
          return { error };
        },
        then(resolve) {
          let count = 0;
          if (table === 'products') {
            productQueries.push({ filters, selectOptions, createdSince, cleanupCalls: cleanups.length });
            if (statsError) return Promise.resolve({ error: statsError }).then(resolve);
            count = products.filter(p => p.created_at >= createdSince &&
              Object.entries(filters).every(([key, value]) => p[key] === value)).length;
          }
          if (table === 'temp_integrations_scraped_data') {
            assert.equal(filters.integration_run_id, 'run');
            count = filters.id ? filters.id.filter(id => commits.has(id)).length
              : commits.size - missing - (filters.status === 'processed' ? rejected : 0);
          }
          return Promise.resolve({ error: null, count }).then(resolve);
        },
      };
    },
    async rpc(name, args) {
      if (name === 'db_now') return { data: startedAt };
      assert.equal(name, 'finalize_google_feed');
      assert.equal(args.p_expected_rows, commits.size);
      cleanups.push(args);
      const error = cleanup.shift();
      if (error instanceof Error) throw error;
      return error ? { error } : { data: [{ cleaned_count: 0, deleted_temp_records: commits.size, updated_timestamps: matched }] };
    },
  };
  const result = await new IntegrationSyncService('user', 'feed', 'run', db).executeSync();
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.ok(!JSON.stringify(updates).includes('private'));
  assert.equal(updates.filter(update => update.started_at).length, 1);
  assert.equal(updates.findLast(update => update.completed_at)?.status, result.success ? 'completed' : 'failed');
  assert.equal(updates.findLast(update => update.last_sync_status)?.last_sync_status, result.success ? 'success' : 'failed');
  return { calls, commits, result, updates, cleanups, deletes, productQueries };
}

test('only finalized Google matches count, excluding other writes, rejected rows and repeat matches', async t => {
  const before = '2026-12-21T08:55:00+00:00';
  const after = '2026-12-21T09:05:00+00:00';
  const product = { user_id: 'user', last_integration_sync_at: startedAt, created_at: after };
  const products = [
    product, { ...product, created_at: startedAt },
    ...Array(96).fill({ ...product, created_at: before }),
    ...Array(800).fill({ ...product, last_integration_sync_at: null }), // concurrent scraper
    { ...product, last_integration_sync_at: before }, // older feed
    { ...product, user_id: 'other' },
  ];
  const { result, updates, productQueries } = await run(t, { rejected: 1, matched: 98, products });
  assert.equal(result.success, true);
  assert.equal(updates.find(u => u.started_at).started_at, startedAt);
  assert.deepEqual(productQueries, [{
    filters: { user_id: 'user', last_integration_sync_at: startedAt },
    selectOptions: { count: 'exact', head: true }, createdSince: startedAt, cleanupCalls: 1,
  }]);
  assert.equal(result.productsProcessed, 100);
  assert.equal(result.productsCreated, 2);
  assert.equal(result.productsUpdated, 96);
  const completed = updates.find(u => u.status === 'completed');
  assert.equal(completed.products_created, 2);
  assert.equal(completed.products_updated, 96);
});

test('a failed statistics read after finalization leaves counts unknown without replaying cleanup', async t => {
  const { result, cleanups, deletes, updates } = await run(t, { statsError: gateway });
  assert.equal(result.success, true);
  assert.equal(cleanups.length, 1);
  assert.equal(deletes.length, 0);
  const completed = updates.find(u => u.status === 'completed');
  assert.equal(completed.products_created, null);
  assert.equal(completed.products_updated, null);
  assert.ok(result.logDetails.some(l => l.phase === 'FEED_STATS_ERROR'));
});

test('shrinks slow calls, keeps cross-batch EAN dedupe, and accepts a small number of rejected rows', async t => {
  const { calls, result, cleanups, updates } = await run(t, {
    size: 203, extra: item(1001), inserts: [{ elapsed: 5100 }], rejected: 1,
  });
  assert.equal(result.success, true);
  assert.equal(result.productsProcessed, 203);
  assert.equal(result.productsCreated, 0);
  assert.equal(result.productsUpdated, 202);
  assert.deepEqual(calls.map(rows => rows.length), [100, 50, 50, 3]);
  assert.equal(new Set(calls.flat().map(row => row.id)).size, 203);
  assert.deepEqual(cleanups, [{ p_integration_run_id: 'run', p_expected_rows: 203 }]);
  assert.ok(updates.filter(update => update.log_details).length < result.logDetails.length);
  assert.deepEqual(updates.at(-1).log_details, result.logDetails);
});

test('splits a confirmed statement timeout in place and keeps the original row objects', async t => {
  const { calls, result, cleanups } = await run(t, { size: 5, inserts: [{ error: timeout }] });
  assert.equal(result.productsProcessed, 5);
  assert.deepEqual(calls.map(rows => rows.length), [5, 3, 2]);
  calls.slice(1).flat().forEach((row, i) => assert.equal(row, calls[0][i]));
  assert.equal(cleanups.length, 1);
});

test('lost insert response retries identical IDs and counts a confirmed replay once', async t => {
  const { calls, result, commits } = await run(t, {
    inserts: [{ error: gateway, committed: true }, { error: { code: '23505', message: 'duplicate key' } }],
  });
  assert.equal(result.success, true);
  assert.equal(calls[0], calls[1]);
  assert.equal(commits.size, 100);
  assert.equal(result.productsProcessed, 100);
});

test('failed second half retains first-half progress and never clears product data', async t => {
  const { calls, result, cleanups, deletes, updates } = await run(t, {
    size: 2, inserts: [{ error: timeout }, {}, ...Array(3).fill({ error: timeout })],
  });
  assert.equal(result.success, false);
  assert.equal(result.productsProcessed, 1);
  assert.equal(updates.findLast(update => update.completed_at).products_processed, 1);
  assert.deepEqual(calls.map(rows => rows.length), [2, 1, 1, 1, 1]);
  assert.equal(cleanups.length, 0);
  assert.deepEqual(deletes, [{ integration_run_id: 'run' }]);
});

for (const options of [{ missing: 1 }, { rejected: 90 }, { size: 0, extra: '<item><g:price>42</g:price></item>' }]) {
  test(`incomplete staging blocks destructive cleanup ${JSON.stringify(options)}`, async t => {
    const { result, cleanups } = await run(t, options);
    assert.equal(result.success, false);
    assert.equal(cleanups.length, 0);
  });
}

test('malformed XML stops before writes or cleanup even when whole product tags exist', async t => {
  const { calls, result, cleanups } = await run(t, {extra: '<item>'});
  assert.equal(result.success, false);
  assert.match(result.errorMessage, /Invalid Google Feed XML/);
  assert.equal(calls.length, 0);
  assert.equal(cleanups.length, 0);
});

test('cleanup retries after an explicit database statement timeout', async t => {
  const { result, cleanups } = await run(t, { cleanup: [timeout] });
  assert.equal(result.success, true);
  assert.equal(cleanups.length, 2);
});

for (const cleanup of [[timeout, timeout], [gateway], [new Error('connection lost')], [{ code: '57014', message: 'user cancel' }]]) {
  test(`cleanup fails safely without replay or removal of evidence: ${cleanup[0].message}`, async t => {
    const { result, cleanups, deletes, productQueries } = await run(t, { cleanup: [...cleanup] });
    assert.equal(result.success, false);
    assert.match(result.errorMessage, /cleanup failed/);
    assert.equal(cleanups.length, cleanup.length);
    assert.equal(deletes.length, 0);
    assert.equal(productQueries.length, 0);
  });
}

test('feed URL stays out of logs even if fetch echoes the source', async t => {
  const { result, cleanups } = await run(t, { fetchError: true });
  assert.equal(result.success, false);
  assert.equal(cleanups.length, 0);
});

test('PrestaShop keeps its staging RPC and retries the full batch', async t => {
  t.mock.method(global, 'setTimeout', fn => queueMicrotask(fn));
  t.mock.method(console, 'log', () => {});
  const calls = [];
  const service = new IntegrationSyncService('user', 'feed', 'run', {
    async rpc(name, args) {
      calls.push({ name, args });
      return { error: calls.length === 1 ? timeout : null };
    },
  });
  service.log = () => {};
  const rows = [{ sku: 'first' }, { sku: 'second' }];
  await service.stageBatchWithRetry(rows, 1, 1);
  assert.deepEqual(calls, Array(2).fill({ name: 'stage_integration_batch', args: { p_rows: rows, p_run_id: 'run' } }));
});

test('valid XML that lost over 5% of the previous full snapshot stops before price writes', async t => {
  const { calls, result, cleanups } = await run(t, { size: 94, previous: 100 });
  assert.equal(result.success, false);
  assert.match(result.errorMessage, /previous full run had 100/);
  assert.equal(calls.length, 0);
  assert.equal(cleanups.length, 0);
});

test('the 95% threshold is inclusive', async t => {
  const { result, cleanups } = await run(t, { size: 95, previous: 100 });
  assert.equal(result.success, true);
  assert.equal(cleanups.length, 1);
});

test('a sufficiently large raw feed must still pass the size check after deduplication', async t => {
  const { result, cleanups } = await run(t, { size: 94, previous: 100, extra: item(1001) });
  assert.equal(result.success, false);
  assert.equal(cleanups.length, 0);
});

test('an error reading baseline size stops the import before writing prices', async t => {
  const { result, cleanups, calls } = await run(t, { previousError: gateway });
  assert.equal(result.success, false);
  assert.match(result.errorMessage, /Cannot verify previous feed size/);
  assert.equal(calls.length, 0);
  assert.equal(cleanups.length, 0);
});

for (const extra of [
  '<item><g:price>42 SEK</g:price></item>',
  '<item><title>X</title><g:price>-5 SEK</g:price></item>',
  '<item><title>X</title><g:price>450 EUR</g:price></item>',
  '<item><title>X</title><g:price>450 SEK</g:price><g:sale_price>1,2,3 SEK</g:sale_price></item>',
]) {
  test(`invalid last item stops before the first product is staged: ${extra}`, async t => {
    const { result, cleanups, calls } = await run(t, { size: 150, extra });
    assert.equal(result.success, false);
    assert.match(result.errorMessage, /Invalid Google Feed item 151/);
    assert.equal(calls.length, 0);
    assert.equal(cleanups.length, 0);
  });
}

test('XML stage preserves leading zeroes, separates SKUs with missing GTINs and handles Swedish sale prices', async t => {
  const extra = ['00012', '00013'].map(sku =>
    `<item><title>A &amp; B</title><g:gtin>-</g:gtin><g:brand>Brand</g:brand><g:mpn>${sku}</g:mpn>
      <g:id>0000001</g:id><g:price>1,599.00 SEK</g:price><g:sale_price>1 299,50 SEK</g:sale_price>
      <g:cost_of_goods_sold>412,25 SEK</g:cost_of_goods_sold></item>`).join('') +
    '<item><title>Other</title><g:gtin><![CDATA[0030123456789]]></g:gtin><g:price>49.95 SEK</g:price></item>';
  const { calls, result } = await run(t, { size: 0, matched: 3, extra });
  assert.equal(result.success, true);
  assert.equal(calls[0].length, 3);
  assert.equal(calls[0][0].name, 'A & B');
  assert.equal(calls[0][0].raw_data['g:id'], '0000001');
  assert.equal(calls[0][0].our_retail_price, 1299.5);
  assert.equal(calls[0][0].our_wholesale_price, 412.25);
  assert.equal(calls[0][0].currency_code, 'SEK');
  assert.equal(calls[0][0].sku, '00012');
  assert.equal(calls[0][0].ean, null);
  assert.equal(calls[0][1].sku, '00013');
  assert.equal(calls[0][2].ean, '0030123456789');
});

test('Ljustema full import accepts the current winter XML before staging', async t => {
  const { result, calls } = await run(t, { url: ljustema, currentTime: Date.parse('2026-12-23T03:00:29Z'),
    lastModified: 'Wed, 23 Dec 2026 02:04:49 GMT' });
  assert.equal(result.success, true);
  assert.equal(calls.length, 1);
});

for (const lastModified of [null, 'invalid', 'Tue, 22 Dec 2026 22:59:59 GMT',
  'Wed, 23 Dec 2026 01:59:59 GMT', 'Wed, 23 Dec 2026 03:00:30 GMT']) {
  test(`Ljustema full import stops before any staging for Last-Modified ${lastModified}`, async t => {
    const { result, calls, cleanups } = await run(t, { url: ljustema,
      currentTime: Date.parse('2026-12-23T03:00:29Z'), lastModified });
    assert.equal(result.success, false);
    assert.match(result.errorMessage, /Last-Modified/);
    assert.equal(calls.length, 0);
    assert.equal(cleanups.length, 0);
  });
}

test('Stockholm 03:00 is inclusive in winter, summer and on both clock-change days', async t => {
  let now, modified;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(global, 'fetch', async () => new Response('body', {
    headers: { 'Last-Modified': new Date(modified).toUTCString() },
  }));
  for (const boundary of ['2026-12-23T02:00:00Z', '2026-07-14T01:00:00Z',
    '2026-03-29T01:00:00Z', '2026-10-25T02:00:00Z']) {
    modified = Date.parse(boundary);
    now = modified + 3600000;
    assert.equal(await fetchGoogleFeed(ljustema, { fullSync: true }), 'body');
    modified -= 1000;
    await assert.rejects(fetchGoogleFeed(ljustema, { fullSync: true }), /Last-Modified/);
  }
  now = Date.parse('2026-12-23T23:01:00Z'); // Already the next day in Sweden.
  modified = now - 120000;
  await assert.rejects(fetchGoogleFeed(ljustema, { fullSync: true }), /Last-Modified/);
});

test('preview, other shops and other feeds do not require Last-Modified', async t => {
  t.mock.method(global, 'fetch', async () => new Response('body'));
  assert.equal(await fetchGoogleFeed(ljustema), 'body');
  for (const url of [ljustema.replace('ljustema.se', 'ljustema.se.invalid'),
    ljustema.replace('shop1.xml', 'shop2.xml'), ljustema.replace('gmerchantcenter', 'pinterest')]) {
    assert.equal(await fetchGoogleFeed(url, { fullSync: true }), 'body');
  }
  await assert.rejects(fetchGoogleFeed(ljustema.replace('www.', ''), { fullSync: true }), /Last-Modified/);
});

test('a failed response body does not echo the feed or redirected address', async t => {
  t.mock.method(global, 'fetch', async () => ({
    ok: true, text: async () => { throw new Error('Failure ' + ljustema + ' https://redirect.invalid/private'); },
  }));
  await assert.rejects(fetchGoogleFeed(ljustema), { message: 'Failed to read XML feed' });
});
