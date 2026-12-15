// GET lists a repository's tags for the deploy dialog, newest build first, each with its commit message,
// author and build time (any signed-in user).
// DELETE removes one image from the registry by its digest. Admins only, with an audit row. Every tag on
// that digest goes with it, and a rollback to one of them stops working.
import { auditEvents, db, deployments, services } from '@gust/db';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';

import { requireUser } from '@/lib/auth';
import { mergeImages } from '@/lib/deploy-images';
import { deleteManifest, registryTags } from '@/lib/registry';

const body = z.object({
  repo: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,39}\/[a-z0-9][a-z0-9._-]{0,39}$/),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});

export async function GET(req: Request) {
  const u = await requireUser(req);
  if (u instanceof Response) return u;
  const repo = new URL(req.url).searchParams.get('repo') ?? '';
  if (!body.shape.repo.safeParse(repo).success) return Response.json({ error: 'Invalid repository' }, { status: 400 });
  const tags = (await registryTags(repo)) ?? [];
  // Older images carry no commit labels: what Gust deployed under that tag says what it was.
  const past = await db
    .select({ tag: deployments.tag, message: deployments.message, author: deployments.author, createdAt: deployments.createdAt })
    .from(deployments)
    .innerJoin(services, eq(services.id, deployments.serviceId))
    .where(eq(services.image, repo))
    .orderBy(desc(deployments.createdAt))
    .limit(500);
  return Response.json({
    tags: mergeImages(
      tags,
      past.map((p) => ({ ...p, createdAt: p.createdAt.toISOString() })),
    ),
  });
}

export async function DELETE(req: Request) {
  const u = await requireUser(req, 'admin');
  if (u instanceof Response) return u;
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'Not a repository and digest' }, { status: 400 });
  const { repo, digest } = parsed.data;

  const result = await deleteManifest(repo, digest);
  if (result === 'not-found') return Response.json({ error: 'The image is already gone' }, { status: 404 });
  if (result === 'failed') return Response.json({ error: 'The registry did not delete it. Try again.' }, { status: 502 });

  await db.insert(auditEvents).values({
    actor: u.email,
    action: 'registry.tag.delete',
    target: repo,
    detail: { digest },
  });
  return Response.json({ deleted: true });
}
