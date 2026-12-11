// Housekeeping: old rows out of the database once a night, and a heartbeat file
// the container's health check reads (infra/prod/compose.yml).
//
// Retention (days, overridable in env):
//   deployment_logs            90  (RETAIN_DEPLOY_LOG_DAYS); a live deployment's log stays
//   audit_events              365  (RETAIN_AUDIT_DAYS)
//   github_token_uses           7  (RETAIN_TOKEN_USE_DAYS); tokens live minutes, replay checks need hours
//   github_webhook_deliveries  30  (RETAIN_WEBHOOK_DAYS)
//   pgboss.archive             30  only on databases from pg-boss < 10; newer pg-boss
//                                  deletes finished jobs itself (deleteAfterSeconds)
import { writeFile } from 'node:fs/promises';

import { db } from '@gust/db';
import { sql } from 'drizzle-orm';
import type { PgBoss } from 'pg-boss';

const QUEUE = 'gust-retention';
const HEARTBEAT = process.env.GUST_HEARTBEAT_FILE ?? '/tmp/gust-worker.alive';
const days = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export async function runRetention(log: (line: string) => void) {
  const count = (r: { rowCount?: number | null }) => r.rowCount ?? 0;
  const logs = await db.execute(sql`
    delete from deployment_logs l using deployments d
    where l.deployment_id = d.id and d.state <> 'live'
      and l.ts < now() - make_interval(days => ${days('RETAIN_DEPLOY_LOG_DAYS', 90)})`);
  const audit = await db.execute(sql`delete from audit_events where at < now() - make_interval(days => ${days('RETAIN_AUDIT_DAYS', 365)})`);
  const tokens = await db.execute(
    sql`delete from github_token_uses where used_at < now() - make_interval(days => ${days('RETAIN_TOKEN_USE_DAYS', 7)})`,
  );
  const hooks = await db.execute(
    sql`delete from github_webhook_deliveries where received_at < now() - make_interval(days => ${days('RETAIN_WEBHOOK_DAYS', 30)})`,
  );
  let archive = 0;
  const [reg] = (await db.execute(sql`select to_regclass('pgboss.archive') is not null as present`)).rows as { present: boolean }[];
  if (reg?.present) archive = count(await db.execute(sql`delete from pgboss.archive where archived_on < now() - interval '30 days'`));
  log(
    `retention: deleted ${count(logs)} deploy log lines, ${count(audit)} audit events, ${count(tokens)} token uses, ` +
      `${count(hooks)} webhook deliveries, ${archive} archived jobs`,
  );
}

/** Nightly retention (RETENTION_CRON, default 04:30) and the heartbeat every 30 s. */
export async function startHousekeeping(boss: PgBoss, log: (line: string) => void) {
  const beat = () => writeFile(HEARTBEAT, new Date().toISOString()).catch((e: Error) => log(`heartbeat failed: ${e.message}`));
  void beat();
  setInterval(beat, 30_000).unref();

  await boss.createQueue(QUEUE, { retryLimit: 1, retryDelay: 600, expireInSeconds: 30 * 60 });
  await boss.schedule(QUEUE, process.env.RETENTION_CRON ?? '30 4 * * *', null, { tz: process.env.BACKUP_TZ ?? 'Europe/Prague' });
  await boss.work(QUEUE, { batchSize: 1, pollingIntervalSeconds: 30 }, async () => {
    await runRetention(log);
  });
}
