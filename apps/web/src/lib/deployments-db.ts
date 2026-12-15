import 'server-only';

import { type Deployment, type DeployState, previewHost } from '@gust/contracts';
import { db, deploymentLogs, deployments, projects, services } from '@gust/db';
import { and, asc, desc, eq, type SQL, sql } from 'drizzle-orm';

export type ApiDeployment = Deployment & { containerId?: string };

/** One page of a service's deployments, newest first. `nextCursor` asks for the page after it. */
export type DeploymentPage = { items: ApiDeployment[]; nextCursor: string | null };

type Row = { d: typeof deployments.$inferSelect; p: string; s: string; pb: string };

function toApi({ d, p, s, pb }: Row, logs: { ts: Date; phase: string; line: string }[] = []): ApiDeployment {
  const end = d.finishedAt ?? null;
  const domain = process.env.GUST_DOMAIN;
  // A preview is served on its own host; production has no preview URL.
  const previewUrl = d.branch && domain ? `https://${previewHost(d.branch, p, domain)}` : undefined;
  return {
    id: d.id,
    project: p,
    service: s,
    sha: d.commitSha ? d.commitSha.slice(0, 7) : d.tag,
    tag: d.tag,
    message: d.message,
    author: d.author,
    branch: d.branch ?? pb,
    preview: d.branch !== null,
    previewUrl,
    trigger: d.trigger,
    state: d.state,
    createdAt: d.createdAt.toISOString(),
    duration: end ? `${Math.max(1, Math.round((end.getTime() - d.createdAt.getTime()) / 1000))} s` : undefined,
    error: d.error ?? undefined,
    containerId: d.containerId ?? undefined,
    logs: logs.map((l) => ({ ts: l.ts.toLocaleTimeString('en-GB', { hour12: false }), phase: l.phase, line: l.line })),
  };
}

const base = () =>
  db
    .select({
      d: deployments,
      p: projects.slug,
      s: services.name,
      pb: projects.productionBranch,
      // The full timestamp as Postgres keeps it (microseconds), so the cursor matches the row exactly.
      at: sql<string>`${deployments.createdAt}::text`,
    })
    .from(deployments)
    .innerJoin(services, eq(deployments.serviceId, services.id))
    .innerJoin(projects, eq(services.projectId, projects.id));

const CURSOR = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})?[+-]\d\d(?::\d\d)?)\|(dpl_[a-z0-9]+)$/;

/** Reads a cursor from the query string; null when it is missing or not one of ours. */
export function parseCursor(raw: string | null | undefined): { at: string; id: string } | null {
  const m = raw ? CURSOR.exec(raw) : null;
  return m?.[1] && m[2] ? { at: m[1], id: m[2] } : null;
}

export const PAGE_SIZE = 20;

/** A project's deployments, or one service's, newest first, one page at a time. */
export async function listDeployments(q: {
  project: string;
  service?: string;
  cursor?: { at: string; id: string } | null;
  state?: DeployState;
  limit?: number;
}): Promise<DeploymentPage> {
  const limit = Math.min(Math.max(q.limit ?? PAGE_SIZE, 1), 100);
  const where: (SQL | undefined)[] = [
    eq(projects.slug, q.project),
    q.service ? eq(services.name, q.service) : undefined,
    q.state ? eq(deployments.state, q.state) : undefined,
    q.cursor ? sql`(${deployments.createdAt}, ${deployments.id}) < (${q.cursor.at}::timestamptz, ${q.cursor.id})` : undefined,
  ];
  const rows = await base()
    .where(and(...where))
    .orderBy(desc(deployments.createdAt), desc(deployments.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((r) => toApi(r)),
    nextCursor: rows.length > limit && last ? `${last.at}|${last.d.id}` : null,
  };
}

export async function getDeployment(id: string) {
  const [row] = await base().where(eq(deployments.id, id));
  if (!row) return null;
  const logs = await db
    .select({ ts: deploymentLogs.ts, phase: deploymentLogs.phase, line: deploymentLogs.line })
    .from(deploymentLogs)
    .where(eq(deploymentLogs.deploymentId, id))
    .orderBy(asc(deploymentLogs.id));
  return toApi(row, logs);
}
