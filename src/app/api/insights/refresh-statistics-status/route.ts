import { report } from '../products/report';

export async function GET() {
  return report(async (db, user) => {
    const { data, error } = await db.from('daily_price_competitiveness_snapshots')
      .select('snapshot_date,updated_at,created_at')
      .eq('user_id', user).is('competitor_id', null).is('brand_filter', null)
      .order('snapshot_date', { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    return {
      success: true,
      status: {
        is_refreshing: false,
        last_refresh_completed_at: data?.updated_at ?? data?.created_at ?? null,
        snapshot_date: data?.snapshot_date ?? null,
      },
    };
  });
}
