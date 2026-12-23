import { catalog } from '../../products/report';

export async function GET() {
  return catalog(false);
}
