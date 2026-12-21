const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

// Load the production functions only (no CLI, network, persistent storage or real sleep).
const source = fs.readFileSync('scrapers/elstore.ts', 'utf8');
const ast = ts.createSourceFile('elstore.ts', source, ts.ScriptTarget.Latest, true);
const code = ast.statements.filter(node => ts.isFunctionDeclaration(node)
  || (ts.isVariableStatement(node) && node.declarationList.declarations[0].name.getText(ast) === 'CONFIG'))
  .map(node => node.getText(ast)).join('\n');
const compiled = ts.transpile(code, { target: ts.ScriptTarget.ES2022 });

function response(status, body = '', headers = {}) {
  return { status, ok: status >= 200 && status < 300, headers: { get: key => headers[key] || null },
    text: async () => body };
}
function valid(id, price = '99 kr') {
  return response(200, JSON.stringify({
    product: { id, name: 'Lamp', variants: [{ id, sku: id, price: { formatted_price: price } }] },
    selected_variant: { id }
  }));
}
function harness(fetch, count = 4) {
  const events = [], starts = [], logs = [], rows = [], attempts = new Map();
  let now = 100000, active = 0, peak = 0;
  const variants = Array.from({ length: count }, (_, n) =>
    ({ product_id: String(n + 1), variant_id: String(n + 1), url: 'https://elstore.se/sv/products/' + (n + 1) }));
  const session = {
    cookies: new Map([['test', 'PRIVATE']]), xsrfToken: 'PRIVATE',
    async fetch(_url, init) {
      const id = JSON.parse(init.body).product_id;
      const attempt = (attempts.get(id) || 0) + 1;
      attempts.set(id, attempt);
      events.push(id);
      starts.push(now);
      peak = Math.max(peak, ++active);
      try { return await fetch(id, attempt, init); } finally { active--; }
    }
  };
  const ctx = {
    AbortController, Date: class extends Date { static now() { return now; } },
    // The scraper always registers a separate 30s abort deadline for each attempt.
    setTimeout(fn, ms) {
      if (ms === 30000) return;
      return setImmediate(() => { now += ms; fn(); });
    },
    clearTimeout() {},
    console: { log: line => rows.push(JSON.parse(line)), error: line => logs.push(line) }
  };
  vm.createContext(ctx);
  vm.runInContext(compiled, ctx);
  ctx.configureCrawleeStorage = () => {};
  ctx.fetchSitemapUrls = async () => variants.map(v => v.url);
  ctx.extractProductVariants = async () => variants;
  ctx.establishApiSession = async () => session;
  return { run: () => ctx.scrape({}), events, starts, rows, logs, peak: () => peak };
}

test('paced catalog starts continue across batches and stay within the worker time budget', async () => {
  const h = harness(validId => valid(validId), 6444);
  await h.run();
  assert.equal(h.rows.length, 6444);
  assert.equal(h.events.length, 6444);
  assert.ok(h.starts.slice(1).every((time, i) => time - h.starts[i] >= 250));
  assert.ok(h.starts.at(-1) - h.starts[0] < 40 * 60 * 1000);
  assert.match(source, /MAX_REQUESTS_PER_MINUTE: 350/);
});

test('one slow sibling succeeds while a second receives 202: only the missing product is retried', async () => {
  let finish;
  const h = harness((id, attempt) => {
    if (id === '1') return new Promise(resolve => { finish = () => resolve(valid('1')); });
    if (id === '2' && attempt === 1) { finish(); return response(202); }
    return valid(id);
  });
  await h.run();
  assert.equal(h.peak(), 2);
  assert.deepEqual(h.events, ['1', '2', '2', '3', '4']);
  assert.ok(h.starts[2] - h.starts[1] >= 20000);
  assert.ok(h.starts[3] - h.starts[2] >= 1500);
  assert.deepEqual(h.rows.map(row => row.sku), ['1', '2', '3', '4']);
});

test('isolated 202 then 503 is retried after others, only successful 200 prices are emitted', async () => {
  const h = harness((id, attempt) => id !== '1' ? valid(id) :
    attempt === 1 ? response(202, ' ') : attempt === 2 ? response(503) : valid(id, '7\u00a0495,50\u00a0kr'));
  await h.run();
  assert.deepEqual(h.events, ['1', '1', '2', '3', '4', '1']);
  assert.deepEqual(h.rows.map(row => row.sku), ['2', '3', '4', '1']);
  assert.equal(h.rows.at(-1).competitor_price, 7495.5);
  assert.ok(h.starts.at(-1) - h.starts.at(-2) >= 40000);
  assert.ok(!h.logs.some(line => line.startsWith('ERROR:')));
});

test('unresolved product fails the run with actionable first ERROR and no invented observations', async () => {
  const h = harness(id => id === '2' ? response(202, 'PRIVATE') : valid(id));
  await assert.rejects(h.run(), /Incomplete run: 1 unresolved/);
  assert.deepEqual(h.rows.map(row => row.sku), ['1', '3', '4']);
  assert.match(h.logs.find(x => x.startsWith('ERROR:')), /product 2 .*variant 2.*attempt 3.*HTTP 202/);
  assert.ok(!h.logs.join('\n').includes('PRIVATE'));
  assert.ok(!h.logs.some(line => line.includes('Scraping completed')));
});

test('persistent errors stop the sweep, invalid prices and server errors cannot refresh prices', async () => {
  for (const mock of [() => response(502), id => valid(id, '0 kr'), () => response(200, '{}')]) {
    const h = harness(mock, 100);
    await assert.rejects(h.run(), /Stopped with 3 unresolved/);
    assert.deepEqual(h.events, ['1', '1', '2', '2', '3', '3']);
    assert.equal(h.rows.length, 0);
  }
});

test('403, WAF signals, HTML challenges, and mismatched identities stop immediately', async () => {
  for (const bad of [response(403), response(202, '', { 'x-amzn-waf-action': 'challenge' }),
    response(503, '', { 'cf-mitigated': 'challenge' }), response(200, '<title>Just a moment...</title>'),
    valid('999')]) {
    const h = harness(() => bad);
    await assert.rejects(h.run(), /request refused|challenge|identifiers differ/);
    assert.deepEqual(h.events, ['1']);
    assert.equal(h.rows.length, 0);
  }
});

test('Retry-After pauses the whole queue, never resumes early, and bounds persistent throttling', async () => {
  const h = harness((id, attempt) => id === '1' && attempt === 1
    ? response(429, '', { 'retry-after': '45' }) : valid(id));
  await h.run();
  assert.deepEqual(h.events, ['1', '1', '2', '3', '4']);
  assert.ok(h.starts[1] - h.starts[0] >= 45000);
  const slow = harness(() => response(503, '', { 'retry-after': '600' }));
  await assert.rejects(slow.run(), /Retry-After too long/);
  assert.deepEqual(slow.events, ['1']);
  const limited = harness(() => response(429));
  await assert.rejects(limited.run(), /HTTP 429/);
  assert.deepEqual(limited.events, ['1', '1']);
});

test('failed body reads and malformed JSON use a fresh deadline and never log raw bodies', async () => {
  const signals = [];
  const h = harness((id, attempt, init) => {
    signals.push(init.signal);
    if (attempt === 1) return { ...response(200), text: async () => { throw Error('PRIVATE'); } };
    if (attempt === 2) return response(200, '{"PRIVATE"');
    return valid(id);
  }, 1);
  await h.run();
  assert.equal(new Set(signals).size, 3);
  assert.equal(h.rows.length, 1);
  assert.ok(!h.logs.join('\n').includes('PRIVATE'));
});
