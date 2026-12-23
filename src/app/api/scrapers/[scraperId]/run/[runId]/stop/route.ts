import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth/options";
import { createSupabaseAdminClient } from "@/lib/supabase/server";
import { ensureUUID } from "@/lib/utils/uuid";

export const dynamic = 'force-dynamic';

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ scraperId: string; runId: string }> }
) {
  try {
    // Check authentication
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      console.error(`[Stop API] Unauthorized access attempt.`);
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Await and destructure params after successful auth
    const { scraperId, runId } = await params;

    const db = createSupabaseAdminClient();
    const userId = ensureUUID(session.user.id);
    // Compare and set in one statement. A concurrent completion must win if
    // it has already committed, and a stopped run stays stopped on retries.
    const { data, error } = await db.from('scraper_runs')
      .update({ status: 'stopped', error_message: 'Manually stopped by user', completed_at: new Date().toISOString() })
      .eq('id', runId).eq('scraper_id', scraperId).eq('user_id', userId)
      .in('status', ['pending', 'initializing', 'running']).select('id').maybeSingle();
    if (error) throw error;
    if (data) return NextResponse.json({ message: 'Run stopped successfully' });

    const { data: run, error: readError } = await db.from('scraper_runs').select('status')
      .eq('id', runId).eq('scraper_id', scraperId).eq('user_id', userId).maybeSingle();
    if (readError) throw readError;
    if (!run) return NextResponse.json({ error: 'Run not found' }, { status: 404 });
    return NextResponse.json({ message: `Run is already ${run.status}` });
  } catch (error) {
    console.error("[Stop API] Unexpected error:", error);
    return NextResponse.json(
      { error: "An unexpected error occurred" },
      { status: 500 }
    );
  }
}
