// requireUser, the guard every route handler starts with. The session lookup
// itself is Better Auth's; here it is replaced by whatever the test needs.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

const { auth, currentUser, requireUser } = await import('./auth');

type Session = Awaited<ReturnType<typeof auth.api.getSession>>;
const session = (role?: string) =>
  ({
    session: { id: 's1', userId: 'u1' },
    user: { id: 'u1', name: 'Ada', email: 'ada@gust.test', role },
  }) as unknown as Session;

const getSession = vi.spyOn(auth.api, 'getSession');
const req = () => new Request('https://gust.test/api/x', { headers: { cookie: 'gust.session_token=t' } });

afterEach(() => getSession.mockReset());

describe('requireUser', () => {
  it('answers 401 without a session', async () => {
    getSession.mockResolvedValue(null);
    const r = await requireUser(req());
    expect(r).toBeInstanceOf(Response);
    expect((r as Response).status).toBe(401);
    expect(await (r as Response).json()).toEqual({ error: 'Sign in first' });
  });

  it('answers 403 when a member calls an admin route', async () => {
    getSession.mockResolvedValue(session('member'));
    const r = await requireUser(req(), 'admin');
    expect((r as Response).status).toBe(403);
  });

  it('returns the member for a route without a role', async () => {
    getSession.mockResolvedValue(session('member'));
    expect(await requireUser(req())).toEqual({ id: 'u1', name: 'Ada', email: 'ada@gust.test', role: 'member' });
  });

  it('returns the admin for an admin route', async () => {
    getSession.mockResolvedValue(session('admin'));
    expect(await requireUser(req(), 'admin')).toMatchObject({ role: 'admin' });
  });

  it('treats a missing or unknown role as member', async () => {
    for (const role of [undefined, 'owner', 'ADMIN']) {
      getSession.mockResolvedValue(session(role));
      expect(await currentUser(new Headers())).toMatchObject({ role: 'member' });
      expect(((await requireUser(req(), 'admin')) as Response).status).toBe(403);
    }
  });

  it('passes the request headers to the session lookup', async () => {
    getSession.mockResolvedValue(null);
    const r = req();
    await requireUser(r);
    // The cookie cache is off so a role change shows on the next request.
    expect(getSession).toHaveBeenCalledWith({ headers: r.headers, query: { disableCookieCache: true } });
  });
});
