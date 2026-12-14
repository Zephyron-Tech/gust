import 'server-only';

// Projects and services as the UI shows them, read from the database.
import type { Health, ObservedContainer, Project } from '@gust/contracts';
import { adoptedStacks, db, projects, services } from '@gust/db';
import { and, asc, eq, getTableColumns, inArray, isNull, or, sql } from 'drizzle-orm';
import { cache } from 'react';

import { mainDomain } from './domains-db';
import { iconCheckDue } from './project-icon';
import { refreshIconFromSite } from './project-icon-fetch';

/** `icon` is the URL of the project's icon, or null for the letter tile. */
export type UiProject = Project & { id: string; icon: string | null };

/** A project is live when one of its three newest deploys is, failed when one of them failed. */
function health(states: string[]): Health {
  if (states.includes('live')) return 'live';
  if (states.includes('failed')) return 'failed';
  return 'stopped';
}

async function readProjects(slug?: string): Promise<UiProject[]> {
  // The icon's bytes stay in the database until the icon is asked for; the list only needs to know there is one.
  // Health and the last deploy come from the database too, so no deploy row leaves Postgres here.
  // Drizzle writes columns unqualified in a one-table select, so the subqueries name "projects"."id" in full.
  const { iconData: _bytes, ...columns } = getTableColumns(projects);
  const ps = await db
    .select({
      ...columns,
      hasIcon: sql<boolean>`${projects.iconData} is not null`,
      recent: sql<string[] | null>`(
        select array_agg(r.state) from (
          select d.state::text as state from deployments d join services s on s.id = d.service_id
          where s.project_id = "projects"."id" order by d.created_at desc limit 3
        ) r)`,
      lastDeploy: sql<string | null>`(
        select max(d.created_at)::text from deployments d join services s on s.id = d.service_id
        where s.project_id = "projects"."id")`,
    })
    .from(projects)
    .where(slug ? eq(projects.slug, slug) : undefined)
    .orderBy(asc(projects.createdAt));
  if (!ps.length) return [];
  const ss = await db
    .select()
    .from(services)
    .where(
      inArray(
        services.projectId,
        ps.map((p) => p.id),
      ),
    )
    .orderBy(asc(services.createdAt));
  return ps.map((p) => {
    const mine = ss.filter((s) => s.projectId === p.id);
    const apps = mine.filter((s) => s.type === 'app');
    return {
      id: p.id,
      slug: p.slug,
      repo: p.repo,
      domain: mainDomain(
        p.domain,
        apps.flatMap((a) => a.domains),
      ),
      icon: p.hasIcon ? `/api/projects/${p.slug}/icon?v=${p.iconUpdatedAt?.getTime() ?? 0}` : null,
      productionBranch: p.productionBranch,
      previewBranches: p.previewBranches,
      // Every app service's previews are stopped by hand (only when the project has previews).
      previewsStopped: p.previewBranches.length > 0 && apps.length > 0 && apps.every((s) => s.previewsStopped),
      // Every service stopped by hand reads as a stopped project; otherwise the newest deploys decide.
      health: mine.length > 0 && mine.every((s) => s.stopped) ? 'stopped' : health(p.recent ?? []),
      lastDeploy: new Date(p.lastDeploy ?? p.createdAt).toISOString(),
      services: mine.map((s) => ({
        name: s.name,
        type: s.type,
        image: s.image,
        port: s.port ?? undefined,
        healthPath: s.healthPath ?? undefined,
        domains: s.domains,
        cpu: s.cpu,
        memoryMb: s.memoryMb,
        health: (s.stopped ? 'stopped' : 'live') as 'live' | 'stopped',
      })),
    };
  });
}

/** All projects with their services, oldest first. */
export function getProjects(): Promise<UiProject[]> {
  return readProjects();
}

/** One project, read once per request however many components ask. */
export const getProject = cache(async (slug: string) => (await readProjects(slug))[0] ?? null);

/**
 * Asks the site of every project without an icon for one, at most once a day
 * per project; the next view shows what was found. Run it after a response
 * (next/server `after`), never while a page waits.
 */
export async function refreshMissingIcons() {
  const due = await db
    .select({ slug: projects.slug, checkedAt: projects.iconCheckedAt })
    .from(projects)
    .where(and(isNull(projects.iconData), or(isNull(projects.iconSource), eq(projects.iconSource, 'auto'))));
  for (const p of due) if (iconCheckDue(p.checkedAt)) await refreshIconFromSite(p.slug).catch(() => false);
}

export async function getServiceRow(project: string, service: string) {
  const [row] = await db
    .select({ s: services, p: projects })
    .from(services)
    .innerJoin(projects, eq(services.projectId, projects.id))
    .where(eq(services.id, `svc_${project}_${service}`));
  return row ?? null;
}

/** A stack on the server that Gust did not deploy, as the worker last saw it (docs/adopt.md). */
export type AdoptedStack = {
  name: string;
  domain: string | null;
  running: number;
  total: number;
  /** Something is broken: a container keeps restarting, is dead or fails its health check. */
  broken: boolean;
};

export const getAdoptedStacks = cache(async (): Promise<AdoptedStack[]> => {
  const rows = await db.select().from(adoptedStacks).where(eq(adoptedStacks.gone, false)).orderBy(asc(adoptedStacks.name));
  return rows.map((r) => {
    const containers = r.containers as ObservedContainer[];
    return {
      name: r.name,
      domain: r.domain,
      running: containers.filter((c) => c.state === 'running').length,
      total: containers.length,
      broken: containers.some((c) => c.state === 'restarting' || c.state === 'dead' || c.health === 'unhealthy'),
    };
  });
});
