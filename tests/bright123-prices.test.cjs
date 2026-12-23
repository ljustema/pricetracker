const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const cheerio = require('cheerio');

// Synthetic pages exercise the scraper's actual selectors and parser. No HTTP.
const source = fs.readFileSync('scrapers/bright123.ts', 'utf8');
const ast = ts.createSourceFile('bright123.ts', source, ts.ScriptTarget.Latest, true);
const names = new Set(['parsePrice', 'extractProductData', 'extractStockData', 'extractBright123AttributeFields']);
const snippets = ast.statements.filter(n =>
  (ts.isFunctionDeclaration(n) && names.has(n.name?.text)) ||
  (ts.isVariableStatement(n) && n.declarationList.declarations.some(d => d.name.getText(ast) === 'CONFIG'))
).map(n => n.getText(ast));
const ctx = { logProgress() {}, logError(message, error) { throw error || Error(message); } };
vm.runInNewContext(ts.transpile(snippets.join('\n'), { target: ts.ScriptTarget.ES2022 }), ctx);
function page(priceMarkup) {
  const html = '<h1><span itemprop="name">Taklampa</span></h1>' +
    '<div class="priceContainer">' + priceMarkup + '</div>';
  return ctx.extractProductData(cheerio.load(html), 'https://www.bright123.se/sv/articles/fixture');
}
const regular = (text, attr = '') =>
  '<span class="price"><span itemprop="price" content="' + attr + '">' + text + '</span></span>';

test('Bright123 reads the entire Swedish amount in structured and visible prices', async () => {
  for (const [raw, expected] of [['1 299,50', 1299.5], ['1\u00a0299,50 kr', 1299.5],
      ['299.90', 299.9], ['329.0000', 329], ['150 000 kr', 150000], ['455:-', 455]]) {
    for (const markup of [regular(raw), regular('', raw)]) {
      assert.equal((await page(markup))?.competitor_price, expected, raw);
    }
  }
});

test('Bright123 keeps a discounted amount separate from the old price', async () => {
  const offer = regular('2 590 kr') +
    '<span class="discountPrice"><span itemprop="price" content="1 995,50">1 995,50 kr</span></span>';
  assert.equal((await page(offer)).competitor_price, 1995.5);
});

test('Bright123 skips invalid amounts and never merges multiple prices', async () => {
  for (const raw of ['12 kr 99 kr', '2 för 30 kr', '-80', '0', 'NaN', 'Infinity', '1.00.20', '99 EUR']) {
    assert.equal(await page(regular(raw)), null, raw);
    assert.equal(await page(regular('', raw)), null, raw);
  }
  assert.equal(await page(regular('699 kr') + regular('899 kr')), null);
  assert.equal((await page(regular('699 kr') + regular('699 kr'))).competitor_price, 699);
});
