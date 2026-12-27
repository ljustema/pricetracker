const test = require('node:test');
const assert = require('node:assert/strict');
const { assessSource } = require('../dist/actionable-alerts');

const now = Date.parse('2026-12-27T09:12:00Z');
const ago = hours => new Date(now - hours * 3600000).toISOString();
function run(status = 'completed', products = 9352, hours = 0.25) {
  return {
    status, products, created_at: ago(hours + 0.1), started_at: ago(hours + 0.05),
    completed_at: status === 'running' ? null : ago(hours), last_progress_update: ago(hours),
  };
}
function assess(overrides) {
  return assessSource({
    source_id: 's', kind: 'scraper', name: 'Elstore', frequency: 'daily',
    catalog_plan: null, created_at: ago(168), runs: [run()], rejections: {}, ...overrides,
  }, now);
}
const alerts = source => Boolean(assess(source).issue);

test('Elstore stays quiet for the 161 rejected rows among 9352 products', () => {
  assert.equal(alerts({ rejections: {
    conflicting_ean_for_sku_brand: 88, conflicting_competitor_ean_sku: 60,
    held_competitor_identity: 6, missing_brand: 6, missing_competitor_brand: 1,
  } }), false);
});

test('protected rejections require at least 25 rows and more than 2 percent', () => {
  const check = (products, count) => alerts({ runs: [run('completed', products)],
    rejections: { conflicting_ean_for_sku_brand: 12, conflicting_competitor_ean_sku: count - 12 } });
  assert.equal(check(500, 24), false);
  assert.equal(check(1250, 25), false);
  assert.equal(check(1000, 25), true);
});

test('other rejection reasons alert at 25 even for a large catalog', () => {
  assert.equal(alerts({ rejections: { invalid_competitor_price: 24 } }), false);
  assert.equal(alerts({ rejections: { invalid_competitor_price: 25 } }), true);
});

test('failed or empty daily runs and empty imports alert', () => {
  assert.equal(alerts({ runs: [run('failed', 90)] }), true);
  assert.equal(alerts({ runs: [run('completed', 0)] }), true);
  assert.equal(alerts({ kind: 'integration', runs: [run('completed', 0)] }), true);
});

test('hourly failures must repeat and a successful recovery clears the alert', () => {
  const hourly = runs => alerts({ frequency: 'hourly', runs });
  const failed = run('failed', 0), priorFailure = run('failed', 0, 1.25);
  assert.equal(hourly([failed, run('completed', 6, 1.25)]), false);
  assert.equal(hourly([failed, priorFailure]), true);
  assert.equal(hourly([run('completed', 6), priorFailure, run('failed', 0, 2.25)]), false);
});

test('completed hourly Ljusbutik discovery can return zero prices', () => {
  assert.equal(alerts({ frequency: 'hourly', catalog_plan: 'ljusbutik_v1',
    runs: [run('completed', 0)] }), false);
});

test('a running job is pending until it stalls for over two hours', () => {
  const running = assess({ runs: [run('running', null, 1)] });
  assert.equal(Boolean(running.issue), false);
  assert.equal(running.pending, true);
  assert.equal(alerts({ runs: [run('running', null, 3)] }), true);
});

test('daily jobs become overdue after 30 hours and manual jobs may have no runs', () => {
  assert.equal(alerts({ runs: [run('completed', 20, 29)] }), false);
  assert.equal(alerts({ runs: [run('completed', 20, 31)] }), true);
  assert.equal(alerts({ frequency: 'manual', runs: [] }), false);
});

test('hourly source still alerts if no retry comes after cooldown and night queue', () => {
  const assessHour = age => assess({ frequency: 'hourly', runs: [run('failed', 0, age)] });
  assert.equal(assessHour(6.25).pending, true);
  assert.ok(assessHour(7.25).issue);
});

test('recent integration progress prevents a stale alarm and weekly schedules have their own deadline', () => {
  const processing = { ...run('running', null, 3), status: 'processing', last_progress_update: ago(0.25) };
  assert.equal(assess({ kind: 'integration', runs: [processing] }).pending, true);
  assert.equal(alerts({ frequency: 'weekly', runs: [run('completed', 10, 160)] }), false);
  assert.equal(alerts({ frequency: 'weekly', runs: [run('completed', 10, 175)] }), true);
});
