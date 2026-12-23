import { NextRequest, NextResponse } from "next/server";
import { ensureUUID } from "@/lib/utils/uuid";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth/options";
import { createSupabaseAdminClient } from "@/lib/supabase/server";


// Database messages may be JSON objects, serialized text[] entries or plain logs.
function readLogs(value: unknown): { phase?: string; lvl?: string; msg: string; details?: string }[] {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return []; }
  }
  if (!Array.isArray(value)) return [];
  return value.map(entry => {
    if (typeof entry === 'string') {
      try { entry = JSON.parse(entry); } catch { return { msg: entry }; }
    }
    return {
      msg: String(entry?.msg ?? entry?.details ?? JSON.stringify(entry)),
      lvl: entry?.lvl, phase: entry?.phase,
      details: entry?.data?.error_details ?? (entry?.type === 'error_details' ? entry.details : undefined)
    };
  });
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ scraperId: string; runId: string }> } // Params is a Promise in App Router
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const { scraperId, runId } = await params;
    const { data: run, error } = await createSupabaseAdminClient().from('scraper_runs')
      .select('status, started_at, completed_at, product_count, current_batch, total_batches, error_message, error_details, current_phase, progress_messages')
      .eq('id', runId).eq('scraper_id', scraperId).eq('user_id', ensureUUID(session.user.id)).maybeSingle();
    if (error) throw error;
    if (!run) return NextResponse.json({ error: 'Run not found' }, { status: 404 });

    const logs = readLogs(run.progress_messages).reverse();
    const progressMessages = logs.slice(0, 10).map(log => log.msg);
    const phase = progressMessages.map(msg => msg.match(/Phase (\d+):/i)?.[1]).find(Boolean);
    const end = run.completed_at ? Date.parse(run.completed_at) : Date.now();
    const elapsedTime = run.started_at ? Math.max(0, end - Date.parse(run.started_at)) : 0;
    const errorDetails = run.status === 'failed' ? run.error_details ||
      logs.find(log => log.details)?.details ||
      logs.filter(log => log.lvl === 'ERROR').slice(0, 10).map(log => log.msg).join('\n') || null : null;
    return NextResponse.json({
      scraperId, runId, status: run.status, productCount: run.product_count ?? 0,
      currentBatch: run.current_batch ?? 0, totalBatches: run.total_batches ?? null,
      currentPhase: run.current_phase ?? Number(phase || 1), elapsedTime,
      errorMessage: run.error_message || null, errorDetails, progressMessages,
      isComplete: ['completed', 'failed', 'success', 'stopped', 'cancelled'].includes(run.status)
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    console.error('Error getting run status', error);
    return NextResponse.json({ error: 'Failed to load run status' }, { status: 500 });
  }
}
