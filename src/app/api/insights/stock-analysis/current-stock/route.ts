import { stockRequest } from '../stock-handler';

export function GET(request: Request) {
  return stockRequest(request, 'current-stock');
}

export const POST = GET;
