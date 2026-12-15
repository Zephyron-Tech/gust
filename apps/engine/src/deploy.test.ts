// The blue/green flow of deploy() against a fake Docker client and a fake
// Traefik. Nothing here talks to Docker: ./docker and the Traefik half of
// ./routing are replaced, so the test sees every step in the order it ran.
import type { DeploySpec } from '@gust/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Health = 'starting' | 'healthy' | 'unhealthy' | 'exited';

const calls: string[] = [];
const state = {
  imageOnServer: false,
  /** A pull that reports success but leaves nothing behind (full disk, or a cleanup at the same time). */
  pullLeavesNothing: false,
  /** Image refs a deploy held while it pulled. */
  heldWhilePulling: [] as string[],
  pullFails: false,
  startFails: false,
  health: ['starting', 'healthy'] as Health[],
  traefikPicksUp: true,
  previous: [] as { Id: string; Names: string[]; Created: number; Labels: Record<string, string>; NetworkSettings: unknown }[],
  created: [] as Record<string, unknown>[],
};

const NEW_ID = 'new0000000000000000000000000000000000000000000000000000000000';

function fakeContainer() {
  let polls = 0;
  return {
    id: NEW_ID,
    start: vi.fn(async () => {
      calls.push('start new');
      if (state.startFails) throw new Error('port is already allocated');
    }),
    inspect: vi.fn(async () => {
      const h = state.health[Math.min(polls++, state.health.length - 1)];
      return {
        State: {
          Running: h !== 'exited',
          Status: h === 'exited' ? 'exited' : 'running',
          Health: h === 'exited' ? undefined : { Status: h },
        },
        NetworkSettings: { Networks: { gust_edge: { IPAddress: '10.0.0.9' } } },
      };
    }),
    remove: vi.fn(async () => {
      calls.push('remove new');
    }),
  };
}

let container = fakeContainer();

vi.mock('./docker', () => ({
  EDGE_NETWORK: 'gust_edge',
  imageExists: async () => state.imageOnServer,
  pull: async (_image: string, onProgress?: (line: string) => void) => {
    calls.push('pull');
    state.heldWhilePulling.push(...imagesInDeploy());
    if (state.pullFails) throw new Error('manifest unknown');
    if (!state.pullLeavesNothing) state.imageOnServer = true;
    onProgress?.('abc: Pull complete');
  },
  docker: {
    listContainers: async () => state.previous,
    createContainer: async (opts: Record<string, unknown>) => {
      calls.push('create new');
      state.created.push(opts);
      return container;
    },
    getNetwork: (name: string) => ({
      connect: async () => {
        calls.push(`join ${name}`);
      },
    }),
    getContainer: (id: string) => ({
      stop: async () => {
        calls.push(`stop ${id}`);
      },
      remove: async () => {
        calls.push(`remove ${id}`);
      },
    }),
  },
}));

vi.mock('./routing', () => ({
  routeName: (project: string, service: string, branch?: string | null) =>
    branch ? `${project}-${service}-${branch}` : `${project}-${service}`,
  drain: (id: string) => calls.push(`drain ${id}`),
  undrain: (id: string) => calls.push(`undrain ${id}`),
  // The new container's URL is in Traefik's list when traefikPicksUp; old ones leave once drained.
  waitTraefik: async (name: string, ok: (urls: string[]) => boolean) => {
    const drained = calls.filter((c) => c.startsWith('drain ')).map((c) => c.slice(6));
    const urls = [
      ...(state.traefikPicksUp ? ['http://10.0.0.9:8080'] : []),
      ...state.previous.filter((p) => !drained.includes(p.Id)).map(() => 'http://10.0.0.5:8080'),
    ];
    calls.push(`traefik ${name}`);
    return ok(urls);
  },
}));

vi.stubEnv('GUST_DRAIN_GRACE_MS', '0');
const { deploy } = await import('./deploy');
const { imagesInDeploy } = await import('./inflight');

const spec = (over: Partial<DeploySpec> = {}): DeploySpec => ({
  deploymentId: 'dpl_test1',
  project: 'demo',
  service: 'web',
  image: 'localhost:5050/demo/web:v2',
  port: 8080,
  healthPath: '/health',
  domains: ['demo.gust.test'],
  cpu: 0.5,
  memoryMb: 256,
  healthTimeout: 5,
  env: { GREETING: 'hello' },
  ...over,
});

const OLD = {
  Id: 'old1',
  Names: ['/gust-demo-web-dpltest0'],
  Created: 1,
  Labels: { 'gust.project': 'demo', 'gust.service': 'web' },
  NetworkSettings: { Networks: { gust_edge: { IPAddress: '10.0.0.5' } } },
};

async function run(s = spec()) {
  const events: { phase: string; state?: string; line: string }[] = [];
  const result = await deploy(s, (e) => events.push(e));
  return { result, events, phases: events.map((e) => e.phase), states: events.flatMap((e) => (e.state ? [e.state] : [])) };
}

beforeEach(() => {
  calls.length = 0;
  Object.assign(state, {
    imageOnServer: false,
    pullLeavesNothing: false,
    heldWhilePulling: [],
    pullFails: false,
    startFails: false,
    health: ['starting', 'healthy'],
    traefikPicksUp: true,
    previous: [],
    created: [],
  });
  container = fakeContainer();
});

describe('deploy (blue/green)', { timeout: 15_000 }, () => {
  it('starts the new container, waits for health and Traefik, then drains and stops the old one', async () => {
    state.previous = [OLD];
    const { result, states } = await run();

    expect(result).toEqual({ ok: true, containerId: NEW_ID });
    expect(states).toEqual(['queued', 'pulling', 'starting', 'healthy', 'live']);
    // The old container leaves the load balancer before it is stopped, and only after the new one is in.
    expect(calls).toEqual([
      'pull',
      'create new',
      'start new',
      'traefik demo-web',
      'drain old1',
      'traefik demo-web',
      'stop old1',
      'remove old1',
      'undrain old1',
    ]);
  });

  it('labels the new container as managed and passes env with PORT', async () => {
    await run();
    const opts = state.created[0] as { Env: string[]; Labels: Record<string, string>; Healthcheck: { Test: string[] } };
    expect(opts.Labels['gust.managed']).toBe('true');
    expect(opts.Labels['gust.deployment']).toBe('dpl_test1');
    expect(opts.Labels['gust.domains']).toBe('demo.gust.test');
    expect(opts.Env).toEqual(expect.arrayContaining(['GREETING=hello', 'PORT=8080']));
    expect(opts.Healthcheck.Test.join(' ')).toContain('http://127.0.0.1:8080/health');
  });

  it('skips the pull when the image is already on the server', async () => {
    state.imageOnServer = true;
    const { result } = await run();
    expect(result.ok).toBe(true);
    expect(calls).not.toContain('pull');
  });

  it('fails without creating a container when the pull fails', async () => {
    state.pullFails = true;
    const { result, events } = await run();
    expect(result).toEqual({ ok: false });
    expect(calls).toEqual(['pull']);
    expect(events.at(-1)).toMatchObject({ phase: 'fail', state: 'failed' });
  });

  it('holds the image against cleanup while it pulls, and lets go afterwards', async () => {
    await run();
    expect(state.heldWhilePulling).toEqual([spec().image]);
    expect(imagesInDeploy()).toEqual([]);
  });

  it('pulls once more when the image is gone after a pull, then fails with the likely cause', async () => {
    state.pullLeavesNothing = true;
    const { result, events } = await run();
    expect(result).toEqual({ ok: false });
    expect(calls).toEqual(['pull', 'pull']);
    expect(events.at(-1)?.line).toMatch(/disappeared right after it was pulled.*full disk/);
  });

  it('removes the new container and keeps the old one when it never gets healthy', async () => {
    state.previous = [OLD];
    state.health = ['starting', 'exited'];
    const { result, events } = await run();
    expect(result).toEqual({ ok: false });
    expect(calls).toContain('remove new');
    expect(calls.some((c) => c.endsWith('old1'))).toBe(false);
    expect(events.at(-1)?.line).toMatch(/previous one keeps serving/);
  });

  it('removes the new container and keeps the old one when Traefik does not pick it up', async () => {
    state.previous = [OLD];
    state.traefikPicksUp = false;
    const { result } = await run();
    expect(result).toEqual({ ok: false });
    expect(calls).toContain('remove new');
    expect(calls).not.toContain('drain old1');
    expect(calls).not.toContain('stop old1');
  });

  it('removes a container that was created but did not start, and throws', async () => {
    state.startFails = true;
    await expect(run()).rejects.toThrow('port is already allocated');
    expect(calls).toEqual(['pull', 'create new', 'start new', 'remove new']);
  });

  it('joins the data network before the start', async () => {
    await run(spec({ dataNetwork: 'gust_data' }));
    expect(calls.indexOf('join gust_data')).toBeLessThan(calls.indexOf('start new'));
  });

  it('does not wait for Traefik for a service without domains', async () => {
    state.previous = [OLD];
    const { result } = await run(spec({ domains: [] }));
    expect(result.ok).toBe(true);
    expect(calls.some((c) => c.startsWith('traefik'))).toBe(false);
    expect(calls).toEqual(expect.arrayContaining(['drain old1', 'stop old1']));
  });
});
