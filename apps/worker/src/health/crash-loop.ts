// A container Docker keeps restarting (restart policy unless-stopped) is not
// gone: redeploying the same image does not help. The engine reports each
// container's RestartCount; the worker samples it on every reconcile and counts
// restarts in a sliding window. CRASH_LOOP_RESTARTS restarts within
// CRASH_LOOP_WINDOW_MS make the container crash-looping.

export const CRASH_LOOP_RESTARTS = 5;
export const CRASH_LOOP_WINDOW_MS = 10 * 60_000;

export type RestartSample = { ts: number; count: number };

/**
 * Restarts within the window before `now`. The baseline is the last sample taken
 * before the window starts, else the first one in it. A count that went down
 * (the container was started by hand, which resets it) starts a new baseline.
 */
export function restartsInWindow(samples: readonly RestartSample[], now: number, windowMs = CRASH_LOOP_WINDOW_MS): number {
  const from = now - windowMs;
  let baseline: RestartSample | undefined;
  let restarts = 0;
  let prev: RestartSample | undefined;
  for (const s of samples) {
    if (s.ts > now) break;
    if (s.ts < from) {
      baseline = s;
      continue;
    }
    prev ??= baseline ?? s;
    if (s.count >= prev.count) restarts += s.count - prev.count;
    prev = s;
  }
  return restarts;
}

/** Restart counts per container across reconcile rounds, kept only as long as they matter. */
export class RestartTracker {
  private readonly samples = new Map<string, RestartSample[]>();

  constructor(private readonly windowMs = CRASH_LOOP_WINDOW_MS) {}

  /** One round: every managed container with its count. Containers not in the round are forgotten. */
  observe(containers: readonly { id: string; restartCount: number }[], now: number): void {
    const seen = new Set<string>();
    for (const c of containers) {
      seen.add(c.id);
      const list = this.samples.get(c.id) ?? [];
      list.push({ ts: now, count: c.restartCount });
      // Keep the window plus the one sample before it (the baseline).
      const from = now - this.windowMs;
      let firstInWindow = list.findIndex((s) => s.ts >= from);
      if (firstInWindow === -1) firstInWindow = list.length;
      if (firstInWindow > 1) list.splice(0, firstInWindow - 1);
      this.samples.set(c.id, list);
    }
    for (const id of this.samples.keys()) if (!seen.has(id)) this.samples.delete(id);
  }

  restarts(id: string, now: number): number {
    return restartsInWindow(this.samples.get(id) ?? [], now, this.windowMs);
  }

  /** How long this container has been watched, so "no restarts" means something. */
  watchedFor(id: string, now: number): number {
    const first = this.samples.get(id)?.[0];
    return first ? now - first.ts : 0;
  }

  isCrashLooping(id: string, now: number): boolean {
    return this.restarts(id, now) >= CRASH_LOOP_RESTARTS;
  }
}

export const restartTracker = new RestartTracker();
