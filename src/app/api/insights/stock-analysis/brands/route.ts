import { stockRequest } from '../stock-handler';

export function GET(request: Request) {
  return stockRequest(request, 'brands');
}

export const POST = GET;
