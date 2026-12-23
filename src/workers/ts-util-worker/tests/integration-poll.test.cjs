const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { updateIntegrationStatus } = require('../dist/integration-service');

test('skipped polls release neither a pending claim nor a running job', async () => {
  let poll, claims = 0, executions = 0;
  const claim = Promise.withResolvers();
  const sync = Promise.withResolvers();
  const filters = {};
  const db = {
    rpc() { claims++; return claim.promise; },
    from() {
      return {
        select() { return this; },
        eq(key, value) { filters[key] = value; return this; },
        async single() { return { data: { platform: 'google-feed', configuration: {} } }; },
      };
    },
  };
  const modules = {
    '@supabase/supabase-js': { createClient: () => db },
    dotenv: { config() {} },
    fs: { existsSync: () => true, promises: { appendFile: async () => {} } },
    path: require('node:path'),
    './google-feed': {},
    './operational-report-service': { OperationalReportService: class { async run() {} } },
    './integration-sync-service': { IntegrationSyncService: class {
      async executeSync() { executions++; return sync.promise; }
    } },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../dist/worker'), 'utf8'), {
    exports: {}, require: name => modules[name],
    process: { env: { NEXT_PUBLIC_SUPABASE_URL: 'url', SUPABASE_SERVICE_ROLE_KEY: 'key' }, cwd: () => '.', on() {} },
    setInterval(fn, delay) { if (delay === 30000) poll = fn; },
    console: { log() {}, error: assert.fail },
  });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  poll();
  poll();
  await flush();
  assert.equal(claims, 1);
  claim.resolve({ data: [{ id: 'run', user_id: 'user', integration_id: 'integration' }] });
  await flush();
  assert.equal(executions, 1);
  assert.deepEqual(filters, { id: 'integration', user_id: 'user', is_active: true });
  poll();
  poll();
  await flush();
  assert.equal(claims, 1);
  sync.resolve({ success: true });
  await flush();
  poll();
  assert.equal(claims, 2);
});

test('finishing a sync cannot mark a deactivated integration active again', async () => {
  const filters = {};
  const db = { from: () => ({
    update() { return this; },
    eq(key, value) { filters[key] = value; return this; },
  }) };
  await updateIntegrationStatus(db, 'integration', 'user', 'success');
  assert.deepEqual(filters, { id: 'integration', user_id: 'user', is_active: true });
});
