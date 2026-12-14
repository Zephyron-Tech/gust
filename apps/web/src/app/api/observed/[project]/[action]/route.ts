import { auditEvents, db } from '@gust/db';

import { requireUser } from '@/lib/auth';
import { engineFetch } from '@/lib/engine-server';

const ACTIONS = new Set(['restart', 'stop', 'start']);

/** Restarts, stops or starts every container of an observed Compose stack. Admins only; the engine refuses anything it does not observe. */
export async function POST(req: Request, { params }: { params: Promise<{ project: string; action: string }> }) {
  const u = await requireUser(req, 'admin');
  if (u instanceof Response) return u;
  const { project, action } = await params;
  if (!ACTIONS.has(action)) return Response.json({ error: 'Unknown action' }, { status: 404 });
  const res = await engineFetch(`/v1/observed/${encodeURIComponent(project)}/${action}`, { method: 'POST' }).catch(() => null);
  if (!res) return Response.json({ error: 'engine unreachable' }, { status: 502 });
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; containers?: string[]; error?: string };
  if (!res.ok) return Response.json({ error: body.error ?? `${action} failed` }, { status: res.status });
  await db.insert(auditEvents).values({
    actor: u.email,
    action: `observed.${action}`,
    target: `observed:${project}`,
    detail: { containers: body.containers ?? [] },
  });
  return Response.json({ ok: true, containers: body.containers ?? [] });
}
