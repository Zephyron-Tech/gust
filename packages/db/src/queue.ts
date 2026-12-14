// The job queue between the web app and the worker, on pg-boss in the same
// Postgres. The web app only sends; the worker does the work.
import { PgBoss } from 'pg-boss';

export const QUEUES = {
  deploy: 'deploy',
  database: 'database',
  nightly: 'database-backup-nightly',
  registry: 'registry',
  previewRemove: 'preview-remove',
  build: 'github-build',
} as const;
export type DeployJob = { deploymentId: string };
export type DatabaseAction = 'provision' | 'drop' | 'backup' | 'rotate' | 'restore' | 'replace';
/** `file` is set for `restore` and `replace` only: the dump's absolute path in BACKUP_DIR, checked by the web route. */
/** `create` or `rotate` a project's registry account and write its GitHub secrets; `revoke` only syncs. The password never goes in the job. */
export type RegistryJob = { slug: string; action: 'create' | 'rotate' | 'revoke'; actor: string };
export type DatabaseJob = { databaseId: string; action: DatabaseAction; file?: string };
/** Removes a pull request's preview (its containers and route): the PR closed, or was evicted for the limit. */
export type PreviewRemoveJob = { slug: string; number: number; reason: 'closed' | 'evicted' };

/** Asks GitHub Actions to run the project's deploy workflow on its production branch (workflow_dispatch). */
export type BuildJob = { slug: string; actor: string };

const url = () => process.env.DATABASE_URL ?? 'postgres://gust:gust@127.0.0.1:5434/gust';

const g = globalThis as unknown as { gustBoss?: Promise<PgBoss> };

/** A pg-boss client for sending jobs only: no maintenance or schedules. */
/** Closes the connection a one-off command opened to send jobs, so the process can exit. */
export async function stopSender() {
  const pending = g.gustBoss;
  g.gustBoss = undefined;
  if (pending) await (await pending).stop({ graceful: false, close: true });
}

export function sender(): Promise<PgBoss> {
  g.gustBoss ??= (async () => {
    const boss = new PgBoss({ connectionString: url(), supervise: false, schedule: false });
    boss.on('error', (e) => console.error('pg-boss', e));
    await boss.start();
    await boss.createQueue(QUEUES.deploy, { retryLimit: 0, expireInSeconds: 15 * 60 });
    return boss;
  })();
  return g.gustBoss;
}

export async function enqueueDeploy(deploymentId: string) {
  const boss = await sender();
  return boss.send(QUEUES.deploy, { deploymentId } satisfies DeployJob);
}

export async function enqueueDatabase(databaseId: string, action: DatabaseAction = 'provision', file?: string) {
  const boss = await sender();
  await boss.createQueue(QUEUES.database, { retryLimit: 0, expireInSeconds: 5 * 60 });
  return boss.send(QUEUES.database, { databaseId, action, ...(file && { file }) } satisfies DatabaseJob);
}

export async function enqueueRegistry(job: RegistryJob) {
  const boss = await sender();
  await boss.createQueue(QUEUES.registry, { retryLimit: 0, expireInSeconds: 5 * 60 });
  return boss.send(QUEUES.registry, job satisfies RegistryJob);
}

export async function enqueuePreviewRemove(job: PreviewRemoveJob) {
  const boss = await sender();
  await boss.createQueue(QUEUES.previewRemove, { retryLimit: 2, retryDelay: 5, expireInSeconds: 10 * 60 });
  return boss.send(QUEUES.previewRemove, job satisfies PreviewRemoveJob);
}

export async function enqueueBuild(job: BuildJob) {
  const boss = await sender();
  await boss.createQueue(QUEUES.build, { retryLimit: 0, expireInSeconds: 5 * 60 });
  return boss.send(QUEUES.build, job satisfies BuildJob);
}
