import 'server-only';

import { auditEvents, db, projectDatabases, projects } from '@gust/db';
import { enqueueDatabase } from '@gust/db/queue';
import { redisDumpSuffix } from '@gust/db/redis-admin';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import { requireUser } from '@/lib/auth';
import { backupDir, backupFiles, projectDatabaseNames } from '@/lib/databases-db';

type Ctx = { params: Promise<{ slug: string; id: string }> };

const body = z.object({
  /** File name of a backup, as the list shows it. Only a name from this project's list is accepted. */
  file: z.string().min(1).max(200),
  /** The database's full name (`<slug>_<name>`), typed by the admin to confirm. */
  confirm: z.string().min(1).max(80),
});

// Admins only. Replaces the data of an existing database with a backup, in place: the app keeps
// its connection string. The worker takes a dump of the current data first.
export async function POST(req: Request, { params }: Ctx) {
  const u = await requireUser(req, 'admin');
  if (u instanceof Response) return u;
  const { slug, id } = await params;
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'Pick a backup and type the database name' }, { status: 400 });
  const [row] = await db
    .select({
      name: projectDatabases.name,
      database: projectDatabases.database,
      kind: projectDatabases.kind,
      state: projectDatabases.state,
    })
    .from(projectDatabases)
    .innerJoin(projects, eq(projects.id, projectDatabases.projectId))
    .where(and(eq(projects.slug, slug), eq(projectDatabases.id, id)));
  if (!row) return Response.json({ error: 'Not found' }, { status: 404 });
  if (row.state !== 'ready') return Response.json({ error: 'Only a ready database can be replaced' }, { status: 409 });
  if (parsed.data.confirm !== row.database) {
    return Response.json({ error: `Type ${row.database} to confirm` }, { status: 400 });
  }

  const backups = await backupFiles(await projectDatabaseNames(slug));
  const found = backups.find((b) => b.file === parsed.data.file);
  if (!found) return Response.json({ error: 'Backup not found' }, { status: 404 });
  if (found.file.endsWith(redisDumpSuffix) !== (row.kind === 'redis')) {
    return Response.json({ error: 'The backup and the database are of different kinds' }, { status: 400 });
  }

  await db.insert(auditEvents).values({
    actor: u.email,
    action: 'database.replace.request',
    target: `project:${slug}`,
    detail: { name: row.name, database: row.database, from: found.file },
  });
  try {
    await enqueueDatabase(id, 'replace', `${backupDir()}/${found.file}`);
  } catch {
    return Response.json({ error: 'Could not reach the worker queue. Nothing was changed. Try again.' }, { status: 503 });
  }
  return Response.json({ state: 'queued' }, { status: 202 });
}
