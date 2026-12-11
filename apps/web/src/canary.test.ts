// Canary secret: a unique secret value is set through the env API, a deploy
// runs through the web API and the worker's runDeploy against a fake engine,
// and then every place Gust writes or answers is searched for the value. It
// may only reach the engine (that is its job) and the admin reveal endpoint.
// The value is never printed: failures name where it was found.
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth', () => ({
  requireUser: async () => ({ id: 'u_canary', name: 'Canary', email: 'canary@gust.invalid', role: 'admin' }),
}));
// The deploy job is not put on the shared queue: a running worker would race this test for it.
const queued: string[] = [];
vi.mock('@gust/db/queue', () => ({
  enqueueDeploy: async (id: string) => {
    queued.push(id);
  },
  enqueuePreviewRemove: async () => {},
}));

const hasDb = process.env.GUST_TEST_DB === '1';

const { auditEvents, db, deploymentLogs, deployments, envVars, pool, projects, services } = await import('@gust/db');
const { eq, gte } = await import('drizzle-orm');
const envRoute = await import('./app/api/projects/[slug]/[service]/env/route');
const revealRoute = await import('./app/api/projects/[slug]/[service]/env/[id]/reveal/route');
const deploymentsRoute = await import('./app/api/deployments/route');
const deploymentRoute = await import('./app/api/deployments/[id]/route');
// The worker is another app: loaded by path, so this package's typecheck does not compile it.
const workerDeploy = new URL('../../worker/src/deploy.ts', import.meta.url).href;
const { runDeploy } = (await import(/* @vite-ignore */ workerDeploy)) as { runDeploy: (id: string) => Promise<void> };

const startedAt = new Date();
const slug = `canary-${randomBytes(3).toString('hex')}`;
const service = 'web';
const CANARY = `cnry-${randomBytes(16).toString('hex')}`;

/** The value and the encodings a careless log line or URL would carry. */
const forms = [
  CANARY,
  Buffer.from(CANARY).toString('base64').replace(/=+$/, ''),
  Buffer.from(CANARY).toString('base64url'),
  Buffer.from(CANARY).toString('hex'),
];
const leaks = (text: string) => forms.some((f) => text.includes(f));

/** Everything the test saw, by where it came from. Checked at the end. */
const seen: { where: string; text: string }[] = [];
const keep = async (where: string, res: Response) => {
  const text = await res.clone().text();
  seen.push({ where, text });
  return res;
};

// The fake engine: takes the deploy, remembers the env it got, answers like the real one.
let engine: Server;
let engineGot: Record<string, string> | undefined;
async function startEngine() {
  engine = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/v1/deployments') {
        res.writeHead(404).end();
        return;
      }
      const spec = JSON.parse(body) as { deploymentId: string; env: Record<string, string>; image: string };
      engineGot = spec.env;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const ts = new Date().toISOString();
      send('deploy', { ts, phase: 'queue', state: 'queued', line: `${spec.deploymentId} for ${slug}/${service}` });
      send('deploy', { ts, phase: 'pull', state: 'pulling', line: spec.image });
      send('deploy', { ts, phase: 'start', state: 'starting', line: 'container abc started', containerId: 'abc123' });
      send('deploy', { ts, phase: 'health', state: 'healthy', line: 'GET / → healthy' });
      send('deploy', { ts, phase: 'live', state: 'live', line: 'Live', containerId: 'abc123' });
      send('done', { ok: true, containerId: 'abc123' });
      res.end();
    });
  });
  await new Promise<void>((r) => engine.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(engine.address() as AddressInfo).port}`;
}

const ctx = { params: Promise.resolve({ slug, service }) };

describe.skipIf(!hasDb)('canary secret', () => {
  const output: string[] = [];

  beforeAll(async () => {
    vi.stubEnv('ENGINE_URL', await startEngine());
    vi.stubEnv('ENGINE_TOKEN', 'canary-engine-token');
    vi.stubEnv('GITHUB_APP_ID', '');
    vi.stubEnv('DISCORD_WEBHOOK_URL', '');
    // Whatever the web routes and the worker print goes here too.
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        output.push(
          args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '),
        );
      });
    }
    await db.insert(projects).values({ id: `prj_${slug}`, slug, repo: `test/${slug}`, domain: `${slug}.gust.test`, engine: true });
    await db
      .insert(services)
      .values({ id: `svc_${slug}_${service}`, projectId: `prj_${slug}`, name: service, type: 'app', image: `${slug}/web`, port: 8080 });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await new Promise((r) => engine?.close(r));
    await db.delete(auditEvents).where(gte(auditEvents.at, startedAt));
    await db.delete(projects).where(eq(projects.id, `prj_${slug}`));
    await pool.end();
  });

  let deploymentId = '';

  it('sets the secret through the API', async () => {
    const req = new Request('http://gust.test', {
      method: 'POST',
      body: JSON.stringify({ key: 'CANARY_TOKEN', value: CANARY, scope: 'all', isSecret: true }),
    });
    expect((await keep('POST env', await envRoute.POST(req, ctx))).status).toBe(200);
  });

  it('deploys through the API and the worker, and the engine gets the value', async () => {
    const req = new Request('http://gust.test/api/deployments', {
      method: 'POST',
      body: JSON.stringify({ project: slug, service, tag: 'v1' }),
    });
    const res = await keep('POST deployments', await deploymentsRoute.POST(req));
    expect(res.status).toBe(202);
    deploymentId = ((await res.json()) as { id: string }).id;
    expect(queued).toEqual([deploymentId]);

    await runDeploy(deploymentId);

    const [d] = await db.select().from(deployments).where(eq(deployments.id, deploymentId));
    expect(d?.state).toBe('live');
    // The positive control: the secret did travel, so its absence elsewhere means something.
    expect(engineGot?.CANARY_TOKEN === CANARY).toBe(true);
  });

  it('answers every read API without the value', async () => {
    await keep('GET env', await envRoute.GET(new Request('http://gust.test'), ctx));
    await keep('GET deployments', await deploymentsRoute.GET(new Request(`http://gust.test/api/deployments?project=${slug}`)));
    await keep(
      'GET deployment',
      await deploymentRoute.GET(new Request('http://gust.test'), { params: Promise.resolve({ id: deploymentId }) }),
    );
  });

  it('the admin reveal is the one place the value comes back', async () => {
    const [row] = await db
      .select({ id: envVars.id })
      .from(envVars)
      .where(eq(envVars.serviceId, `svc_${slug}_${service}`));
    const res = await revealRoute.POST(new Request('http://gust.test', { method: 'POST' }), {
      params: Promise.resolve({ slug, service, id: row?.id as string }),
    });
    expect(((await res.json()) as { value: string }).value === CANARY).toBe(true);
  });

  it('is in no API response, deployment log, deployment row, audit row, env row or console line', async () => {
    const logs = await db.select().from(deploymentLogs).where(eq(deploymentLogs.deploymentId, deploymentId));
    expect(logs.length).toBeGreaterThan(3);
    const places: { where: string; text: string }[] = [
      ...seen,
      { where: 'deployment_logs', text: JSON.stringify(logs) },
      { where: 'deployments', text: JSON.stringify(await db.select().from(deployments).where(eq(deployments.id, deploymentId))) },
      { where: 'audit_events', text: JSON.stringify(await db.select().from(auditEvents).where(gte(auditEvents.at, startedAt))) },
      {
        where: 'env_vars (stored)',
        text: JSON.stringify(
          await db
            .select()
            .from(envVars)
            .where(eq(envVars.serviceId, `svc_${slug}_${service}`)),
        ),
      },
      { where: 'console', text: output.join('\n') },
    ];
    expect(places.filter((p) => leaks(p.text)).map((p) => p.where)).toEqual([]);
  });
});
