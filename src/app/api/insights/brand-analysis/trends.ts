import type { createSupabaseAdminClient } from '@/lib/supabase/server';

type TrendQuery = {
  p_user_id: string;
  p_start_date: string;
  p_end_date: string;
  p_competitor_id: string | null;
  p_brand_filter: string | null;
};

// A filter has at most one snapshot per date. Continue from the following
// day if the ordered RPC reaches PostgREST's 1,000-row limit.
export async function readTrends<Row extends { snapshot_date: string; total_products: number }>(
  db: ReturnType<typeof createSupabaseAdminClient>, query: TrendQuery
): Promise<Row[]> {
  const rows: Row[] = [];
  let start = query.p_start_date;
  while (start <= query.p_end_date) {
    const { data, error } = await db.rpc('get_price_competitiveness_trends', {
      ...query, p_start_date: start
    });
    if (error || !Array.isArray(data)) throw new Error('Failed to fetch price trends data');
    const page: Row[] = data;
    rows.push(...page.filter(row => row.total_products > 0));
    if (page.length < 1000) break;
    const last = page[page.length - 1].snapshot_date;
    if (!last || last < start) throw new Error('Invalid snapshot page');
    if (last >= query.p_end_date) break;
    start = new Date(Date.parse(last) + 86400000).toISOString().slice(0, 10);
  }
  return rows;
}
