import { NextResponse } from 'next/server';
import { positiveInteger, report } from '../../report';

export async function GET(request: Request, { params }: { params: Promise<{ productId: string }> }) {
  return report(async (db, user) => {
    const { productId } = await params;
    const days = positiveInteger(new URL(request.url).searchParams.get('days'), 90, 365);
    if (!days || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(productId)) {
      return NextResponse.json({ error: 'Invalid product or days' }, { status: 400 });
    }
    const { data: product, error } = await db.from('products')
      .select('id, name, our_retail_price, currency_code')
      .eq('id', productId).eq('user_id', user).maybeSingle();
    if (error) throw error;
    if (!product) return NextResponse.json({ error: 'Product not found' }, { status: 404 });

    const now = Date.now();
    const priceChanges = [];
    const size = 500;
    for (let offset = 0; ; offset += size) {
      const { data, error: historyError } = await db.from('price_changes_competitors')
        .select(`
          id, competitor_id, competitors(name), integration_id, integrations(name),
          old_competitor_price, new_competitor_price, old_our_retail_price, new_our_retail_price,
          price_change_percentage, changed_at, currency_code
        `)
        .eq('product_id', productId).eq('user_id', user)
        .eq('competitors.user_id', user).eq('integrations.user_id', user)
        .gte('changed_at', new Date(now - days * 86400000).toISOString())
        .lte('changed_at', new Date(now).toISOString())
        .order('changed_at').order('id').range(offset, offset + size - 1);
      if (historyError) throw historyError;
      for (const change of data) {
        const own = !!change.integration_id;
        const source = (own ? change.integrations : change.competitors) as unknown as { name: string } | null;
        priceChanges.push({
          ...change,
          old_price: own ? change.old_our_retail_price : change.old_competitor_price,
          new_price: own ? change.new_our_retail_price : change.new_competitor_price,
          source_name: source?.name || (own ? 'Unknown Integration' : 'Unknown Competitor'),
          source_type: own ? 'integration' : 'competitor',
        });
      }
      if (data.length < size) break;
    }
    return { product, priceChanges };
  });
}
