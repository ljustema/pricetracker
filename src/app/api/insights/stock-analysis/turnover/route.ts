import { stockRequest } from '../stock-handler';

export function GET(request: Request) {
  return stockRequest(request, 'turnover');
}

export const POST = GET;
