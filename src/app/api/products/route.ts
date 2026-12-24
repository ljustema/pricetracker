import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth/options";
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { readObservations, verifiedAt } from './price-observations';
import { ensureUUID } from '@/lib/utils/uuid';

// Type definitions for the RPC function response data
interface CompetitorPriceItem {
  competitor_id?: string;
  integration_id?: string;
  new_competitor_price: number | null;
  competitor_name?: string;
  competitor_url?: string;
  changed_at?: string;
}

interface SourcePriceItem {
  supplier_id?: string;
  integration_id?: string;
  supplier_price: number | null;
  supplier_name?: string;
}

interface RawProductData {
  id: string;
  competitor_prices?: CompetitorPriceItem[];
  source_prices?: SourcePriceItem[];
  brand_name?: string | null; // Brand name from brands table join
  brand?: string | null; // Legacy brand field from products table
  [key: string]: unknown;
}

export async function POST(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const supabase = createSupabaseAdminClient();
    const userId = ensureUUID(session.user.id);
    const body = await request.json();
    const page = Number(body.page ?? 1);
    const pageSize = Number(body.pageSize ?? 16);
    if (!Number.isSafeInteger(page) || page <= 0 ||
        !Number.isSafeInteger(pageSize) || pageSize <= 0 || pageSize > 1000) {
      return NextResponse.json({ error: 'Invalid pagination' }, { status: 400 });
    }

    // Prepare parameters for the RPC call, converting types as needed
    const rpcParams = {
      p_user_id: userId,
      p_page: page,
      p_page_size: pageSize,
      p_sort_by: body.sortBy || "created_at",
      p_sort_order: body.sortOrder || "desc",
      p_brand: body.brand || null, // Pass brand ID from the brands table
      p_category: body.category || null, // Pass null if empty/undefined
      p_search: body.search || null, // Pass null if empty/undefined
      // Function expects true (active), false (inactive), or null (don't filter)
      p_is_active: body.isActive === true || body.isActive === 'true' ? true :
        body.isActive === false || body.isActive === 'false' ? false : null,
      p_competitor_ids: (() => {
        // Handle multiple competitor IDs - now using array parameter
        const competitorIds = body.sourceId || body.competitor;
        if (Array.isArray(competitorIds)) {
          return competitorIds.length > 0 ? competitorIds : null;
        }
        return competitorIds ? [competitorIds] : null;
      })(),
      // Convert has_price: Frontend sends true or undefined
      // Function expects true or null
      p_has_price: body.has_price === true ? true : null,
      // Convert not_our_products: Frontend sends true or undefined
      // Function expects true or null
      p_not_our_products: body.not_our_products === true ? true : null,
      // Convert supplier filter: Frontend sends array or undefined
      // Function expects array or null
      p_supplier_ids: (() => {
        // Handle multiple supplier IDs - now using array parameter
        const supplierIds = body.supplierId;
        if (Array.isArray(supplierIds)) {
          return supplierIds.length > 0 ? supplierIds : null;
        }
        return supplierIds ? [supplierIds] : null;
      })(),
      // Add new price comparison filters
      p_price_lower_than_competitors: body.price_lower_than_competitors === true ? true : null,
      p_price_higher_than_competitors: body.price_higher_than_competitors === true ? true : null,
      // Add new stock filter
      p_in_stock_only: body.in_stock_only === true ? true : null,
      // Add new combined filters
      p_our_products_with_competitor_prices: body.our_products_with_competitor_prices === true ? true : null,
      p_our_products_with_supplier_prices: body.our_products_with_supplier_prices === true ? true : null
    };

    // Set a longer statement timeout for complex product queries (especially after cold starts)
    await supabase.rpc('set_statement_timeout', { p_milliseconds: 45000 }); // 45 seconds

    // Execute the RPC call with optimized approach for first page

    // Declare finalResult outside the if blocks
    let finalResult;

    try {
      // Use the optimized get_products_filtered function for all pages
      const { data: rpcResult, error } = await supabase.rpc('get_products_filtered', rpcParams);

      if (error) {
        throw error;
      }

      finalResult = rpcResult;
    } catch (error: unknown) {

      // Type guard for error object
      const dbError = error as { code?: string; message?: string };

      // Handle timeout errors specifically
      if (dbError.code === '57014') {
        return NextResponse.json(
          {
            error: "The product query timed out. This usually happens after periods of inactivity. Please try again.",
            details: "The database query took too long to complete. This is common after the database has been idle.",
            code: dbError.code,
            retryable: true
          },
          { status: 504 } // Gateway Timeout status
        );
      }

      // Handle connection errors
      if (dbError.code === '08006' || dbError.code === '08000') {
        return NextResponse.json(
          {
            error: "Database connection error. Please try again in a moment.",
            details: "The database connection was interrupted. This is common after periods of inactivity.",
            code: dbError.code,
            retryable: true
          },
          { status: 503 } // Service Unavailable
        );
      }

      return NextResponse.json(
        {
          error: `Database error: ${dbError.message || 'Unknown error'}`,
          code: dbError.code || 'UNKNOWN',
          retryable: false
        },
        { status: 500 }
      );
    }

    const count = Number(finalResult?.totalCount);
    const rawData: RawProductData[] = finalResult?.data ?? [];
    if (!Array.isArray(rawData) || !Number.isSafeInteger(count) || count < 0 ||
        (finalResult?.data == null && (page - 1) * pageSize < count)) {
      return NextResponse.json({ error: 'Invalid product data.' }, { status: 500 });
    }

    const ids = rawData.filter(row => row.competitor_prices?.length).map(row => row.id);
    const observations = await readObservations(supabase, userId, ids);
    const transformedData = rawData.map((product) => {
      const competitor_prices: Record<string, number> = {};
      const competitor_verified_at: Record<string, string> = {};
      const source_prices: Record<string, { price: number; source_type: 'competitor' | 'supplier' | 'integration'; source_name: string }> = {};

      if (Array.isArray(product.competitor_prices)) {
        for (const item of product.competitor_prices) {
          const id = item.competitor_id;
          const price = Number(item.new_competitor_price);
          if (!id || item.integration_id || !Number.isFinite(price) || price <= 0) continue;
          competitor_prices[id] = price;
          source_prices[id] = { price, source_type: 'competitor', source_name: item.competitor_name || 'Unknown' };
          const timestamp = verifiedAt(observations, product.id, id, price);
          if (timestamp) competitor_verified_at[id] = timestamp;
          else delete competitor_verified_at[id];
        }
      }

      // Also process source_prices array if it exists
      if (Array.isArray(product.source_prices)) {
        product.source_prices.forEach((item: SourcePriceItem) => {
          if (item.supplier_price !== null && item.supplier_price !== undefined) {
            const sourceId = item.supplier_id || item.integration_id;
            const sourceType = item.supplier_id ? 'supplier' : 'integration';
            if (sourceId && item.supplier_name) {
              source_prices[sourceId] = {
                price: item.supplier_price,
                source_type: sourceType,
                source_name: item.supplier_name
              };
            }
          }
        });
      }

      return {
        ...product,
        // Map brand_name from database to brand for frontend compatibility
        brand: product.brand_name || product.brand || null,
        competitor_prices,
        competitor_verified_at,
        source_prices
      };
    });

    // Return paginated data and total count
    return NextResponse.json({
      data: transformedData || [], // Ensure data is always an array
      totalCount: count || 0, // Total count matching filters
    });
  } catch (error) {
    console.error("Error in products API route:", error);
    return NextResponse.json(
      {
        error: 'Failed to load products.'
      },
      { status: 500 }
    );
  }
}

// POST handler for creating products has been moved to /api/products/create/route.ts