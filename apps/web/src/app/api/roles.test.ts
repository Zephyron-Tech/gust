// The role every API route asks for. Each handler is called with a stubbed
// requireUser that records the role and refuses, so no database is touched.
// A new route or method fails this test until it is added to EXPECTED (and to
// the matrix in docs/security.md).
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const asked: (string | undefined)[] = [];
vi.mock('@/lib/auth', () => ({
  requireUser: async (_req: Request, role?: string) => {
    asked.push(role ?? 'member');
    return Response.json({ error: 'stub' }, { status: 403 });
  },
  currentUser: async () => null,
  auth: { handler: async () => new Response(null, { status: 404 }) },
  authentikEnabled: false,
}));

type Level = 'admin' | 'member' | 'public';

/** `METHOD /api/path` → who may call it. `public` routes check something other than a session. */
const EXPECTED: Record<string, Level> = {
  'GET /api/auth/[...all]': 'public',
  'POST /api/auth/[...all]': 'public',
  'POST /api/deploy': 'public', // GitHub OIDC token
  'GET /api/deploy/[id]': 'public', // GitHub OIDC token
  'POST /api/github/webhook': 'public', // HMAC signature
  'GET /api/deployments': 'member',
  'POST /api/deployments': 'admin',
  'GET /api/deployments/[id]': 'member',
  'GET /api/engine/containers': 'member',
  'GET /api/engine/logs/[id]': 'admin',
  'GET /api/github/repos': 'admin',
  'GET /api/github/repos/[owner]/[name]': 'admin',
  'GET /api/observed': 'member',
  'POST /api/observed/[project]/[action]': 'admin',
  'DELETE /api/observed/[project]': 'admin',
  'GET /api/observed/containers/[id]/logs': 'admin',
  'GET /api/projects': 'member',
  'POST /api/projects': 'admin',
  'PATCH /api/projects/[slug]': 'admin',
  'DELETE /api/projects/[slug]': 'admin',
  'GET /api/projects/[slug]/[service]/domains': 'member',
  'POST /api/projects/[slug]/[service]/domains': 'admin',
  'DELETE /api/projects/[slug]/[service]/domains/[host]': 'admin',
  'POST /api/projects/[slug]/[service]/domains/[host]/primary': 'admin',
  'GET /api/projects/[slug]/[service]/env': 'member',
  'POST /api/projects/[slug]/[service]/env': 'admin',
  'PUT /api/projects/[slug]/[service]/env/[id]': 'admin',
  'DELETE /api/projects/[slug]/[service]/env/[id]': 'admin',
  'POST /api/projects/[slug]/[service]/env/[id]/reveal': 'admin',
  'POST /api/projects/[slug]/[service]/power': 'admin',
  'GET /api/projects/[slug]/databases': 'member',
  'POST /api/projects/[slug]/databases': 'admin',
  'DELETE /api/projects/[slug]/databases/[id]': 'admin',
  'POST /api/projects/[slug]/databases/[id]/backup': 'admin',
  'POST /api/projects/[slug]/databases/[id]/rotate': 'admin',
  'POST /api/projects/[slug]/databases/restore': 'admin',
  'GET /api/projects/[slug]/icon': 'member',
  'PUT /api/projects/[slug]/icon': 'admin',
  'POST /api/projects/[slug]/icon': 'admin',
  'DELETE /api/projects/[slug]/icon': 'admin',
  'POST /api/projects/[slug]/power': 'admin',
  'POST /api/projects/[slug]/registry': 'admin',
  'POST /api/projects/[slug]/build': 'admin',
  'GET /api/projects/[slug]/build': 'admin',
  'GET /api/registry/tags': 'member',
  'DELETE /api/registry/tags': 'admin',
  'POST /api/projects/[slug]/databases/[id]/replace': 'admin',
  'GET /api/server/metrics': 'member',
  'GET /api/sessions': 'admin',
  'DELETE /api/sessions/[id]': 'admin',
  'POST /api/storage/[slug]/[name]/query': 'admin',
  'GET /api/storage/[slug]/[name]/tables': 'admin',
  'GET /api/storage/[slug]/[name]/tables/[table]': 'admin',
  'GET /api/system/cleanup': 'member',
  'POST /api/system/cleanup': 'admin',
  'POST /api/system/update/check': 'admin',
  'GET /api/system/update': 'member',
  'POST /api/system/update': 'admin',
};

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const modules = import.meta.glob('./**/route.ts');

const found: { key: string; load: () => Promise<unknown>; method: (typeof METHODS)[number] }[] = [];
for (const [file, load] of Object.entries(modules)) {
  const path = `/api/${file.replace(/^\.\//, '').replace(/\/route\.ts$/, '')}`;
  const mod = (await load()) as Record<string, unknown>;
  for (const method of METHODS) if (typeof mod[method] === 'function') found.push({ key: `${method} ${path}`, load, method });
}

describe('API role matrix', () => {
  it('lists every route handler', () => {
    expect(found.map((f) => f.key).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  // Any param name resolves to a harmless value.
  const params = Promise.resolve(new Proxy({}, { get: () => 'x' }));

  for (const { key, load, method } of found) {
    const want = EXPECTED[key];
    if (!want || key.startsWith(`${method} /api/auth/`)) continue;
    it(`${key} needs ${want}`, async () => {
      const mod = (await load()) as Record<string, (req: Request, ctx: unknown) => Promise<Response>>;
      asked.length = 0;
      const req = new Request(`http://gust.test${key.split(' ')[1]}`, {
        method,
        ...(method === 'GET' ? {} : { body: '{}', headers: { 'content-type': 'application/json' } }),
      });
      const res = await mod[method]?.(req, { params });
      if (want === 'public') {
        expect(asked).toEqual([]);
        expect(res?.status).toBeGreaterThanOrEqual(400);
      } else {
        expect(asked).toEqual([want]);
        expect(res?.status).toBe(403);
      }
    });
  }
});
