// Docker Compose stacks on the host that Gust does not deploy (adopted projects).
// Gust lists them and can start, stop and restart them and read their logs,
// nothing else. A stack counts only when Compose says it lives under one of
// OBSERVED_ROOTS, so Gust's own stack and anything Gust deploys (labelled
// gust.managed) are never touched from here.
import type { ObservedContainer, ObservedStack } from '@gust/contracts';
import { LABEL } from '@gust/contracts';
import type Dockerode from 'dockerode';

import { docker } from './docker';

/** Folders with Compose stacks, comma-separated. A stack lives in one of them or under it. */
export const OBSERVED_ROOTS = (process.env.OBSERVED_ROOTS ?? process.env.OBSERVED_ROOT ?? '/opt/docker')
  .split(',')
  .map((r) => r.trim().replace(/\/+$/, ''))
  .filter((r) => r.startsWith('/') && r.length > 1);

/** Gust's own Compose project: never listed, whatever the roots say. */
const GUST_PROJECT = 'gust';

const COMPOSE_PROJECT = 'com.docker.compose.project';
const COMPOSE_SERVICE = 'com.docker.compose.service';
const COMPOSE_DIR = 'com.docker.compose.project.working_dir';

/** A Compose project name as Compose writes it: lowercase letters, digits, dashes and underscores. */
export const STACK_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isObservedDir(dir: string | undefined): dir is string {
  if (!dir || dir.includes('..')) return false;
  return OBSERVED_ROOTS.some((root) => dir === root || dir.startsWith(`${root}/`));
}

/** Every host of a Traefik rule such as Host(`a.example.cz`) || Host(`b.example.cz`). */
export function hostsFromRule(rule: string): string[] {
  return [...rule.matchAll(/Host\(`([^`]+)`\)/g)].map((m) => m[1] as string);
}

/** The first host of a Traefik rule such as Host(`auth.example.cz`). */
export function hostFromRule(rule: string): string | null {
  return hostsFromRule(rule)[0] ?? null;
}

export function domainsOf(labels: Record<string, string>): string[] {
  const hosts: string[] = [];
  for (const [key, value] of Object.entries(labels)) {
    if (/^traefik\.http\.routers\..+\.rule$/.test(key)) hosts.push(...hostsFromRule(value));
  }
  return [...new Set(hosts)];
}

export function domainOf(labels: Record<string, string>): string | null {
  return domainsOf(labels)[0] ?? null;
}

/** The port of a Traefik service label, if the container sets one. */
export function portOf(labels: Record<string, string>): number | null {
  for (const [key, value] of Object.entries(labels)) {
    if (/^traefik\.http\.services\..+\.loadbalancer\.server\.port$/.test(key)) {
      const n = Number(value);
      if (Number.isInteger(n) && n > 0 && n < 65536) return n;
    }
  }
  return null;
}

/** A database image by its name: postgres, mysql/mariadb or redis, with or without a registry in front. */
export function databaseOf(image: string): 'postgres' | 'mysql' | 'redis' | null {
  const name = (image.split('@')[0] ?? '').split(':')[0]?.split('/').pop() ?? '';
  if (/^(postgres|postgresql|pgvector|postgis|timescaledb)/.test(name)) return 'postgres';
  if (/^(mysql|mariadb)/.test(name)) return 'mysql';
  if (/^(redis|valkey)/.test(name)) return 'redis';
  return null;
}

/** Memory in use by a container, without the page cache Docker counts too. */
async function memoryMb(container: Dockerode.Container): Promise<number | null> {
  const s = (await Promise.race([container.stats({ stream: false }), new Promise<null>((r) => setTimeout(() => r(null), 8000))]).catch(
    () => null,
  )) as {
    memory_stats?: { usage?: number; stats?: { inactive_file?: number; cache?: number } };
  } | null;
  const usage = s?.memory_stats?.usage;
  if (usage === undefined) return null;
  const cache = s?.memory_stats?.stats?.inactive_file ?? s?.memory_stats?.stats?.cache ?? 0;
  return Math.round(Math.max(usage - cache, 0) / 1024 / 1024);
}

type Listed = Dockerode.ContainerInfo;

/** Whether a container belongs to an observed stack: not Gust's, not managed by Gust, in an observed folder. */
function isObserved(x: Listed): boolean {
  const project = x.Labels[COMPOSE_PROJECT];
  return (
    !!project && project !== GUST_PROJECT && STACK_NAME.test(project) && !x.Labels[LABEL.managed] && isObservedDir(x.Labels[COMPOSE_DIR])
  );
}

/** The Compose containers of one project that Gust may act on. */
async function observedContainers(project: string) {
  const list = await docker.listContainers({ all: true, filters: { label: [`${COMPOSE_PROJECT}=${project}`] } });
  return list.filter(isObserved);
}

/** The container behind an id, only when it belongs to an observed stack. The same guard as `managed` in server.ts, for the other kind. */
export async function observedContainer(id: string): Promise<Dockerode.Container | null> {
  if (!/^[a-f0-9]{12,64}$/.test(id)) return null;
  const container = docker.getContainer(id);
  const info = await container.inspect().catch(() => null);
  if (!info) return null;
  const labels = info.Config.Labels ?? {};
  const project = labels[COMPOSE_PROJECT];
  if (!project || project === GUST_PROJECT || !STACK_NAME.test(project) || labels[LABEL.managed] || !isObservedDir(labels[COMPOSE_DIR]))
    return null;
  return container;
}

const serviceName = (x: Listed) => x.Labels[COMPOSE_SERVICE] ?? x.Names[0]?.slice(1) ?? x.Id.slice(0, 12);

async function describe(x: Listed): Promise<ObservedContainer> {
  const container = docker.getContainer(x.Id);
  const info = await container.inspect().catch(() => null);
  return {
    id: x.Id,
    name: serviceName(x),
    image: x.Image,
    state: x.State,
    status: x.Status,
    health: info?.State.Health?.Status ?? null,
    restartCount: info?.RestartCount ?? 0,
    memoryMb: x.State === 'running' ? await memoryMb(container) : null,
    published: [
      ...new Set(
        (x.Ports ?? [])
          .filter((p) => p.PublicPort)
          .map((p) => `${p.IP && p.IP !== '0.0.0.0' && p.IP !== '::' ? `${p.IP}:` : ''}${p.PublicPort}:${p.PrivatePort}`),
      ),
    ],
    binds: (x.Mounts ?? []).filter((m) => m.Type === 'bind').map((m) => m.Source),
    volumes: (x.Mounts ?? []).filter((m) => m.Type === 'volume').map((m) => m.Name ?? ''),
    port: portOf(x.Labels),
    database: databaseOf(x.Image),
  };
}

async function sweep(): Promise<ObservedStack[]> {
  const list = await docker.listContainers({ all: true, filters: { label: [COMPOSE_PROJECT] } });
  const stacks = new Map<string, { path: string; domains: string[]; items: Listed[] }>();
  for (const x of list) {
    if (!isObserved(x)) continue;
    const project = x.Labels[COMPOSE_PROJECT] as string;
    const stack = stacks.get(project) ?? { path: x.Labels[COMPOSE_DIR] as string, domains: [], items: [] };
    for (const d of domainsOf(x.Labels)) if (!stack.domains.includes(d)) stack.domains.push(d);
    stack.items.push(x);
    stacks.set(project, stack);
  }

  // Every container at once: a stats sample takes a second or two, and one by one it adds up to half a minute.
  return Promise.all(
    [...stacks.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(async ([name, stack]) => ({
        name,
        path: stack.path,
        domain: stack.domains[0] ?? null,
        domains: stack.domains,
        containers: await Promise.all(stack.items.sort((a, b) => serviceName(a).localeCompare(serviceName(b))).map(describe)),
      })),
  );
}

let cached: { at: number; value: ObservedStack[] } | null = null;
let inflight: Promise<ObservedStack[]> | null = null;

/** The same list, at most one Docker sweep at a time and at most one every 10 s, however many pages ask. */
export async function listObserved(): Promise<ObservedStack[]> {
  if (cached && Date.now() - cached.at < 10_000) return cached.value;
  inflight ??= sweep()
    .then((value) => {
      cached = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Forget the cached list, so the next page shows what an action just did. */
export const forgetObserved = () => {
  cached = null;
};

export type StackAction = 'restart' | 'stop' | 'start';

/** Restarts, stops or starts every container of a stack. Returns the service names, or null when no such stack is observed. */
export async function actOnObserved(project: string, action: StackAction): Promise<string[] | null> {
  if (!STACK_NAME.test(project)) return null;
  const items = await observedContainers(project);
  if (items.length === 0) return null;
  await Promise.all(
    items.map(async (x) => {
      const c = docker.getContainer(x.Id);
      if (action === 'restart') await c.restart({ t: 15 });
      else if (action === 'stop') {
        if (x.State === 'running' || x.State === 'restarting') await c.stop({ t: 15 });
      } else if (x.State !== 'running') await c.start();
    }),
  );
  forgetObserved();
  return items.map(serviceName);
}

/** Restarts every container of a stack. Returns the container names, or null when no such stack is observed. */
export const restartObserved = (project: string) => actOnObserved(project, 'restart');

/** The named volumes Compose created for a project: only those, never a volume another stack or Gust owns. */
function composeVolumesOf(info: Dockerode.ContainerInspectInfo, project: string): string[] {
  return (info.Mounts ?? [])
    .filter((m) => m.Type === 'volume' && m.Name)
    .map((m) => m.Name as string)
    .filter((name) => name.startsWith(`${project}_`));
}

export type RemovedStack = { containers: string[]; volumes: string[]; volumesKept: string[] };

/**
 * Removes every container of an observed stack. Named volumes of the project stay unless
 * `volumes` is set, because they hold the stack's data. The Compose folder on the host is
 * never touched (the engine has no access to it). Null when no such stack is observed.
 */
export async function removeObserved(project: string, volumes: boolean): Promise<RemovedStack | null> {
  if (!STACK_NAME.test(project)) return null;
  const items = await observedContainers(project);
  if (items.length === 0) return null;

  const volumeNames = new Set<string>();
  for (const x of items) {
    const info = await docker
      .getContainer(x.Id)
      .inspect()
      .catch(() => null);
    if (info) for (const v of composeVolumesOf(info, project)) volumeNames.add(v);
  }

  for (const x of items) await docker.getContainer(x.Id).remove({ force: true, v: false });

  const removed: string[] = [];
  const kept: string[] = [];
  for (const name of volumeNames) {
    if (!volumes) {
      kept.push(name);
      continue;
    }
    try {
      await docker.getVolume(name).remove();
      removed.push(name);
    } catch {
      kept.push(name);
    }
  }
  forgetObserved();
  return { containers: items.map(serviceName), volumes: removed, volumesKept: kept };
}
