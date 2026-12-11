// Keeps reality in line with the database. When a service's live deployment
// has no container (Docker was reset, someone removed it by hand), the worker
// deploys the same image again. A restore for a service is tried at most once
// every RESTORE_COOLDOWN_MS, so a broken image cannot loop.
//
// A container Docker keeps restarting is not gone: a restore of the same image
// would crash the same way. Five restarts in ten minutes, or MAX_FAILED_RESTORES
// restores of one live deployment that failed, mark the service crash-looping:
// it is not restored again until a new deploy goes live, and Discord hears once.
// Restarting or dead containers of deployments that already ended are removed.
// A live service without a working container for SERVICE_DOWN_ALERT_MIN minutes
// is alerted too.
import { RUNNING_STATES } from '@gust/contracts';
import { auditEvents, db, deployments, projects, services } from '@gust/db';
import { enqueueDeploy } from '@gust/db/queue';
import { and, desc, eq, gt, inArray, isNotNull, isNull, ne, or } from 'drizzle-orm';

import { engineFetch } from './engine';
import { alerter, alerterReady } from './health/alerter';
import { CRASH_LOOP_RESTARTS, CRASH_LOOP_WINDOW_MS, restartTracker } from './health/crash-loop';

const RESTORE_COOLDOWN_MS = 2 * 60_000;
export const MAX_FAILED_RESTORES = 3;
const running = [...RUNNING_STATES];
const ENDED = ['failed', 'superseded', 'cancelled'] as const;

const downAfterMs = () => {
  const n = Number(process.env.SERVICE_DOWN_ALERT_MIN);
  return (Number.isFinite(n) && n > 0 ? n : 5) * 60_000;
};

/** A container as GET /v1/monitor on the engine lists it. */
export type MonitoredContainer = {
  id: string;
  name?: string;
  state: string;
  status: string;
  health: string | null;
  restartCount: number;
  deployment?: string;
};

/** Containers that still exist for their deployment: a restarting one is not gone. */
export function presentDeployments(containers: readonly MonitoredContainer[]): Set<string | undefined> {
  return new Set(containers.filter((c) => c.state === 'running' || c.state === 'restarting').map((c) => c.deployment));
}

/** Deployments with a container that serves: running and not reported unhealthy by its Docker health check. */
export function servingDeployments(containers: readonly MonitoredContainer[]): Set<string | undefined> {
  return new Set(containers.filter((c) => c.state === 'running' && c.health !== 'unhealthy').map((c) => c.deployment));
}

/** Containers to remove: restarting, dead or exited, of a deployment that ended some time ago. */
export function leftoverContainers(
  containers: readonly MonitoredContainer[],
  ended: ReadonlyMap<string, Date>,
  now: number,
  graceMs = 10 * 60_000,
): MonitoredContainer[] {
  return containers.filter((c) => {
    if (!['restarting', 'dead', 'exited'].includes(c.state) || !c.deployment) return false;
    const at = ended.get(c.deployment);
    return at !== undefined && now - at.getTime() > graceMs;
  });
}

export async function reconcile(log: (line: string) => void) {
  const res = await engineFetch('/v1/monitor').catch(() => null);
  if (!res?.ok) return; // engine down: nothing to compare against (health/ alerts on it)
  const { containers } = (await res.json()) as { containers: MonitoredContainer[] };
  const now = Date.now();
  restartTracker.observe(containers, now);
  const present = presentDeployments(containers);
  const serving = servingDeployments(containers);
  await alerterReady();

  const live = await db
    .select({ d: deployments, s: services, p: projects })
    .from(deployments)
    .innerJoin(services, eq(deployments.serviceId, services.id))
    .innerJoin(projects, eq(services.projectId, projects.id))
    .where(
      and(
        eq(deployments.state, 'live'),
        // Production and previews are stopped separately: a stopped part is not restored.
        or(
          and(isNull(deployments.branch), eq(services.stopped, false)),
          and(isNotNull(deployments.branch), eq(services.previewsStopped, false)),
        ),
      ),
    );

  const watched = new Set<string>();
  for (const { d, s, p } of live) {
    const name = `${p.slug}/${s.name}${d.branch ? `@${d.branch}` : ''}`;
    const loopKey = `crashloop:${name}`;
    const downKey = `down:${name}`;
    watched.add(loopKey);
    watched.add(downKey);

    // Crash loop: Docker restarts the live container again and again.
    const mine = containers.filter((c) => c.deployment === d.id);
    const restarts = Math.max(0, ...mine.map((c) => restartTracker.restarts(c.id, now)));
    const looping = isCrashLooping(mine, restarts);
    const marked = alerter.get(loopKey);
    const markedHere = marked?.firing === true && marked.detail?.deploymentId === d.id;
    // Calm again: running, watched for a whole window without a restart.
    const calm = mine.some(
      (c) =>
        c.state === 'running' && restartTracker.watchedFor(c.id, now) >= CRASH_LOOP_WINDOW_MS && restartTracker.restarts(c.id, now) === 0,
    );
    if (marked?.firing && (!markedHere || calm)) {
      // A new deploy went live, or the old one settled down.
      await alerter.update(loopKey, { active: false, fire: '', resolve: `🟢 ${name} is no longer crash-looping (${d.tag}).` });
    }
    if (looping && !alerter.isFiring(loopKey)) {
      await alerter.update(loopKey, {
        active: true,
        fire: `🔴 ${name} is crash-looping: ${crashText(mine, restarts)} (${d.tag}). Gust stops restoring it until a new deploy. Logs: Gust → ${name} → Logs`,
        resolve: '',
        detail: { deploymentId: d.id, restarts },
      });
      log(`${name}: crash-looping (${crashText(mine, restarts)}), restores paused`);
    }
    const paused = alerter.isFiring(loopKey);

    // Down: no serving container for a while (restores normally fix it within two minutes).
    // While paused the crash loop alert says it; this one stays as it is until a new deploy.
    if (!paused)
      await alerter.update(downKey, {
        active: !serving.has(d.id),
        forMs: downAfterMs(),
        // A crashing container is up for seconds between restarts: up again means up for two minutes.
        resolveForMs: 2 * 60_000,
        fire: `🔴 ${name} has been down for ${Math.round(downAfterMs() / 60_000)} minutes: ${describe(mine)}.`,
        resolve: `🟢 ${name} is up again.`,
      });

    if (present.has(d.id) || paused) continue;

    const later = await db
      .select({ id: deployments.id, state: deployments.state, trigger: deployments.trigger, createdAt: deployments.createdAt })
      .from(deployments)
      .where(
        and(
          eq(deployments.serviceId, s.id),
          d.branch ? eq(deployments.branch, d.branch) : isNull(deployments.branch),
          gt(deployments.createdAt, d.createdAt),
          // A row read back loses microseconds, so the live row can look newer than itself.
          ne(deployments.id, d.id),
        ),
      )
      .orderBy(desc(deployments.createdAt));
    const recent = later[0];
    if (recent && (running.includes(recent.state) || Date.now() - recent.createdAt.getTime() < RESTORE_COOLDOWN_MS)) continue;

    // Restores of this live deployment that failed: the image no longer starts.
    const failedRestores = later.filter((x) => x.trigger === 'reconcile' && x.state === 'failed').length;
    if (failedRestores >= MAX_FAILED_RESTORES) {
      await alerter.update(loopKey, {
        active: true,
        fire: `🔴 ${name}: its container is gone and ${failedRestores} restores of ${d.tag} failed. Gust stops restoring it until a new deploy.`,
        resolve: '',
        detail: { deploymentId: d.id, failedRestores },
      });
      log(`${name}: ${failedRestores} restores failed, restores paused`);
      continue;
    }

    const id = `dpl_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const inserted = await db
      .insert(deployments)
      .values({
        id,
        serviceId: s.id,
        trigger: 'reconcile',
        branch: d.branch,
        tag: d.tag,
        imageRef: d.imageRef,
        message: `Restore ${d.tag}: its container was gone`,
        author: 'Gust',
      })
      // deployments_one_running: a deploy started in the meantime wins.
      .onConflictDoNothing()
      .returning({ id: deployments.id });
    if (!inserted.length) continue;
    await db.insert(auditEvents).values({
      actor: 'gust',
      action: 'deploy.restore',
      target: `${p.slug}/${s.name}`,
      detail: { deploymentId: id, missing: d.id, tag: d.tag },
    });
    await enqueueDeploy(id);
    log(`${name}: container of ${d.id} is gone, restoring ${d.tag} as ${id}`);
  }

  // Services stopped by hand or deleted: their alerts end here.
  const gone = (key: string) => `🟢 ${key.slice(key.indexOf(':') + 1)} is stopped or removed; its alert is closed.`;
  await alerter.resolveMissing('crashloop:', watched, gone);
  await alerter.resolveMissing('down:', watched, gone);

  await removeLeftovers(containers, now, log);
}

/**
 * Crash-looping: CRASH_LOOP_RESTARTS restarts within the window, or Docker is
 * between restarts right now after that many in all. Docker waits longer after
 * every failed start (up to minutes), so a loop that runs for a while restarts
 * less often than the window counts.
 */
export function isCrashLooping(mine: readonly MonitoredContainer[], restartsInWindow: number): boolean {
  return restartsInWindow >= CRASH_LOOP_RESTARTS || mine.some((c) => c.state === 'restarting' && c.restartCount >= CRASH_LOOP_RESTARTS);
}

function crashText(mine: readonly MonitoredContainer[], restartsInWindow: number): string {
  if (restartsInWindow >= CRASH_LOOP_RESTARTS) return `${restartsInWindow} restarts in ${CRASH_LOOP_WINDOW_MS / 60_000} minutes`;
  return `Docker restarted it ${Math.max(...mine.map((c) => c.restartCount))} times and it keeps failing`;
}

function describe(mine: readonly MonitoredContainer[]): string {
  if (mine.length === 0) return 'its container is gone';
  return mine.map((c) => `container ${c.state}${c.health === 'unhealthy' ? ', unhealthy' : ''} (${c.status})`).join(', ');
}

/** Removes restarting, dead and exited containers of deployments that ended (failed, superseded). Only gust.managed ones reach here. */
async function removeLeftovers(containers: readonly MonitoredContainer[], now: number, log: (line: string) => void) {
  const ids = [
    ...new Set(
      containers.filter((c) => c.deployment && ['restarting', 'dead', 'exited'].includes(c.state)).map((c) => c.deployment as string),
    ),
  ];
  if (ids.length === 0) return;
  const rows = await db
    .select({ id: deployments.id, finishedAt: deployments.finishedAt, createdAt: deployments.createdAt })
    .from(deployments)
    .where(and(inArray(deployments.id, ids), inArray(deployments.state, [...ENDED])));
  const ended = new Map(rows.map((r) => [r.id, r.finishedAt ?? r.createdAt]));
  for (const c of leftoverContainers(containers, ended, now)) {
    const res = await engineFetch(`/v1/containers/${c.id}`, { method: 'DELETE' }).catch(() => null);
    if (res?.ok) log(`removed leftover container ${c.name ?? c.id.slice(0, 12)} (${c.state}) of ${c.deployment}`);
    else log(`could not remove leftover container ${c.name ?? c.id.slice(0, 12)}: HTTP ${res?.status ?? 'error'}`);
  }
}

/** Deploys that were mid-way when the worker stopped are marked failed on start. */
export async function failInterrupted() {
  await db
    .update(deployments)
    .set({ state: 'failed', error: 'Interrupted: the worker restarted during this deploy', finishedAt: new Date() })
    .where(inArray(deployments.state, ['pulling', 'starting', 'healthy']));
}

/** Ends one deployment whose job threw, unless it already reached an end state. */
export async function failCrashed(id: string) {
  await db
    .update(deployments)
    .set({ state: 'failed', error: 'The worker hit an error during this deploy. See: gust logs worker', finishedAt: new Date() })
    .where(and(eq(deployments.id, id), inArray(deployments.state, running)));
}
