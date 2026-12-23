import { stockRequest } from '../../../stock-handler';

export async function GET(request: Request, { params }: { params: Promise<{ brand: string }> }) {
  // Next.js has already decoded the route segment, including literal percent signs.
  return stockRequest(request, 'sales-detail', (await params).brand);
}

export const POST = GET;
