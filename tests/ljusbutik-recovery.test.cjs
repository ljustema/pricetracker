const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const source = fs.readFileSync(path.join(__dirname, '../scrapers/stockholms-ljusbutik.ts'), 'utf8');
const lib = {};
const compiled = ts.transpileModule(source + '\nexport {transport, scrape, catalogIndex, parseOffer, discoveryQueue};', {
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true}
});
new Function('exports', 'require', 'module', 'console', compiled.outputText)(lib,require,{}, {error(){}});
const base = 'https://www.ljusbutik.se';
const product = n => base + '/sv/articles/2.1.' + n + '/brand-item-' + n;
const xml = base + '/sv/sitemap-articles-1.xml';
const site = '<sitemapindex><sitemap><loc>' + xml + '</loc></sitemap></sitemapindex>';
const list = urls => '<urlset>' + urls.map(u=>'<url><loc>'+u+'</loc></url>').join('') + '</urlset>';
const html = (n,price='123.00',extra='') => '<div itemtype="http://schema.org/Product"><h1>Lampa</h1>' +
  '<div class="priceWrap"><span itemprop="offers"><span itemprop="price" content="'+price+'"></span>' +
  '<meta itemprop="url" content="'+product(n)+'"><meta itemprop="priceCurrency" content="SEK"></span></div>' +
  '<table><tr><td>Varumärke</td><td>Bränd</td></tr><tr><td>EAN-kod</td><td>'+(7319503057300+n)+'</td></tr>' +
  '<tr><td>Leverantörens artikelnummer</td><td>S-'+n+'</td></tr></table>'+ extra +'</div>';
const plan = () => ({
  version:1, urlChecks:true, seen:[], brands:[{id:'brand',name:'Brand',aliases:['Bränd']}],
  ownProducts:Array.from({length:50},(_,i)=>({id:String(i),brandId:'brand',sku:'S'+i,ean:String(7319503057300+i)})),
  known:Array.from({length:13},(_,i)=>({url:product(i),productId:String(i)})),
});
const response = (code,delay) => new Response('body',{status:code,headers:delay?{'Retry-After':delay}:{}});
test('single request queue respects server cooldown, timeout backoff and request gap',async()=>{
  const results=[response(503,'15'),response(200),response(429,'95'),response(200)];
  const waits=[];
  const read=lib.transport(async()=>results.shift(),async ms=>waits.push(ms));
  assert.equal(await read(xml),'body');
  assert.equal(await read(product(1)),'body');
  assert.deepEqual(waits,[15000,6000,95000]);
  const later=new Date(105000).toUTCString();
  const replies=[response(429,later),response(200)];
  await lib.transport(async()=>replies.shift(),async ms=>assert.equal(ms,95000),()=>10000)(xml);
});
test('stop on forbidden, long cooldown, or exhausted retries, without following an external link',async()=>{
  for(const [code,retry,count] of [[403,null,1],[429,'600',1],[429,null,3],[503,null,3]]){
    let calls=0;
    const read=lib.transport(async()=>{calls++;return response(code,retry)},async()=>{});
    await assert.rejects(read(product(1)),new RegExp('HTTP '+code));
    await assert.rejects(read('https://other.invalid/page'),/Unexpected/);
    assert.equal(calls,count);
  }
  let calls=0;
  const read=lib.transport(async()=>{if(!calls++)throw Error('timeout');return response(200)},async()=>{});
  assert.equal(await read(xml),'body');
});
test('known prices first, rotating discovery, safe URL checks and no duplicate or unrelated prices',async()=>{
  const p=plan(), requests=[],output=[];
  p.seen=[{url:product(13),verifiedAt:'2026-12-01'}];
  const links=Array.from({length:43},(_,i)=>product(i));
  const result=await lib.scrape({ljusbutikCatalog:p},async u=>{
    requests.push(u);
    if(u===base+'/sitemap.xml')return site;
    if(u===xml)return list([...links,links[42],'https://other.invalid/']);
    return html(links.indexOf(u));
  },row=>output.push(row));
  assert.deepEqual(requests.slice(0,13),links.slice(0,13));
  assert.equal(result.knownMatched,13);
  assert.equal(result.discoveryMatched,20);
  assert.equal(requests.includes(product(13)),false);
  assert.equal(new Set(requests).size,35);
  const checks=output.filter(x=>x.urls).flatMap(x=>x.urls);
  assert.equal(checks.length,33);
  assert.equal(output.filter(x=>x.competitor_price===123).length,33);
  const queue=lib.discoveryQueue(links,{...p,seen:checks.map(url=>({url,verifiedAt:'2026-12-02'}))},lib.catalogIndex(p),5);
  assert.ok(queue.every(url=>!checks.includes(url)));
});
test('incomplete run retains genuine rows and fails, including on an empty sitemap',async()=>{
  const p=plan(),rows=[];
  await assert.rejects(lib.scrape({ljusbutikCatalog:p},async u=>{
    if(u.endsWith('.xml'))return site;
    return html(p.known.findIndex(a=>a.url===u));
  },r=>rows.push(r)),/13\/13 known prices.*Missing product links/);
  assert.equal(rows.filter(r=>r.ean).length,13);
  await assert.rejects(lib.scrape({ljusbutikCatalog:p},async u=>{
    if(u===xml)return list([product(14)]);
    if(u.endsWith('.xml'))return site;
    const n=p.known.findIndex(a=>a.url===u);
    return html(n<0?14:n).replace(n===2||n===4?String(7319503057300+n):'NONE','7123123123456');
  },()=>{}),/11\/13 known prices.*Minimum 90%/);
  await assert.rejects(lib.scrape({},async()=>assert.fail()),/catalog required/);
});
test('no inherited variant prices, stale IDs, guesses from article numbers or cross-linked EANs',()=>{
  const p=plan(), index=lib.catalogIndex(p),url=product(1);
  const row=lib.parseOffer(html(1,'89.90','<select name="variant"><option value="2">Other (S2) 12 kr</option></select>'),url);
  assert.equal(row.competitor_price,89.9);
  assert.equal(index.match(row),'1');
  assert.equal(index.match({...row, sku:'S2'}),null);
  assert.equal(index.match({...row, ean:null}),'1');
  assert.equal(index.match({...row, ean:null,sku:null}),null);
  assert.equal(index.match({...row, competitor_url:product(2)}),null);
  assert.equal(index.match({...row, ean:'9999999991234'}),null);
  assert.throws(()=>lib.parseOffer(html(1,'0'),url),/price/);
  assert.throws(()=>lib.parseOffer(html(1)+html(2),url),/ambiguous/);
  assert.throws(()=>lib.parseOffer(html(1),product(2)),/variant/);
});
