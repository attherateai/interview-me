import { getClientUser } from '@/lib/db/queries';

export async function GET() {
  return Response.json(await getClientUser());
}
