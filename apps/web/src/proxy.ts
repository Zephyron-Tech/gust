import { getSessionCookie } from 'better-auth/cookies';
import { type NextRequest, NextResponse } from 'next/server';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
const dev = process.env.NODE_ENV !== 'production';
/** Over https (production), any stray http subresource is upgraded instead of loaded in the clear. */
const https = (process.env.BETTER_AUTH_URL ?? '').startsWith('https://');

/**
 * Whether a state-changing request comes from Gust's own pages. The session
 * cookie is SameSite=Lax, which already keeps it off cross-site POSTs; this is
 * the second lock, so a browser quirk or a sibling subdomain (apps deployed
 * here live under the same domain) cannot change anything with a user's session.
 */
function sameOrigin(req: NextRequest) {
  if (req.headers.get('sec-fetch-site') === 'cross-site') return false;
  const origin = req.headers.get('origin');
  if (!origin) return true; // not a browser form or fetch: curl, the CLI
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host');
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * The Content Security Policy for a page. Scripts run only with this
 * response's nonce (Next puts it on its own scripts, `strict-dynamic` lets
 * them load the chunks they need); everything else comes from Gust itself.
 * Styles allow inline `style` attributes, which React renders. Images may be
 * https (Authentik avatars, GitHub owner logos). Dev adds 'unsafe-eval' for
 * Next's hot reload.
 */
export function contentSecurityPolicy(nonce: string, isDev = dev, upgrade = https) {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self'",
    `connect-src 'self'${isDev ? ' ws:' : ''}`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    ...(upgrade ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

// No session needed: the sign-in page, the auth API, the GitHub deploy API (it
// checks a GitHub OIDC token instead) and the GitHub webhook (it checks an
// HMAC signature instead).
const PUBLIC = /^\/(?:login(?:\/|$)|api\/auth\/|api\/deploy(?:\/|$)|api\/github\/webhook(?:\/|$))/;
// Called by GitHub, not a browser: no Origin to compare.
const MACHINE = /^\/api\/(?:deploy(?:\/|$)|github\/webhook(?:\/|$))/;

// Every request except static files passes here. This only checks that the
// session cookie is there; route handlers and pages verify the session itself.
export function proxy(req: NextRequest) {
  const path = req.nextUrl.pathname;
  const api = path.startsWith('/api/');
  if (api && !SAFE.has(req.method) && !MACHINE.test(path) && !sameOrigin(req)) {
    return NextResponse.json({ error: 'This request did not come from Gust' }, { status: 403 });
  }
  if (!PUBLIC.test(path) && !getSessionCookie(req, { cookiePrefix: 'gust' })) {
    if (api) return NextResponse.json({ error: 'Sign in first' }, { status: 401 });
    const url = new URL('/login', req.url);
    url.searchParams.set('next', path);
    return NextResponse.redirect(url);
  }
  if (api) return NextResponse.next();

  // Pages: a fresh nonce per response. Next reads it from the request's CSP header.
  const nonce = btoa(crypto.randomUUID());
  const csp = contentSecurityPolicy(nonce);
  const headers = new Headers(req.headers);
  headers.set('x-nonce', nonce);
  headers.set('content-security-policy', csp);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set('content-security-policy', csp);
  return res;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|icon.svg|apple-icon.png|manifest.webmanifest|gust-icon).*)'],
};
