// The reconcile loop against the test database, with the engine and the queue
// replaced. Only this test's own project is checked: the fake engine reports a
// running container for every other live deployment, so rows that belong to
// someone else (seed data, a dev database) are never restored here.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const hasDb = process.env.GUST_TEST_DB === '1';

const queued: string[] = [];
let engineUp = true;
/** Deployment ids of this test whose container the fake engine reports as running. */
const runningHere = new Set<string>();

vi.mock('@gust/db/queue', () => ({
  enqueueDeploy: async (id: string) => {
    queued.push(id);
  },
}));
vi.mock('./engine', () => ({
  engineFetch: async () => {
    if (!engineUp) throw new Error('ECONNREFUSED');
    const live = await db
      .select({ id: deployments.id, serviceId: deployments.serviceId })
      .from(deployments)
      .where(eq(deployments.state, 'live'));
    const containers = live
      .filter((d) => !d.serviceId.startsWith(`svc_${slug}_`) || runningHere.has(d.id))
      .map((d) => ({ id: `c_${d.id}`, state: 'running', status: 'Up', health: 'healthy', restartCount: 0, deployment: d.id }));
    // Same shape as the engine's GET /v1/monitor.
    return Response.json({ containers });
  },
}));

const { auditEvents, db, deployments, pool, projects, services } = await import('@gust/db');
const { and, eq, like } = await import('drizzle-orm');
const { failCrashed, reconcile } = await import('./reconcile');

const slug = `rectest-${randomBytes(3).toString('hex')}`;
const svc = (name: string) => `svc_${slug}_${name}`;
let n = 0;
const nextId = () => `dpl_rt${randomBytes(4).toString('hex')}${n++}`;

async function deployment(service: string, over: Partial<typeof deployments.$inferInsert> = {}) {
  const id = nextId();
  await db.insert(deployments).values({
    id,
    serviceId: svc(service),
    trigger: 'manual',
    tag: 'v1',
    imageRef: `localhost:5050/${slug}/${service}:v1`,
    message: 'test',
    author: 'test',
    state: 'live',
    // Older than the restore cooldown, as a running service's live deployment is. (A row read back
    // loses its microseconds, so reconcile counts a fresh live row as newer than itself and waits.)
    createdAt: new Date(Date.now() - 10 * 60_000),
    ...over,
  });
  return id;
}
const restoresOf = (service: string) =>
  db
    .select()
    .from(deployments)
    .where(and(eq(deployments.serviceId, svc(service)), eq(deployments.trigger, 'reconcile')));
const lines: string[] = [];
const run = () => reconcile((l) => lines.push(l));

describe.skipIf(!hasDb)('reconcile', () => {
  beforeAll(async () => {
    await db.insert(projects).values({ id: `prj_${slug}`, slug, repo: `test/${slug}`, domain: `${slug}.gust.test` });
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g'])
      await db
        .insert(services)
        .values({ id: svc(name), projectId: `prj_${slug}`, name, type: 'app', image: `${slug}/${name}`, port: 8080 });
  });

  beforeEach(() => {
    queued.length = 0;
    lines.length = 0;
    engineUp = true;
  });

  afterAll(async () => {
    await db.delete(auditEvents).where(like(auditEvents.target, `${slug}/%`));
    await db.delete(projects).where(eq(projects.id, `prj_${slug}`));
    await pool.end();
  });

  it('leaves a live deployment whose container runs alone', async () => {
    runningHere.add(await deployment('a'));
    await run();
    expect(await restoresOf('a')).toHaveLength(0);
    expect(queued).toEqual([]);
  });

  it('restores a live deployment whose container is gone, with the same image, an audit row and a job', async () => {
    const gone = await deployment('b', { tag: 'v7', imageRef: `localhost:5050/${slug}/b:v7` });
    await run();
    const [restore, ...more] = await restoresOf('b');
    expect(more).toHaveLength(0);
    expect(restore).toMatchObject({ state: 'queued', tag: 'v7', imageRef: `localhost:5050/${slug}/b:v7`, author: 'Gust', branch: null });
    expect(queued).toEqual([restore?.id]);
    const [audit] = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.target, `${slug}/b`));
    expect(audit).toMatchObject({
      actor: 'gust',
      action: 'deploy.restore',
      detail: { deploymentId: restore?.id, missing: gone, tag: 'v7' },
    });
    expect(lines.join('\n')).toContain(gone);
  });

  it('does not restore twice while the restore is queued or recent', async () => {
    await run();
    expect(await restoresOf('b')).toHaveLength(1);
    expect(queued).toEqual([]);
  });

  it('does not restore a stopped service, nor previews that were stopped', async () => {
    await db
      .update(services)
      .set({ stopped: true })
      .where(eq(services.id, svc('c')));
    await deployment('c');
    await db
      .update(services)
      .set({ previewsStopped: true })
      .where(eq(services.id, svc('d')));
    await deployment('d', { branch: 'dev' });
    await run();
    expect(await restoresOf('c')).toHaveLength(0);
    expect(await restoresOf('d')).toHaveLength(0);
  });

  it('restores a preview on its own branch', async () => {
    await deployment('e', { branch: 'dev' });
    await run();
    const [restore] = await restoresOf('e');
    expect(restore?.branch).toBe('dev');
  });

  it('waits out the cooldown after a newer deploy that failed', async () => {
    const old = new Date(Date.now() - 10 * 60_000);
    await deployment('f', { createdAt: old });
    await deployment('f', { state: 'failed', createdAt: new Date(Date.now() - 30_000) });
    await run();
    expect(await restoresOf('f')).toHaveLength(0);

    // Past the cooldown it tries again.
    await db
      .update(deployments)
      .set({ createdAt: new Date(Date.now() - 5 * 60_000) })
      .where(and(eq(deployments.serviceId, svc('f')), eq(deployments.state, 'failed')));
    await run();
    expect(await restoresOf('f')).toHaveLength(1);
  });

  it('does nothing while the engine is down', async () => {
    engineUp = false;
    await deployment('g');
    await run();
    expect(await restoresOf('g')).toHaveLength(0);
    expect(queued).toEqual([]);
  });

  it('failCrashed ends a running deployment and leaves a finished one alone', async () => {
    const crashed = await deployment('a', { state: 'starting' });
    const done = await deployment('a', { state: 'failed', error: 'earlier' });
    await failCrashed(crashed);
    await failCrashed(done);
    const [c] = await db.select().from(deployments).where(eq(deployments.id, crashed));
    const [d] = await db.select().from(deployments).where(eq(deployments.id, done));
    expect(c).toMatchObject({ state: 'failed', error: expect.stringContaining('worker hit an error') });
    expect(c?.finishedAt).toBeInstanceOf(Date);
    expect(d?.error).toBe('earlier');
  });
});
