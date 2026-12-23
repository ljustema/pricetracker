const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const vm = require('node:vm');

function load(path, imports = {}) {
  const script = ts.transpileModule(fs.readFileSync('src/' + path + '.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const context = { exports: {}, require(name) {
    if (name in imports) return imports[name];
    throw new Error('Unexpected import: ' + name);
  }, console: { error() {} } };
  vm.runInNewContext(script, context);
  return context.exports;
}
const { calculateMargin } = load('components/insights/margins');
test('estimated margin compares net receipts with net cost, retains losses and rounds minimums up', () => {
  const result = calculateMargin(125,68,25,32);
  assert.equal(result.margin,32);
  assert.equal(result.below,false);
  assert.equal(result.minimum,125);
  assert.equal(calculateMargin(125,68.01,25,32).minimum,126);
  assert.equal(calculateMargin(125,110,25,32).margin,-10);
  assert.equal(calculateMargin(100,50,0,20).margin,50);
  for (const args of [[0,1,25,32],[50,0,0,32],[50,10,NaN,5],[100,10,-10,5],[100,10,20,100]]) {
    assert.equal(calculateMargin(...args),null);
  }
});
function endpoint(path, result, authorized = true) {
  const calls = [];
  const report = load('app/api/insights/products/report', {
    'next/server': { NextResponse: Response },
    'next-auth': { getServerSession: async () => authorized ? { user: { id: 'current' } } : null },
    '@/lib/auth/options': {},
    '@/lib/utils/uuid': { ensureUUID: x => 'scope-' + x },
    '@/lib/supabase/server': { createSupabaseAdminClient: () => ({ rpc: async (name, args) => {
      calls.push([name, args.p_user_id]);
      return result;
    } }) }
  });
  return { ...load('app/api/insights/' + path + '/route', { '../products/report': report }), calls };
}
test('refresh succeeds only after an owner-scoped calculation has completed', async () => {
  const valid = endpoint('refresh-statistics', { data: [{ snapshot_day: '2026-12-23', rows_written: 1, matched_products: 0 }] });
  const result = await valid.POST();
  assert.equal(result.status, 200);
  assert.equal((await result.json()).success,true);
  assert.deepEqual(valid.calls,[['insights_refresh_today','scope-current']]);
  for (const data of [{error: { message:'timeout' }}, {data:[]}, {data:[{success:true,is_already_refreshing:true}]}]) {
    assert.equal((await endpoint('refresh-statistics',data).POST()).status,500);
  }
});
test('margin inputs require the signed-in user and never cache the result', async () => {
  for (const [path,method] of [['refresh-statistics','POST'],['margins','GET'],['refresh-statistics-status','GET']]) {
    const denied=endpoint(path,{},false);
    assert.equal((await denied[method]()).status,401);
    assert.deepEqual(denied.calls,[]);
  }
  const route=endpoint('margins',{data:{total:500,currency:'SEK',products:[]}});
  const response=await route.GET();
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(route.calls,[['insights_margin_inputs','scope-current']]);
  assert.equal((await endpoint('margins',{data:{total:1}}).GET()).status,500);
});
