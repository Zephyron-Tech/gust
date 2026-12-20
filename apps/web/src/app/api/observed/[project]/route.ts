import { adoptedStacks, auditEvents, db } from '@gust/db';
import { eq } from 'drizzle-orm';

import { requireUser } from '@/lib/auth';
import { engineFetch } from '@/lib/engine-server';

/**
 * Deletes an observed (adopted) Compose stack: removes its containers, and its named volumes
 * when `deleteData` is true. Admins only, and the stack's name has to be sent back as `confirm`.
 * The Compose folder on the host stays; the engine refuses anything it does not observe.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ project: string }> }) {
  const u = await requireUser(req, 'admin');
  if (u instanceof Response) return u;
  const { project } = await params;
  const body = (await req.json().catch(() => ({}))) as { confirm?: string; deleteData?: boolean };
  if (body.confirm !== project) return Response.json({ error: 'Type the stack name to confirm.' }, { status: 400 });
  const deleteData = body.deleteData === true;

  const res = await engineFetch(`/v1/observed/${encodeURIComponent(project)}${deleteData ? '?volumes=1' : ''}`, { method: 'DELETE' }).catch(
    () => null,
  );
  if (!res) return Response.json({ error: 'The engine is not answering. Nothing was deleted.' }, { status: 502 });
  const out = (await res.json().catch(() => ({}))) as { containers?: string[]; volumes?: string[]; volumesKept?: string[]; error?: string };
  if (!res.ok) return Response.json({ error: out.error ?? 'Delete failed' }, { status: res.status });

  await db.transaction(async (tx) => {
    await tx.update(adoptedStacks).set({ gone: true }).where(eq(adoptedStacks.name, project));
    await tx.insert(auditEvents).values({
      actor: u.email,
      action: 'observed.delete',
      target: `observed:${project}`,
      detail: { containers: out.containers ?? [], volumesDeleted: out.volumes ?? [], volumesKept: out.volumesKept ?? [] },
    });
  });
  return Response.json({ ok: true, containers: out.containers ?? [], volumes: out.volumes ?? [], volumesKept: out.volumesKept ?? [] });
}
