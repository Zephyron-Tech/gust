// Project databases on the shared Postgres cluster and Redis: create, delete, back up, and
// recover what a restart interrupted. Every SQL statement comes from
// @gust/db/postgres-admin and runs as the cluster admin, one at a time.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';

import { auditEvents, db, envVars, pool, projectDatabases, projects, services } from '@gust/db';
import { connectionUrl, createStatements, type DbPlan, dropStatements, randomPassword, rotateStatements } from '@gust/db/postgres-admin';
import { enqueueDatabase } from '@gust/db/queue';
import { redisConnectionUrl, redisDumpSuffix } from '@gust/db/redis-admin';
import { decryptSecret, encryptSecret } from '@gust/db/secrets';
import { and, eq, inArray } from 'drizzle-orm';

import { dumpName, expiredDumps, isInside, restoreArgs } from './backup-files';
import { deleteRedisKeys, deleteRedisUser, dumpRedisKeys, restoreRedisKeys, setRedisUser } from './redis';

type Log = (line: string) => void;

/** The env variable an app gets for a database: `DATABASE_URL` (Redis: `REDIS_URL`) for `main`, else with `_<NAME>` added. */
export const envKeyFor = (name: string, kind: 'postgres' | 'redis' = 'postgres') => {
  const base = kind === 'redis' ? 'REDIS_URL' : 'DATABASE_URL';
  return name === 'main' ? base : `${base}_${name.toUpperCase()}`;
};

const planOf = (row: { database: string; role: string }): DbPlan => ({ database: row.database, role: row.role });

/**
 * Sets (or removes, with null) the database URL on every app service of the project.
 * Scope `production` only: previews must never get production credentials (docs/github.md).
 * An older `all` value of the same key is removed, so it cannot leak into a preview either.
 */
async function setAppEnv(projectId: string, key: string, value: string | null) {
  const apps = await db
    .select({ id: services.id })
    .from(services)
    .where(and(eq(services.projectId, projectId), eq(services.type, 'app')));
  for (const s of apps) {
    if (value === null) {
      await db.delete(envVars).where(and(eq(envVars.serviceId, s.id), eq(envVars.key, key), inArray(envVars.scope, ['all', 'production'])));
    } else {
      await db.delete(envVars).where(and(eq(envVars.serviceId, s.id), eq(envVars.key, key), eq(envVars.scope, 'all')));
      await db
        .insert(envVars)
        .values({
          id: `env_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
          serviceId: s.id,
          key,
          scope: 'production',
          isSecret: true,
          value: encryptSecret(value),
        })
        .onConflictDoUpdate({
          target: [envVars.serviceId, envVars.key, envVars.scope],
          set: { value: encryptSecret(value), isSecret: true, createdAt: new Date() },
        });
    }
  }
}

async function audit(actor: string, action: string, target: string, detail: Record<string, unknown>) {
  await db.insert(auditEvents).values({ actor, action, target, detail });
}

async function projectSlugOf(projectId: string): Promise<string> {
  const [p] = await db.select({ slug: projects.slug }).from(projects).where(eq(projects.id, projectId));
  return p?.slug ?? projectId;
}

/** Creates the database and role, then gives the project's apps the connection URL. */
export async function provisionDatabase(id: string, log: Log) {
  const [row] = await db.select().from(projectDatabases).where(eq(projectDatabases.id, id));
  if (row?.state !== 'provisioning') return;
  const plan = planOf(row);
  const password = decryptSecret(row.passwordEncrypted);

  if (row.kind === 'redis') {
    try {
      await setRedisUser(plan, password);
    } catch (e) {
      const message = (e as Error).message;
      await db.update(projectDatabases).set({ state: 'failed', error: message }).where(eq(projectDatabases.id, id));
      log(`redis database ${plan.database} failed: ${message}`);
      return;
    }
    await setAppEnv(row.projectId, envKeyFor(row.name, row.kind), redisConnectionUrl(plan, password));
    await db.update(projectDatabases).set({ state: 'ready', error: null }).where(eq(projectDatabases.id, id));
    await audit('gust-worker', 'database.ready', `project:${await projectSlugOf(row.projectId)}`, {
      name: row.name,
      database: row.database,
      kind: 'redis',
      env: envKeyFor(row.name, row.kind),
    });
    log(
      `redis database ${plan.database} ready; ${envKeyFor(row.name, row.kind)} set on the app services (takes effect on the next deploy)`,
    );
    return;
  }

  const statements = createStatements(plan, password);

  // Count what succeeded: 1 means the role exists, 2 or more means the database does too.
  let made = 0;
  try {
    for (const sql of statements) {
      await pool.query(sql);
      made++;
    }
  } catch (e) {
    const message = (e as Error).message;
    const [dropDatabase, dropRole] = dropStatements(plan);
    if (made >= 2 && dropDatabase) await pool.query(dropDatabase).catch(() => {});
    if (made >= 1 && dropRole) await pool.query(dropRole).catch(() => {});
    await db.update(projectDatabases).set({ state: 'failed', error: message }).where(eq(projectDatabases.id, id));
    log(`database ${plan.database} failed: ${message}`);
    return;
  }

  // Apps reach Postgres by its service name on the data network.
  await setAppEnv(row.projectId, envKeyFor(row.name, row.kind), connectionUrl(plan, password));
  await db.update(projectDatabases).set({ state: 'ready', error: null }).where(eq(projectDatabases.id, id));
  await audit('gust-worker', 'database.ready', `project:${await projectSlugOf(row.projectId)}`, {
    name: row.name,
    database: row.database,
    env: envKeyFor(row.name, row.kind),
  });
  log(`database ${plan.database} ready; ${envKeyFor(row.name, row.kind)} set on the app services (takes effect on the next deploy)`);
}

/** Removes the database, its role, and the env variable that pointed at it. */
export async function dropDatabase(id: string, log: Log) {
  const [row] = await db.select().from(projectDatabases).where(eq(projectDatabases.id, id));
  if (row?.state !== 'deleting') return;
  try {
    if (row.kind === 'redis') {
      // The user goes first, so nothing can write while the keys are removed.
      await deleteRedisUser(planOf(row));
      await deleteRedisKeys(planOf(row));
    } else {
      for (const sql of dropStatements(planOf(row))) await pool.query(sql);
    }
    await setAppEnv(row.projectId, envKeyFor(row.name, row.kind), null);
    await db.delete(projectDatabases).where(eq(projectDatabases.id, id));
    await audit('gust-worker', 'database.dropped', `project:${await projectSlugOf(row.projectId)}`, {
      name: row.name,
      database: row.database,
    });
    log(`database ${row.database} dropped`);
  } catch (e) {
    const message = (e as Error).message;
    await db.update(projectDatabases).set({ state: 'failed', error: message }).where(eq(projectDatabases.id, id));
    log(`database ${row.database} could not be dropped: ${message}`);
  }
}

/** Where dumps go: BACKUP_DIR in the container, apps/worker/backups in development. */
export const backupDir = () => process.env.BACKUP_DIR ?? resolve(process.cwd(), 'backups');

/** Host, port, user and password of the cluster admin, from DATABASE_URL. */
function clusterTarget() {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://gust:gust@127.0.0.1:5434/gust');
  return {
    host: url.hostname,
    port: url.port || '5432',
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

/** Runs a Postgres client tool with the cluster's credentials and returns its exit code and last stderr lines. */
function runTool(bin: string, args: string[], password: string): Promise<{ code: number; err: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(bin, args, {
      env: { ...process.env, PGPASSWORD: password },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (c) => (err += c));
    child.on('error', reject);
    child.on('close', (code) => resolveRun({ code: code ?? 1, err: err.trim().split('\n').slice(-3).join(' ') }));
  });
}

/** A dump of one database in custom format, into BACKUP_DIR, and a record in the audit log. */
export async function backupDatabase(id: string, log: Log): Promise<string | undefined> {
  const [row] = await db.select().from(projectDatabases).where(eq(projectDatabases.id, id));
  if (row?.state !== 'ready') return;
  const dir = backupDir();
  await mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  if (row.kind === 'redis') {
    const file = `${dir}/${dumpName(row.database, stamp, 'redis')}`;
    const keys = await dumpRedisKeys(planOf(row), file);
    await audit('gust-worker', 'database.backup', `project:${await projectSlugOf(row.projectId)}`, {
      name: row.name,
      database: row.database,
      kind: 'redis',
      file,
    });
    log(`redis database ${row.database} backed up (${keys} keys) to ${file}`);
    return file;
  }
  const file = `${dir}/${dumpName(row.database, stamp, 'postgres')}`;
  const t = clusterTarget();

  const { code, err } = await runTool(
    process.env.PG_DUMP ?? 'pg_dump',
    // Owners and grants stay in the dump: a full-server restore recreates the database with
    // `pg_restore --create` (infra/prod/lib/backup.sh). Restores into a new database ignore them.
    ['--format=custom', '--host', t.host, '--port', t.port, '--username', t.username, '--dbname', row.database, '--file', file],
    t.password,
  );
  if (code !== 0) {
    log(`database ${row.database} backup failed: ${err}`);
    throw new Error(`pg_dump exited with ${code}`);
  }
  await audit('gust-worker', 'database.backup', `project:${await projectSlugOf(row.projectId)}`, {
    name: row.name,
    database: row.database,
    file,
  });
  log(`database ${row.database} backed up to ${file}`);
  return file;
}

/**
 * Every ready database gets a dump, then dumps past BACKUP_KEEP_DAYS (default 14) are removed.
 * Part of the nightly run (`gust backup nightly` calls src/backup-cli.ts). Returns the databases
 * whose dump failed; the others are still dumped.
 */
export async function backupAll(log: Log): Promise<string[]> {
  const ready = await db
    .select({ id: projectDatabases.id, database: projectDatabases.database })
    .from(projectDatabases)
    .where(eq(projectDatabases.state, 'ready'));
  const failed: string[] = [];
  for (const row of ready) {
    await backupDatabase(row.id, log).catch((e) => {
      failed.push(row.database);
      log(`nightly backup of ${row.database} failed: ${(e as Error).message}`);
    });
  }
  const dir = backupDir();
  const names = await readdir(dir).catch(() => [] as string[]);
  const keepDays = Number(process.env.BACKUP_KEEP_DAYS ?? 14);
  for (const name of expiredDumps(names, new Date(), keepDays)) {
    await unlink(`${dir}/${name}`);
    log(`removed dump ${name} (older than ${keepDays} days)`);
  }
  return failed;
}

/**
 * Restores a dump into a new database: creates it like provisionDatabase, then
 * pg_restore as the new role, so the objects belong to the app and not to the admin.
 * `file` must be a dump in BACKUP_DIR; the web app only passes files from the audit log.
 */
export async function restoreDatabase(id: string, file: string, log: Log) {
  const [row] = await db.select().from(projectDatabases).where(eq(projectDatabases.id, id));
  if (row?.state !== 'provisioning') return;
  if (!isInside(backupDir(), file)) {
    await db
      .update(projectDatabases)
      .set({ state: 'failed', error: 'The dump is not in the backup folder.' })
      .where(eq(projectDatabases.id, id));
    log(`restore of ${row.database} refused: ${file} is outside the backup folder`);
    return;
  }
  if (file.endsWith(redisDumpSuffix) !== (row.kind === 'redis')) {
    await db
      .update(projectDatabases)
      .set({ state: 'failed', error: 'The backup and the database are of different kinds.' })
      .where(eq(projectDatabases.id, id));
    log(`restore of ${row.database} refused: ${file} is not a ${row.kind} backup`);
    return;
  }
  await provisionDatabase(id, log);
  const [made] = await db.select().from(projectDatabases).where(eq(projectDatabases.id, id));
  if (made?.state !== 'ready') return;

  if (made.kind === 'redis') {
    try {
      const keys = await restoreRedisKeys(file, planOf(made));
      await audit('gust-worker', 'database.restore', `project:${await projectSlugOf(made.projectId)}`, {
        name: made.name,
        database: made.database,
        kind: 'redis',
        from: file,
      });
      log(`redis database ${made.database} restored from ${file} (${keys} keys)`);
    } catch (e) {
      const message = (e as Error).message;
      await db
        .update(projectDatabases)
        .set({ state: 'failed', error: `Restore failed: ${message}` })
        .where(eq(projectDatabases.id, id));
      log(`restore of ${made.database} failed: ${message}`);
    }
    return;
  }

  const t = clusterTarget();
  const { code, err } = await runTool(
    process.env.PG_RESTORE ?? 'pg_restore',
    restoreArgs({ ...t, database: made.database, role: made.role, file }),
    t.password,
  );
  if (code !== 0) {
    // Partial data may be in the database; the user sees the error and deletes it.
    await db
      .update(projectDatabases)
      .set({ state: 'failed', error: `Restore finished with errors: ${err}` })
      .where(eq(projectDatabases.id, id));
    log(`restore of ${made.database} finished with errors: ${err}`);
    return;
  }
  await audit('gust-worker', 'database.restore', `project:${await projectSlugOf(made.projectId)}`, {
    name: made.name,
    database: made.database,
    from: file,
  });
  log(`database ${made.database} restored from ${file}`);
}

/**
 * Replaces the data of an existing database with a dump, in place: the app keeps its
 * DATABASE_URL (REDIS_URL) and password. A dump of the current data is taken first, so
 * the replace itself can be undone from the list. The admin confirmed by typing the
 * database's name (checked by the web route). Postgres: the database is dropped and made
 * again owned by the same role, then pg_restore runs as that role. Redis: the keys under
 * the prefix are removed, then the dump's keys are restored.
 */
export async function replaceDatabase(id: string, file: string, log: Log) {
  const [row] = await db.select().from(projectDatabases).where(eq(projectDatabases.id, id));
  if (row?.state !== 'ready') return;
  const fail = async (message: string) => {
    await db.update(projectDatabases).set({ error: message }).where(eq(projectDatabases.id, id));
    log(`replace of ${row.database} failed: ${message}`);
  };
  if (!isInside(backupDir(), file)) return fail('The dump is not in the backup folder.');
  if (file.endsWith(redisDumpSuffix) !== (row.kind === 'redis')) return fail('The backup and the database are of different kinds.');

  // A safety copy first. Without it the replace does not start.
  let before: string | undefined;
  try {
    before = await backupDatabase(id, log);
  } catch (e) {
    return fail(`No copy of the current data could be taken, so nothing was replaced: ${(e as Error).message}`);
  }
  const plan = planOf(row);
  const slug = await projectSlugOf(row.projectId);

  if (row.kind === 'redis') {
    try {
      await deleteRedisKeys(plan);
      const keys = await restoreRedisKeys(file, plan);
      await db.update(projectDatabases).set({ error: null }).where(eq(projectDatabases.id, id));
      await audit('gust-worker', 'database.replace', `project:${slug}`, {
        name: row.name,
        database: row.database,
        kind: 'redis',
        from: file,
        before,
      });
      log(`redis database ${row.database} replaced from ${file} (${keys} keys); previous data in ${before}`);
    } catch (e) {
      await fail(`Restore failed: ${(e as Error).message}. The previous data is in ${before?.split('/').pop()}.`);
    }
    return;
  }

  try {
    // Same statements as a new database, without the role (it stays, with its password).
    const [, ...recreate] = createStatements(plan, '');
    await pool.query(dropStatements(plan)[0] as string);
    for (const sql of recreate) await pool.query(sql);
  } catch (e) {
    return fail(`Could not recreate the database: ${(e as Error).message}. The previous data is in ${before?.split('/').pop()}.`);
  }
  const t = clusterTarget();
  const { code, err } = await runTool(
    process.env.PG_RESTORE ?? 'pg_restore',
    restoreArgs({ ...t, database: row.database, role: row.role, file }),
    t.password,
  );
  if (code !== 0) {
    return fail(`Restore finished with errors: ${err}. The previous data is in ${before?.split('/').pop()}.`);
  }
  await db.update(projectDatabases).set({ error: null }).where(eq(projectDatabases.id, id));
  await audit('gust-worker', 'database.replace', `project:${slug}`, { name: row.name, database: row.database, from: file, before });
  log(`database ${row.database} replaced from ${file}; previous data in ${before}`);
}

/** New password for the database's role. The app gets the new URL on its next deploy; the old password stops working at once. */
export async function rotateDatabase(id: string, log: Log) {
  const [row] = await db.select().from(projectDatabases).where(eq(projectDatabases.id, id));
  if (row?.state !== 'ready') return;
  const plan = planOf(row);
  const password = randomPassword();
  if (row.kind === 'redis') {
    await setRedisUser(plan, password);
  } else {
    for (const sql of rotateStatements(plan, password)) await pool.query(sql);
  }
  await db
    .update(projectDatabases)
    .set({ passwordEncrypted: encryptSecret(password) })
    .where(eq(projectDatabases.id, id));
  const url = row.kind === 'redis' ? redisConnectionUrl(plan, password) : connectionUrl(plan, password);
  await setAppEnv(row.projectId, envKeyFor(row.name, row.kind), url);
  await audit('gust-worker', 'database.rotate', `project:${await projectSlugOf(row.projectId)}`, {
    name: row.name,
    database: row.database,
  });
  log(`database ${row.database} password rotated; redeploy the app to pick up the new ${envKeyFor(row.name, row.kind)}`);
}

let redisReconcileFailing = false;

/**
 * Sets every ready Redis database's ACL user again from its stored password. ACL users
 * live in Redis memory, so a Redis restart drops them; the database rows are the source
 * of truth. Logs when it starts or stops failing, not on every run.
 */
export async function reconcileRedisUsers(log: Log) {
  const rows = await db
    .select()
    .from(projectDatabases)
    .where(and(eq(projectDatabases.kind, 'redis'), eq(projectDatabases.state, 'ready')));
  let failing = false;
  for (const row of rows) {
    try {
      await setRedisUser(planOf(row), decryptSecret(row.passwordEncrypted));
    } catch (e) {
      failing = true;
      if (!redisReconcileFailing) log(`redis users not set again (${(e as Error).message}); will retry`);
    }
  }
  if (redisReconcileFailing && !failing && rows.length > 0) log('redis users set again');
  redisReconcileFailing = failing;
}

/**
 * A restart can leave a database half made, or a delete unfinished. Half-made
 * ones are dropped (names are ours, so IF EXISTS is safe) and marked failed; the
 * user creates them again. Unfinished deletes are queued again.
 */
export async function recoverDatabases(log: Log) {
  const rows = await db
    .select()
    .from(projectDatabases)
    .where(inArray(projectDatabases.state, ['provisioning', 'deleting']));
  for (const row of rows) {
    if (row.state === 'provisioning') {
      if (row.kind === 'redis') {
        await deleteRedisUser(planOf(row)).catch(() => {});
      } else {
        for (const sql of dropStatements(planOf(row))) await pool.query(sql).catch(() => {});
      }
      await db
        .update(projectDatabases)
        .set({ state: 'failed', error: 'Interrupted: the worker restarted before it finished. Delete it and create it again.' })
        .where(eq(projectDatabases.id, row.id));
      log(`database ${row.database} was interrupted; marked failed`);
    } else {
      await enqueueDatabase(row.id, 'drop');
      log(`database ${row.database} delete resumed`);
    }
  }
}
