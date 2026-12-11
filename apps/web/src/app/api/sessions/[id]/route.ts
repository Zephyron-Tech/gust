import { requireUser } from '@/lib/auth';
import { revokeSession } from '@/lib/sessions-db';

// Signs one session out. Admins only; audited.
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireUser(req, 'admin');
  if (u instanceof Response) return u;
  const { id } = await params;
  if (!/^[\w-]{8,128}$/.test(id)) return Response.json({ error: 'Invalid session id' }, { status: 400 });
  if (!(await revokeSession(id, u.email))) return Response.json({ error: 'No such session' }, { status: 404 });
  return new Response(null, { status: 204 });
}
