const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { insertGoogleFeedRows } = require('../dist/google-feed-stage');

const runId = randomUUID();
const rows = ['A', 'B'].map(sku => ({
  id: randomUUID(), integration_id: 'feed', user_id: 'owner', integration_run_id: runId, sku,
}));

function database(insertError, count = null, readError = null) {
  const calls = [];
  return {
    calls,
    from(table) {
      assert.equal(table, 'temp_integrations_scraped_data');
      return {
        insert(batch) { calls.push(['insert', batch]); return { error: insertError }; },
        select(...args) { calls.push(['select', ...args]); return this; },
        eq(...args) { calls.push(['eq', ...args]); return this; },
        in(...args) { calls.push(['in', ...args]); return { error: readError, count }; },
      };
    },
  };
}

test('fresh Google batch uses one atomic insert with no staging scan', async () => {
  const db = database(null);
  assert.deepEqual(await insertGoogleFeedRows(db, runId, rows), { error: null });
  assert.deepEqual(db.calls, [['insert', rows]]);
});

test('rejects duplicate IDs, missing IDs and mixed owners/runs before writing', async () => {
  const db = database(null);
  for (const change of [{ id: rows[0].id }, { id: null }, { user_id: 'other' },
                        { integration_run_id: 'other' }, { integration_id: 'other' }]) {
    await assert.rejects(insertGoogleFeedRows(db, runId, [rows[0], { ...rows[1], ...change }]), /Invalid/);
  }
  assert.equal(db.calls.length, 0);
});

const duplicate = { code: '23505', message: 'duplicate key' };
test('replay after lost acknowledgement verifies every original ID and tenant', async () => {
  const db = database(duplicate, 2);
  assert.deepEqual(await insertGoogleFeedRows(db, runId, rows), { error: null });
  assert.deepEqual(db.calls, [
    ['insert', rows], ['select', 'id', { head: true, count: 'exact' }],
    ['eq', 'integration_run_id', runId], ['eq', 'integration_id', 'feed'],
    ['eq', 'user_id', 'owner'], ['in', 'id', rows.map(row => row.id)],
  ]);
});

test('partial, unreadable and unrelated conflicts never signal success', async () => {
  for (const db of [database(duplicate, 1), database(duplicate, null), database(duplicate, 2, {message:'failed'})]) {
    assert.deepEqual(await insertGoogleFeedRows(db, runId, rows), { error: duplicate });
  }
});
test('preserves PostgreSQL statement timeout for adaptive retry', async () => {
  const error = { code: '57014', message: 'canceling statement due to statement timeout' };
  const db = database(error);
  assert.deepEqual(await insertGoogleFeedRows(db, runId, rows), { error });
  assert.equal(db.calls.length, 1);
});
