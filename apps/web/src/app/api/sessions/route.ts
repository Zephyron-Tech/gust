import { requireUser } from '@/lib/auth';
import { listActiveSessions } from '@/lib/sessions-db';

// Who is signed in to Gust, for the Sessions panel in Settings. Admins only.
export async function GET(req: Request) {
  const u = await requireUser(req, 'admin');
  if (u instanceof Response) return u;
  return Response.json(await listActiveSessions());
}
