import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth/options';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { ensureUUID } from '@/lib/utils/uuid';

type Database = ReturnType<typeof createSupabaseAdminClient>;

export function positiveInteger(value: string | null, fallback: number, max: number) {
  if (value === null) return fallback;
  const n = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(n) && n > 0 && n <= max ? n : null;
}

export async function report(fetchData: (db: Database, user: string) => Promise<unknown>) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    const data = await fetchData(createSupabaseAdminClient(), ensureUUID(session.user.id));
    if (data instanceof NextResponse) return data;
    if (data == null) throw new Error('Empty report response');
    return NextResponse.json(data, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    console.error('Insights request failed:', error);
    return NextResponse.json({ error: 'Failed to load insights' }, { status: 500 });
  }
}

export function catalog(includeMatches: boolean) {
  return report(async (db, user) => {
    const { data, error } = await db.rpc('insights_catalog', { p_user_id: user, p_include_matches: includeMatches });
    if (error) throw error;
    return data;
  });
}

export function changes(request: Request, sensitivityOnly = false) {
  return report(async (db, user) => {
    const params = new URL(request.url).searchParams;
    const days = positiveInteger(params.get('days'), 30, 365);
    const limit = positiveInteger(params.get('limit'), 10, 100);
    if (!days || !limit) return NextResponse.json({ error: 'Invalid days or limit' }, { status: 400 });
    const { data, error } = await db.rpc('insights_product_changes', {
      p_user_id: user, p_days: days, p_limit: limit,
    });
    if (error) throw error;
    if (!Array.isArray(data?.trends) || !Array.isArray(data?.products)) throw new Error('Incomplete report');
    return sensitivityOnly ? { days, products: data.products } : data;
  });
}
