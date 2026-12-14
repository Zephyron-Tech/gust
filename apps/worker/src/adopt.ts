// Stacks on the host that Gust did not deploy (docs/adopt.md). Every minute the
// worker asks the engine for them and keeps adopted_stacks in line, and raises
// an alert when one has a container that keeps restarting or fails its health
// check. It never starts, stops or redeploys any of them: that is a person's
// click in the UI.
import type { ObservedContainer, ObservedStack } from '@gust/contracts';
import { adoptedStacks, db } from '@gust/db';
import { notInArray, sql } from 'drizzle-orm';

import { engineFetch } from './engine';
import { alerter, alerterReady } from './health/alerter';

type Log = (line: string) => void;

// Exit codes a container gets when it is stopped on purpose: SIGKILL and SIGTERM.
const STOPPED_ON_PURPOSE = new Set([0, 137, 143]);

/** Docker's status text of an exited container: "Exited (1) 3 minutes ago" -> 1. */
export function exitCode(status: string): number | null {
  const m = /^Exited \((\d+)\)/.exec(status);
  return m ? Number(m[1]) : null;
}

/**
 * What is wrong with a stack, in words. Only things that mean "broken", never
 * "stopped": a one-shot job that exited with 0 (a migration) or a container
 * someone stopped is not a problem.
 */
export function stackProblems(containers: readonly Pick<ObservedContainer, 'name' | 'state' | 'status' | 'health'>[]): string[] {
  const out: string[] = [];
  for (const c of containers) {
    if (c.state === 'restarting') out.push(`${c.name} keeps restarting`);
    else if (c.state === 'dead') out.push(`${c.name} is dead`);
    else if (c.state === 'exited') {
      const code = exitCode(c.status);
      if (code !== null && !STOPPED_ON_PURPOSE.has(code)) out.push(`${c.name} exited with code ${code}`);
    } else if (c.state === 'running' && c.health === 'unhealthy') out.push(`${c.name} fails its health check`);
  }
  return out;
}

const downAfterMs = () => {
  const n = Number(process.env.SERVICE_DOWN_ALERT_MIN);
  return (Number.isFinite(n) && n > 0 ? n : 5) * 60_000;
};

const host = () => process.env.GUST_DOMAIN ?? 'this server';

export async function syncAdopted(log: Log): Promise<void> {
  const res = await engineFetch('/v1/observed', { signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!res?.ok) return log('adopt: the engine did not list the observed stacks');
  const stacks = (await res.json()) as ObservedStack[];

  for (const s of stacks) {
    const values = { path: s.path, domain: s.domain, domains: s.domains, containers: s.containers, gone: false, lastSeenAt: new Date() };
    await db
      .insert(adoptedStacks)
      .values({ name: s.name, ...values })
      .onConflictDoUpdate({ target: adoptedStacks.name, set: values });
  }
  // Stacks the engine no longer lists: kept, marked gone. Nothing is deleted.
  const names = stacks.map((s) => s.name);
  await db
    .update(adoptedStacks)
    .set({ gone: true })
    .where(names.length ? notInArray(adoptedStacks.name, names) : sql`true`);

  await alerterReady();
  for (const s of stacks) {
    const problems = stackProblems(s.containers);
    await alerter.update(`adopted.down:${s.name}`, {
      active: problems.length > 0,
      forMs: downAfterMs(),
      fire: `🔴 ${s.name} on ${host()}: ${problems.join('; ')}. Check: Observed stacks in Gust, or docker logs.`,
      resolve: `🟢 ${s.name} on ${host()} is healthy again.`,
      detail: { problems },
    });
  }
  // A stack that disappeared is not an outage Gust can tell from a removal: its alert ends.
  for (const key of alerter.firingKeys('adopted.down:')) {
    const name = key.slice('adopted.down:'.length);
    if (!names.includes(name)) {
      await alerter.update(key, { active: false, fire: '', resolve: `⚪ ${name} on ${host()} is no longer on this server.` });
    }
  }
}
