// From ts-util-worker: npm run build && node --test tests/operational-report.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const { OperationalReportService } = require('../dist/operational-report-service');

const conflict = 'conflicting_ean_for_sku_brand';
const ago = hours => new Date(Date.now() - hours * 3600000).toISOString();

function fixture({ url = 'https://elstore.se/sv', runs = [{ product_count: 9348 }], ean = 89, other = 6, reasons = {}, integrations = [] } = {}) {
  const rows = (n, reason, sample_name, hours) => Array.from({ length: n }, () => ({
    scraper_id: 's', reason, sample_name, rejected_at: ago(hours),
  }));
  const tables = {
    scrapers: [{ id: 's', user_id: 'u', name: 'Elstore TypeScript Scraper 1', url, last_run: ago(1), is_active: true }],
    scraper_runs: runs.map(run => ({ user_id: 'u', scraper_id: 's', created_at: ago(2), status: 'completed', ...run })),
    scraper_run_rejections: [
      ...rows(ean, conflict, 'Maja', 1),
      ...rows(other, 'missing_brand', 'Gift card', 1.5),
      ...Object.entries(reasons).flatMap(([reason, n]) => rows(n, reason, 'Lamp', 2)),
      ...rows(250, conflict, 'Outside the window', 25),
    ],
    integrations: [],
    integration_runs: integrations.map(run => ({ user_id: 'u', integration_id: 'feed', ...run })),
  };
  return new OperationalReportService({
    from(table) {
      let data = [...tables[table]];
      let exact = false;
      let limit = Infinity;
      return {
        select(_, options) { exact = options?.count === 'exact'; return this; },
        eq(k, v) { data = data.filter(row => row[k] === v); return this; },
        neq(k, v) { data = data.filter(row => row[k] !== v); return this; },
        gte(k, v) { data = data.filter(row => row[k] >= v); return this; },
        order(k, { ascending }) { data.sort((a, b) => a[k].localeCompare(b[k]) * (ascending ? 1 : -1)); return this; },
        limit(n) { limit = n; return this; },
        then(resolve) { resolve({ count: exact ? data.length : null, data: data.slice(0, limit), error: null }); },
      };
    },
  });
}

async function issues(options) {
  return (await fixture(options).buildSummary('u')).issues;
}

test('ordinary Elstore rejections alone do not trigger either email warning mode', async () => {
  const service = fixture();
  const summary = await service.buildSummary('u');
  assert.deepEqual(summary.issues, []);
  assert.doesNotMatch(service.renderReport(summary, 'daily'), /Warnings|Maja|rejected/);
  service.deliver = () => assert.fail('unexpected issues-only delivery');
  await service.processUser({ user_id: 'u', operational_report_email: 'a@example.test', operational_report_mode: 'issues_only' });
});

test('the 39-row incident still reports the failed run and a stuck job', async () => {
  const result = await issues({ ean: 33, runs: [
    { status: 'failed', product_count: 2209, error_message: 'Empty JSON' },
    { status: 'running', created_at: ago(3), product_count: 0 },
  ] });
  assert.deepEqual(result.map(i => i.category), ['Scraper failed', 'Scraper job stuck']);
});

test('other reasons keep their own threshold and sample even when the last rejection was an EAN conflict', async () => {
  assert.deepEqual(await issues({ other: 24 }), []);
  const result = await issues({ other: 25 });
  assert.equal(result.length, 1);
  assert.match(result[0].detail, /^25 .*missing_brand.*Gift card/);
  assert.doesNotMatch(result[0].detail, /Maja/);
});

test('Elstore conflict warning requires 25 rows and over 2% across the scraper runs in the window', async () => {
  const runs = [{ product_count: 600 }, { product_count: 650 }, { product_count: 8000, scraper_id: 'different' },
    { product_count: 8000, created_at: ago(25) }];
  assert.deepEqual(await issues({ runs, ean: 25 }), []);
  assert.deepEqual(await issues({ runs: [{ product_count: 300 }], ean: 24 }), []);
  const result = await issues({ url: 'www.elstore.se', runs, ean: 26, other: 25 });
  assert.equal(result.length, 2);
  assert.match(result[0].detail, /^25 .*missing_brand.*Gift card/);
  assert.match(result[1].detail, /^26 .*conflicting_ean_for_sku_brand.*Maja/);
});

test('unknown or zero product counts cannot disable the count alarm', async () => {
  for (const runs of [[], [{}], [{ product_count: 0 }], [{ product_count: null }]]) {
    const result = await issues({ runs, ean: 25, other: 0 });
    assert.match(result[0].detail, /^25 .*Maja/);
  }
});

test('a different hostname keeps the original combined count even if the scraper is named Elstore', async () => {
  for (const url of ['https://shop.example/', 'https://elstore.se.example/', 'not a URL']) {
    const result = await issues({ url, ean: 19, other: 6 });
    assert.match(result[0].detail, /^25 .*Maja/);
  }
});

test('test runs never inflate production counts or hide a real rejection rate', async () => {
  const summary = await fixture({ runs: [
    { product_count: 100 }, { product_count: 6000, is_test_run: true },
    { status: 'failed', is_test_run: true }
  ], ean: 40 }).buildSummary('u');
  assert.equal(summary.scraperRuns.length, 1);
  assert.deepEqual(summary.issues.map(i => i.category), ['Scraper rows rejected']);
});

test('daily report explains exact Elstore counts, without changing the issues-only signature or splitting warnings', async () => {
  const service = fixture({ ean: 88, other: 6, reasons: {
    conflicting_competitor_ean_sku: 60, held_competitor_identity: 6, missing_competitor_brand: 1,
  } });
  const summary = await service.buildSummary('u');
  assert.equal(summary.issues.length, 1);
  const daily = service.renderReport(summary, 'daily');
  assert.match(daily, /73 scraped rows/);
  assert.match(daily, /60 rows. The EAN and SKU identified different products/);
  assert.match(daily, /6 rows. The price stayed on hold/);
  assert.match(daily, /6 rows. The SKU had no brand/);
  assert.match(daily, /1 row. No product matched/);
  assert.doesNotMatch(daily, /88 rows|Maja/);
  assert.doesNotMatch(service.renderReport(summary, 'issues'), /on hold|different products/);

  const detail = '73 scraped rows were rejected in the last 24 hours. Sample reason: missing_brand. Sample: Gift card.';
  const signature = require('node:crypto').createHash('sha256')
    .update('Scraper rows rejected:Elstore TypeScript Scraper 1:' + detail).digest('hex');
  let calls = 0;
  service.deliver = async (_, type, date, hash, report) => {
    calls++;
    assert.equal(type, 'issues');
    assert.equal(report.issues[0].detail, detail);
    assert.equal(hash, signature);
  };
  await service.processUser({ user_id: 'u', operational_report_email: 'a@example.test', operational_report_mode: 'issues_only' });
  assert.equal(calls, 1);
});

test('daily report never extrapolates partial reason counts or mixes the separate EAN group', async () => {
  const service = fixture({ runs: [{ product_count: 100 }], ean: 28, other: 999,
    reasons: { held_competitor_identity: 2 } });
  const summary = await service.buildSummary('u');
  assert.equal(summary.issues.length, 2);
  const daily = service.renderReport(summary, 'daily');
  assert.match(daily, /1001 scraped rows/);
  assert.doesNotMatch(daily, /on hold|SKU had no brand/);
  assert.match(daily, /28 rows. The EAN differed/);
});

test('daily warnings show recovery only for a later real run of the same source, regardless of query order', async () => {
  const service = fixture({ ean: 0, runs: [
    { status: 'completed', created_at: ago(1), completed_at: ago(0.5) },
    { status: 'failed', created_at: ago(3), completed_at: ago(2.5), error_message: '15/17 planned' },
    { status: 'failed', is_test_run: true, created_at: ago(0.1) },
  ], integrations: [
    { status: 'failed', created_at: ago(3), error_message: 'Bad feed' },
    { status: 'completed', integration_id: 'other', created_at: ago(2) },
    { status: 'completed', configuration: { is_test_run: true }, created_at: ago(1) },
  ] });
  const summary = await service.buildSummary('u');
  assert.deepEqual(summary.issues.map(i => i.category), ['Scraper failed', 'Integration failed']);
  const daily = service.renderReport(summary, 'daily');
  assert.match(daily, /15\/17 planned.*Recovered\. A later run completed at .* UTC/);
  assert.match(daily, /Bad feed.*Unresolved\. No later successful run/);
  assert.doesNotMatch(service.renderReport(summary, 'issues'), /Recovered|Unresolved/);
});

test('a later failure after a successful retry remains unresolved and all failed runs stay visible', async () => {
  const service = fixture({ ean: 0, runs: [
    { status: 'failed', created_at: ago(4), error_message: 'First failure' },
    { status: 'failed', created_at: ago(2), error_message: 'New failure' },
    { status: 'completed', created_at: ago(3) },
    { status: 'completed', created_at: ago(1), is_test_run: true },
    { status: 'completed', created_at: ago(1), scraper_id: 'different' },
  ] });
  const summary = await service.buildSummary('u');
  assert.equal(summary.issues.length, 2);
  const daily = service.renderReport(summary, 'daily');
  assert.match(daily, /First failure.*A newer failure remains unresolved/);
  assert.match(daily, /New failure.*Unresolved\. No later successful run/);
  assert.doesNotMatch(daily, /Recovered/);
});
