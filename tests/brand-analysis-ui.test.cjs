const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { JSDOM } = require('jsdom');

// Render the actual tab, trend selectors and opportunity tables. Keep Radix
// portals and chart layout out of this in-memory DOM test.
function load(path, fetch) {
  const toast = () => {};
  const js = ts.transpileModule(fs.readFileSync('src/' + path, 'utf8'), {
    fileName: path,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const context = {
    exports: {}, window, fetch, URLSearchParams, AbortController, console,
    require(name) {
      if (name.startsWith('@/components/insights/brand-analysis/')) return load(name.slice(2) + '.tsx', fetch);
      if (name === '@/lib/utils/format') return load('lib/utils/format.ts', fetch);
      if (name === '@/components/ui/use-toast') return { useToast: () => ({ toast }) };
      if (name === '@/components/ui/select') return {
        Select: ({value, onValueChange, children}) => React.createElement('select', {
          value, onChange: e => onValueChange(e.target.value),
        }, children),
        SelectItem: 'option', SelectTrigger: () => null, SelectContent: React.Fragment
      };
      if (name === 'recharts') return {};
      if (name.startsWith('@/components/ui/')) return new Proxy({}, {
        get: (_, key) => ({Button:'button', Input:'input', Label:'label', Switch: () => null})[key] || 'div'
      });
      return require(name);
    }
  };
  vm.runInNewContext(js, context, {filename: path});
  return context.exports;
}

test('brand chart survives a competitor request, error and retry, and View keeps the right product scope', async t => {
  const dom = new JSDOM('<div id="root"></div>');
  global.window = dom.window;
  global.document = window.document;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const root = require('react-dom/client').createRoot(document.getElementById('root'));
  t.after(async () => {
    await React.act(async () => root.unmount());
    dom.window.close();
    delete global.IS_REACT_ACT_ENVIRONMENT;
    delete global.window;
    delete global.document;
  });
  const urls = [];
  window.open = url => urls.push(new URL(url, 'https://example.test/'));
  const other = 'Light + Lamps & Co.';
  const requests = [];
  let delay;
  const fetch = async url => {
    requests.push(url);
    if (url === '/api/competitors') return Response.json([{id:'shop',name:'First',is_active:true}]);
    if (url.includes('/brands?')) return Response.json({data:[{name:'Eglo',product_count:2}]});
    if (url.includes('/brands-without-prices?')) return Response.json({
      data:[{brand_name:other, opportunity_score:20}], docking:[], trending:[]
    });
    if (url.includes('/competitiveness?')) {
      if (delay) return delay.promise;
      return Response.json({data:[{brand_name:'Eglo',total_products_with_prices:2,market_dominance_percentage:50}]});
    }
    return Response.json({data:[]});
  };
  const Tab = load('components/insights/tabs/BrandAnalysisTab.tsx', fetch).default;
  const {readProductFilters, productRequest} = load('app/app-routes/products/product-filters.ts');
  const select = (index, value) => React.act(async () => {
    const field = document.querySelectorAll('select')[index];
    field.value = value;
    field.dispatchEvent(new window.Event('change', {bubbles:true}));
  });
  await React.act(async () => root.render(React.createElement(Tab)));
  await select(0, 'Eglo');
  const trend = document.querySelector('select');
  assert.equal(trend.value, 'Eglo');
  delay = Promise.withResolvers();
  await select(1, 'shop');
  assert.ok(document.querySelector('[role=status]'));
  assert.equal(document.querySelector('select'), trend);
  await React.act(async () => delay.resolve(new Response(null, {status:500})));
  assert.equal(document.querySelector('select'), trend);
  assert.ok(document.querySelector('[role=alert]'));
  delay = null;
  await React.act(async () => document.querySelector('[role=alert] button').click());
  assert.equal(document.querySelector('select').value, 'Eglo');
  assert.equal(requests.filter(url => url.includes('/price-trends?')).length, 2);
  assert.ok(requests.some(url => url.includes('brand_filter=Eglo')));
  for (const button of document.querySelectorAll('button')) {
    if (button.textContent.trim() === 'View') button.click();
  }
  assert.equal(urls.length, 2);
  const brands = [{name:'Eglo',id:'eglo'}, {name:'Light',id:'partial'}, {name:other,id:'exact'}];
  const [ours, missing] = urls.map(url => {
    assert.equal(url.pathname, '/app-routes/products');
    const req = productRequest(readProductFilters(url.searchParams, brands));
    assert.deepEqual([...req.sourceId], ['shop']);
    return req;
  });
  assert.equal(ours.brand, 'eglo');
  assert.equal(ours.our_products_with_competitor_prices, true);
  assert.equal(missing.brand, 'exact');
  assert.equal(missing.not_our_products, true);
  assert.equal(missing.our_products_with_competitor_prices, false);
});
