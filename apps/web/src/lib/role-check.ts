import 'server-only';

// Keeps a signed-in Authentik user's role in step with Authentik. At sign-in
// the role comes from the `groups` claim; after that, every few minutes, the
// user's groups are read again from Authentik's userinfo endpoint with the
// access token Gust holds (refreshed with the refresh token when it has
// expired). So someone taken out of gust-admin loses admin within
// GUST_ROLE_CHECK_SECONDS (default 300), and someone taken out of Gust
// altogether (no Gust group, or Authentik refuses the refresh token) is signed
// out everywhere.
//
// When Authentik cannot be reached the user keeps read access but not admin
// (fail closed) until a check succeeds; the break-glass account exists for
// that case. The break-glass account has no Authentik account and is not
// checked.
import { account, auditEvents, db, session, user } from '@gust/db';
import { and, eq } from 'drizzle-orm';

import { type Role, roleFromGroups } from './roles';

const CHECK_MS = Number(process.env.GUST_ROLE_CHECK_SECONDS ?? 300) * 1000;
/** After a failed check (Authentik unreachable), try again this soon. */
const RETRY_MS = 30_000;
const TIMEOUT_MS = 5_000;

export type RoleCheck =
  /** Not an Authentik user (break-glass), or Authentik is not configured. */
  | { kind: 'none' }
  | { kind: 'role'; role: Role }
  /** Authentik says no: refresh token refused, or the user is in no Gust group. */
  | { kind: 'denied'; reason: string }
  /** Authentik could not be asked. */
  | { kind: 'unreachable' };

type Endpoints = { token: string; userinfo: string };
let endpoints: Promise<Endpoints> | null = null;

function discover(): Promise<Endpoints> {
  const issuer = process.env.AUTHENTIK_ISSUER?.replace(/\/$/, '');
  if (!issuer) return Promise.reject(new Error('AUTHENTIK_ISSUER is not set'));
  endpoints ??= fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
    .then(async (r) => {
      if (!r.ok) throw new Error(`discovery ${r.status}`);
      const d = (await r.json()) as { token_endpoint?: string; userinfo_endpoint?: string };
      if (!d.token_endpoint || !d.userinfo_endpoint) throw new Error('discovery has no token or userinfo endpoint');
      return { token: d.token_endpoint, userinfo: d.userinfo_endpoint };
    })
    .catch((e) => {
      endpoints = null;
      throw e;
    });
  return endpoints;
}

class Unreachable extends Error {}
class Denied extends Error {}

async function userinfo(url: string, accessToken: string): Promise<Record<string, unknown> | 'expired'> {
  const r = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => {
    throw new Unreachable('userinfo');
  });
  if (r.status === 401 || r.status === 403) return 'expired';
  if (!r.ok) throw new Unreachable(`userinfo ${r.status}`);
  return (await r.json()) as Record<string, unknown>;
}

async function refresh(url: string, row: typeof account.$inferSelect) {
  if (!row.refreshToken) throw new Denied('no refresh token; sign in again');
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: row.refreshToken,
    client_id: process.env.AUTHENTIK_CLIENT_ID ?? '',
    client_secret: process.env.AUTHENTIK_CLIENT_SECRET ?? '',
  });
  const r = await fetch(url, { method: 'POST', body, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => {
    throw new Unreachable('token');
  });
  // 400/401 is the provider refusing the grant (revoked, expired, user deactivated).
  if (r.status === 400 || r.status === 401) throw new Denied('refresh token refused');
  if (!r.ok) throw new Unreachable(`token ${r.status}`);
  const t = (await r.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!t.access_token) throw new Unreachable('token response without access_token');
  await db
    .update(account)
    .set({
      accessToken: t.access_token,
      refreshToken: t.refresh_token ?? row.refreshToken,
      accessTokenExpiresAt: t.expires_in ? new Date(Date.now() + t.expires_in * 1000) : null,
      updatedAt: new Date(),
    })
    .where(eq(account.id, row.id));
  return t.access_token;
}

/** Asks Authentik for the user's groups now. */
export async function checkWithAuthentik(userId: string): Promise<RoleCheck> {
  if (!process.env.AUTHENTIK_ISSUER) return { kind: 'none' };
  const [row] = await db
    .select()
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, 'authentik')));
  if (!row) return { kind: 'none' };
  try {
    const ep = await discover().catch(() => {
      throw new Unreachable('discovery');
    });
    const fresh = row.accessToken && (!row.accessTokenExpiresAt || row.accessTokenExpiresAt.getTime() - Date.now() > 5_000);
    let info = fresh && row.accessToken ? await userinfo(ep.userinfo, row.accessToken) : ('expired' as const);
    if (info === 'expired') info = await userinfo(ep.userinfo, await refresh(ep.token, row));
    if (info === 'expired') throw new Denied('userinfo refused a fresh token');
    const role = roleFromGroups(info.groups);
    return role ? { kind: 'role', role } : { kind: 'denied', reason: 'in no Gust group' };
  } catch (e) {
    if (e instanceof Denied) return { kind: 'denied', reason: e.message };
    if (e instanceof Unreachable) return { kind: 'unreachable' };
    console.error(`role check for ${userId} failed: ${(e as Error).message}`);
    return { kind: 'unreachable' };
  }
}

type Cached = { at: number; next: number; result: RoleCheck };
const cache = new Map<string, Cached>();
const inFlight = new Map<string, Promise<RoleCheck>>();

/** Drops the remembered check, e.g. after a new sign-in already read the groups. */
export function forgetRoleCheck(userId: string) {
  cache.delete(userId);
}

/**
 * The role a signed-in user has right now, or null when they must be signed
 * out. `stored` is the role in the user table. Asks Authentik at most every
 * GUST_ROLE_CHECK_SECONDS per user; writes a changed role, and signs out a
 * denied user, with an audit row for each.
 */
export async function effectiveRole(u: { id: string; email: string }, stored: Role): Promise<Role | null> {
  const now = Date.now();
  let c = cache.get(u.id);
  if (!c || now >= c.next) {
    let p = inFlight.get(u.id);
    if (!p) {
      p = checkWithAuthentik(u.id).finally(() => inFlight.delete(u.id));
      inFlight.set(u.id, p);
    }
    const result = await p;
    c = { at: now, next: now + (result.kind === 'unreachable' ? RETRY_MS : CHECK_MS), result };
    cache.set(u.id, c);
    await apply(u, stored, result);
  }
  const r = c.result;
  if (r.kind === 'none') return stored;
  if (r.kind === 'role') return r.role;
  if (r.kind === 'unreachable') return 'member';
  return null;
}

async function apply(u: { id: string; email: string }, stored: Role, r: RoleCheck) {
  if (r.kind === 'role' && r.role !== stored) {
    const changed = await db
      .update(user)
      .set({ role: r.role, updatedAt: new Date() })
      .where(and(eq(user.id, u.id), eq(user.role, stored)))
      .returning({ id: user.id });
    if (changed.length) {
      await db.insert(auditEvents).values({
        actor: 'authentik',
        action: 'auth.role-changed',
        target: `user:${u.email}`,
        detail: { from: stored, to: r.role },
      });
    }
  }
  if (r.kind === 'denied') {
    const gone = await db.delete(session).where(eq(session.userId, u.id)).returning({ id: session.id });
    if (stored === 'admin') await db.update(user).set({ role: 'member', updatedAt: new Date() }).where(eq(user.id, u.id));
    await db.insert(auditEvents).values({
      actor: 'authentik',
      action: 'auth.access-revoked',
      target: `user:${u.email}`,
      detail: { reason: r.reason, sessions: gone.length },
    });
    cache.delete(u.id);
  }
}
