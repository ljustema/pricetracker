import type { createSupabaseAdminClient } from '@/lib/supabase/server';

type Database = ReturnType<typeof createSupabaseAdminClient>;
type Observation = { price: number; verified_at: string };
type Observations = Map<string, Map<string, Observation>>;

// Only load verification times for the current page. In the absence of an
// observation, keep the historical price visible but explicitly unverified.
export async function readObservations(db: Database, userId: string, ids: string[]) {
  const observations: Observations = new Map();
  try {
    for (let i = 0; i < ids.length; i += 100) {
      for (let offset = 0; ; offset += 1000) {
        const { data, error } = await db
          .from('competitor_price_observations')
          .select('product_id, competitor_id, price, verified_at')
          .eq('user_id', userId)
          .in('product_id', ids.slice(i, i + 100))
          .order('product_id').order('competitor_id')
          .range(offset, offset + 999);
        if (error) throw error;
        for (const row of data || []) {
          const values = observations.get(row.product_id) || new Map<string, Observation>();
          values.set(row.competitor_id, row);
          observations.set(row.product_id, values);
        }
        if (!data || data.length < 1000) break;
      }
    }
  } catch (error) {
    console.error('Could not verify price observations:', error);
  }
  return observations;
}

// Never transfer a newer acquisition time to a different historical price.
export function verifiedAt(observations: Observations, productId: string, competitorId: string, price: number) {
  const row = observations.get(productId)?.get(competitorId);
  return row && price > 0 && Number(row.price) === price ? row.verified_at : undefined;
}
