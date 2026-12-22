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

// Run the actual compiled worker once with in-memory Supabase, process,
// compiler and filesystem doubles. No external processes or network access.
async function runWorker({ stdout = [product], stderr = '', code = 0, preview = false, eventError = null,
  urlOverride = scraper.url, plan = 'ljusbutik_v1' } = {}) {
  const file = require.resolve('../dist/index');
  const local = createRequire(file);
  const prices = [], visits = [];
  let context;
  const { promise, resolve, reject } = Promise.withResolvers();
  const db = {
    async rpc(fn) {
      if (fn === 'claim_next_scraper_job') return { data: [{ ...job, is_test_run: preview }] };
      if (fn === 'get_competitor_catalog_context') return { data: catalog };
      throw new Error('Unexpected RPC: ' + fn);
    },
    from(table) {
      return {
        select() { return this; }, limit() { return {}; }, eq() { return this; },
        async single() { return { data: table === 'scrapers'
          ? { ...scraper, url: urlOverride, script_metadata: { catalog_plan: plan } } : { progress_messages: [] } }; },
        update(values) {
          if (values.completed_at) resolve({ ...values, context, prices, visits });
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
          prices.push(...rows);
          return {};
        },
      };
    },
  };
  const mocks = {
    'dotenv/config': {}, '@supabase/supabase-js': { createClient: () => db },
    './debug-logger': { debugLog() {}, logToDatabase() {} },
    './typescript-compiler': { compileTypeScriptScraper: async () => ({ success: true, outputPath: '/fixture/script.js', tempDir: '/fixture' }), cleanupCompilation() {} },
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
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
        setImmediate(() => {
          const bytes = Buffer.from(stdout.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n'));
          child.stdout.emit('data', bytes.subarray(0, 17));
          child.stdout.emit('data', bytes.subarray(17)); // no final newline
          child.stderr.emit('data', Buffer.from(stderr));
          child.emit('close', code);
        });
        return child;
      },
    },
  };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    exports: {}, __dirname, Buffer, require: name => mocks[name] || local(name),
    process: { cwd: () => '/fixture', env: { NEXT_PUBLIC_SUPABASE_URL: 'mock', SUPABASE_SERVICE_ROLE_KEY: 'mock' },
      on() {}, exit: n => reject(new Error('Worker exited ' + n)) },
    console: { log() {}, error() {}, warn() {} },
    setTimeout(fn, ms) { if (ms < 10000) queueMicrotask(fn); }, clearTimeout() {}, setInterval() {}, clearInterval() {},
  });
  return promise;
}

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
