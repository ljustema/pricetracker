const test = require('node:test');
const assert = require('node:assert/strict');
const { PrestashopClient } = require('../dist/prestashop-client');
const { IntegrationSyncService } = require('../dist/integration-sync-service');

function clientFixture(t) {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const client = new PrestashopClient('https://shop.invalid/api', 'dummy-key');
  client.detectVersion = async () => '1.7.8';
  client.getDefaultCurrency = async () => 'SEK';
  const product = (id, active = 1) =>
    `<product><id>${id}</id><name>Test ${id}</name><active>${active}</active><ean13>0030123456789</ean13>
       <supplier_reference>0001</supplier_reference><price>100</price></product>`;
  const urls = [];
  const responses = [
    '<products><product id="1"/><product id="7"/><product id="12"/></products>',
    `<products>${product(1)}${product(7)}${product(12, 0)}</products>`,
  ];
  t.mock.method(global, 'fetch', async url => {
    urls.push(url);
    const xml = responses.shift();
    if (xml instanceof Error) throw xml;
    if (!xml) throw new Error('Unexpected request');
    return { ok: true, text: async () => `<prestashop>${xml}</prestashop>` };
  });
  client.getProductPriceWithTax = async () => 125;
  return { client, product, urls, responses };
}

test('PrestaShop fetches every listed ID, preserves identifiers and filters inactive items afterwards', async t => {
  const { client, urls } = clientFixture(t);
  const items = [];
  await client.fetchProductsInBatches({ onBatchReceived: async rows => items.push(...rows) });
  assert.match(urls[1], /filter\[id\]=\[1\|7\|12\]$/);
  assert.deepEqual(items.map(item => item.id), ['1', '7']);
  assert.equal(items[0].ean13, '0030123456789');
  assert.equal(items[0].reference, '0001');
});

test('a failed staging callback propagates and stops subsequent PrestaShop batches', async t => {
  const { client, product, urls, responses } = clientFixture(t);
  responses[1] = `<products>${product(1)}</products>`;
  await assert.rejects(client.fetchProductsInBatches({
    batchSize: 1, onBatchReceived: async () => { throw new Error('Insert failed'); },
  }), /Insert failed/);
  assert.equal(urls.length, 2);
});

for (const scenario of ['no list', 'incomplete', 'truncated', 'failed request', 'individual failure']) {
  test(`an incomplete PrestaShop snapshot rejects before the removal phase: ${scenario}`, async t => {
    const { client, product, responses } = clientFixture(t);
    if (scenario === 'no list') responses[0] = '<products/>';
    if (scenario === 'incomplete') responses[1] = `<products>${product(1)}${product(12)}</products>`;
    if (scenario === 'truncated') responses[1] = responses[1].slice(0, -5);
    if (scenario === 'failed request') responses[1] = new Error('Request failed');
    if (scenario === 'individual failure') {
      client.detectVersion = async () => '1.7.6.1';
      responses[1] = product(1);
      responses.push(new Error('Request failed'));
    }
    let called = false;
    await assert.rejects(client.fetchProductsInBatches({ onBatchReceived: async () => { called = true; } }));
    assert.equal(called, false);
  });
}

test('the fallback compares percentage and amount reductions in the same unit, in either order', async t => {
  const { client } = clientFixture(t);
  client.getProductPriceWithTax = async () => null;
  const prices = [
    { reduction_type: 'amount', reduction: '5' },
    { reduction_type: 'percentage', reduction: '0.10' },
    { reduction_type: 'amount', reduction: '15' },
  ];
  client.makeRequest = async endpoint => {
    if (endpoint.startsWith('specific_prices?')) {
      return { prestashop: { specific_prices: { specific_price: prices.map((_, i) => ({ id: i + 1 })) } } };
    }
    return { prestashop: { specific_price: prices[Number(endpoint.split('/')[1]) - 1] } };
  };
  for (let i = 0; i < 2; i++) {
    assert.equal(await client.calculateFinalPrice({ id: 8, price: '200' }), 225);
    prices.reverse();
  }
});

test('PrestaShop verifies the full staged count above 1,000 without downloading all IDs', async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(PrestashopClient.prototype, 'testConnection', async () => true);
  t.mock.method(PrestashopClient.prototype, 'fetchProductsInBatches', async ({ onBatchReceived }) => {
    await onBatchReceived(Array.from({ length: 1250 }, (_, i) => ({ id: i, ean13: String(i) })), 1, 1);
  });
  let count = 1250;
  const db = {
    from(table) {
      assert.equal(table, 'temp_integrations_scraped_data');
      return {
        select(column, opts) { assert.deepEqual(opts, { count: 'exact', head: true }); return this; },
        eq() { return this; },
        then(resolve) { resolve({ count, error: null }); },
      };
    },
  };
  const service = new IntegrationSyncService('user', 'integration', 'run', db);
  service.log = () => {};
  service.stageBatchWithRetry = async () => true;
  service.updateRunStatus = async () => {};
  const result = await service.syncPrestashop({ api_url: 'https://store.invalid/' });
  assert.equal(result.productsProcessed, 1250);
  count = 1200;
  await assert.rejects(service.verifyStaging(1250), /Staging verification failed/);
  await assert.rejects(service.verifyStaging(0), /No products staged/);
});
