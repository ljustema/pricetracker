import { NextResponse } from 'next/server';
import { positiveInteger, report } from '../../products/report';

export async function GET(request: Request) {
  return report(async (db, user) => {
    const limit = positiveInteger(new URL(request.url).searchParams.get('limit'), 5, 50);
    if (!limit) return NextResponse.json({ error: 'Invalid activity limit' }, { status: 400 });
    const { data, error } = await db.rpc('insights_dashboard_activity', { p_user_id: user, p_limit: limit });
    if (error) throw error;
    return data;
  });
}
