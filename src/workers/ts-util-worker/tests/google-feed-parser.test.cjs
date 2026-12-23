const test = require('node:test');
const assert = require('node:assert/strict');
const { parseGoogleFeed, parseFeedAmount } = require('../dist/google-feed');

test('Swedish and international prices preserve cents without guessing malformed values', () => {
  for (const price of ['1299,50 kr', '1\u00a0299,50 SEK', '1.299,50 SEK', '1,299.50 SEK', '1299.500000 sek']) {
    assert.deepEqual(parseFeedAmount(price), { price: 1299.5, currency: 'SEK' });
  }
  for (const price of ['1,299', '2 3', '3 SEK 4', 'NaN', '-3.14', '123456789', '1.2.3', '']) {
    assert.throws(() => parseFeedAmount(price));
  }
});

test('shop prices honor a sale period and Atom links', t => {
  const xml = `<feed><entry><g:title>Fixture</g:title><link href="https://shop.invalid/?id=007&amp;size=S"/>
    <g:price>999 SEK</g:price><g:sale_price>849 SEK</g:sale_price>
    <g:sale_price_effective_date>2026-12-01T00:00:00+01:00/2026-12-02T00:00:00+01:00</g:sale_price_effective_date>
    </entry></feed>`;
  let now;
  t.mock.method(Date, 'now', () => Date.parse(now));
  for (const [time, price] of [['2026-11-30T22:59:59Z', 999], ['2026-11-30T23:00:00Z', 849], ['2026-12-01T23:00:00Z', 999]]) {
    now = time;
    const [item] = parseGoogleFeed(xml);
    assert.equal(item.our_retail_price, price);
    assert.equal(item.our_url, 'https://shop.invalid/?id=007&size=S');
  }
});

test('multiple currencies and invalid prices stop a snapshot instead of mixing values', () => {
  for (const field of ['<g:cost_of_goods_sold>19 EUR</g:cost_of_goods_sold>',
    '<g:sale_price>50 EUR</g:sale_price>', '<g:price>80 SEK</g:price>', '<g:sale_price>0 SEK</g:sale_price>']) {
    assert.throws(() => parseGoogleFeed(`<channel><item><title>X</title><g:price>99 SEK</g:price>${field}</item></channel>`));
  }
});
