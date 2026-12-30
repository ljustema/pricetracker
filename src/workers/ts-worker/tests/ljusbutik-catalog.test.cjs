const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { loadLjusbutikPlan, legacyLjusbutikFailure } = require('../dist/ljusbutik-catalog');

const job = { id: 'run', user_id: 'owner', scraper_id: 'scraper', fetched_competitor_id: 'competitor', is_test_run: false };
const scraper = { user_id: 'owner', competitor_id: 'competitor', url: 'https://www.ljusbutik.se/',
  script_metadata: { catalog_plan: 'ljusbutik_v1' }, typescript_script: 'fixture' };
const catalog = { version: 1, brands: [{ name: 'Lampor', aliases: ['Lampa'], id: 'brand' }], ownProducts: [{ id: 'id' }], known: [] };
const url = 'https://www.ljusbutik.se/sv/articles/2.101.21/bordslampa-vit';
const checks = (...urls) => ({ type: 'ljusbutik_url_checks', urls });
const product = { name: 'Vit', competitor_price: 150, competitor_id: 'forged' };
const stats = '\x1b[32mINFO\x1b[39m  \x1b[33mCheerioCrawler:\x1b[39m Final request statistics:\x1b[90m {"requestsFinished":48,"requestsFailed":8984}\x1b[39m';

test('requires a valid catalog and matched owner unless previewing metadata, accepts empty known', async () => {
  const rpc = async (fn, args) => {
    assert.equal(fn, 'get_competitor_catalog_context');
    assert.deepEqual(args, { p_scraper_id: 'scraper' });
    return { data: catalog };
  };
  assert.equal((await loadLjusbutikPlan(job, scraper, { rpc })).catalog, catalog);
  for (const data of [null, { ...catalog, version: 2 }, { ...catalog, known: null }, { ...catalog, ownProducts: [] }]) {
    await assert.rejects(loadLjusbutikPlan(job, scraper, { rpc: async () => ({ data }) }), /catalog/);
  }
  for (const override of [{ user_id: 'foreign' }, { fetched_competitor_id: 'other' }, { is_test_run: null }]) {
    await assert.rejects(loadLjusbutikPlan({ ...job, ...override }, scraper, {}), /verified/);
  }
  const preview = await loadLjusbutikPlan({ ...job, is_test_run: true, fetched_competitor_id: null }, scraper, {});
  assert.equal(preview.preview, true);
  assert.equal(preview.catalog, undefined);
  await preview.recordChecks(checks(url));
});

test('validates every URL before upsert and deduplicates within and across batches using trusted IDs', async () => {
  const writes = [];
  const plan = await loadLjusbutikPlan(job, scraper, {
    rpc: async () => ({ data: catalog }),
    from(table) {
      assert.equal(table, 'competitor_url_checks');
      return { upsert: async (rows, options) => { writes.push({ rows, options }); return {}; } };
    },
  });
  for (const invalid of [42, url + '?a=1', url + '#x', url + '/', url + '\n', url + '%2f', url + '/extra',
    url.replace('2.101.21', '1.2'), url.replace('https:', 'http:'), url.replace('www.', 'www.attacker.'),
    url.replace('www.', ''), url.replace('bordslampa-vit', '..')]) {
    await assert.rejects(plan.recordChecks(checks(url, invalid)), /Invalid/);
  }
  await assert.rejects(plan.recordChecks(checks()), /Invalid/);
  await assert.rejects(plan.recordChecks(checks(...Array(101).fill(url))), /Invalid/);
  assert.equal(writes.length, 0);
  await plan.recordChecks({ ...checks(...Array(100).fill(url)), user_id: 'forged', competitor_id: 'attacker' });
  await plan.recordChecks(checks(url));
  assert.equal(writes.length, 1);
  const [{ rows, options }] = writes;
  assert.equal(options.onConflict, 'user_id,competitor_id,url');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { url, user_id: 'owner', competitor_id: 'competitor',
    last_checked_at: new Date(rows[0].last_checked_at).toISOString() });
});

const adaptiveScraper = { ...scraper, script_metadata: { ...scraper.script_metadata, adaptive_pacing: true } };
const checkpoint = (checked = 1, status = 'completed', blockedUntil = null) => ({
  type: 'ljusbutik_checkpoint', progress: { queue: [url], report: { status, checked } }, blockedUntil,
});
function stateTable(site = 'ljusbutik') {
  const state = {
    row: { progress: { queue: [url] }, blocked_until: null, updated_at: '2026-01-15T07:36:39.518659+00:00' },
    writes: [],
    rpc: async () => ({ data: catalog }),
    from(table) {
      assert.equal(table, site + '_collection_state');
      const filters = {};
      let payload;
      return {
        select() { return this; },
        eq(field, value) { filters[field] = value; return this; },
        update(values) { payload = values; return this; },
        async single() {
          assert.equal(filters.scraper_id, job.scraper_id);
          if (!payload) return { data: state.row };
          if (filters.updated_at !== state.row.updated_at) return { error: { message: 'no matching row' } };
          assert.deepEqual(Object.keys(payload).sort(), ['blocked_until', 'progress', 'updated_at']);
          assert.ok(Date.parse(payload.updated_at) > Date.parse(filters.updated_at));
          state.writes.push(payload);
          state.row = { ...payload };
          return { data: { updated_at: state.row.updated_at } };
        },
      };
    },
  };
  return state;
}

test('adaptive runs require scoped state and respect an existing cooldown before loading catalog or launching', async () => {
  const db = stateTable();
  const row = db.row;
  const future = new Date(Date.now() + 3600000).toISOString();
  db.rpc = assert.fail;
  for (const bad of [null, { ...row, progress: [] }, { ...row, updated_at: null },
    { ...row, blocked_until: '2026-02-30T12:00:00Z' }]) {
    db.row = bad;
    await assert.rejects(loadLjusbutikPlan(job, adaptiveScraper, db), /invalid state/);
  }
  db.row = { ...row, blocked_until: future };
  for (const is_test_run of [false, true]) {
    await assert.rejects(loadLjusbutikPlan({ ...job, is_test_run }, adaptiveScraper, db), /paused until/);
  }
  assert.equal(db.writes.length, 0);
});

test('checkpoint writes reject stale versions, validate payloads and retain opaque progress', async () => {
  const db = stateTable();
  db.row.blocked_until = '2020-12-01T10:00:00+01:00';
  const run = await loadLjusbutikPlan(job, adaptiveScraper, db);
  assert.deepEqual(run.catalog.pacing, db.row.progress);
  assert.equal(run.catalog.blockedUntil, db.row.blocked_until);
  const stale = await loadLjusbutikPlan(job, adaptiveScraper, db);
  for (const progress of [null, 2, [], { queue: 'Å'.repeat(524288) }]) {
    await assert.rejects(run.recordCheckpoint({ ...checkpoint(), progress }), /Invalid/);
  }
  for (const blockedUntil of [1, 'soon', '2026-11-02', '2026-11-12T10:00:00', undefined]) {
    await assert.rejects(run.recordCheckpoint({ ...checkpoint(), blockedUntil }), /Invalid/);
  }
  assert.equal(db.writes.length, 0);
  const cooldown = new Date(Date.now() + 7200000).toISOString();
  await run.recordCheckpoint({ ...checkpoint(1, 'stopped', cooldown), scraper_id: 'forged' });
  const last = checkpoint(2, 'stopped', cooldown);
  await run.recordCheckpoint(last);
  await assert.rejects(stale.recordCheckpoint(checkpoint()), /no matching row/);
  assert.equal(db.row.blocked_until, cooldown);
  assert.deepEqual(db.row.progress, last.progress);
  assert.equal(db.writes.length, 2);
});

// Run the actual compiled worker once with in-memory Supabase, process,
// compiler and filesystem doubles. No external processes or network access.
async function runWorker({ stdout = [product], stderr = '', code = 0, preview = false, eventError = null,
  urlOverride = scraper.url, plan = 'ljusbutik_v1', pacing = null, validation = false,
  insertError = () => null, pollWhileRunning = false, afterOutput = () => {}, clock = Date, jobFields = {},
  stop = null, rpcCatalog = catalog, scraperFields = {}, log = () => {} } = {}) {
  const file = require.resolve('../dist/index');
  const local = createRequire(file);
  const prices = [], visits = [];
  let context, poll, claims = 0, spawned = false;
  const { promise, resolve, reject } = Promise.withResolvers();
  const db = {
    async rpc(fn) {
      if (fn === 'claim_next_scraper_job') {
        if (++claims > 1) return { data: [] };
        return { data: [{ ...job, is_test_run: preview, is_validation_run: validation, ...jobFields }] };
      }
      if (fn === 'record_competitor_url_checks') {
        if (eventError) return { error: { message: eventError } };
        visits.push('lampan');
        return {};
      }
      if (fn === 'get_competitor_catalog_context') return { data: rpcCatalog };
      throw new Error('Unexpected RPC: ' + fn);
    },
    from(table) {
      if (table === 'ljusbutik_collection_state' || table === 'bright123_collection_state') return pacing.from(table);
      let selection;
      return {
        select(fields) { selection = fields; return this; }, limit() { return {}; }, eq() { return this; },
        async single() {
          if (table === 'scraper_runs' && selection === 'status') {
            return { data: { status: stop === 'before' || (stop === 'during' && spawned) ? 'stopped' : 'running' } };
          }
          return { data: table === 'scrapers'
          ? { ...scraper, ...scraperFields, url: urlOverride, script_metadata: { catalog_plan: plan, adaptive_pacing: !!pacing } }
          : { progress_messages: [] } }; },
        update(values) {
          if (values.completed_at) resolve({ ...values, context, prices, visits, claims });
          return this;
        },
        async upsert(rows) {
          assert.equal(table, 'competitor_url_checks');
          if (eventError) return { error: { message: eventError } };
          visits.push(...rows);
          return {};
        },
        async insert(rows) {
          assert.equal(table, 'temp_competitors_scraped_data');
          const error = insertError(rows);
          if (error) return { error: { message: error } };
          prices.push(...rows);
          return {};
        },
      };
    },
  };
  const mocks = {
    'dotenv/config': {}, '@supabase/supabase-js': { createClient: () => db },
    './debug-logger': { debugLog: log, logToDatabase: log },
    './typescript-compiler': { compileTypeScriptScraper: async () => ({ success: true, outputPath: '/fixture/script.js', tempDir: '/fixture' }), cleanupCompilation() {
      if (stop) setImmediate(() => resolve({ status: 'stopped', spawned, prices, visits }));
    } },
    fs: { existsSync: () => true, statSync: () => ({ size: 10 }) },
    'fs/promises': {
      async appendFile() {}, async unlink() {}, async readFile() { return ''; },
      async writeFile(target, content) {
        if (target.endsWith('.base64')) context = JSON.parse(Buffer.from(content, 'base64').toString());
      },
    },
    child_process: {
      execSync: () => '',
      spawn() {
        spawned = true;
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
        setImmediate(async () => {
          if (pollWhileRunning) {
            poll();
            poll();
            await new Promise(resolve => setImmediate(resolve));
          }
          const bytes = Buffer.from(stdout.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n'));
          child.stdout.emit('data', bytes.subarray(0, 17));
          for (let offset = 17; offset < bytes.length; offset += 65536) {
            child.stdout.emit('data', bytes.subarray(offset, offset + 65536)); // no final newline
          }
          afterOutput();
          child.stderr.emit('data', Buffer.from(stderr));
          child.emit('close', code);
        });
        return child;
      },
    },
  };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    exports: {}, __dirname, Buffer, Date: clock, require: name => mocks[name] || local(name),
    process: { cwd: () => '/fixture', env: { NEXT_PUBLIC_SUPABASE_URL: 'mock', SUPABASE_SERVICE_ROLE_KEY: 'mock' },
      on() {}, exit: n => reject(new Error('Worker exited ' + n)) },
    console: { log, error: log, warn: log },
    setTimeout(fn, ms) { if (ms < 10000) queueMicrotask(fn); }, clearTimeout() {},
    setInterval(fn, ms) { if (ms === 30000 && !poll) poll = fn; }, clearInterval() {},
  });
  return promise;
}

test('adaptive discovery accepts zero matches only with saved checks and a completed checkpoint', async () => {
  const pacing = stateTable();
  const event = { ...product, ...checkpoint(), scraper_id: 'wrong' };
  const ok = await runWorker({ stdout: [checks(url), event], pacing });
  assert.equal(ok.status, 'completed');
  assert.equal(ok.product_count, 0);
  assert.equal(ok.prices.length, 0);
  assert.equal(ok.visits.length, 1);
  assert.deepEqual(ok.context.ljusbutikCatalog.pacing, { queue: [url] });
  assert.equal(ok.context.ljusbutikCatalog.blockedUntil, null);
  assert.equal(pacing.writes.length, 1);
  for (const stdout of [[event], [checks(url)], [checks(url), checkpoint(0)], [checks(url), checkpoint(2)],
    [checks(url), event, checkpoint(1, 'failed')]]) {
    const bad = await runWorker({ stdout, pacing: stateTable() });
    assert.equal(bad.status, 'failed');
    assert.match(bad.error_message, /no products/);
  }
  const noState = await runWorker({stdout: [product, checks(url)], pacing: stateTable()});
  assert.equal(noState.status, 'failed');
  assert.match(noState.error_message, /Missing Ljusbutik checkpoint/);
  const success = await runWorker({stdout: [product, checks(url), checkpoint()], pacing: stateTable()});
  assert.equal(success.status, 'completed');
  assert.equal(success.prices.length, 1);
  const legacy = await runWorker({ stdout: [event, product] });
  assert.equal(legacy.status, 'failed');
  assert.match(legacy.error_message, /Unexpected Ljusbutik checkpoint/);
  assert.equal(legacy.prices.length, 1);
});

test('adaptive previews never modify the checkpoint, checks or prices', async () => {
  const pacing = stateTable();
  const result = await runWorker({ pacing, preview: true, stdout: [checks(url), product, checkpoint()] });
  assert.equal(result.status, 'completed');
  assert.equal(pacing.writes.length, 0);
  assert.equal(result.prices.length + result.visits.length, 0);
  const validation = await loadLjusbutikPlan({ ...job, is_validation_run: true }, adaptiveScraper, pacing);
  await validation.recordCheckpoint(checkpoint());
  assert.equal(pacing.writes.length, 0);
});

test('coverage failure preserves valid prices and stores one actionable error, regardless of stack length', async () => {
  const problem = 'Only 4/50 known products checked, below 90% coverage';
  const run = await runWorker({ stdout: [{ ...checks(url), ...product }, ...Array(101).fill(product)], code: 1,
    stderr: 'ERROR: ' + problem + '\nError: ' + problem + '\n    at process (x.js:12:34)\n    at run (x.ts:1:23)' });
  assert.deepEqual(run.context.ljusbutikCatalog, catalog);
  assert.ok(!('lampanCatalog' in run.context));
  assert.equal(run.status, 'failed');
  assert.equal(run.error_message, problem);
  assert.deepEqual(JSON.parse(run.error_details).scriptErrors, [problem]);
  assert.equal(run.product_count, 101);
  assert.equal(run.prices.length, 101);
  assert.ok(run.prices.every(row => row.competitor_id === 'competitor'));
  assert.equal(run.visits.length, 1);
});

test('an event failure, script error or empty result fails even on exit 0', async () => {
  const bad = await runWorker({ stdout: [product, checks(url)], eventError: 'write failed' });
  assert.equal(bad.status, 'failed');
  assert.match(bad.error_message, /write failed/);
  assert.equal(bad.prices.length, 1);
  const error = await runWorker({ stderr: 'ERROR: parsing stopped' });
  assert.equal(error.status, 'failed');
  assert.equal(error.error_message, 'parsing stopped');
  const empty = await runWorker({ stdout: [checks(url)] });
  assert.equal(empty.status, 'failed');
  assert.match(empty.error_message, /no products/);
});

test('valid events and warnings permit completion, previews persist neither prices nor checks', async () => {
  for (const preview of [true, false]) {
    const result = await runWorker({ stdout: [checks(url), product], stderr: 'WARNING: not available', preview });
    assert.equal(result.status, 'completed');
    assert.equal(result.product_count, 1);
    assert.equal(result.prices.length, preview ? 0 : 1);
    assert.equal(result.visits.length, preview ? 0 : 1);
  }
});

test('legacy ANSI crawler coverage only applies to the Ljusbutik host', async () => {
  assert.equal(legacyLjusbutikFailure(stats.replace('48', '90').replace('8984', '10')), null);
  assert.equal(legacyLjusbutikFailure('CheerioCrawler: Final request statistics: broken'), null);
  for (const stream of [{ stdout: [product, stats] }, { stderr: stats }]) {
    const run = await runWorker({ plan: null, ...stream });
    assert.equal(run.status, 'failed');
    assert.match(run.error_message, /48\/9032 requests, 8984 failed/);
  }
  const other = await runWorker({ plan: null, urlOverride: 'https://www.ljusbutik.se.example/', stderr: stats });
  assert.equal(other.status, 'completed');
  const lampan = await runWorker({ plan: 'lampan_v1', stderr: stats });
  assert.equal(lampan.status, 'completed');
  assert.deepEqual(lampan.context.lampanCatalog, catalog);
  assert.ok(!('ljusbutikCatalog' in lampan.context));
});

test('two more polls cannot claim another job while the first script is running', async () => {
  const run = await runWorker({ pollWhileRunning: true });
  assert.equal(run.claims, 1);
  assert.equal(run.status, 'completed');
});

test('every scraper uses trusted IDs and the time of receipt, including a final row without a newline', async () => {
  let now = 1780000000000;
  const received = new Date(now).toISOString();
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const run = await runWorker({ plan: 'lampan_v1', clock: Clock,
    stdout: [{ ...product, stock_data: { quantity: 0 }, scraped_at: '2099-01-01T00:00:00Z' }],
    afterOutput() { now += 3600000; },
  });
  assert.equal(run.product_count, 1);
  assert.equal(run.prices[0].scraped_at, received);
  assert.equal(run.prices[0].competitor_id, job.fetched_competitor_id);
  assert.equal(run.prices[0].stock_quantity, 0);
});

test('a job cannot save under a mismatched account or competitor', async () => {
  for (const jobFields of [{ user_id: 'changed' }, { fetched_competitor_id: 'changed' }]) {
    const run = await runWorker({ plan: 'lampan_v1', jobFields });
    assert.equal(run.status, 'failed');
    assert.equal(run.prices.length, 0);
    assert.equal(run.context, undefined);
  }
});

test('a dropped batch fails the run and only successful inserts count, even after a zero exit', async () => {
  for (const failedSize of [100, 1]) {
    const run = await runWorker({ plan: 'lampan_v1', stdout: Array(101).fill(product),
      insertError: rows => rows.length === failedSize ? 'fixture insert error' : null,
    });
    assert.equal(run.status, 'failed');
    assert.match(run.error_message, /fixture insert error/);
    assert.equal(run.product_count, 101 - failedSize);
    assert.equal(run.prices.length, run.product_count);
  }
});

test('Lampan URL write failures cannot be hidden by valid prices', async () => {
  const event = { type: 'lampan_url_checks', urls: ['https://lampan.se/p/a/'] };
  const failed = await runWorker({ plan: 'lampan_v1', stdout: [event, product], eventError: 'fixture check error' });
  assert.equal(failed.status, 'failed');
  assert.match(failed.error_message, /fixture check error/);
  assert.equal(failed.product_count, 1);
});

test('preview and validation count products without creating price or URL observations', async () => {
  const event = { type: 'lampan_url_checks', urls: ['https://lampan.se/p/a/'] };
  for (const mode of [{ preview: true }, { validation: true }]) {
    const run = await runWorker({ plan: 'lampan_v1', stdout: [event, product], ...mode });
    assert.equal(run.status, 'completed');
    assert.equal(run.product_count, 1);
    assert.equal(run.prices.length + run.visits.length, 0);
  }
});

test('bad prices never reach competitor staging or spoil the rest of the batch', async () => {
  const bad = [0, -1, '12 kr', true, null, [1]].map(competitor_price => ({ ...product, competitor_price }));
  const run = await runWorker({ plan: 'lampan_v1', stdout: [...bad, { name: 'supplier', supplier_price: 40 }, product] });
  assert.equal(run.prices.length, 1);
  assert.equal(run.prices[0].competitor_price, 150);
  assert.equal(run.product_count, 1);
});

test('empty regular jobs fail even with a zero exit and no explicit error', async () => {
  for (const mode of [{ plan: null }, { plan: 'lampan_v1' }, { preview: true }, { validation: true }]) {
    const run = await runWorker({ ...mode, stdout: ['INFO: finished'], urlOverride: 'https://other.invalid' });
    assert.equal(run.status, 'failed');
    assert.match(run.error_message, /no products/);
    assert.equal(run.product_count, 0);
  }
});

test('stopped jobs skip launch or discard unsaved rows without replacing their terminal status', async () => {
  for (const stop of ['before', 'during']) {
    const run = await runWorker({ plan: 'lampan_v1', stop, stdout: Array(101).fill(product) });
    assert.equal(run.status, 'stopped');
    assert.equal(run.spawned, stop === 'during');
    assert.equal(run.prices.length, 0);
  }
});

// Both adaptive scrapers use the worker harness above. Bright123 v1 keeps the
// smaller scheduling-only payload and does not participate in this protocol.
const brightUrl = 'https://www.bright123.se/sv/articles/2.67.25580/led-mr8-gu4-10-30v-13w-2700k-dimbar';
const brightCatalog = { ...catalog, seen: [{ url: brightUrl }], known: [{ url: brightUrl, productId: 'id' }],
  ownProducts: [{ id: 'id', sku: '4400800', ean: '7340037011673', brandId: 'brand' }], urlChecks: true };
const brightCheck = (...urls) => ({ type: 'bright123_url_checks', urls });
const brightFinal = (checked = 1, prices = 1, status = 'completed', blockedUntil = null) => ({
  type: 'bright123_checkpoint', progress: { version: 1, report: { status, checked, prices } }, blockedUntil,
});
function brightState() {
  const state = stateTable('bright123');
  state.row.progress = { version: 1, target: 100 };
  state.rpc = async () => ({ data: brightCatalog });
  return state;
}
const runBright = (options = {}) => runWorker({ plan: 'bright123_v2', urlOverride: 'https://www.bright123.se/',
  pacing: brightState(), rpcCatalog: brightCatalog, ...options });

test('Bright123 v2 supplies the complete catalog exactly once, v1 still has only scheduling hints', async () => {
  const pacing = brightState();
  const initial = pacing.row.progress;
  const run = await runBright({ pacing, scraperFields: { filter_by_active_brands: true, scrape_only_own_products: true },
    stdout: [product, brightCheck(brightUrl, brightUrl), brightCheck(brightUrl), brightFinal()] });
  assert.equal(run.status, 'completed');
  assert.equal(run.product_count, 1);
  assert.equal(run.visits.length, 1);
  assert.deepEqual(run.context.brightCatalog, { ...brightCatalog, pacing: initial, blockedUntil: null });
  for (const key of ['ljusbutikCatalog', 'activeBrandNames', 'activeBrandIds', 'ownProductEans', 'ownProductSkuBrands']) {
    assert.ok(!(key in run.context));
  }
  assert.equal(run.context.scrapeOnlyOwnProducts, true);
  assert.equal(pacing.writes.length, 1);
  assert.deepEqual(structuredClone(pacing.row.progress), { ...brightFinal().progress, runId: job.id });
  const old = await runBright({ plan: 'bright123_v1', pacing: null });
  assert.equal(old.status, 'completed');
  assert.deepEqual(old.context.brightCatalog, { known: [brightUrl], seen: [brightUrl], skus: ['4400800'] });
});

test('Bright123 success requires a matching final report, persisted checks and the actual saved price count', async () => {
  const event = brightCheck(brightUrl);
  const zero = await runBright({ stdout: [event, brightFinal(1, 0)] });
  assert.equal(zero.status, 'completed');
  assert.equal(zero.product_count, 0);
  for (const stdout of [[product], [product, event], [product, brightFinal()], [product, event, brightFinal(2)],
    [product, event, brightFinal(1, 0)], [event, brightFinal()], [event, brightFinal(0, 0)], [event],
    [product, event, brightFinal(1, 1, 'running')], [event, brightFinal(1, 0, 'failed')]]) {
    const bad = await runBright({ stdout });
    assert.equal(bad.status, 'failed');
  }
  for (const failure of [{ eventError: 'check failed' }, { insertError: () => 'insert failed' }]) {
    const pacing = brightState();
    const bad = await runBright({ ...failure, pacing, stdout: [product, event, brightFinal()] });
    assert.equal(bad.status, 'failed');
    assert.match(bad.error_message, /(check|insert) failed/);
    assert.equal(pacing.writes.length, 0);
  }
});

test('Bright123 previews and validation never write state, price rows or checks', async () => {
  for (const mode of [{ preview: true }, { validation: true }]) {
    const pacing = brightState();
    const result = await runBright({ ...mode, pacing, stdout: [product, brightCheck(brightUrl), brightFinal()] });
    assert.equal(result.status, 'completed');
    assert.equal(result.product_count, 1);
    assert.equal(pacing.writes.length + result.visits.length + result.prices.length, 0);
  }
});

test('Bright123 rejects missing opt-in, partial catalogs, invalid events and wrong-site URLs before saving', async () => {
  const { loadPacedPlan } = require('../dist/paced-catalog');
  const source = { ...scraper, script_metadata: { catalog_plan: 'bright123_v2', adaptive_pacing: true } };
  const db = brightState();
  const load = () => loadPacedPlan('bright123', job, source, db);
  await assert.rejects(loadPacedPlan('bright123', job, scraper, db), /requires adaptive/);
  const run = await load();
  for (const bad of [url, brightUrl + '?opt=1', brightUrl + '#x', brightUrl + '/a',
    brightUrl.replace('www.', 'www.attacker.'), brightUrl.replace('https:', 'http:')]) {
    await assert.rejects(run.recordChecks(brightCheck(brightUrl, bad)), /Invalid Bright123/);
  }
  await assert.rejects(run.recordChecks(brightCheck(...Array(101).fill(brightUrl))), /Invalid Bright123/);
  await assert.rejects(run.recordChecks(checks(brightUrl)), /Invalid Bright123/);
  await assert.rejects(run.recordCheckpoint(checkpoint()), /Unexpected Bright123/);
  for (const event of [brightFinal(-1), brightFinal(1, 2), brightFinal(1, 0, 'ok'),
    { ...brightFinal(), progress: { version: 2 } }, { ...brightFinal(), blockedUntil: 'today' }]) {
    await assert.rejects(run.recordCheckpoint(event, 1), /Invalid Bright123/);
  }
  assert.equal(db.writes.length, 0);
  db.rpc = async () => ({ data: { ...brightCatalog, seen: null } });
  await assert.rejects(load(), /Bright123 catalog/);
  db.row.progress.version = 2;
  await assert.rejects(load(), /invalid state/);
});

test('Bright123 persists a cooldown on failure, blocks stale checkpoints, and reports one error for a stack', async () => {
  const { loadPacedPlan } = require('../dist/paced-catalog');
  const source = { ...scraper, script_metadata: { catalog_plan: 'bright123_v2', adaptive_pacing: true } };
  const pacing = brightState();
  const load = () => loadPacedPlan('bright123', job, source, pacing);
  const stale = await load();
  const blockedUntil = new Date(Date.now() + 3600000).toISOString();
  const reason = 'Bright123 incomplete: HTTP 429';
  const failure = await runBright({ pacing, code: 1, stdout: [
    product, brightCheck(brightUrl), brightFinal(1, 1, 'running', blockedUntil), brightFinal(1, 1, 'failed', blockedUntil)],
    stderr: 'ERROR: ' + reason + '\nError: ' + reason + '\n    at process (x.js:12:34)' });
  assert.equal(failure.status, 'failed');
  assert.equal(failure.product_count, 1);
  assert.equal(failure.error_message, reason);
  assert.deepEqual(JSON.parse(failure.error_details).scriptErrors, [reason]);
  await assert.rejects(stale.recordCheckpoint(brightFinal(0, 0, 'running')), /no matching row/);
  await assert.rejects(load(), /paused until/);
  assert.equal(pacing.row.blocked_until, blockedUntil);
  assert.ok(pacing.writes.every(x => x.progress.runId === job.id));
  assert.equal(pacing.writes.length, 2);
});

test('Bright123 checkpoints can carry a large compressed queue without logging it or trusting a stale run ID', async () => {
  const { deflateSync } = require('node:zlib');
  const { randomBytes } = require('node:crypto');
  const queue = deflateSync(randomBytes(270000)).toString('base64');
  const pacing = brightState(), event = brightFinal(1, 0);
  event.progress.queue = queue;
  event.progress.runId = 'previous';
  const lines = [];
  const log = (...args) => lines.push(args.join(' '));
  const result = await runBright({ pacing, log, stdout: [brightCheck(brightUrl), event] });
  assert.equal(result.status, 'completed');
  assert.equal(pacing.row.progress.runId, job.id);
  assert.equal(pacing.row.progress.queue, queue);
  const next = await runBright({ pacing, log, preview: true });
  assert.equal(next.context.brightCatalog.pacing.queue, queue);
  const bad = await runBright({ pacing, log, stdout: [JSON.stringify(event).slice(0, -4)] });
  assert.equal(bad.status, 'failed');
  assert.doesNotMatch(lines.join('\n'), new RegExp(queue.slice(0, 60).replace(/[+]/g, '\\+')));
});
