// Blue/green deploy of an `app` service:
//   1. pull the image (skipped when it is already on the server, e.g. a rollback)
//   2. start a new container next to the running one, with a Docker health check
//   3. wait until Docker reports it healthy; only then does the engine's
//      Traefik config include it
//   4. wait until Traefik lists it as a server of the service
//   5. take the old containers out of the config, wait until Traefik confirms,
//      give in-flight requests a moment, then stop them
// On any failure before step 5 the new container is removed and the old one
// keeps serving.
import { statfsSync } from 'node:fs';

import { type DeployEvent, type DeploySpec, LABEL } from '@gust/contracts';
import type Docker from 'dockerode';

import { docker, EDGE_NETWORK, imageExists, pull } from './docker';
import { holdImage } from './inflight';
import { drain, routeName, undrain, waitTraefik } from './routing';

type Emit = (e: Omit<DeployEvent, 'ts'>) => void;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const serviceName = (s: Pick<DeploySpec, 'project' | 'service' | 'branch'>) => routeName(s.project, s.service, s.branch);

/**
 * Hardening for every app container. Docker's default set of capabilities is
 * dropped and only the ones common images need are added back: nginx and
 * images that start as root and step down to their own user (su-exec, gosu)
 * need CHOWN, SETUID and SETGID; DAC_OVERRIDE and FOWNER let root fix up
 * files it does not own; NET_BIND_SERVICE binds a port below 1024; KILL lets
 * a master process signal its workers. NET_RAW, MKNOD, SETFCAP, SETPCAP,
 * SYS_CHROOT, AUDIT_WRITE and FSETID stay off. no-new-privileges keeps setuid
 * binaries inside the container from gaining more than the process has.
 */
export const APP_CAPS = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETUID', 'SETGID', 'NET_BIND_SERVICE', 'KILL'];
/** Processes and threads per container: stops a fork bomb, far above what a web app uses. */
const PIDS_LIMIT = Number(process.env.GUST_APP_PIDS_LIMIT ?? 512);
/** Used when a service has no limit of its own (or a nonsense one). */
const DEFAULT_CPU = 1;
const DEFAULT_MEMORY_MB = 512;

/** The HostConfig hardening and limits for an app container. */
export function appHostLimits(spec: Pick<DeploySpec, 'cpu' | 'memoryMb'>) {
  const cpu = Number.isFinite(spec.cpu) && spec.cpu > 0 ? spec.cpu : DEFAULT_CPU;
  const memoryMb = Number.isInteger(spec.memoryMb) && spec.memoryMb > 0 ? spec.memoryMb : DEFAULT_MEMORY_MB;
  return {
    NanoCpus: Math.round(cpu * 1e9),
    Memory: memoryMb * 1024 * 1024,
    // Same as Memory: no swap on top of the limit.
    MemorySwap: memoryMb * 1024 * 1024,
    PidsLimit: PIDS_LIMIT,
    CapDrop: ['ALL'],
    CapAdd: APP_CAPS,
    SecurityOpt: ['no-new-privileges:true'],
  };
}

/** Seconds between leaving the load balancer and SIGTERM, for in-flight requests. */
const DRAIN_GRACE_MS = Number(process.env.GUST_DRAIN_GRACE_MS ?? 2000);

function labels(spec: DeploySpec): Record<string, string> {
  const l: Record<string, string> = {
    [LABEL.managed]: 'true',
    [LABEL.project]: spec.project,
    [LABEL.service]: spec.service,
    [LABEL.deployment]: spec.deploymentId,
    [LABEL.type]: 'app',
    'gust.port': String(spec.port),
  };
  if (spec.branch) l[LABEL.branch] = spec.branch;
  if (spec.domains.length) l['gust.domains'] = spec.domains.join(',');
  return l;
}

/** Running containers of this service on one branch (production when none), oldest first. */
export async function running(project: string, service: string, branch?: string | null) {
  const list = await docker.listContainers({
    filters: { label: [`${LABEL.project}=${project}`, `${LABEL.service}=${service}`], status: ['running'] },
  });
  return list.filter((c) => (c.Labels[LABEL.branch] ?? null) === (branch ?? null)).sort((a, b) => a.Created - b.Created);
}

async function waitHealthy(c: Docker.Container, timeoutS: number, emit: Emit) {
  const until = Date.now() + timeoutS * 1000;
  let last = '';
  while (Date.now() < until) {
    const info = await c.inspect();
    const status = info.State.Health?.Status ?? (info.State.Running ? 'none' : info.State.Status);
    if (status !== last) {
      emit({ phase: 'health', line: `docker health: ${status}` });
      last = status;
    }
    if (status === 'healthy') return true;
    if (!info.State.Running) return false;
    await sleep(500);
  }
  return false;
}

/** Whether the image defines a HEALTHCHECK of its own. Any doubt means no, and Gust's probe is used. */
async function imageHasHealthcheck(image: string): Promise<boolean> {
  try {
    const info = await docker.getImage(image).inspect();
    const test = info.Config?.Healthcheck?.Test;
    return Array.isArray(test) && test.length > 0 && test[0] !== 'NONE';
  } catch {
    return false;
  }
}

/**
 * The last lines a failed container printed, into the deploy's log. Values of the service's environment
 * are masked first: a crash can print the connection string it was given.
 */
async function emitTail(c: Docker.Container, env: Record<string, string>, emit: Emit) {
  const raw = (await Promise.resolve()
    .then(() => c.logs({ stdout: true, stderr: true, tail: 25 }))
    .catch(() => null)) as Buffer | null;
  if (!raw || raw.length === 0) return emit({ phase: 'fail', line: 'The container printed nothing.' });
  // Docker multiplexes stdout and stderr into frames with an 8-byte header.
  const lines: string[] = [];
  for (let i = 0; i + 8 <= raw.length; ) {
    const size = raw.readUInt32BE(i + 4);
    lines.push(
      ...raw
        .subarray(i + 8, i + 8 + size)
        .toString('utf8')
        .split('\n'),
    );
    i += 8 + size;
  }
  const secrets = Object.values(env).filter((v) => v.length >= 6);
  for (const line of lines.filter(Boolean).slice(-25)) {
    let out = line.slice(0, 300);
    for (const v of secrets) out = out.split(v).join('***');
    emit({ phase: 'fail', line: `container: ${out}` });
  }
}

/** Free space on the host's disk, as far as the engine can see it; null when it cannot tell. */
function freeDiskNote(): string {
  try {
    const s = statfsSync('/');
    const freeGb = (s.bavail * s.bsize) / 1024 ** 3;
    return ` Free disk space on the server: ${freeGb.toFixed(1)} GB.`;
  } catch {
    return '';
  }
}

/** Makes sure the image is on the server, pulling it again once when it vanished after a successful pull. */
async function ensureImage(image: string, emit: Emit): Promise<boolean> {
  if (await imageExists(image)) return true;
  emit({ phase: 'pull', line: `${image} is not on the server after the pull, pulling once more` });
  try {
    await pull(image, (line) => emit({ phase: 'pull', line }));
  } catch (e) {
    emit({ phase: 'fail', state: 'failed', line: `Pull failed: ${(e as Error).message}.${freeDiskNote()}` });
    return false;
  }
  if (await imageExists(image)) return true;
  emit({
    phase: 'fail',
    state: 'failed',
    line: `The image ${image} disappeared right after it was pulled. The usual cause is a full disk (the layers could not be unpacked) or a cleanup that ran at the same time.${freeDiskNote()}`,
  });
  return false;
}

export async function deploy(spec: DeploySpec, emit: Emit): Promise<{ ok: boolean; containerId?: string }> {
  // Cleanup leaves this image alone for as long as the deploy runs.
  const release = holdImage(spec.image);
  try {
    return await runDeploy(spec, emit);
  } finally {
    release();
  }
}

async function runDeploy(spec: DeploySpec, emit: Emit): Promise<{ ok: boolean; containerId?: string }> {
  const name = serviceName(spec);
  emit({ phase: 'queue', state: 'queued', line: `${spec.deploymentId} for ${spec.project}/${spec.service}` });

  // 1. Image
  if (await imageExists(spec.image)) {
    emit({ phase: 'pull', state: 'pulling', line: `${spec.image} is already on this server` });
  } else {
    emit({ phase: 'pull', state: 'pulling', line: spec.image });
    try {
      await pull(spec.image, (line) => emit({ phase: 'pull', line }));
    } catch (e) {
      const msg = (e as Error).message;
      // A missing image is not a disk problem: say what to do instead of showing free space.
      const hint = /not found|404|manifest unknown/i.test(msg)
        ? ' The registry has no such image. Use "Redeploy with a new build" to build it again.'
        : freeDiskNote();
      emit({ phase: 'fail', state: 'failed', line: `Pull failed: ${msg}.${hint}` });
      return { ok: false };
    }
  }
  // The image must really be there before a container is made from it.
  if (!(await ensureImage(spec.image, emit))) return { ok: false };

  // 2. New container next to the old one
  const previous = await running(spec.project, spec.service, spec.branch);
  // An image that ships its own HEALTHCHECK knows best how to tell it is up (it may use node, not wget or curl,
  // and have a start period); Gust's wget/curl probe is for images that have none.
  const ownHealthcheck = await imageHasHealthcheck(spec.image);
  const container = await docker.createContainer({
    name: `gust-${name}-${spec.deploymentId.replace('_', '')}`,
    Image: spec.image,
    Env: Object.entries({ ...spec.env, PORT: String(spec.port) }).map(([k, v]) => `${k}=${v}`),
    Labels: labels(spec),
    ...(!ownHealthcheck && {
      Healthcheck: {
        // busybox wget exists in alpine images; Gust documents curl or wget as a requirement.
        Test: [
          'CMD-SHELL',
          `wget -qO- http://127.0.0.1:${spec.port}${spec.healthPath} >/dev/null || curl -fsS http://127.0.0.1:${spec.port}${spec.healthPath} >/dev/null`,
        ],
        Interval: 1_000_000_000,
        Timeout: 2_000_000_000,
        StartPeriod: 0,
        Retries: 3,
      },
    }),
    HostConfig: {
      NetworkMode: EDGE_NETWORK,
      RestartPolicy: { Name: 'unless-stopped' },
      ...appHostLimits(spec),
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
    },
  });
  try {
    // The data network is joined before start, so the app can reach its database from its first request.
    if (spec.dataNetwork) await docker.getNetwork(spec.dataNetwork).connect({ Container: container.id });
    await container.start();
  } catch (e) {
    // Created but never started: do not leave it behind under the deployment's name.
    await container.remove({ force: true }).catch(() => {});
    throw e;
  }
  emit({
    phase: 'start',
    state: 'starting',
    line: `container ${container.id.slice(0, 12)} started on ${EDGE_NETWORK}`,
    containerId: container.id,
  });

  const remove = async (why: string) => {
    // The container is about to go, and with it the only record of why it failed: keep the end of its output.
    await emitTail(container, spec.env, emit);
    emit({ phase: 'fail', state: 'failed', line: `${why} Removing the new container; the previous one keeps serving.` });
    await container.remove({ force: true }).catch(() => {});
    return { ok: false };
  };

  // 3. Healthy according to Docker
  if (!(await waitHealthy(container, spec.healthTimeout, emit))) {
    return remove(`No healthy response on ${spec.healthPath} within ${spec.healthTimeout} s.`);
  }
  emit({ phase: 'health', state: 'healthy', line: `GET ${spec.healthPath} → healthy` });

  // 4. In Traefik's load balancer
  if (spec.domains.length) {
    const ip = (await container.inspect()).NetworkSettings.Networks[EDGE_NETWORK]?.IPAddress;
    const url = `http://${ip}:${spec.port}`;
    if (!ip || !(await waitTraefik(name, (urls) => urls.includes(url)))) return remove('Traefik did not pick up the new container.');
    emit({ phase: 'route', line: `Traefik: ${name} has ${previous.length + 1} server${previous.length ? 's' : ''}` });
  }

  // 5. Out of the load balancer first, then stop
  if (previous.length) {
    const oldUrls = previous.map((o) => `http://${o.NetworkSettings?.Networks?.[EDGE_NETWORK]?.IPAddress}:${spec.port}`);
    for (const old of previous) drain(old.Id);
    emit({ phase: 'drain', line: `Taking ${previous.length} old container${previous.length > 1 ? 's' : ''} out of Traefik` });
    if (spec.domains.length) await waitTraefik(name, (urls) => !urls.some((u) => oldUrls.includes(u)));
    await new Promise((r) => setTimeout(r, DRAIN_GRACE_MS));
    for (const old of previous) {
      emit({ phase: 'drain', line: `SIGTERM to ${old.Names[0]?.slice(1) ?? old.Id.slice(0, 12)}` });
      const c = docker.getContainer(old.Id);
      await c.stop({ t: 15 }).catch(() => {});
      await c.remove().catch(() => {});
      undrain(old.Id);
    }
  }

  emit({
    phase: 'live',
    state: 'live',
    line: `Live${spec.domains.length ? ` on ${spec.domains.join(', ')}` : ''}`,
    containerId: container.id,
  });
  return { ok: true, containerId: container.id };
}
