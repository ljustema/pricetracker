const test = require('node:test');
const assert = require('node:assert/strict');
const { RunControl, finishClaim } = require('../dist/run-control');

function monitor(t, read) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const control = new RunControl({
    from: table => {
      assert.equal(table, 'scraper_runs');
      return {
        select(column) { assert.equal(column, 'status'); return this; },
        eq(key, value) { assert.equal(key, 'id'); assert.equal(value, 'run'); return this; },
        single: read,
      };
    },
  }, 'run');
  const kills = [];
  const child = { exitCode: null, signalCode: null, kill: signal => kills.push(signal) };
  control.watch(child);
  t.after(() => control.close());
  return { control, child, kills };
}

test('polling terminates a stopped job and force kills only a process that is still alive', async t => {
  let reads = 0;
  const { control, kills } = monitor(t, async () => {
    reads++;
    return { data: { status: 'stopped' } };
  });
  t.mock.timers.tick(10000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.equal(control.stopped, true);
  assert.deepEqual(kills, ['SIGTERM']);
  t.mock.timers.tick(2000);
  assert.deepEqual(kills, ['SIGTERM', 'SIGKILL']);
  assert.equal(await control.shouldStop(), true);
  assert.equal(reads, 1);
});

test('overlapping status checks share a read. Transient errors never kill a running script', async t => {
  let reads = 0;
  const { control, kills } = monitor(t, async () => {
    if (++reads === 1) return { error: { message: 'temporary outage' } };
    if (reads === 2) throw Error('timeout');
    return { data: { status: reads === 3 ? 'running' : 'failed' } };
  });
  assert.deepEqual(await Promise.all([control.shouldStop(), control.shouldStop()]), [false, false]);
  assert.equal(reads, 1);
  assert.equal(await control.shouldStop(), false);
  assert.equal(await control.shouldStop(), false);
  assert.deepEqual(kills, []);
  assert.equal(await control.shouldStop(), true);
  control.close();
  t.mock.timers.tick(20000);
  assert.deepEqual(kills, ['SIGTERM']);
});

test('a late poll after close cannot signal another process', async t => {
  const delayed = Promise.withResolvers();
  const { control, kills } = monitor(t, () => delayed.promise);
  const poll = control.shouldStop();
  control.close();
  delayed.resolve({ data: { status: 'completed' } });
  assert.equal(await poll, true);
  assert.deepEqual(kills, []);
});

test('completion and failure writes only update the claimed running row', async () => {
  for (const previous of ['running', 'stopped', 'failed', 'completed']) {
    for (const status of ['completed', 'failed']) {
      let row = { id: 'run', status: previous };
      const db = { from(table) {
        assert.equal(table, 'scraper_runs');
        let matches = true, payload;
        return {
          update(values) { payload = values; return this; },
          eq(key, value) { matches &&= row[key] === value; return this; },
          async select() {
            if (matches) row = { ...row, ...payload };
            return { data: matches ? [{ id: row.id }] : [] };
          },
        };
      }};
      assert.equal(await finishClaim(db, 'other', { status }), false);
      assert.equal(await finishClaim(db, 'run', { status }), previous === 'running');
      assert.equal(row.status, previous === 'running' ? status : previous);
    }
  }
});
