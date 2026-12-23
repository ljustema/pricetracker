import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth/options';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { ensureUUID } from '@/lib/utils/uuid';

// Types for brand data
interface BrandData {
  name: string;
  product_count: number;
}

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const userId = ensureUUID(session.user.id);
    const { searchParams } = new URL(request.url);

    // Parse query parameters
    const minProducts = parseInt(searchParams.get('min_products') || '10');

    const supabase = createSupabaseAdminClient();

    const { data, error } = await supabase.rpc('insight_current_market', { p_user_id: userId });

    if (error) {
      console.error('Database error:', error);
      return NextResponse.json(
        { error: 'Failed to fetch brands data', details: error.message },
        { status: 500 }
      );
    }

    const transformedData = data.brands.filter((item: BrandData) => item.product_count >= minProducts);

    return NextResponse.json({
      success: true,
      data: transformedData,
      metadata: {
        total_brands: transformedData.length,
        min_products: minProducts
      }
    });

  } catch (error) {
    console.error('API error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
