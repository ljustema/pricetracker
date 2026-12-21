import type { SupabaseClient } from './integration-sync-service';

const TABLE = 'temp_integrations_scraped_data';
type Result = { error: null | { code: string; message: string } };

/**
 * Google jobs are claimed once, with one run-wide identity set in the worker.
 * Insert each deduplicated chunk in one transaction. This keeps both BEFORE
 * INSERT triggers but avoids the RPC's repeated scan of all prior identities.
 *
 * The caller assigns a UUID once per row, before splitting or retrying. Use
 * plain INSERT, never upsert: a primary-key conflict must roll back *all*
 * trigger side effects of a replay, including price changes.
 */
export async function insertGoogleFeedRows(
  db: SupabaseClient,
  runId: string,
  rows: ReadonlyArray<Record<string, unknown>>
): Promise<Result> {
  if (!rows.length) return { error: null };
  const ids = rows.map(row => row.id);
  if (!runId || ids.some(id => typeof id !== 'string' || !id) ||
      new Set(ids).size !== rows.length || rows.some(row =>
        row.integration_run_id !== runId || !row.user_id || !row.integration_id ||
        row.user_id !== rows[0].user_id || row.integration_id !== rows[0].integration_id)) {
    throw new Error('Invalid Google Feed staging batch: row IDs or run scope do not match');
  }

  const { error } = await db.from(TABLE).insert(rows);
  if (!error) return { error: null };
  if (error.code === '23505') {
    // A previous response may have been lost after the commit. Only accept
    // this as success if every original ID exists in the same job.
    const check = await db.from(TABLE).select('id', { head: true, count: 'exact' })
      .eq('integration_run_id', runId)
      .eq('integration_id', rows[0].integration_id)
      .eq('user_id', rows[0].user_id)
      .in('id', ids);
    if (!check.error && check.count === ids.length) return { error: null };
  }
  return { error: { code: String(error.code ?? ''), message: error.message } };
}
