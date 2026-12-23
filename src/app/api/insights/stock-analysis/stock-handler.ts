import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth/options';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { ensureUUID } from '@/lib/utils/uuid';
import { asCsv, report, type View, type Row } from './reports';

const headers = { 'Cache-Control': 'private, no-store' };
function error(message: string, status: number) {
  return Response.json({ error: message }, { status, headers });
}

function isDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value))) return false;
  return new Date(value).toISOString().slice(0, 10) === value;
}

export async function stockRequest(request: Request, view: View | 'summary', pathBrand?: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) return error('Authentication required', 401);
    const params = new URL(request.url).searchParams;
    const exporting = request.method === 'POST';
    if (exporting) {
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return error('Invalid export request', 400);
      for (const [key, value] of Object.entries(body)) {
        if (typeof value === 'number' || typeof value === 'string') params.set(key, String(value));
      }
      if (params.get('format') && params.get('format') !== 'csv')
        return error('Choose CSV for this export.', 400);
    }

    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' }).format(new Date());
    const end = params.get('end_date') ?? today;
    const start = params.get('start_date') ?? end.slice(0, 8) + '01';
    const brand = pathBrand ?? params.get('brand') ?? params.get('brand_filter') ?? '';
    const competitor = params.get('competitor_id') || 'all';
    const days = Number(params.get('dead_stock_days') ?? '30');
    const page = Number(params.get('page') ?? '1');
    const status = params.get('stock_status') || 'all';
    if (competitor !== 'all' && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(competitor))
      return error('Invalid competitor', 400);
    if (!isDay(start) || !isDay(end) || start > end || end > today)
      return error('Choose a valid date range through today.', 400);
    if (!Number.isInteger(days) || days < 1 || days > 3650)
      return error('Choose a dead stock threshold between 1 and 3650 days.', 400);
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      !['asc', 'desc'].includes(params.get('direction') ?? 'asc')
    )
      return error('Invalid table options', 400);
    if (brand.length > 512 || (['brand-products', 'sales-detail'].includes(view) && !brand.trim()))
      return error('Choose a brand.', 400);
    if (!['all', 'in_stock', 'out_of_stock', 'pre-order', 'unknown', 'dead'].includes(status))
      return error('Invalid stock status', 400);

    const { data, error: dbError } = await createSupabaseAdminClient().rpc('get_stock_insights', {
      p_user_id: ensureUUID(session.user.id),
      p_view: view,
      p_competitor_id: competitor === 'all' ? null : competitor,
      p_brand: brand || null,
      p_start_date: start,
      p_end_date: end,
      p_dead_stock_days: days,
    });
    if (dbError || data == null) {
      console.error('Stock analysis failed', view, dbError?.code);
      return error('Stock analysis is unavailable. Try again in a moment.', 503);
    }
    if (view === 'summary') return Response.json(data, { headers });
    const period = {
      startDate: start,
      endDate: end,
      days: 1 + (Date.parse(end) - Date.parse(start)) / 86400000,
    };
    const rows = Array.isArray(data)
      ? data
      : data.rows.map((values: Row[string][]) => {
          if (data.fields.length !== values.length) throw new Error('Invalid stock response');
          return Object.fromEntries(
            data.fields.map((field: string, index: number) => [field, values[index]]),
          );
        });
    const result = report(view, rows, period, params, exporting);
    if (exporting) {
      return new Response(asCsv(result), {
        headers: {
          ...headers,
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="' + view + '-' + today + '.csv"',
          'X-Total-Rows': String(result.total),
        },
      });
    }
    return Response.json({ ...result, brand, stockStatus: status }, { headers });
  } catch {
    return error('Could not load stock analysis. Please try again.', 500);
  }
}
