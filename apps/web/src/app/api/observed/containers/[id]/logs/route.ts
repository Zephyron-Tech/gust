import { requireUser } from '@/lib/auth';
import { engineFetch, sse } from '@/lib/engine-server';

// Admins only, like the logs of Gust's own containers. The engine answers only for containers of an observed stack.
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireUser(req, 'admin');
  if (u instanceof Response) return u;
  const { id } = await params;
  if (!/^[a-f0-9]{12,64}$/.test(id)) return Response.json({ error: 'Invalid container id' }, { status: 400 });
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 10_000);
  const res = await engineFetch(`/v1/observed/containers/${id}/logs?tail=100`, {
    signal: AbortSignal.any([req.signal, timeout.signal]),
  })
    .catch(() => null)
    .finally(() => clearTimeout(timer));
  if (res?.status === 404) return Response.json({ error: 'Not a container of an observed stack' }, { status: 404 });
  if (!res?.ok) return Response.json({ error: 'engine unreachable' }, { status: 502 });
  return sse(res.body);
}
