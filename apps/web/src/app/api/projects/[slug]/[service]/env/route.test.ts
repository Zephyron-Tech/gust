// Env variables of a service through their route handlers, against the test
// database: members may list, only admins set, change, delete and reveal, a
// secret's value is never listed, and the audit names keys, never values.
// Only the sign-in is replaced: requireUser answers as the role the test sets.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let role: 'admin' | 'member' = 'admin';
vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth', () => ({
  requireUser: async (_req: Request, need?: 'admin') => {
    if (need === 'admin' && role !== 'admin') return Response.json({ error: 'Only admins can do this' }, { status: 403 });
    return { id: 'u_test', name: 'Test', email: 'env-test@gust.invalid', role };
  },
}));

const hasDb = process.env.GUST_TEST_DB === '1';

const { auditEvents, db, envVars, pool, projects, services } = await import('@gust/db');
const { eq } = await import('drizzle-orm');
const list = await import('./route');
const one = await import('./[id]/route');
const reveal = await import('./[id]/reveal/route');

const slug = `envtest-${randomBytes(3).toString('hex')}`;
const service = 'web';
const target = `${slug}/${service}`;
const SECRET = `env-secret-${randomBytes(12).toString('hex')}`;
const PLAIN = `plain-${randomBytes(6).toString('hex')}`;

const ctx = { params: Promise.resolve({ slug, service }) };
const ctxId = (id: string) => ({ params: Promise.resolve({ slug, service, id }) });
const json = (method: string, body: unknown) =>
  new Request(`http://gust.test/api/projects/${slug}/${service}/env`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const as = <T>(r: 'admin' | 'member', fn: () => Promise<T>) => {
  role = r;
  return fn().finally(() => {
    role = 'admin';
  });
};
const rows = async () =>
  ((await (await list.GET(new Request('http://gust.test'), ctx)).json()) as { rows: { id: string; key: string; value: string | null }[] })
    .rows;
const idOf = async (key: string) => (await rows()).find((r) => r.key === key)?.id as string;
const audit = () => db.select().from(auditEvents).where(eq(auditEvents.target, target));

describe.skipIf(!hasDb)('env routes', () => {
  beforeAll(async () => {
    await db.insert(projects).values({ id: `prj_${slug}`, slug, repo: `test/${slug}`, domain: `${slug}.gust.test`, engine: true });
    await db
      .insert(services)
      .values({ id: `svc_${slug}_${service}`, projectId: `prj_${slug}`, name: service, type: 'app', image: `${slug}/web`, port: 8080 });
  });

  afterAll(async () => {
    await db.delete(auditEvents).where(eq(auditEvents.target, target));
    await db.delete(projects).where(eq(projects.id, `prj_${slug}`));
    await pool.end();
  });

  it('only admins may set a variable', async () => {
    const res = await as('member', () => list.POST(json('POST', { key: 'API_KEY', value: SECRET, scope: 'all', isSecret: true }), ctx));
    expect(res.status).toBe(403);
    expect(await rows()).toHaveLength(0);
  });

  it('rejects a bad key and creates nothing', async () => {
    const res = await list.POST(json('POST', { key: 'lower-case', value: 'x', scope: 'all', isSecret: false }), ctx);
    expect(res.status).toBe(400);
    expect(await rows()).toHaveLength(0);
  });

  it('404s for an unknown service', async () => {
    const res = await list.POST(json('POST', { key: 'A', value: 'x', scope: 'all', isSecret: false }), {
      params: Promise.resolve({ slug, service: 'nope' }),
    });
    expect(res.status).toBe(404);
  });

  it('sets a secret and a plain variable; the secret is stored encrypted', async () => {
    expect((await list.POST(json('POST', { key: 'API_KEY', value: SECRET, scope: 'all', isSecret: true }), ctx)).status).toBe(200);
    const many = await list.POST(json('POST', { vars: [{ key: 'GREETING', value: PLAIN }], scope: 'production', isSecret: false }), ctx);
    expect(await many.json()).toEqual({ ok: true, saved: 1 });

    const [stored] = await db
      .select()
      .from(envVars)
      .where(eq(envVars.id, await idOf('API_KEY')));
    expect(stored?.isSecret).toBe(true);
    expect(stored?.value).not.toContain(SECRET);
  });

  it('lists the secret without its value, to members too', async () => {
    const res = await as('member', () => list.GET(new Request('http://gust.test'), ctx));
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    const body = JSON.parse(text) as { rows: { key: string; value: string | null; isSecret: boolean }[] };
    expect(body.rows.find((r) => r.key === 'API_KEY')).toMatchObject({ isSecret: true, value: null });
    expect(body.rows.find((r) => r.key === 'GREETING')).toMatchObject({ isSecret: false, value: PLAIN });
  });

  it('reveal is admin only', async () => {
    const id = await idOf('API_KEY');
    const res = await as('member', () => reveal.POST(new Request('http://gust.test', { method: 'POST' }), ctxId(id)));
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain(SECRET);
    expect((await audit()).some((a) => a.action === 'env.reveal')).toBe(false);
  });

  it('reveals the value to an admin, uncached, and audits who saw which key', async () => {
    const id = await idOf('API_KEY');
    const res = await reveal.POST(new Request('http://gust.test', { method: 'POST' }), ctxId(id));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ value: SECRET });
    const seen = (await audit()).find((a) => a.action === 'env.reveal');
    expect(seen).toMatchObject({ actor: 'env-test@gust.invalid', detail: { key: 'API_KEY', scope: 'all' } });
  });

  it('reveal 404s for an id of another service', async () => {
    const res = await reveal.POST(new Request('http://gust.test', { method: 'POST' }), ctxId('env_doesnotexist'));
    expect(res.status).toBe(404);
  });

  it('keeps a secret when it is changed without a new value', async () => {
    const id = await idOf('API_KEY');
    expect((await one.PUT(json('PUT', { scope: 'production', isSecret: true }), ctxId(id))).status).toBe(200);
    const res = await reveal.POST(new Request('http://gust.test', { method: 'POST' }), ctxId(id));
    expect(await res.json()).toEqual({ value: SECRET });
  });

  it('only admins may change or delete', async () => {
    const id = await idOf('GREETING');
    expect((await as('member', () => one.PUT(json('PUT', { value: 'x', scope: 'all', isSecret: false }), ctxId(id)))).status).toBe(403);
    expect((await as('member', () => one.DELETE(new Request('http://gust.test', { method: 'DELETE' }), ctxId(id)))).status).toBe(403);
    expect((await one.DELETE(new Request('http://gust.test', { method: 'DELETE' }), ctxId(id))).status).toBe(200);
    expect((await rows()).map((r) => r.key)).toEqual(['API_KEY']);
  });

  it('writes an audit row for every change, with keys and never values', async () => {
    const events = await audit();
    expect(events.map((e) => e.action).sort()).toEqual([
      'env.delete',
      'env.delete',
      'env.reveal',
      'env.reveal',
      'env.set',
      'env.set',
      'env.set',
    ]);
    const text = JSON.stringify(events);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(PLAIN);
  });
});
