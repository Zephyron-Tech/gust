import { deployState } from '@gust/contracts';
import { z } from 'zod';

import { requireUser } from '@/lib/auth';
import { DeployError, startDeploy } from '@/lib/deploy-runner';
import { listDeployments, parseCursor } from '@/lib/deployments-db';

const slug = z.string().regex(/^[a-z0-9-]+$/);
const query = z.object({
  project: slug,
  service: slug.optional(),
  cursor: z.string().max(200).optional(),
  state: deployState.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

// One page of a project's deployments (or one service's), newest first:
// GET /api/deployments?project=&service=&cursor=. The answer's nextCursor
// asks for the next page; it is null on the last one.
export async function GET(req: Request) {
  const u = await requireUser(req);
  if (u instanceof Response) return u;
  const q = query.safeParse(Object.fromEntries(new URL(req.url).searchParams));
  if (!q.success) return Response.json({ error: 'Name a project: /api/deployments?project=<slug>' }, { status: 400 });
  const cursor = parseCursor(q.data.cursor);
  if (q.data.cursor && !cursor) return Response.json({ error: 'Invalid cursor' }, { status: 400 });
  return Response.json(await listDeployments({ ...q.data, cursor }));
}

const body = z.object({
  project: z.string().regex(/^[a-z0-9-]+$/),
  service: z.string().regex(/^[a-z0-9-]+$/),
  tag: z.string().regex(/^[\w][\w.-]{0,127}$/),
  rollbackOf: z
    .string()
    .regex(/^dpl_[a-z0-9]+$/)
    .optional(),
  /** A preview branch to redeploy; omitted deploys production. */
  branch: z
    .string()
    .regex(/^[A-Za-z0-9._/-]{1,100}$/)
    .optional(),
});

// Starts a deploy and returns its id right away; the deploy runs on the
// server and the UI follows it through GET /api/deployments/:id.
export async function POST(req: Request) {
  // Deploy and rollback change what runs in production: admins only.
  const u = await requireUser(req, 'admin');
  if (u instanceof Response) return u;
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'Invalid request' }, { status: 400 });
  try {
    const id = await startDeploy({ ...parsed.data, author: u.name, actor: u.email });
    return Response.json({ id }, { status: 202 });
  } catch (e) {
    if (e instanceof DeployError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
}
