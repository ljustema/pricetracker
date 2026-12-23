import { changes } from '../report';

export async function GET(request: Request) {
  return changes(request, true);
}
