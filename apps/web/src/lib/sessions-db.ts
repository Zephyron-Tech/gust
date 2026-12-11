import 'server-only';

import { auditEvents, db, session, user } from '@gust/db';
import { desc, eq, gt } from 'drizzle-orm';

export type SessionRow = {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  expiresAt: string;
};

/** Sessions that have not expired, newest first. Never the token. */
export async function listActiveSessions(): Promise<SessionRow[]> {
  const rows = await db
    .select({
      id: session.id,
      email: user.email,
      name: user.name,
      role: user.role,
      ip: session.ipAddress,
      userAgent: session.userAgent,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
    })
    .from(session)
    .innerJoin(user, eq(session.userId, user.id))
    .where(gt(session.expiresAt, new Date()))
    .orderBy(desc(session.createdAt));
  return rows.map((r) => ({
    ...r,
    role: r.role === 'admin' ? 'admin' : 'member',
    userAgent: r.userAgent?.slice(0, 300) ?? null,
    createdAt: r.createdAt.toISOString(),
    expiresAt: r.expiresAt.toISOString(),
  }));
}

/** Ends one session; the person is signed out at their next request. Returns false when it was not there. */
export async function revokeSession(id: string, actor: string): Promise<boolean> {
  const [gone] = await db.delete(session).where(eq(session.id, id)).returning({ userId: session.userId });
  if (!gone) return false;
  const [u] = await db.select({ email: user.email }).from(user).where(eq(user.id, gone.userId));
  await db
    .insert(auditEvents)
    .values({ actor, action: 'auth.session-revoked', target: `user:${u?.email ?? gone.userId}`, detail: { session: id } });
  return true;
}
