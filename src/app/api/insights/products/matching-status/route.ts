import { catalog } from '../report';

export async function GET() {
  return catalog(true);
}
