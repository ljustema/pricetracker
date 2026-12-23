const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const vm = require('node:vm');
const cheerio = require('cheerio');
const site = 'https://www.ljusochmiljo.se';
const file = 'scrapers/ljus-och-miljo.ts';

function load(fetch, overrides = {}) {
  const script = fs.readFileSync(file, 'utf8').split('// Process command line arguments')[0];
  const compiled = ts.transpileModule(script, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const ctx = { URL, fetch, AbortSignal, exports: {}, require, console: { error() {} }, setTimeout: resolve => resolve(), ...overrides };
  vm.runInNewContext(compiled, ctx);
  return ctx;
}
const index = n => '<sitemapindex>' + Array.from({ length: n }, (_, i) =>
  '<sitemap><loc>' + site + '/sitemap-products-sv-' + (i + 1) + '.xml</loc></sitemap>').join('') + '</sitemapindex>';
const url = site + '/product/pendel';
const detail = '<urlset><url><loc>' + url + '</loc></url></urlset>';

test('reads raw XML, handles singletons, namespaces and duplicates', async () => {
  const responses = ['<sitemapindex/>', index(2), detail, detail];
  const scraper = load(async () => new Response(responses.shift()));
  assert.deepEqual([...await scraper.discoverProductUrls(false)], [url]);
  assert.equal(responses.length, 0);
  assert.equal(scraper.readLocations(index(1), true).length, 1);
  assert.deepEqual([...scraper.readLocations(detail.replace(/<(\/?)(urlset|url|loc)>/g, '<$1sm:$2>'), false)], [url]);
});

test('rejects empty or incomplete discovery, and never retries access blocks', async () => {
  let calls = 0;
  const denied = load(async () => { calls++; return new Response('blocked', {status: 403}); });
  await assert.rejects(denied.discoverProductUrls(false), /403/);
  assert.equal(calls, 1);
  const responses = [index(2), detail];
  const scraper = load(async () => new Response(responses.shift() || '<urlset/>'));
  await assert.rejects(scraper.discoverProductUrls(false), /sv-2.xml/);
  for (const bad of [detail.slice(0, -4), detail.replace(site, 'https://other.invalid'), '<html>error</html>']) {
    assert.throws(() => scraper.readLocations(bad, false));
  }
});

test('prices must be unambiguous and positive SEK and have a product identifier', async () => {
  const scraper = load();
  const product = (price, priceCurrency, gtin = '7330566402486') => {
    const schema = [{ '@type': 'Product', name: 'Pendel', gtin, offers: { price, priceCurrency, url } }];
    const $ = cheerio.load('<script type="application/ld+json">' + JSON.stringify(schema) + '</script>');
    return scraper.extractProductData($, url);
  };
  assert.equal((await product('1 098,50', 'SEK')).competitor_price, 1098.50);
  assert.equal((await product('1098', 'SEK')).ean, '7330566402486');
  assert.equal(await product('10', 'EUR'), null);
  assert.equal(await product('10', 'SEK', null), null);
  for (const value of ['0', '-50', '5 kr 20 kr', '2.345,25', '1.000']) {
    assert.equal(scraper.cleanPriceText(value), null);
  }
  assert.equal(scraper.cleanPriceText('125000'), 125000);
});

test('reports handled pages separately from valid prices and explains skipped URLs', async () => {
  const responses = [index(1), '<urlset>' + [1,2,3,4].map(n => '<url><loc>' + url + n + '</loc></url>').join('') + '</urlset>'];
  const logs = [], products = [], queue = [];
  const html = [
    '<div class="product-offer watchable"></div>',
    '<div class="product-stock-status product-stock-status-13"></div>',
    '<div class="product-name">Frakt</div><div class="product-price"><span class="price"><span class="amount">99</span></span></div>',
    '<script type="application/ld+json">{"@type":"Product","name":"Lamp","gtin":"7330566402486","offers":{"price":89,"priceCurrency":"SEK"}}</script>'
  ];
  const crawlee = {
    RequestQueue: { async open() { return { async addRequest(req) { queue.push(req); return {wasAlreadyPresent:false}; } }; } },
    CheerioCrawler: class {
      constructor(spec) { this.spec = spec; }
      async run() {
        for (const [i, request] of queue.entries()) await this.spec.requestHandler({ request, $:cheerio.load(html[i]) });
      }
    }
  };
  const ctx = load(async () => new Response(responses.shift()), {
    console: { error: x => logs.push(x), log: x => products.push(JSON.parse(x)) },
    setInterval: () => 1, clearInterval: () => {},
    require: name => name === 'crawlee' ? crawlee : require(name)
  });
  ctx.configureCrawleeStorage = () => {};
  await ctx.scrape({});
  assert.equal(products.length,1);
  assert.ok(logs.some(l=>l.includes('Pages: 4/4 | Prices: 1')));
  const stats=JSON.parse(logs.find(l=>l.includes('Collection summary: ')).split('Collection summary: ')[1]);
  assert.deepEqual(stats.skipped,{watchOnly:1,discontinued:1,missingName:0,invalidPrice:0,missingIdentifier:1,filtered:0,extractionError:0});
  assert.equal(stats.handled,4);
  assert.equal(stats.accepted,1);
});
