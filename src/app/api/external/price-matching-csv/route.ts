import { NextRequest, NextResponse } from 'next/server';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { ensureUUID } from '@/lib/utils/uuid';

interface PriorityProductData {
  competitor_price_verified_at: string;
  product_id: string;
  product_name: string;
  product_sku: string;
  product_brand: string;
  product_ean: string;
  our_price: number;
  lowest_competitor_price: number;
  price_difference: number;
  price_difference_percentage: number;
  potential_savings: number;
  competitor_count: number;
  most_competitive_competitor_name: string;
}

const EXPORT_BATCH_SIZE = 1000;
const MAX_EXPORT_ROWS = 250000;
const EXPORT_MODES = ['priority', 'coverage'] as const;
type ExportMode = typeof EXPORT_MODES[number];

function parseExportLimit(rawLimit: string | null): number {
  if (!rawLimit || rawLimit.toLowerCase() === 'all') {
    return MAX_EXPORT_ROWS;
  }

  const parsedLimit = parseInt(rawLimit, 10);
  if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
    return MAX_EXPORT_ROWS;
  }

  return Math.min(parsedLimit, MAX_EXPORT_ROWS);
}

function parseExportMode(rawMode: string | null): ExportMode {
  if (rawMode && EXPORT_MODES.includes(rawMode as ExportMode)) {
    return rawMode as ExportMode;
  }

  return 'priority';
}

function csvText(value: string | null | undefined) {
  return '"' + String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/"/g, '""') + '"';
}

/**
 * External API endpoint for downloading price matching CSV
 * Requires API key authentication
 */
export async function GET(request: NextRequest) {
  try {
    // Get API key from Authorization header
    const authHeader = request.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return NextResponse.json(
        { error: 'Missing or invalid Authorization header. Use: Authorization: Bearer YOUR_API_KEY' },
        { status: 401 }
      );
    }

    const apiKey = authHeader.substring(7); // Remove 'Bearer ' prefix
    
    if (!apiKey) {
      return NextResponse.json(
        { error: 'API key is required' },
        { status: 401 }
      );
    }

    const supabase = createSupabaseAdminClient();

    // Validate API key and get user
    const { data: keyValidation, error: keyError } = await supabase.rpc('validate_api_key', {
      p_api_key: apiKey
    });

    if (keyError || !keyValidation || keyValidation.length === 0 || !keyValidation[0].is_valid) {
      return NextResponse.json(
        { error: 'Invalid API key' },
        { status: 401 }
      );
    }

    const userId = ensureUUID(keyValidation[0].user_id);

    // Update last_used_at timestamp for this API key
    await supabase.rpc('update_api_key_usage', {
      p_api_key: apiKey
    });

    // Parse query parameters for filtering
    const url = new URL(request.url);
    // Only the scheduled Ljustema flow opts into the morning barrier.
    // The owner always comes from the authenticated API key.
    const morning = url.searchParams.get('morning');
    const noStore = { 'Cache-Control': 'private, no-store' };
    let approvedDay: string | null = null;
    let selectionId: string | null = null;
    if (morning !== null) {
      if (morning !== 'status' && morning !== 'required') {
        return NextResponse.json({ error: 'Invalid morning mode' }, { status: 400, headers: noStore });
      }
      const { data: state, error } = await supabase.rpc('price_matching_morning_status_v2', { p_user_id: userId });
      const today = new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Europe/Stockholm', year: 'numeric', month: '2-digit', day: '2-digit'
      }).format(new Date());
      if (error || !state || typeof state.ready !== 'boolean' || state.day !== today) {
        return NextResponse.json({ error: 'Morning status unavailable', retryable: true }, { status: 503, headers: noStore });
      }
      if (morning === 'status') {
        return NextResponse.json(state, { headers: noStore });
      }
      if (!state.ready || typeof state.selection_id !== 'string' || !state.selection_id.trim()) {
        return NextResponse.json({ error: 'Morning jobs incomplete', retryable: true }, { status: 503, headers: noStore });
      }
      // Pin the server-selected source runs and catalog across every page.
      // Never accept a selection from the URL or fall back to manual prices.
      approvedDay = today;
      selectionId = state.selection_id;
    }
    const competitorId = url.searchParams.get('competitor_id');
    const brandFilter = url.searchParams.get('brand_filter');
    const limit = parseExportLimit(url.searchParams.get('limit'));
    const mode = parseExportMode(url.searchParams.get('mode'));
    const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);
    const rpcName = approvedDay ? 'get_morning_price_matching_export' : 'get_fresh_price_matching_export';

    console.log(`External API: Fetching ${mode} price matching data for user ${userId}`);

    // Fetch all products in batches to avoid Supabase limits
    const allProducts: PriorityProductData[] = [];
    const productIds = new Set<string>();
    let currentOffset = offset;
    let hasMore = true;

    while (hasMore && allProducts.length < limit) {
      const remainingLimit = Math.min(EXPORT_BATCH_SIZE, limit - allProducts.length);

      const { data: priorityProducts, error } = await supabase.rpc(rpcName, {
        p_user_id: userId,
        p_competitor_id: competitorId || null,
        p_brand_filter: brandFilter || null,
        p_limit: remainingLimit,
        p_offset: currentOffset,
        p_mode: mode,
        ...(selectionId ? { p_selection_id: selectionId } : {})
      });

      if (error) {
        console.error('Error fetching priority products data:', error);

        if (approvedDay && error.code === 'PT409') {
          return NextResponse.json({ error: 'Morning prices changed during export', retryable: true }, { status: 503, headers: noStore });
        }

        if (error.code === '42883' || error.code === 'PGRST202') {
          return NextResponse.json(
            {
              error: 'Fresh-price export is not installed yet.',
              details: 'Apply the competitor-price freshness migration before exporting. No fallback to unverified prices is allowed.',
              code: error.code,
              retryable: false
            },
            { status: 501 }
          );
        }

        // Handle timeout errors specifically
        if (error.code === '57014') {
          return NextResponse.json(
            {
              error: 'The priority products query timed out. This usually happens after periods of inactivity.',
              details: 'The database query took too long to complete. This is common after the database has been idle. Please try again in a few minutes.',
              code: error.code,
              retryable: true
            },
            { status: 504 } // Gateway Timeout status
          );
        }

        // Handle connection errors
        if (error.code === '08006' || error.code === '08000') {
          return NextResponse.json(
            {
              error: 'Database connection error. Please try again in a moment.',
              details: 'The database connection was interrupted. This is common after periods of inactivity.',
              code: error.code,
              retryable: true
            },
            { status: 503 } // Service Unavailable
          );
        }

        return NextResponse.json(
          {
            error: 'Failed to fetch priority products data',
            details: error.message,
            code: error.code,
            retryable: false
          },
          { status: 500 }
        );
      }

      if (!Array.isArray(priorityProducts)) {
        return NextResponse.json({ error: 'Invalid price export response', retryable: true }, { status: 503 });
      }
      const batchProducts: PriorityProductData[] = priorityProducts;
      for (const product of batchProducts) {
        // A concurrent scrape can change the order between OFFSET queries.
        // Never hand the shop an inconsistent snapshot with duplicate products.
        if (productIds.has(product.product_id)) {
          return NextResponse.json({ error: 'Prices changed during export. Retry the export.', retryable: true }, { status: 503 });
        }
        productIds.add(product.product_id);
        allProducts.push(product);
      }

      // Check if we got a full batch (indicating there might be more)
      hasMore = batchProducts.length === remainingLimit;
      currentOffset += batchProducts.length;
    }

    if (approvedDay && (!allProducts.length || allProducts.length >= MAX_EXPORT_ROWS)) {
      return NextResponse.json({ error: 'Invalid morning export size', retryable: true }, { status: 503, headers: noStore });
    }

    // Convert to CSV
    const headers = [
      'Product Name',
      'SKU',
      'Brand',
      'EAN',
      'Our Price',
      'Lowest Competitor Price',
      'Price Difference',
      'Price Difference %',
      'Competitor Count',
      'Competitor with lowest price',
      'Competitor Price Verified At'
    ];

    const csvContent = [
      headers.join(','),
      ...allProducts.map(product => [
        csvText(product.product_name),
        csvText(product.product_sku),
        csvText(product.product_brand),
        csvText(product.product_ean),
        product.our_price ?? '',
        product.lowest_competitor_price ?? '',
        product.price_difference ?? '',
        product.price_difference_percentage ?? '',
        product.competitor_count ?? '',
        csvText(product.most_competitive_competitor_name),
        csvText(product.competitor_price_verified_at)
      ].join(','))
    ].join('\n');

    // Set response headers for CSV download
    const responseHeaders = new Headers();
    responseHeaders.set('Cache-Control', 'private, no-store');
    responseHeaders.set('Content-Type', 'text/csv;charset=utf-8');
    responseHeaders.set('Content-Disposition', `attachment; filename=price-matching-list-${new Date().toISOString().split('T')[0]}.csv`);
    responseHeaders.set('Access-Control-Allow-Origin', '*');
    responseHeaders.set('Access-Control-Allow-Methods', 'GET');
    responseHeaders.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    if (approvedDay) responseHeaders.set('X-Price-Matching-Day', approvedDay);
    responseHeaders.set('X-Total-Rows', allProducts.length.toString());
    responseHeaders.set('X-Export-Limit', limit.toString());
    responseHeaders.set('X-Export-Mode', mode);
    responseHeaders.set('X-Export-Truncated', (allProducts.length >= MAX_EXPORT_ROWS).toString());

    console.log(`External API: Successfully exported ${allProducts.length} ${mode} products for user ${userId}`);

    return new NextResponse(csvContent, {
      status: 200,
      headers: responseHeaders
    });

  } catch (error) {
    console.error('Error in external price matching CSV API:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * Handle OPTIONS requests for CORS
 */
export async function OPTIONS() {
  return new NextResponse(null, {
    status: 200,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    },
  });
}
