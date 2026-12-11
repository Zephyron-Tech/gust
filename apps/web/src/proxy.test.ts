// The proxy's two locks: state-changing API requests must come from Gust's own
// origin, and everything outside the public paths needs a session cookie.
import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';

import { config, proxy } from './proxy';

const COOKIE = 'gust.session_token=abc.def';

function req(path: string, init: { method?: string; headers?: Record<string, string>; cookie?: boolean } = {}) {
  const headers = new Headers({ host: 'gust.test', ...init.headers });
  if (init.cookie) headers.set('cookie', COOKIE);
  return new NextRequest(`https://gust.test${path}`, { method: init.method ?? 'GET', headers });
}

const status = (r: Response) => r.status;
const passes = (r: Response) => r.headers.get('x-middleware-next') === '1';

describe('proxy: origin check', () => {
  it('refuses a cross-site POST to the API before the session check', async () => {
    const r = proxy(req('/api/projects', { method: 'POST', cookie: true, headers: { 'sec-fetch-site': 'cross-site' } }));
    expect(status(r)).toBe(403);
    expect(await r.json()).toEqual({ error: 'This request did not come from Gust' });
  });

  it('refuses a POST whose Origin is another host, even a sibling subdomain', () => {
    for (const origin of ['https://evil.test', 'https://app.gust.test', 'http://gust.test:8080']) {
      expect(status(proxy(req('/api/projects', { method: 'POST', cookie: true, headers: { origin } })))).toBe(403);
    }
  });

  it('refuses an Origin that is not a URL', () => {
    expect(status(proxy(req('/api/projects', { method: 'DELETE', cookie: true, headers: { origin: 'null' } })))).toBe(403);
  });

  it('lets a same-origin POST through to the session check', () => {
    const headers = { origin: 'https://gust.test', 'sec-fetch-site': 'same-origin' };
    expect(passes(proxy(req('/api/projects', { method: 'POST', cookie: true, headers })))).toBe(true);
    expect(status(proxy(req('/api/projects', { method: 'POST', headers })))).toBe(401);
  });

  it('compares with X-Forwarded-Host behind Traefik', () => {
    const r = proxy(
      req('/api/projects', {
        method: 'PUT',
        cookie: true,
        headers: { host: 'web:3100', 'x-forwarded-host': 'gust.test', origin: 'https://gust.test' },
      }),
    );
    expect(passes(r)).toBe(true);
  });

  it('lets a request without Origin through (curl, the CLI)', () => {
    expect(passes(proxy(req('/api/projects', { method: 'POST', cookie: true })))).toBe(true);
  });

  it('does not apply to safe methods', () => {
    const headers = { origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' };
    expect(passes(proxy(req('/api/projects', { cookie: true, headers })))).toBe(true);
    expect(passes(proxy(req('/api/projects', { method: 'HEAD', cookie: true, headers })))).toBe(true);
  });
});

describe('proxy: session cookie', () => {
  it('answers 401 for the API without a cookie', async () => {
    const r = proxy(req('/api/projects'));
    expect(status(r)).toBe(401);
    expect(await r.json()).toEqual({ error: 'Sign in first' });
  });

  it('sends a page without a cookie to /login with the path to come back to', () => {
    const r = proxy(req('/projects/demo'));
    expect(status(r)).toBe(307);
    const to = new URL(r.headers.get('location') ?? '');
    expect(to.pathname).toBe('/login');
    expect(to.searchParams.get('next')).toBe('/projects/demo');
  });

  it('lets a page with a cookie through', () => {
    expect(passes(proxy(req('/projects/demo', { cookie: true })))).toBe(true);
  });
});

describe('proxy: matcher and public paths', () => {
  const matcher = new RegExp(`^${config.matcher[0]}$`);
  it.each(['/_next/static/x.js', '/favicon.ico'])('skips %s', (p) => expect(matcher.test(p)).toBe(false));
  // Every page goes through the proxy so it gets a CSP nonce; public paths pass without a cookie.
  it.each(['/login', '/api/auth/sign-in', '/api/deploy', '/api/deploy/dpl_1', '/api/github/webhook'])(
    'lets %s through without a session',
    (p) => expect(passes(proxy(req(p)))).toBe(true),
  );
  it.each(['/projects', '/api/projects', '/api/deployments', '/api/deployer', '/api/github/repos', '/loginx'])(
    'asks for a session on %s',
    (p) => expect(passes(proxy(req(p)))).toBe(false),
  );
});
