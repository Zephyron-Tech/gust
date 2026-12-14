import { requireUser } from '@/lib/auth';
import { getServiceRow } from '@/lib/data';
import { DomainError, setPrimaryDomain } from '@/lib/domains-db';

// Admins only. Makes a serving domain the project's main one, the name shown in the header and the list.
export async function POST(req: Request, { params }: { params: Promise<{ slug: string; service: string; host: string }> }) {
  const u = await requireUser(req, 'admin');
  if (u instanceof Response) return u;
  const { slug, service, host } = await params;
  const row = await getServiceRow(slug, service);
  if (!row) return Response.json({ error: 'Not found' }, { status: 404 });
  try {
    await setPrimaryDomain(row, decodeURIComponent(host), u.email);
    return Response.json({ ok: true });
  } catch (e) {
    if (e instanceof DomainError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
}
