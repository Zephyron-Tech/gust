import type { Deployment } from '@gust/contracts';

// Where each logged phase falls among the deploy steps (Queued, Pull image,
// Start, Health check, Live). `route`, `drain` and
// `live` belong to the switch-over; a preview also logs its host as `route`
// before the deploy starts, which does not count as reaching the last step.
const STEP_OF: Record<string, number> = { queue: 0, pull: 1, start: 2, health: 3, route: 4, drain: 4, live: 4 };

/** The furthest step the log reached, so a failure is marked where it happened. */
export function failedStep(logs: Deployment['logs']) {
  let reached = 0;
  for (const l of logs) {
    const step = STEP_OF[l.phase];
    if (step === undefined || (l.phase === 'route' && reached < 2)) continue;
    reached = Math.max(reached, step);
  }
  return reached;
}
