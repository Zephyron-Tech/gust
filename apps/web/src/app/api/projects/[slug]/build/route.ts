// "Build and deploy": asks GitHub Actions to run the project's deploy workflow on its production
// branch. Admins only. The worker does the dispatch (it holds the GitHub App key); GET reads how
// the latest request went from the audit log.
import { auditEvents, db } from '@gust/db';
import { enqueueBuild } from '@gust/db/queue';
import { and, desc, eq, like } from 'drizzle-orm';

import { requireUser } from '@/lib/auth';

const valid = (slug: string) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(slug);

export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const u = await requireUser(req, 'admin');
  if (u instanceof Response) return u;
  const { slug } = await params;
  if (!valid(slug)) return Response.json({ error: 'Not a project' }, { status: 404 });
  await enqueueBuild({ slug, actor: u.email });
  return Response.json({ queued: true }, { status: 202 });
}

export async function GET(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const u = await requireUser(req, 'admin');
  if (u instanceof Response) return u;
  const { slug } = await params;
  if (!valid(slug)) return Response.json({ error: 'Not a project' }, { status: 404 });
  const [last] = await db
    .select({ action: auditEvents.action, detail: auditEvents.detail, at: auditEvents.at })
    .from(auditEvents)
    .where(and(eq(auditEvents.target, `project:${slug}`), like(auditEvents.action, 'build.%')))
    .orderBy(desc(auditEvents.at))
    .limit(1);
  const d = (last?.detail ?? {}) as { url?: string; error?: string };
  return Response.json({
    last: last ? { ok: last.action === 'build.started', at: last.at.toISOString(), url: d.url ?? null, error: d.error ?? null } : null,
  });
}
