import { stockRequest } from '../stock-handler';

export function GET(request: Request) {
  return stockRequest(request, 'price-ranges');
}

export const POST = GET;
