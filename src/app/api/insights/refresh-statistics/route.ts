import { report } from '../products/report';

// The brand view has its own nightly job. The Insights cards query live data.
// Wait for this owner's daily trend rows to commit before confirming success.
export async function POST() {
  return report(async (db, user) => {
    const { data, error } = await db.rpc('insights_refresh_today', { p_user_id: user });
    if (error) throw error;
    const result = data?.[0];
    if (!result?.snapshot_day || !Number.isInteger(result.rows_written) || result.rows_written < 1
        || !Number.isInteger(result.matched_products)) {
      throw new Error('No confirmed snapshot');
    }
    return { success: true, ...result };
  });
}
