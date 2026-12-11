// What the worker's monitoring needs from Docker and Traefik (GET /v1/monitor):
// every container Gust manages with its restart count and health, and whether
// Traefik answers. Read only, and only containers labelled gust.managed.
import { LABEL } from '@gust/contracts';

import { docker } from './docker';

export type MonitoredContainer = {
  id: string;
  name: string | undefined;
  /** Docker's state: running, restarting, exited, created, dead, paused. */
  state: string;
  status: string;
  /** Docker health check result, null when there is none. */
  health: string | null;
  /** How often Docker restarted it under its restart policy. */
  restartCount: number;
  startedAt: string | null;
  project: string | undefined;
  service: string | undefined;
  branch: string | null;
  deployment: string | undefined;
};

export async function monitoredContainers(): Promise<MonitoredContainer[]> {
  const list = await docker.listContainers({ all: true, filters: { label: [`${LABEL.managed}=true`] } });
  return Promise.all(
    list.map(async (x) => {
      const info = await docker
        .getContainer(x.Id)
        .inspect()
        .catch(() => null);
      return {
        id: x.Id,
        name: x.Names[0]?.slice(1),
        state: x.State,
        status: x.Status,
        health: info?.State.Health?.Status ?? null,
        restartCount: info?.RestartCount ?? 0,
        startedAt: info?.State.StartedAt ?? null,
        project: x.Labels[LABEL.project],
        service: x.Labels[LABEL.service],
        branch: x.Labels[LABEL.branch] ?? null,
        deployment: x.Labels[LABEL.deployment],
      };
    }),
  );
}

const traefikApi = () => process.env.TRAEFIK_API ?? 'http://127.0.0.1:8081';

/** Traefik's /ping (enabled with --ping on its API port). */
export async function traefikUp(): Promise<boolean> {
  const res = await fetch(`${traefikApi()}/ping`, { signal: AbortSignal.timeout(3000) }).catch(() => null);
  return res?.ok ?? false;
}
