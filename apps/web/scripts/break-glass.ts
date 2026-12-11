// Creates or resets the break-glass admin: the one account that signs in with
// email and password, for when Authentik is down.
//   BREAK_GLASS_EMAIL=… BREAK_GLASS_PASSWORD=… pnpm --filter @gust/web auth:break-glass
// Without BREAK_GLASS_PASSWORD the password is read from stdin, so it need not
// sit in any environment:  printf %s "$pw" | BREAK_GLASS_EMAIL=… gust break-glass
// The web container never needs the password: only this step does.
import { account, auditEvents, db, pool, user } from '@gust/db';
import { hashPassword } from 'better-auth/crypto';
import { and, eq } from 'drizzle-orm';

const email = process.env.BREAK_GLASS_EMAIL?.trim().toLowerCase();
async function fromStdin() {
  if (process.stdin.isTTY) return undefined;
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text.replace(/\r?\n$/, '') || undefined;
}

const password = process.env.BREAK_GLASS_PASSWORD || (await fromStdin());
if (!email || !password || password.length < 16) {
  console.error('Set BREAK_GLASS_EMAIL and a BREAK_GLASS_PASSWORD of at least 16 characters.');
  process.exit(1);
}

const hash = await hashPassword(password);
const [existing] = await db.select().from(user).where(eq(user.email, email));
const id = existing?.id ?? crypto.randomUUID();
if (!existing) {
  await db.insert(user).values({ id, name: 'Break-glass admin', email, emailVerified: true, role: 'admin' });
} else {
  await db.update(user).set({ role: 'admin', updatedAt: new Date() }).where(eq(user.id, id));
}
const [cred] = await db
  .select()
  .from(account)
  .where(and(eq(account.userId, id), eq(account.providerId, 'credential')));
if (cred) await db.update(account).set({ password: hash, updatedAt: new Date() }).where(eq(account.id, cred.id));
else await db.insert(account).values({ id: crypto.randomUUID(), accountId: id, providerId: 'credential', userId: id, password: hash });

await db.insert(auditEvents).values({
  actor: 'gust-cli',
  action: existing ? 'auth.break-glass-reset' : 'auth.break-glass-created',
  target: `user:${email}`,
  detail: {},
});
console.log(`break-glass admin ready: ${email}`);
await pool.end();
