const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const { NextResponse } = require('next/server');
const path = 'src/app/api/scrapers/[scraperId]/run/[runId]/';
const params = Promise.resolve({ scraperId: 's1', runId: 'r1' });
const owned = { id: 'r1', user_id: 'user', scraper_id: 's1', status: 'pending', is_test_run: false };

function setup(rows, user = 'user') {
  const tables = { scrapers: [{ id: 's1', user_id: 'user', scraper_type: 'typescript' }], scraper_runs: rows };
  const db = { from(table) {
    let list = tables[table];
    let update;
    return {
      select() { return this; }, order() { return this; }, limit() { return this; },
      eq(key, value) { list = list.filter(row => row[key] === value); return this; },
      in(key, values) { list = list.filter(row => values.includes(row[key])); return this; },
      update(values) { update = values; return this; },
      async maybeSingle() {
        if (update) for (const row of list) Object.assign(row, update);
        return { data: list[0] || null };
      },
      async insert(row) { list.push(row); return { error: null }; }
    };
  }};
  return file => {
    const source = fs.readFileSync(file, 'utf8');
    const js = ts.transpileModule(source, { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS
    }}).outputText;
    const context = { exports: {}, console, require(key) {
      if (key === 'next/server') return { NextResponse };
      if (key === 'next-auth') return { getServerSession: () => ({user: {id: user}}) };
      if (key === '@/lib/auth/options') return {};
      if (key === '@/lib/utils/uuid') return { ensureUUID: x => x };
      if (key === '@/lib/supabase/server') return { createSupabaseAdminClient: () => db };
      if (key.startsWith('node:') || ['fs','os','crypto','path','child_process'].includes(key)) return require(key);
      throw new Error('Unexpected dependency ' + key);
    }};
    vm.runInNewContext(js, context);
    return context.exports;
  };
}

test('enqueue returns immediately, reconnects to queued jobs and isolates previews and owners', async () => {
  const rows = [];
  const { ScraperExecutionService: service } = setup(rows)('src/lib/services/scraper-execution-service.ts');
  await assert.rejects(service.runScraper('s1', 'stranger'), /not found/);
  const full = await service.runScraper('s1','user');
  assert.equal((await service.runScraper('s1','user')).runId, full.runId);
  assert.notEqual((await service.runScraper('s1','user',true)).runId, full.runId);
  assert.deepEqual(rows.map(row => [row.status, row.is_test_run]), [['pending',false],['pending',true]]);
});

test('stop cannot overwrite final status and does not read other users or scrapers', async () => {
  for (const values of [{user_id:'other'}, {scraper_id:'other'}, {status:'completed'}, {status:'failed'}]) {
    const row = {...owned, ...values};
    const load = setup([row]);
    const status = await load(path+'status/route.ts').GET(null, {params});
    const stop = await load(path+'stop/route.ts').POST(null, {params});
    assert.equal(stop.status, values.status ? 200 : 404);
    assert.equal(status.status, stop.status);
    assert.equal(row.status, values.status || 'pending');
  }
});
test('stopped is terminal and compact JSON logs retain phase and message', async () => {
  const load = setup([{...owned, progress_messages:['earlier','{"msg":"Phase 2: Running"}']}]);
  assert.equal((await load(path+'stop/route.ts').POST(null, {params})).status, 200);
  const data = await (await load(path+'status/route.ts').GET(null, {params})).json();
  assert.equal(data.status, 'stopped');
  assert.equal(data.isComplete, true);
  assert.equal(data.currentPhase, 2);
  assert.deepEqual(data.progressMessages, ['Phase 2: Running','earlier']);
});
