import 'server-only';

// Sign-in for Gust. Two ways in:
// - Authentik (OIDC), the normal one. Users in the Authentik group named by
//   GUST_ADMIN_GROUP (default gust-admin) become admins, everyone else members.
// - The break-glass account (email and password), for when Authentik itself
//   is down. Self sign-up is off; the account is created with
//   `pnpm --filter @gust/web auth:break-glass`.
import { account, auditEvents, db, session, user, verification } from '@gust/db';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import { nextCookies } from 'better-auth/next-js';
import { genericOAuth } from 'better-auth/plugins/generic-oauth';
import { eq } from 'drizzle-orm';

import { effectiveRole, forgetRoleCheck } from './role-check';
import { type Role, roleFromGroups } from './roles';

const authentik = process.env.AUTHENTIK_ISSUER && process.env.AUTHENTIK_CLIENT_ID;

export const authentikEnabled = Boolean(authentik);

// Better Auth drops `role` from mapProfileToUser because the field is not
// user input (input: false keeps people from setting their own role). So the
// role from the Authentik groups is noted here by email and written by the
// user create/update hooks that run right after, in the same callback.
// `null` marks someone in no Gust group: the hook refuses the sign-in.
const authentikRoles = new Map<string, Role | null>();

function withAuthentikRole(data: Record<string, unknown>) {
  const email = typeof data.email === 'string' ? data.email.toLowerCase() : null;
  if (!email || !authentikRoles.has(email)) return;
  const role = authentikRoles.get(email);
  authentikRoles.delete(email);
  if (!role) throw new APIError('FORBIDDEN', { message: 'Your Authentik account is not in a Gust group.' });
  return { data: { ...data, role } };
}

/** The client's address as Traefik passed it on. Never a header value a client can set past Traefik. */
export const IP_HEADERS = ['x-real-ip', 'x-forwarded-for'];

async function audit(actor: string, action: string, detail: Record<string, unknown>) {
  await db
    .insert(auditEvents)
    .values({ actor, action, target: 'gust:sign-in', detail })
    .catch((e: Error) => console.error(`audit ${action} failed: ${e.message}`));
}

export const auth = betterAuth({
  appName: 'Gust',
  baseURL: process.env.BETTER_AUTH_URL ?? 'http://localhost:3100',
  secret: process.env.BETTER_AUTH_SECRET,
  database: drizzleAdapter(db, { provider: 'pg', schema: { user, session, account, verification } }),
  emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 16 },
  user: {
    additionalFields: {
      role: { type: 'string', required: false, defaultValue: 'member', input: false },
    },
  },
  // A session lasts 24 hours from sign-in and is not extended by activity, so
  // everyone signs in again (through Authentik) at least once a day. No cookie
  // cache: every request reads the session from the database, so a revoked
  // session ends at once. The role is re-read on top (see currentUser).
  session: {
    expiresIn: 60 * 60 * 24,
    disableSessionRefresh: true,
    cookieCache: { enabled: false },
  },
  databaseHooks: {
    user: {
      create: { before: async (data) => withAuthentikRole(data) },
      update: { before: async (data) => withAuthentikRole(data) },
    },
    session: {
      create: {
        after: async (s) => {
          // The groups were just read at sign-in; the next check starts from them.
          forgetRoleCheck(s.userId);
          const [u] = await db.select({ email: user.email, role: user.role }).from(user).where(eqId(s.userId));
          await audit(u?.email ?? s.userId, 'auth.sign-in', { role: u?.role, ip: s.ipAddress ?? null });
        },
      },
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== '/sign-out') return;
      const s = await getSessionFromCtx(ctx).catch(() => null);
      if (s) await audit(s.user.email, 'auth.sign-out', {});
    }),
    after: createAuthMiddleware(async (ctx) => {
      // Failed password sign-ins. The detail names the address tried and where from, never the password.
      if (ctx.path === '/sign-in/email' && ctx.context.returned instanceof APIError) {
        const email = typeof ctx.body?.email === 'string' ? ctx.body.email.trim().toLowerCase().slice(0, 200) : null;
        await audit(email ?? 'unknown', 'auth.sign-in-failed', {
          method: 'password',
          status: ctx.context.returned.status,
          ip: ctx.request ? clientIp(ctx.request.headers) : null,
        });
      }
      // A failed Authentik callback ends in a redirect to the login page with ?error=.
      if (ctx.path.startsWith('/callback/')) {
        const r = ctx.context.returned;
        // Someone in no Gust group (refused by the user hooks above): back to the login page, which says why.
        if (r instanceof APIError && r.status === 'FORBIDDEN') {
          await audit('unknown', 'auth.sign-in-failed', {
            method: 'authentik',
            error: 'not_in_gust_group',
            ip: ctx.request ? clientIp(ctx.request.headers) : null,
          });
          return new Response(null, { status: 302, headers: { location: '/login?error=not_in_gust_group' } });
        }
        const location = r instanceof APIError ? (r.headers as Headers | undefined)?.get?.('location') : null;
        const error = location ? new URL(location, 'http://x').searchParams.get('error') : null;
        if (error) {
          await audit('unknown', 'auth.sign-in-failed', {
            method: 'authentik',
            error: error.slice(0, 100),
            ip: ctx.request ? clientIp(ctx.request.headers) : null,
          });
        }
      }
    }),
  },
  advanced: { cookiePrefix: 'gust', ipAddress: { ipAddressHeaders: IP_HEADERS } },
  // Per client address, in memory (one web process). Password sign-in: 5 tries
  // a minute; the Authentik start and callback: 20 a minute.
  rateLimit: {
    enabled: true,
    window: 60,
    max: 60,
    customRules: {
      '/sign-in/email': { window: 60, max: 5 },
      '/sign-in/social': { window: 60, max: 20 },
      '/callback/*': { window: 60, max: 20 },
    },
  },
  plugins: [
    ...(authentik
      ? [
          genericOAuth({
            config: [
              {
                providerId: 'authentik',
                name: 'Authentik',
                discoveryUrl: `${process.env.AUTHENTIK_ISSUER?.replace(/\/$/, '')}/.well-known/openid-configuration`,
                clientId: process.env.AUTHENTIK_CLIENT_ID as string,
                clientSecret: process.env.AUTHENTIK_CLIENT_SECRET,
                // offline_access: Authentik issues a refresh token, used to re-read the groups (role-check.ts).
                scopes: ['openid', 'profile', 'email', 'offline_access'],
                pkce: true,
                overrideUserInfo: true,
                mapProfileToUser: (profile) => {
                  if (typeof profile.email === 'string') {
                    authentikRoles.set(profile.email.toLowerCase(), roleFromGroups(profile.groups));
                  }
                  // The avatar Authentik sends, only when it is an https address. Updated at each sign-in.
                  const picture =
                    typeof profile.picture === 'string' && profile.picture.startsWith('https://') ? profile.picture : undefined;
                  return picture ? { image: picture } : {};
                },
              },
            ],
          }),
        ]
      : []),
    nextCookies(),
  ],
});

export type { Role };
export type SessionUser = { id: string; name: string; email: string; role: Role };

function eqId(id: string) {
  return eq(user.id, id);
}

/** First address in the client IP headers, as Better Auth reads it. */
export function clientIp(headers: Headers): string | null {
  for (const h of IP_HEADERS) {
    const v = headers.get(h)?.split(',')[0]?.trim();
    if (v) return v.slice(0, 64);
  }
  return null;
}

/**
 * The signed-in user for a request, or null. The session and the user row are
 * read from the database on every call; for Authentik users the role is also
 * re-checked against Authentik every few minutes (role-check.ts), and a user
 * Authentik no longer lets in is signed out.
 */
export async function currentUser(headers: Headers): Promise<SessionUser | null> {
  const s = await auth.api.getSession({ headers, query: { disableCookieCache: true } });
  if (!s) return null;
  const u = s.user as typeof s.user & { role?: string };
  const role = await effectiveRole(u, u.role === 'admin' ? 'admin' : 'member');
  if (!role) return null;
  return { id: u.id, name: u.name, email: u.email, role };
}

/**
 * Guard for route handlers: returns the user, or a 401/403 response.
 * Usage: `const u = await requireUser(req, 'admin'); if (u instanceof Response) return u;`
 */
export async function requireUser(req: Request, role?: Role): Promise<SessionUser | Response> {
  const u = await currentUser(req.headers);
  if (!u) return Response.json({ error: 'Sign in first' }, { status: 401 });
  if (role === 'admin' && u.role !== 'admin') return Response.json({ error: 'Only admins can do this' }, { status: 403 });
  return u;
}
