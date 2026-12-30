const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const { Configuration } = require('crawlee');

// Exercise the CLI, real request list and selectors with offline HTTP and a virtual clock.
const file = 'scrapers/bright123.ts';
const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
}).outputText;
const site = 'https://www.bright123.se';
const url = i => site + '/sv/articles/' + i + '/taklampa';
const entries = urls => '<urlset xmlns:triton="urn:triton">' + urls.map((u, i) =>
  '<url triton:ref="' + i + '"><loc>' + u + '</loc></url>').join('') + '</urlset>';
const sitemap = n => entries(Array.from({ length: n }, (_, i) => url(i)));
const product = '<h1><span itemprop="name">Taklampa</span><span class="trademark"><a>Eglo</a></span></h1>' +
  '<div class="priceContainer"><span class="price"><span itemprop="price">1 299,50 kr</span></span></div>' +
  '<table class="attributes"><tr><td>EAN-kod</td><td>7330566402486</td></tr></table>';

function run(responses, context = {}) {
  const calls = [], products = [], logs = [];
  let now = 0;
  const argv = [process.execPath, file, 'scrape', '--context', Buffer.from(JSON.stringify(context)).toString('base64')];
  Configuration.resetGlobalState();
  const child = {argv, exitCode: 0};
  const done = vm.runInNewContext(compiled, {
    URL, AbortSignal, Buffer, exports: {}, require, process: child,
    Date: class extends Date { static now() { return now; } },
    setTimeout(resolve, ms) { now += ms; resolve(); },
    console: { log: raw => products.push(JSON.parse(raw)), error: line => logs.push(line) },
    async fetch(url, opts) {
      calls.push({ url, time: now });
      assert.equal(opts.redirect, 'manual');
      assert.ok(opts.signal instanceof AbortSignal);
      const next = responses[calls.length - 1];
      assert.ok(next, 'Unexpected request: ' + url);
      if (next instanceof Error) throw next;
      now += next.elapsed || 0;
      return typeof next === 'string' ? new Response(next) : new Response(next.body || 'blocked', next);
    }
  }).then(() => {
    if (child.exitCode) {
      assert.equal(child.exitCode, 1);
      const failures = logs.filter(l => l.startsWith('ERROR:'));
      assert.equal(failures.length, 1);
      throw new Error(failures[0].slice(7));
    }
  }).finally(() => Configuration.resetGlobalState());
  const summary = () => JSON.parse(logs.find(s => s.includes('Collection summary: ')).split('Collection summary: ')[1]);
  return { calls, products, logs, done, summary };
}

test('Bright123 stops immediately on 429 or 403 and retains already collected prices', async () => {
  for (const status of [429, 403]) {
    const blocked = { status, headers: { 'Retry-After': '120' } };
    const discovery = run([blocked]);
    await assert.rejects(discovery.done, new RegExp('HTTP ' + status));
    assert.equal(discovery.calls.length, 1);
    const detail = run([sitemap(3), product, blocked, product]);
    await assert.rejects(detail.done, /incomplete: 1\/3 pages, 1 prices.*Retry-After: 120/);
    assert.ok(detail.logs.some(line => line.startsWith('ERROR: Bright123 incomplete') && line.includes('HTTP ' + status)));
    assert.equal(detail.calls.length, 3);
    assert.equal(detail.products.length, 1);
    assert.equal(detail.products[0].competitor_url, url(0));
    assert.equal(detail.products[0].competitor_price, 1299.5);
    assert.equal(detail.products[0].currency_code, 'SEK');
    assert.equal(detail.summary().handled, 1);
  }
});

test('Bright123 rejects partial, malformed, empty or off-site discovery without fallback requests', async () => {
  for (const xml of [sitemap(2).slice(0, -5), '<urlset/>', entries([url(0), '']),
    entries([url(0), 'https://other.invalid/articles/1']), { status: 206, body: sitemap(1) }]) {
    const result = run([xml]);
    await assert.rejects(result.done, /Bright123 incomplete/);
    assert.equal(result.calls.length, 1);
    assert.equal(result.products.length, 0);
  }
});

test('Bright123 fails incomplete detail runs, even after valid observations', async () => {
  for (const failure of [{ status: 206 }, { status: 503 }, new Error('timeout'), '<title>Access Denied</title>']) {
    const result = run([sitemap(3), product, failure, product]);
    await assert.rejects(result.done, /incomplete: 1\/3 pages, 1 prices/);
    assert.equal(result.calls.length, 3);
    assert.equal(result.products.length, 1);
  }
  const invalid = run([sitemap(2), product, '<html>Missing price</html>']);
  await assert.rejects(invalid.done, /unreadable products/);
  assert.equal(invalid.summary().invalidProduct, 1);
  assert.equal(invalid.summary().retriedProduct, 0);
  const none = run([sitemap(1), product.replace('7330566402486', '')]);
  await assert.rejects(none.done, /no valid prices/);
  assert.equal(none.summary().filtered, 1);
});

test('Bright123 retries one verified product with an unreadable price at the normal pace', async () => {
  const missingPrice = i => '<link rel="canonical" href="' + url(i) + '">' +
    '<meta property="og:type" content="product">' + product.replace('1 299,50 kr', '');
  const valid = missingPrice(0).replace('<span itemprop="price"></span>', '<span itemprop="price">1 299,50 kr</span>');
  const recovered = run([sitemap(1), missingPrice(0), valid]);
  await recovered.done;
  assert.deepEqual(recovered.calls.slice(1), [
    { url: url(0), time: 5000 }, { url: url(0), time: 10000 }
  ]);
  assert.equal(recovered.summary().retriedProduct, 1);
  assert.equal(recovered.summary().handled, 1);
  assert.equal(recovered.products.length, 1);
  assert.ok(recovered.logs.some(line => line.includes('missing price at ' + url(0))));

  const stillInvalid = run([sitemap(3), missingPrice(0), missingPrice(0), missingPrice(1), product]);
  await assert.rejects(stillInvalid.done, error => error.message.includes('First unreadable product: ' + url(0)));
  assert.equal(stillInvalid.calls.length, 5);
  assert.equal(stillInvalid.summary().invalidProduct, 2);
  assert.equal(stillInvalid.summary().retriedProduct, 1);
  assert.ok(stillInvalid.logs.some(line => line.includes('missing price at ' + url(1))));

  const blocked = run([sitemap(2), missingPrice(0), { status: 429 }, product]);
  await assert.rejects(blocked.done, /HTTP 429/);
  assert.equal(blocked.calls.length, 3);
});

test('Bright123 checks the full list at a controlled pace, limiting only preview and validation', async () => {
  for (const [options, expected] of [[{}, 24], [{ isTestRun: true }, 20], [{ isValidation: true }, 20]]) {
    const result = run([sitemap(24), ...Array(24).fill(product)], options);
    await result.done;
    assert.equal(result.calls.length, 1 + expected);
    assert.equal(result.summary().discovered, 24);
    assert.equal(result.summary().handled, expected);
    assert.equal(result.products.length, expected);
    for (let i = 1; i < result.calls.length; i++) {
      assert.ok(result.calls[i].time - result.calls[i - 1].time >= 5000);
    }
  }
  const duplicate = run([entries([url(1), url(1) + '#duplicate']), product]);
  await duplicate.done;
  assert.equal(duplicate.products.length, 1);
});

test('Bright123 honours the 105 minute run budget and does not request another detail', async () => {
  const result = run([sitemap(2), { body: product, elapsed: 105 * 60000 }, product]);
  await assert.rejects(result.done, /collection time limit/);
  assert.equal(result.calls.length, 2);
  assert.equal(result.products.length, 1);
});

test('Bright123 prioritizes known own offers and rotates a small discovery budget without trusting references', async () => {
  const xml = sitemap(2000).replace('ref="999"', 'ref="BE001234"');
  const brightCatalog = { known:[url(1100),url(430),url(430),'https://other.invalid/articles/abc'],
    seen:[url(1100),url(1)], skus:['001-234'] };
  const result = run([xml, ...Array(14).fill(product)], {brightCatalog});
  await result.done;
  assert.equal(result.summary().discovered, 2000);
  assert.equal(result.summary().planned, 14);
  assert.equal(result.summary().handled, 14);
  const links = result.calls.slice(1).map(c=>c.url);
  assert.deepEqual(links.slice(0,3), [url(1100),url(430),url(999)]);
  assert.ok(!links.includes(url(1)) && links.every(u=>u.startsWith(site+'/')));
  assert.equal(new Set(links).size,14);
  assert.equal(result.products[2].ean,'7330566402486');
  assert.equal(result.products[2].sku, null);
  for (let i=1;i<result.calls.length;i++) assert.ok(result.calls[i].time - result.calls[i-1].time >= 5000);
});

test('Bright123 cannot silently treat an unavailable catalog or failed known URL as successful', async () => {
  for (const context of [{}, {brightCatalog:{known:[url(9999)],seen:[],skus:[]}}]) {
    const result = run([sitemap(1000)], context);
    await assert.rejects(result.done,/Missing Bright123 catalog plan|No known Bright123 links/);
    assert.equal(result.calls.length,1);
  }
  const limited = run([sitemap(1000),product,{status:429}], {brightCatalog:{known:[url(351),url(54)],seen:[],skus:[]}});
  await assert.rejects(limited.done,/incomplete: 1\/14 pages.*429/);
  assert.deepEqual(limited.calls.slice(1).map(c=>c.url), [url(351),url(54)]);
});

test('Bright123 caps large refreshes, checks oldest eligible URLs first and still enforces the time limit', async () => {
  const known = Array.from({length:650}, (_,i)=>url(700-i));
  const result = run([sitemap(800),{body:product,elapsed:105*60000}],{brightCatalog:{known,seen:[],skus:[]}});
  await assert.rejects(result.done,/incomplete: 1\/600 pages.*time limit/);
  assert.equal(result.calls[1].url,url(700));
  assert.equal(result.calls.length,2);
});

test('Bright123 retries a partial 200 for a known sitemap URL and validates the fresh page', async () => {
  const ctx = {brightCatalog:{known:[url(0)],seen:[],skus:[]}};
  const confirmed = '<link rel="canonical" href="' + url(0) + '">' +
    '<meta property="og:type" content="product">' + product;
  for (const partial of ['<html><title>Temporary error</title></html>', '  ', '<div>Incomplete']) {
    const result = run([sitemap(2), partial, confirmed, product], ctx);
    await result.done;
    assert.deepEqual(result.calls.slice(1).map(x=>x.url), [url(0), url(0), url(1)]);
    assert.ok(result.calls[2].time - result.calls[1].time >= 15000);
    assert.deepEqual(result.products.map(x=>x.competitor_url), [url(0), url(1)]);
    assert.equal(result.summary().retriedProduct, 1);
    assert.equal(result.summary().invalidProduct, 0);
    assert.equal(result.summary().handled, 2);
    assert.equal(result.logs.filter(x=>x.startsWith('ERROR:')).length, 0);
  }
  for (const bad of [product, confirmed.replace(url(0),url(1)), confirmed.replace('7330566402486',''), '<html>Incomplete</html>']) {
    const result = run([sitemap(2), '<html>Partial</html>', bad, product], ctx);
    await assert.rejects(result.done,/First unreadable product/);
    assert.equal(result.calls.length, 4);
    assert.equal(result.summary().invalidProduct, 1);
    assert.deepEqual(result.products.map(x=>x.competitor_url), [url(1)]);
    assert.equal(result.logs.filter(x=>x.includes('Bright123 incomplete')).length, 1);
  }
});

test('Bright123 never retries blocks or Retry-After even when HTTP status is 200',async()=>{
  for (const bad of ['<h1>Access Denied</h1>', '<title>För många förfrågningar</title>',
      '<form id="challenge-form"></form>', {status:200, headers:{'Retry-After':'60'}}]) {
    const result=run([sitemap(2), bad, product], {brightCatalog:{known:[url(0)],seen:[],skus:[]}});
    await assert.rejects(result.done,/block page|Retry-After/);
    assert.equal(result.calls.length,2);
    assert.equal(result.summary().retriedProduct,0);
  }
});
