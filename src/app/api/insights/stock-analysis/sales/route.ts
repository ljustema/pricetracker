import { stockRequest } from '../stock-handler';

export function GET(request: Request) {
  return stockRequest(request, 'sales');
}

export const POST = GET;
