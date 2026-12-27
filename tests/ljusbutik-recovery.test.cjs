const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const source = fs.readFileSync(path.join(__dirname, '../scrapers/stockholms-ljusbutik.ts'), 'utf8');
const lib = {};
const compiled = ts.transpileModule(source + '\nexport {transport, scrape, catalogIndex, parseOffer, discoveryQueue, listingHints, isBrandPage, brandPages, nextListing, pacingPlan};', {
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
  version:1, pacing:{version:1,target:400}, urlChecks:true, seen:[], brands:[{id:'brand',name:'Brand',aliases:['Bränd']}],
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
  assert.deepEqual(waits,[15000,12000,95000]);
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
    if(u.endsWith('trademarks.xml'))return list([base+'/sv/trademarks/brand']);
    if(u.endsWith('trademarks/brand'))return '<html></html>';
    if(u===xml)return list([...links,links[42],'https://other.invalid/']);
    return html(links.indexOf(u));
  },row=>output.push(row));
  assert.deepEqual(requests.slice(0,13),links.slice(0,13));
  assert.equal(result.knownMatched,13);
  assert.equal(result.discoveryMatched,20);
  assert.equal(requests.includes(product(13)),false);
  assert.equal(new Set(requests).size,37);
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
    if(u.endsWith('trademarks.xml'))return list([base+'/sv/trademarks/brand']);
    if(u.endsWith('trademarks/brand'))return '<html></html>';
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

test('brand and related product cards suggest only unique catalog URLs, never offers',()=>{
  const p=plan();
  p.brands[0].aliases.push('Glöd & Ljus');
  p.ownProducts.push({id:'other',brandId:'brand',sku:'S-26',ean:null});
  const index=lib.catalogIndex(p);
  const card=(url,sku='S-24',brand='Glöd &amp; Ljus')=>
    '<div class="itemInfo"><div class="trademark"><a>'+brand+'</a></div>'+
    '<div class="title"><a data-artid="'+sku+'" href="'+url+'">Lampa</a></div>'+
    '<div class="priceWrap"><span class="discount">1 kr</span></div></div>';
  const relative=new URL(product(24)).pathname;
  const cards='<div data-impressionlist="Varumärke">'+card(relative)+card(product(24))+
    card(product(25),'s 25','Bränd')+card(product(26),'S-26')+card(product(27),'S-999')+
    card(product(28),'S-28','Brand Outlet')+card(product(29),'-')+card(product(1),'S-2')+
    card(product(30),'S30')+card(product(30),'S31')+card(product(30),'S30')+
    card('https://other.invalid'+relative)+card('//other.invalid'+relative)+
    card(base+'/sv/articles/../'+relative)+card(product(32)+'?variant=1')+card(product(33)+'#x')+
    '<a data-artid="S34" href="'+product(34)+'">Outside card</a></div>';
  assert.deepEqual(lib.listingHints(cards,index),[product(24),product(25)]);
  assert.deepEqual(lib.listingHints('<div data-impressionlist="Relaterade produkter">'+
    card(product(35),'S-35')+'</div>',index),[product(35)]);
  p.brands.push({id:'b',name:'Glöd Ljus',aliases:[]});
  assert.deepEqual(lib.listingHints(card(relative),lib.catalogIndex(p)),[]);
});
test('trademark sitemap accepts unique exact aliases and canonical local URLs only',()=>{
  const p=plan();
  p.brands[0].aliases.push('Glöd & Ljus');
  const root=base+'/sv/trademarks/', alias=root+'glod-ljus';
  const invalid=[root,root+'brand/sub',root+'../brand',root+'%62rand',root+'brand?x=1',
    root+'brand#x',product(1),alias.replace('https:','http:'),alias.replace('.se/','.se.evil/'),
    alias.replace('www.','user@www.')];
  assert.ok(lib.isBrandPage(alias));
  for(const url of invalid)assert.equal(lib.isBrandPage(url),false,url);
  const index=lib.catalogIndex(p);
  assert.deepEqual(lib.brandPages(list([alias,alias,root+'brand',root+'brand-home',...invalid]),index),
    [alias,root+'brand']);
  assert.deepEqual(lib.brandPages(list([alias]),index),[alias]);
  assert.deepEqual(lib.brandPages(site,index),[]);
  p.brands.push({id:'b',name:'Glöd Ljus',aliases:[]});
  assert.deepEqual(lib.brandPages(list([alias]),lib.catalogIndex(p)),[]);
});

test('the 24-hour rolling cap increases only after sustained clean runs and never exceeds 400',()=>{
  const now=Date.now(), day=86400000;
  const recent={at:now-60000,count:97};
  const state={version:1,usage:[recent,{at:now-day,count:3}],cleanSince:now-day,cleanRuns:17};
  assert.equal(lib.pacingPlan(state,now).slots,3);
  assert.equal(lib.pacingPlan({...state,usage:[recent,{at:now-10,count:3}]},now).slots,0);
  assert.equal(lib.pacingPlan({...state,cleanRuns:20,cleanSince:now-day+1},now).target,100);
  for (const [target,next] of [[50,100],[100,200],[200,300],[300,400],[400,400]]) {
    const nextPlan=lib.pacingPlan({...state,usage:[],cleanRuns:18,target},now);
    assert.equal(nextPlan.target,next);
    assert.equal(nextPlan.slots,next/20);
  }
  assert.throws(()=>lib.pacingPlan({...state,target:500},now),/Invalid/);
});

test('each brand follows only its own next page. Confirmed hints survive without writing listing prices',async()=>{
  const p=plan(), output=[],requests=[];
  const now=Date.now(), brand=base+'/sv/trademarks/brand';
  p.known=p.known.map(x=>({...x,verifiedAt:new Date(now-300000).toISOString()}));
  p.pacing={version:1, hints:[product(28)],cachedAt:now,brands:[brand],fallback:[13,14,15,16,17,18,19,20].map(product)};
  const card=n=>'<div class="itemInfo"><div class="trademark">Brand</div><div class="title"><a href="'+product(n)+'" data-artid="S-'+n+'">item</a></div><span class="price">1 kr</span></div>';
  const loader=async u=>{
    requests.push(u);
    if(u===brand)return '<link rel="next" href="?page=2">'+[35,36,37,38,39].map(card).join('');
    const n=Number(u.split('-').pop());
    return html(n,'145.00',n===0?card(22):'');
  };
  const out=await lib.scrape({ljusbutikCatalog:p},loader,x=>output.push(x),()=>now);
  assert.equal(out.knownPlanned,1);
  assert.deepEqual(requests,[product(0),brand,product(28),product(22),product(35),product(36),product(37)]);
  const saved=output.at(-1);
  assert.equal(saved.type,'ljusbutik_checkpoint');
  assert.equal(saved.progress.nextPages[brand],brand+'?page=2');
  assert.deepEqual(saved.progress.hints,[product(38),product(39)]);
  assert.deepEqual(saved.progress.usage,[{at:now,count:5}]);
  assert.equal(saved.progress.report.status,'completed');
  assert.equal(saved.progress.report.hintVisits,5);
  assert.equal(output.filter(x=>x.competitor_price===145).length,6);
  assert.equal(lib.nextListing('<link rel="next" href="https://other.invalid/?page=2">',brand),undefined);
  assert.equal(lib.nextListing('<link rel="next" href="?page=100">',brand),undefined);
  assert.equal(lib.nextListing('<link rel="next" href="?page=3">',brand+'?page=2'),brand+'?page=3');
});
test('adaptive runs persist 429 and server-directed cooldowns and cannot restart early',async()=>{
  const original=global.fetch;
  try {
    const now=Date.now();
    for(const [code,after,hours] of [[429,'120',6],[429,'28800',8],[403,null,24],[503,'36000',10]]){
      const p=plan(),out=[];
      let calls=0;
      global.fetch=async()=>{calls++;return response(code,after)};
      p.pacing={version:1,target:300,cleanRuns:12,cleanSince:now-30000};
      await assert.rejects(lib.scrape({ljusbutikCatalog:p},undefined,x=>out.push(x),()=>now),new RegExp('HTTP '+code));
      assert.equal(calls,1);
      const last=out.at(-1);
      assert.equal(last.progress.report.status,'failed');
      assert.equal(last.progress.cleanRuns,0);
      assert.equal(last.progress.target,code===503?200:50);
      assert.equal(last.progress.slowUntil,now+86400000);
      assert.equal(last.blockedUntil,new Date(now+hours*3600000).toISOString());
      await assert.rejects(lib.scrape({ljusbutikCatalog:{...p,blockedUntil:last.blockedUntil}},undefined,()=>{},()=>now),/cooldown/);
      assert.equal(calls,1);
    }
  }finally{global.fetch=original}
});
test('a large backlog gives older prices priority and allows continued discovery',async()=>{
  const p=plan(),requests=[],output=[];
  p.pacing={version:1,target:400};
  p.known=Array.from({length:40},(_,i)=>({productId:String(i),url:product(i)}));
  const stats=await lib.scrape({ljusbutikCatalog:p},async u=>{
    requests.push(u);
    if(u===xml)return list([40,41,42,43,44].map(product));
    if(u===base+'/sitemap.xml')return site;
    if(u.endsWith('trademarks.xml'))return list([base+'/sv/trademarks/brand']);
    if(u.endsWith('trademarks/brand'))return '<html></html>';
    return html(Number(u.split('-').pop()));
  },x=>output.push(x));
  assert.equal(stats.knownMatched,34);
  assert.equal(stats.discoveryMatched,4);
  assert.equal(stats.checked,38);
});

function variantGroup(n) {
  return html(n,'939.00',
    '<div class="stockInfo">Välj variant för att se lagerstatus</div>' +
    '<select class="matrixtype"><option value="0" selected>Välj wattstyrka</option>' +
    '<option value="433">3W</option><option value="434">6W</option></select>')
    .replace('content="939.00"></span>', 'content="939.00">från 939 kr</span>')
    .replace('S-'+n+'<','-<').replace(String(7319503057300+n),'-');
}

test('a confirmed unselected variant group is checked without a price or inferred identity', () => {
  const page = variantGroup(16);
  let groups = 0;
  assert.equal(lib.parseOffer(page,product(16),()=>groups++),null);
  assert.equal(groups,1);
  for (const damaged of [
    page.replace('SEK','EUR'), page.replace('939.00','0'), page.replace('939.00',''),
    page.replace(product(16),product(15)), page.replace('itemprop="url"','itemprop="unrelated"'),
    page.replace('matrixtype','unrelated'), page.replace('value="0"','value="433"'),
    page.replace('value="434"','value="433"'), page.replace('se lagerstatus','beställa'),
    page.replace('EAN-kod</td><td>-','EAN-kod</td><td>7319503057316'),
    page.replace('artikelnummer</td><td>-','artikelnummer</td><td>S-16'),
    page.replace('</h1>','</h1><div class="priceWrap"><span itemprop="offers"></span></div>'),
    page.replace('itemprop="priceCurrency"','itemprop="other"'),
  ]) assert.throws(()=>lib.parseOffer(damaged,product(16),()=>groups++),/price|currency|variant/);
  assert.equal(groups,1);
});

test('12 known plus 5 new pages can yield 14 prices and two checked groups without lowering coverage', async () => {
  const now=Date.now(), brand=base+'/sv/trademarks/brand';
  async function replay(damaged=false, knownGroup=false) {
    const p=plan(), rows=[];
    p.known=p.known.slice(0,12);
    p.pacing={version:1, target:100, hints:[12,13,14,15,16].map(product),cachedAt:now,brands:[brand],fallback:[product(18)]};
    const result=await lib.scrape({ljusbutikCatalog:p},async url=>{
      if(url===brand)return '<html></html>';
      const n=Number(url.split('-').pop());
      if((knownGroup && (n===0 || n===1)) || n===14 || n===15) {
        const page=variantGroup(n);
        return damaged ? page.replace('SEK','EUR') : page;
      }
      return n===12 ? html(n).replace('7319503057312','-').replace('S-12<','-<') : html(n);
    },row=>rows.push(row),()=>now);
    return {result,rows};
  }
  const {result,rows}=await replay();
  assert.equal(result.knownMatched,12);
  assert.equal(result.variantGroups,2);
  assert.equal(result.checked,17);
  assert.equal(result.failed,0);
  assert.equal(result.prices,14);
  assert.equal(result.discoveryAttempted,5);
  assert.equal(rows.at(-1).progress.report.variantGroups,2);
  assert.equal(rows.at(-1).progress.report.status,'completed');
  assert.equal(rows.at(-1).progress.usage[0].count,5);
  const checks=rows.flatMap(row=>row.urls||[]);
  for(const n of [14,15]) {
    assert.ok(checks.includes(product(n)));
    assert.ok(!rows.some(row=>row.competitor_url===product(n)));
  }
  await assert.rejects(replay(true),/12\/12 known prices, 15\/17 planned pages checked.*90%/);
  await assert.rejects(replay(false,true),/10\/12 known prices, 17\/17 planned pages checked.*90%/);
});
