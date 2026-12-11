import 'server-only';

import { readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import { auditEvents, db, projectDatabases, projects } from '@gust/db';
import { normalizeName, planFor, randomPassword } from '@gust/db/postgres-admin';
import { encryptSecret } from '@gust/db/secrets';
import { and, eq, inArray } from 'drizzle-orm';

export type DatabaseKind = 'postgres' | 'redis';

export type DatabaseRow = {
  id: string;
  name: string;
  database: string;
  kind: DatabaseKind;
  state: 'provisioning' | 'ready' | 'failed' | 'deleting';
  error: string | null;
  createdAt: Date;
};

export type BackupRow = { at: Date; name: string; database: string; file: string; bytes: number };

/**
 * The backups folder, as the worker writes it: BACKUP_DIR (`/backups` in the containers, the
 * host's /opt/gust/backups), or apps/worker/backups in development.
 */
export const backupDir = () => process.env.BACKUP_DIR ?? resolve(process.cwd(), '../worker/backups');

/** `<database>-<ISO stamp with - for : and .>.dump` or `.redis.ndjson`: the names the worker writes (backup-files.ts). */
const DUMP = /^([a-z][a-z0-9_]*)-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(\.dump|\.redis\.ndjson)$/;

/** Database and time of a dump from its file name; null for anything else in the folder. */
export function parseDumpName(file: string): { database: string; at: Date } | null {
  const m = file.match(DUMP);
  if (!m) return null;
  const [, database, date, h, min, s, ms] = m;
  const at = new Date(`${date}T${h}:${min}:${s}.${ms}Z`);
  return database && Number.isFinite(at.getTime()) ? { database, at } : null;
}

/**
 * Dumps on disk of the given databases, newest first. The files are the truth: a dump that
 * retention removed is gone from the list, one copied back by hand appears. A folder that
 * cannot be read gives an empty list.
 */
export async function backupFiles(databases: Map<string, string>): Promise<BackupRow[]> {
  const dir = backupDir();
  const names = await readdir(/*turbopackIgnore: true*/ dir).catch(() => [] as string[]);
  const rows: BackupRow[] = [];
  for (const file of names) {
    const parsed = parseDumpName(file);
    if (!parsed || !databases.has(parsed.database)) continue;
    const size = await stat(/*turbopackIgnore: true*/ `${dir}/${file}`).catch(() => null);
    if (!size?.isFile()) continue;
    rows.push({ at: parsed.at, database: parsed.database, name: databases.get(parsed.database) ?? '', file, bytes: size.size });
  }
  return rows.sort((a, b) => b.at.getTime() - a.at.getTime());
}

/**
 * Database names (`<slug>_<name>`) that belong to a project, with their short name: the ones it
 * has now and the ones its audit log names (deleted databases keep their backups). Names are
 * not unique across projects by themselves, so a dump is only offered to the project that made it.
 */
export async function projectDatabaseNames(slug: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const rows = await db
    .select({ detail: auditEvents.detail })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.target, `project:${slug}`),
        inArray(auditEvents.action, ['database.create', 'database.ready', 'database.restore', 'database.backup']),
      ),
    );
  for (const r of rows) {
    const d = (r.detail ?? {}) as { name?: string; database?: string };
    if (d.database) names.set(d.database, d.name ?? '');
  }
  const current = await db
    .select({ name: projectDatabases.name, database: projectDatabases.database })
    .from(projectDatabases)
    .innerJoin(projects, eq(projects.id, projectDatabases.projectId))
    .where(eq(projects.slug, slug));
  for (const r of current) names.set(r.database, r.name);
  return names;
}

/** A project's databases and its recent backups. Never includes a password. */
export async function listProjectDatabases(slug: string): Promise<{ databases: DatabaseRow[]; backups: BackupRow[] }> {
  const databases = await db
    .select({
      id: projectDatabases.id,
      name: projectDatabases.name,
      database: projectDatabases.database,
      kind: projectDatabases.kind,
      state: projectDatabases.state,
      error: projectDatabases.error,
      createdAt: projectDatabases.createdAt,
    })
    .from(projectDatabases)
    .innerJoin(projects, eq(projects.id, projectDatabases.projectId))
    .where(eq(projects.slug, slug))
    .orderBy(projectDatabases.createdAt);

  const backups = (await backupFiles(await projectDatabaseNames(slug))).slice(0, 50);
  return { databases, backups };
}

export class DuplicateDatabase extends Error {}

/**
 * Inserts a new database row and its audit row in one transaction. The worker
 * creates the database itself; the caller queues the job. Throws DuplicateDatabase
 * on a name clash and the planFor error for a bad name.
 */
export async function insertDatabaseRow(opts: {
  projectId: string;
  slug: string;
  name: string;
  kind?: DatabaseKind;
  actor: string;
  action: 'database.create' | 'database.restore';
  detail?: Record<string, unknown>;
}): Promise<{ id: string; name: string; database: string }> {
  const plan = planFor(opts.slug, opts.name);
  const name = normalizeName(opts.name);
  const id = `pdb_${plan.database}`;
  try {
    await db.transaction(async (tx) => {
      await tx.insert(projectDatabases).values({
        id,
        projectId: opts.projectId,
        name,
        database: plan.database,
        role: plan.role,
        kind: opts.kind ?? 'postgres',
        passwordEncrypted: encryptSecret(randomPassword()),
      });
      await tx.insert(auditEvents).values({
        actor: opts.actor,
        action: opts.action,
        target: `project:${opts.slug}`,
        detail: { name, database: plan.database, kind: opts.kind ?? 'postgres', ...opts.detail },
      });
    });
  } catch (e) {
    const code = (e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code;
    if (code === '23505') throw new DuplicateDatabase('A database with this name already exists');
    throw e;
  }
  return { id, name, database: plan.database };
}

export type StorageRow = {
  slug: string;
  name: string;
  database: string;
  state: DatabaseRow['state'];
  error: string | null;
  createdAt: Date;
  lastBackup: Date | null;
};

/** Every project's databases, grouped by project and oldest first, for the Storage page. Never includes a password. */
export async function listAllDatabases(): Promise<StorageRow[]> {
  const rows = await db
    .select({
      slug: projects.slug,
      name: projectDatabases.name,
      database: projectDatabases.database,
      state: projectDatabases.state,
      error: projectDatabases.error,
      createdAt: projectDatabases.createdAt,
    })
    .from(projectDatabases)
    .innerJoin(projects, eq(projects.id, projectDatabases.projectId))
    .orderBy(projects.slug, projectDatabases.createdAt);

  // Last backup per database, from the dumps on disk.
  const last = new Map<string, Date>();
  for (const b of await backupFiles(new Map(rows.map((r) => [r.database, r.name])))) {
    if (!last.has(b.database)) last.set(b.database, b.at);
  }
  return rows.map((r) => ({ ...r, lastBackup: last.get(r.database) ?? null }));
}

export type DatabaseTarget = {
  id: string;
  name: string;
  database: string;
  role: string;
  kind: DatabaseKind;
  state: DatabaseRow['state'];
  passwordEncrypted: string;
  error: string | null;
  createdAt: Date;
};

/**
 * One project database by project slug and name, with its encrypted password, for the Storage
 * pages that connect to it. Server only: the password never goes into a response.
 */
export async function lookupDatabase(slug: string, name: string): Promise<DatabaseTarget | null> {
  const [row] = await db
    .select({
      id: projectDatabases.id,
      name: projectDatabases.name,
      database: projectDatabases.database,
      role: projectDatabases.role,
      kind: projectDatabases.kind,
      state: projectDatabases.state,
      passwordEncrypted: projectDatabases.passwordEncrypted,
      error: projectDatabases.error,
      createdAt: projectDatabases.createdAt,
    })
    .from(projectDatabases)
    .innerJoin(projects, eq(projects.id, projectDatabases.projectId))
    .where(and(eq(projects.slug, slug), eq(projectDatabases.name, name)));
  return row ?? null;
}

/** The env variable an app gets for a database: `DATABASE_URL` (Redis: `REDIS_URL`) for `main`, else with `_<NAME>` added. Same rule as the worker. */
export const envKeyFor = (name: string, kind: DatabaseKind) => {
  const base = kind === 'redis' ? 'REDIS_URL' : 'DATABASE_URL';
  return name === 'main' ? base : `${base}_${name.toUpperCase()}`;
};
