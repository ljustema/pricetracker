import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth/options';
import { createSupabaseAdminClient } from '@/lib/supabase/server';

const viewName = 'latest_product_data_mv';

export async function POST() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const supabase = createSupabaseAdminClient();
    // Establish the baseline before starting the job. A previous completion
    // must not be reported as a successful refresh while this job is queued.
    const { data: previous, error: previousError } = await supabase
      .from('mv_refresh_status')
      .select('last_refresh_completed_at, updated_at')
      .eq('view_name', viewName)
      .maybeSingle();
    if (previousError) throw previousError;

    // The RPC starts the DB job asynchronously. Wait for its acknowledgement.
    const { data, error } = await supabase.rpc('trigger_mv_refresh_async', {
      p_view_name: viewName,
    });
    if (error) throw error;
    const result = Array.isArray(data) ? data[0] : data;
    if (result?.success === false && !result.is_already_refreshing) {
      throw new Error('Refresh request was rejected.');
    }
    return NextResponse.json({
      success: true,
      status: 'processing',
      previousCompletion: previous?.last_refresh_completed_at ?? null,
      previousUpdate: previous?.updated_at ?? null,
    }, { status: 202 });
  } catch (error) {
    console.error('Failed to start price view refresh:', error);
    return NextResponse.json({ error: 'Failed to start price refresh.' }, { status: 500 });
  }
}
