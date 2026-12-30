const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

// Load the standalone script without launching the CLI. All I/O is offline.
const source = fs.readFileSync('scrapers/bright123.ts', 'utf8').split('// Process command line arguments')[0];
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
}).outputText;
const start = Date.UTC(2026, 11, 30, 8);
const hour = 3600000;
const day = 24 * hour;
function sandbox(respond, now = start) {
  const calls = [], events = [], logs = [];
  const lib = vm.runInNewContext(code + '\n({indexBright, collectBright, isBrightListing, readBrightListing, brightBudget, listingPrice, pack})', {
    require, Buffer, URL, AbortSignal, exports: {},
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, ms) { now += ms; fn(); },
    console: { log: raw => events.push(JSON.parse(raw)), error(line) { logs.push(line); } },
    async fetch(url, opts) {
      calls.push({url, now});
      assert.equal(opts.redirect, 'manual');
      const value = respond(url);
      if (value instanceof Response) return value;
      assert.equal(typeof value, 'string', 'Unexpected request ' + url);
      return new Response(value);
    },
  });
  return {lib, calls, events, logs};
}
const {lib} = sandbox();
const brightCardBase = 'https://www.bright123.se/sv/trademarks/unison';
const brightCardURL = '/sv/articles/2.67.28009/paron-opal-e14';
function brightCardFixture({
  url = brightCardURL, ref = 'UN7733290', name = 'Päron opal', stock = '18&nbsp;st i lager',
  amount = '<span class="discount">84 kr</span><div class="regularPrice">(<span>99 kr</span>)</div>'
} = {}) {
  const identity = 'href="' + url + '" data-navlist="true" data-artid="' + ref + '"';
  return '<div class="grid-unit"><div class="grid-unit-inner"><div class="item">' +
    '<div class="thumb"><a ' + identity + '>Bild</a></div><div class="itemInfo">' +
    '<a class="trademarktitle" href="/sv/trademarks/unison">Unison</a>' +
    '<div class="title"><a ' + identity + '>' + name + '</a></div>' +
    '<div class="priceContainer">' + amount + '</div>' +
    '<div class="buyContainer"><a class="buyNowBtn" ' + identity + '>Välj</a>' +
    '<div class="stock">' + stock + '</div></div></div></div></div></div>';
}
function brightGridFixture(items, head = '') {
  return '<head>' + head + '</head><body><div id="trademarkWrapper">' +
    '<div class="articlelistviewcontainer responsive" data-impressionlist="Varumärke">' +
    '<div id="mp_cphMain_ctl05_alvTrademark_alvUpd"><div class="shopWindow">' +
    items + '</div></div></div></div></body>';
}

test('Bright lists admit only canonical Swedish brand URLs and one sequential next link', () => {
  const base = brightCardBase;
  assert.equal(lib.isBrightListing(base), true);
  assert.equal(lib.isBrightListing(base + '?page=12'), true);
  for (const candidate of [base + '/', base + '.rss', base + '?page=0', base + '?page=01',
    base + '?page=2&sort=3', base + '#end', base.replace('www.', 'www.evil.'),
    base.replace('https:', 'http:'), base.replace('/unison', '/../unison')]) {
    assert.equal(lib.isBrightListing(candidate), false);
    assert.equal(lib.readBrightListing(brightGridFixture(brightCardFixture()), candidate).cards.length, 0);
  }
  const link = target => '<link rel="next" href="' + target + '">';
  const read = (head, url = base) => lib.readBrightListing(brightGridFixture(brightCardFixture(), head), url);
  assert.equal(read(link(base + '?page=2')).next, base + '?page=2');
  assert.equal(read(link('?page=3'), base + '?page=2').next, base + '?page=3');
  assert.equal(read(link('/sv/trademarks/unison?page=2')).next, base + '?page=2');
  for (const target of ['?page=1', '?page=3', '?page=2&sort=1', 'https://evil.invalid/?page=2',
    '/sv/trademarks/another?page=2', '/sv/trademarks/../trademarks/unison?page=2']) {
    assert.equal(read(link(target)).next, undefined);
  }
  assert.equal(read(link('?page=2') + link('?page=3')).next, undefined);
  assert.equal(read('<link rel="canonical" href="' + base + '-other">').cards.length, 0);
});

test('Bright returns the trademark grid only, excluding recommendations, cart and unrelated offers', () => {
  const advert = brightCardFixture({url: '/sv/articles/2.1.1/widget', ref: 'AD123'});
  const related = '<div class="shopWindow">' + advert + '</div>';
  const page = brightGridFixture(brightCardFixture() + '<aside>' + related + '</aside>')
    .replace('</body>', '<div class="cart">' + related + '</div>' + related + '</body>');
  const {cards} = lib.readBrightListing(page, brightCardBase);
  assert.deepEqual(structuredClone(cards), [{name: 'Päron opal', brand: 'Unison', ref: 'UN7733290',
    url: 'https://www.bright123.se' + brightCardURL, stock: '18 st i lager', price: 84}]);
  for (const bad of [brightCardFixture({url: 'https://evil.invalid' + brightCardURL}),
    brightCardFixture({url: brightCardURL + '?color=red'}), brightCardFixture({ref: ''}),
    brightCardFixture().replace('UN7733290', 'OTHER'), brightCardFixture().replace('/unison', '/other'),
    brightCardFixture().replace('paron-opal', 'another-name')]) {
    assert.equal(lib.readBrightListing(brightGridFixture(bad), brightCardBase).cards.length, 0);
  }
});

test('Bright retains cards for detail checks when a single current SEK amount cannot be verified', () => {
  const read = amount => lib.readBrightListing(brightGridFixture(brightCardFixture({amount})), brightCardBase).cards[0];
  assert.equal(read('<span class="price">1&nbsp;299,50 kr</span>').price, 1299.5);
  assert.equal(read('<span class="price">99 SEK</span>').price, 99);
  for (const amount of ['', '<span class="price">från 99 kr</span>', 'Från <span class="discount">99 kr</span>',
    '<div class="regularPrice">99 kr</div>', '<span class="price">0 kr</span>',
    '<span class="price">99</span>', '<span class="price">99 EUR</span>',
    '<span class="price">99 – 149 kr</span>', '<span class="price">84 kr</span><span class="discount">75 kr</span>',
    '<span class="discount">84 kr</span><div class="regularPrice">(75 kr)</div>',
    '<span class="price" aria-label="Från 99 kr">99 kr</span>',
    '<span class="discount">84 kr</span><span class="discount">75 kr</span>']) {
    assert.equal(read(amount).price, null, amount);
  }
});

test('Bright collapses identical duplicates and excludes conflicting card identities and values', () => {
  const one = brightCardFixture();
  const read = other => lib.readBrightListing(brightGridFixture(one + other + one), brightCardBase).cards;
  assert.equal(read(one).length, 1);
  for (const conflict of [{amount: '<span class="price">42 kr</span>'},
    {ref: 'DIFFERENT'}, {url: '/sv/articles/2.1.2/other'}, {stock: 'Slut'}, {name: 'Other'}]) {
    assert.equal(read(brightCardFixture(conflict)).length, 0);
  }
});

const site = 'https://www.bright123.se';
const first = site + brightCardURL;
const article = i => site + '/sv/articles/2.67.' + i + '/taklampa';
const brandMap = '<urlset xmlns:triton="urn:triton"><url triton:title="Unison"><loc>' + brightCardBase + '</loc></url></urlset>';
const xml = entries => '<urlset xmlns:triton="urn:triton">' + entries.map(([url, ref]) =>
  '<url triton:ref="' + ref + '"><loc>' + url + '</loc></url>').join('') + '</urlset>';
const own = {id: 'p', brandId: 'b', sku: '7733290', ean: '7340037011673'};
const link = {url: first, productId: 'p', verifiedAt: new Date(start - day).toISOString()};
const catalog = () => ({
  version: 1, urlChecks: true, blockedUntil: null, pacing: {version: 1},
  ownProducts: [own], brands: [{id: 'b', name: 'Unison', aliases: ['UNI']}], known: [], seen: [],
});
const detail = (url, sku, ean, price = 84) =>
  '<link rel="canonical" href="' + url + '"><meta property="og:type" content="product">' +
  '<h1><span itemprop="name">Taklampa</span><span class="trademark"><a>Unison</a></span></h1>' +
  '<div class="priceContainer"><span class="price"><span itemprop="price">' + price + ' kr</span></span></div>' +
  '<table class="attributes"><tr><td>EAN-kod</td><td>' + ean + '</td></tr>' +
  '<tr><td>Leverantörens artikelnummer</td><td>' + sku + '</td></tr></table>';
const respond = (map, get, card = {}) => url => url.endsWith('articles-1.xml') ? xml(map)
  : url.endsWith('trademarks.xml') ? brandMap
  : url === brightCardBase ? brightGridFixture(brightCardFixture(card)) : get(url);

test('Hourly Bright discovery prioritizes brand + reference, confirms details and never saves non-own prices', async () => {
  const others = Array.from({length: 8}, (_, i) => [article(i), 'UN0' + i]);
  const plan = catalog();
  plan.seen.push({url: article(0)});
  const {lib, calls, events} = sandbox(respond([...others, [first, 'UN7733290']], u =>
    u === first ? detail(u, own.sku, own.ean) : detail(u, own.sku, '7330566402486')));
  await lib.collectBright(plan);
  assert.deepEqual(calls.slice(3).map(c => c.url), [first, ...[1, 2, 3, 4].map(article)]);
  assert.ok(calls.slice(1).every((c, i) => c.now - calls[i].now >= 6000));
  assert.equal(events.length, 3);
  assert.equal(events[0].ean, own.ean);
  assert.equal(events[1].type, 'bright123_url_checks');
  assert.equal(events[1].urls.length, 5);
  const state = events[2].progress;
  assert.equal(state.report.status, 'completed');
  assert.equal(state.report.newPrices, 1);
  assert.equal(state.report.filtered, 4);
  assert.equal(state.usage[0].count, 5);
  assert.equal(state.report.likely, 1);
});

test('Hourly Bright matches unique identifiers only and never swaps the known product', () => {
  const plan = catalog();
  plan.ownProducts.push({...own, id: 'q', ean: '7330566402486', sku: '123'});
  plan.known = [link];
  const row = {...own, competitor_url: first, brand: 'UNI'};
  const {match} = lib.indexBright(plan);
  assert.equal(match(row).id, 'p');
  assert.equal(match({...row, ean: null}).id, 'p');
  for (const changes of [{ean: '7330566402486'}, {ean: '00000000'}, {brand: 'Other'}, {sku: '123'}, {sku: '7733290*'},
    {ean: null, sku: '7733290*'}, {competitor_url: article(12)}, {ean: '7330566402486', sku: '123'}]) {
    assert.equal(match({...row, ...changes}), undefined);
  }
  plan.ownProducts.push({...own, id: 'r'});
  assert.equal(lib.indexBright(plan).match(row), undefined);
  assert.equal(lib.indexBright(plan).match({...row, ean: null}), undefined);
});

test('Fresh matching card saves one request only after exact detail confirmation, changes require new detail', async () => {
  const map = [[first, 'UN7733290']];
  const plan = catalog();
  const firstPass = sandbox(respond(map, u => detail(u, own.sku, own.ean)));
  await firstPass.lib.collectBright(plan);
  const state = firstPass.events.at(-1).progress;
  state.mapAt = start - hour;
  plan.known.push(link);
  for (const changed of [false, true]) {
    const pass = sandbox(respond(map, u => detail(u, own.sku, own.ean, 90),
      changed ? {amount: '<span class="price">92 kr</span>'} : {}), start + 13 * hour);
    await pass.lib.collectBright({...plan, pacing: structuredClone(state)});
    assert.equal(pass.events[0].competitor_price, changed ? 90 : 84);
    assert.equal(pass.events[0].ean, changed ? own.ean : null);
    assert.equal(pass.events.at(-1).progress.report.listingPrices, changed ? 0 : 1);
    assert.deepEqual(pass.calls.map(c => c.url), changed ? [brightCardBase, first] : [brightCardBase]);
  }
});

test('Expired, ambiguous or mismatched cards cannot renew a verified price', () => {
  const ix = lib.indexBright({...catalog(), known: [link]});
  const card = {url: first, name: 'LED', ref: 'UN7733290', price: 84, brand: 'Unison', stock: '18 st i lager'};
  const prior = {...own, at: start, ref: card.ref, price: 84, brand: 'Unison'};
  assert.equal(lib.listingPrice(card, prior, ix).competitor_price, 84);
  for (const changes of [{at: start - 8 * day}, {ean: '7330566402486'}, {id: 'q'}, {price: 99}, {sku: '7733290*'}]) {
    assert.equal(lib.listingPrice(card, {...prior, ...changes}, ix), undefined);
  }
  for (const changes of [{price: null}, {stock: null}, {ref: '123'}, {brand: 'Other'}, {stock: 'Ej i lager'}]) {
    assert.equal(lib.listingPrice({...card, ...changes}, prior, ix), undefined);
  }
});

test('Bright rolls a strict 24h budget and promotes only after both age and successful passes', () => {
  for (const [target, next] of [[50, 100], [100, 200], [200, 300], [300, 400], [400, 400]]) {
    const state = {target, since: start - day, successes: 17};
    assert.equal(lib.brightBudget(state, start), Math.ceil(target / 20));
    state.successes = 18;
    assert.equal(lib.brightBudget(state, start), Math.ceil(next / 20));
    assert.equal(state.target, next);
    assert.equal(lib.brightBudget(state, start + hour), Math.ceil(next / 20));
  }
  const state = {usage: [{at: start - day, count: 15}, {at: start - hour, count: 98}]};
  assert.equal(lib.brightBudget(state, start), 2);
  state.usage.push({at: start, count: 2});
  assert.equal(lib.brightBudget(state, start), 0);
});

test('Bright preserves cooldown and attempts through pressure and rejects invalid catalogs before HTTP', async () => {
  for (const [response, minimum] of [
    [new Response('', {status: 429}), 6], [new Response('', {status: 403}), 24],
    [new Response('', {status: 503, headers: {'Retry-After': '48000'}}), 13],
    ['<title>Just a moment</title>', 24], [new Response('', {status: 500}), 1],
  ]) {
    const pass = sandbox(respond([[first, 'UN7733290'], [article(1), 'UN21']], () => response));
    await assert.rejects(pass.lib.collectBright(catalog()), /Paused until/);
    const checkpoint = pass.events.at(-1);
    assert.equal(checkpoint.progress.target, 50);
    assert.equal(checkpoint.progress.report.status, 'failed');
    assert.equal(checkpoint.progress.usage[0].count, 1);
    assert.ok(Date.parse(checkpoint.blockedUntil) >= start + minimum * hour);
    assert.equal(pass.calls.length, 4);
    assert.equal(pass.events.length, 1);
  }
  for (const changes of [{pacing: {}}, {urlChecks: false}, {blockedUntil: new Date(start + day).toISOString()}]) {
    const pass = sandbox();
    await assert.rejects(pass.lib.collectBright({...catalog(), ...changes}), /Invalid or paused/);
    assert.equal(pass.calls.length, 0);
  }
});

test('Adaptive plan reserves oldest refreshes and discovery even beyond the legacy page cap', async () => {
  const plan = catalog();
  const map = [[first, 'UN7733290']];
  for (let i = 0; i < 4320; i++) {
    const id = 'i' + i;
    plan.known.push({...link, url: article(i), productId: id});
    plan.ownProducts.push({id, sku: id, brandId: 'b', ean: null});
    map.push([article(i), id]);
  }
  const pass = sandbox(respond(map, () => new Response('', {status: 429})));
  await assert.rejects(pass.lib.collectBright(plan), /HTTP 429/);
  const {report} = pass.events.at(-1).progress;
  assert.equal(report.knownPlanned, 120);
  assert.equal(report.newPlanned, 1);
  assert.equal(pass.calls.at(-1).url, article(0));
});

test('Gone listing and product pages rotate without polling them again, Retry-After always wins', async () => {
  const plan = catalog();
  const map = [[article(1), 'UN111'], [first, 'UN7733290']];
  const pass = sandbox(respond(map, url => url === first ? detail(first, own.sku, own.ean) : new Response('', {status: 410})));
  await pass.lib.collectBright(plan);
  const state = pass.events.at(-1).progress;
  assert.equal(state.report.missing, 1);
  assert.equal(state.report.status, 'completed');
  assert.equal(state.report.checked, 1);
  assert.equal(state.deferred[0].url, article(1));
  assert.equal(state.report.retriedProduct, 0);
  const listing = sandbox(u => u.endsWith('articles-1.xml') ? xml(map)
    : u.endsWith('trademarks.xml') ? brandMap
    : u === brightCardBase ? new Response('', {status: 404})
    : detail(u, own.sku, own.ean));
  await listing.lib.collectBright(catalog());
  assert.equal(listing.events.at(-1).progress.report.missing, 1);
  const throttled = sandbox(respond(map, () => new Response('', {status: 404, headers: {'Retry-After': '500'}})));
  await assert.rejects(throttled.lib.collectBright(catalog()), /HTTP 404.*Retry-After/);
  assert.equal(throttled.calls.length, 4);
});

test('A damaged page invalidates previous detail evidence and cannot supply an offer', async () => {
  const original = detail(first, own.sku, own.ean);
  for (const html of [
    original.replace('</table>', '<tr><td>EAN-kod</td><td>7330566402486</td></tr></table>'),
    original.replace('</table>', '<tr><td>Leverantörens artikelnummer</td><td>777</td></tr></table>'),
    original.replace('</div>', '<meta itemprop="priceCurrency" content="EUR"></div>'),
    original.replace('itemprop="price">84', 'itemprop="price" content="84">Från 84'),
    original.replace(first, article(1)),
  ]) {
    const plan = catalog();
    plan.known = [link];
    plan.pacing.details = lib.pack([[first, {...own, at: start, ref: 'UN7733290', price: 99, brand: 'Unison'}]]);
    const pass = sandbox(respond([[first, 'UN7733290']], () => html));
    await assert.rejects(pass.lib.collectBright(plan), /First unreadable/);
    const state = pass.events.at(-1).progress;
    assert.equal(state.report.checked, 0);
    assert.equal(state.report.prices, 0);
    assert.deepEqual(JSON.parse(require('node:zlib').gunzipSync(Buffer.from(state.details, 'base64'))), []);
  }
});

test('Hourly progress finishes a partial batch even with a missing final URL', async () => {
  const plan = catalog();
  plan.known = [link];
  const map = [[first, 'UN7733290'], ...Array.from({length: 5}, (_, i) => [article(i), 'UN0' + i])];
  const pass = sandbox(respond(map, url => url === article(4)
    ? new Response('', {status: 404}) : detail(url, own.sku, own.ean)));
  await pass.lib.collectBright(plan);
  assert.deepEqual(pass.logs.filter(l => l.includes('Processed ')), [
    'PROGRESS: Phase 2: Processed 5/6 products', 'PROGRESS: Phase 2: Processed 6/6 products',
  ]);
  assert.equal(pass.events.at(-1).progress.report.prices, 1);
});
