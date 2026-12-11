import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
let role: 'admin' | 'member' = 'admin';
vi.mock('@/lib/auth', () => ({
  requireUser: async (_req: Request, need?: 'admin') => {
    if (need === 'admin' && role !== 'admin') return Response.json({ error: 'Only admins can do this' }, { status: 403 });
    return { email: 'test@gust.invalid', role };
  },
}));

const { POST } = await import('./route');

const call = (slug: string, id: string, body: unknown) =>
  POST(
    new Request(`http://gust.test/api/projects/${slug}/databases/${id}/replace`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ slug, id }) },
  );

describe('POST /api/projects/[slug]/databases/[id]/replace', () => {
  it('is admin only', async () => {
    role = 'member';
    expect((await call('demo', 'pdb_demo_main', { file: 'x.dump', confirm: 'demo_main' })).status).toBe(403);
    role = 'admin';
  });

  it('needs a file and the typed name', async () => {
    expect((await call('demo', 'pdb_demo_main', { file: 'x.dump' })).status).toBe(400);
  });

  it('returns 404 for a database the project does not own', async () => {
    expect((await call('demo', 'pdb_no_such_database', { file: 'x.dump', confirm: 'demo_no_such' })).status).toBe(404);
  });
});
