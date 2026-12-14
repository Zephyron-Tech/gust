// Gust's database: what should run, and the history of what did. Docker
// labels mirror the ids here, so the engine can always rebuild its view.
import { sql } from 'drizzle-orm';
import { bigserial, boolean, index, integer, jsonb, pgEnum, pgTable, real, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

export const serviceType = pgEnum('service_type', ['app', 'stateful']);
export const deployState = pgEnum('deploy_state', [
  'queued',
  'pulling',
  'starting',
  'healthy',
  'live',
  'failed',
  'superseded',
  'cancelled',
]);
export const deployTrigger = pgEnum('deploy_trigger', ['push', 'rollback', 'manual', 'preview', 'reconcile']);
/** `all` is production and every preview; a production or preview row with the same key overrides it. */
export const envScope = pgEnum('env_scope', ['all', 'production', 'preview']);
/** A custom production domain on its way to serving: DNS first, then a deploy, then HTTPS. */
export const databaseState = pgEnum('database_state', ['provisioning', 'ready', 'failed', 'deleting']);
/** What a project database is: a Postgres database or a Redis keyspace with its own ACL user. */
export const databaseKind = pgEnum('database_kind', ['postgres', 'redis']);

export const domainState = pgEnum('domain_state', ['pending_dns', 'applying', 'live', 'error']);

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const projects = pgTable('projects', {
  id: text('id').primaryKey(), // prj_<slug>
  slug: text('slug').notNull().unique(),
  repo: text('repo').notNull(),
  domain: text('domain').notNull(),
  /** owner/name on GitHub. A GitHub Actions token from this repository may deploy the project. */
  githubRepo: text('github_repo'),
  /** Pushes to this branch deploy to production. */
  productionBranch: text('production_branch').notNull().default('main'),
  /** Pushes to these branches deploy as previews, on their own host, apart from production. */
  previewBranches: text('preview_branches').array().notNull().default(sql`'{}'::text[]`),
  /** Icon shown next to the name: a PNG, JPEG, GIF, WebP, ICO or SVG, base64 encoded. Null shows the letter. */
  iconType: text('icon_type'),
  iconData: text('icon_data'),
  /** `auto` came from the site's favicon, `manual` was uploaded, `removed` was cleared by hand and is not fetched again. */
  iconSource: text('icon_source'),
  iconUpdatedAt: timestamp('icon_updated_at', { withTimezone: true }),
  /** Last try to take the icon from the site, so a site without one is not asked on every page view. */
  iconCheckedAt: timestamp('icon_checked_at', { withTimezone: true }),
  createdAt: createdAt(),
});

/** GitHub OIDC tokens already used for a deploy, so a captured token cannot start a second one. */
export const githubTokenUses = pgTable('github_token_uses', {
  jti: text('jti').primaryKey(),
  repository: text('repository').notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A pull request of a project's repository, kept from the GitHub App webhook. A PR deploy is
 * accepted only while its row is open and its head comes from the same repository.
 */
export const pullRequests = pgTable(
  'pull_requests',
  {
    id: text('id').primaryKey(), // pr_<project>_<number>
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    state: text('state').notNull(), // open | closed
    headSha: text('head_sha').notNull(),
    headRepo: text('head_repo').notNull(), // owner/name the head branch lives in
    title: text('title').notNull(),
    author: text('author').notNull(),
    /** Last change of the PR (open, push, close), used to evict the oldest preview first. */
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('pull_requests_project_number').on(t.projectId, t.number)],
);

/** Delivery ids of GitHub webhooks already handled, so a redelivery does nothing twice. */
export const githubWebhookDeliveries = pgTable('github_webhook_deliveries', {
  deliveryId: text('delivery_id').primaryKey(),
  event: text('event').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

export const services = pgTable(
  'services',
  {
    id: text('id').primaryKey(), // svc_<project>_<name>
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    type: serviceType('type').notNull(),
    /** Repository in the registry, e.g. demo/hello; for stateful services the full image. */
    image: text('image').notNull(),
    port: integer('port'),
    healthPath: text('health_path'),
    domains: text('domains').array().notNull().default(sql`'{}'::text[]`),
    cpu: real('cpu').notNull().default(1),
    memoryMb: integer('memory_mb').notNull().default(512),
    keepImages: integer('keep_images').notNull().default(5),
    /** Production stopped by hand: its containers are off and the worker does not restore them. */
    stopped: boolean('stopped').notNull().default(false),
    /** Previews stopped by hand, separately from production: their containers are off and not restored. */
    previewsStopped: boolean('previews_stopped').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('services_project_name').on(t.projectId, t.name)],
);

/**
 * Custom production domains of a service and how far each one is. Only
 * verified hosts are copied into services.domains, which is what a deploy
 * routes, so an unverified name never makes Traefik ask for a certificate.
 */
export const serviceDomains = pgTable(
  'service_domains',
  {
    id: text('id').primaryKey(), // dom_<random>
    serviceId: text('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    host: text('host').notNull().unique(),
    state: domainState('state').notNull().default('pending_dns'),
    /** Why the last check did not pass, for the UI. */
    error: text('error'),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    /** When DNS passed and the host was added to services.domains; a production deploy after this serves it. */
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index('service_domains_service').on(t.serviceId)],
);

export const deployments = pgTable(
  'deployments',
  {
    id: text('id').primaryKey(), // dpl_<random>
    serviceId: text('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    state: deployState('state').notNull().default('queued'),
    trigger: deployTrigger('trigger').notNull(),
    tag: text('tag').notNull(),
    imageRef: text('image_ref').notNull(),
    message: text('message').notNull(),
    author: text('author').notNull(),
    commitSha: text('commit_sha'),
    /** Preview branch of this deploy; null for production. */
    branch: text('branch'),
    rollbackOf: text('rollback_of'),
    containerId: text('container_id'),
    error: text('error'),
    createdAt: createdAt(),
    liveAt: timestamp('live_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    index('deployments_service_created').on(t.serviceId, t.createdAt),
    // One running deploy per service and branch (production when null), enforced by the
    // database so two requests at the same moment cannot both start one.
    uniqueIndex('deployments_one_running')
      .on(t.serviceId, sql`coalesce(${t.branch}, '')`)
      .where(sql`${t.state} in ('queued', 'pulling', 'starting', 'healthy')`),
  ],
);

export const deploymentLogs = pgTable(
  'deployment_logs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    deploymentId: text('deployment_id')
      .notNull()
      .references(() => deployments.id, { onDelete: 'cascade' }),
    ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
    phase: text('phase').notNull(),
    line: text('line').notNull(),
  },
  (t) => [index('deployment_logs_deployment').on(t.deploymentId, t.id)],
);

export const envVars = pgTable(
  'env_vars',
  {
    id: text('id').primaryKey(),
    serviceId: text('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    scope: envScope('scope').notNull().default('production'),
    isSecret: boolean('is_secret').notNull().default(false),
    /** AES-256-GCM: iv.ciphertext.tag, base64. Plain text when not secret. */
    value: text('value').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('env_vars_service_key_scope').on(t.serviceId, t.key, t.scope)],
);

/** A database on the shared Postgres cluster, owned by one project. See docs/databases.md. */
export const projectDatabases = pgTable(
  'project_databases',
  {
    id: text('id').primaryKey(), // pdb_<database>
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** The name the project gives it, e.g. `main`. Unique per project. */
    name: text('name').notNull(),
    database: text('database').notNull().unique(),
    role: text('role').notNull().unique(),
    /** AES-256-GCM, same format as env secrets. The plain password is never stored. */
    passwordEncrypted: text('password_encrypted').notNull(),
    kind: databaseKind('kind').notNull().default('postgres'),
    state: databaseState('state').notNull().default('provisioning'),
    error: text('error'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('project_databases_project_name').on(t.projectId, t.name)],
);

/**
 * One Zot account per project, pushing under `<slug>/`. Only the bcrypt hash is stored; the
 * password itself exists in memory when it is made, and in the repository's GUST_REGISTRY_PASSWORD secret.
 */
export const registryAccounts = pgTable(
  'registry_accounts',
  {
    id: text('id').primaryKey(), // reg_<slug>
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    username: text('username').notNull(), // ci-<slug>
    passwordHash: text('password_hash').notNull(),
    createdAt: createdAt(),
    rotatedAt: timestamp('rotated_at', { withTimezone: true }),
    /** Set on revoke; the sync drops revoked accounts from htpasswd. */
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    /** When the repository's GUST_REGISTRY_* secrets were last written, and the error if that failed. */
    secretSetAt: timestamp('secret_set_at', { withTimezone: true }),
    secretError: text('secret_error'),
    /** Every time the worker finished writing the secrets, success or not; the UI waits for this to change. */
    secretCheckedAt: timestamp('secret_checked_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('registry_accounts_project').on(t.projectId), uniqueIndex('registry_accounts_username').on(t.username)],
);

export const auditEvents = pgTable(
  'audit_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    target: text('target').notNull(),
    detail: jsonb('detail'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('audit_events_at').on(t.at)],
);

/**
 * Alerts the worker has sent (apps/worker/src/health). One row per alert key: a
 * firing alert is sent once, and its recovery once, even across worker restarts.
 */
export const alertStates = pgTable('alert_states', {
  key: text('key').primaryKey(),
  firing: boolean('firing').notNull(),
  since: timestamp('since', { withTimezone: true }).notNull(),
  notifiedAt: timestamp('notified_at', { withTimezone: true }),
  message: text('message').notNull(),
  detail: jsonb('detail'),
});

/* ── Sign-in (Better Auth) ──────────────────────────────────────────────
   Table and column names follow Better Auth's model, so its Drizzle
   adapter can use them as they are. */

export const userRole = pgEnum('user_role', ['admin', 'member']);

export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  /** admin: everything; member: deploys and logs, no secrets or deletes. */
  role: userRole('role').notNull().default('member'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    token: text('token').notNull().unique(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('session_user').on(t.userId)],
);

export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text('scope'),
    /** Only for the break-glass account (provider "credential"). */
    password: text('password'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('account_user').on(t.userId)],
);

export const verification = pgTable('verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A Compose stack on the host that Gust did not deploy, as the engine last listed it (docs/adopt.md).
 * Docker is the source of truth; the worker refreshes these rows every minute so pages and alerts
 * read the database like everything else. Nothing here is deployed, redeployed or reconciled.
 */
export const adoptedStacks = pgTable('adopted_stacks', {
  /** The Compose project name. */
  name: text('name').primaryKey(),
  path: text('path').notNull(),
  domain: text('domain'),
  domains: text('domains').array().notNull().default(sql`'{}'::text[]`),
  /** The engine's last list of its containers (ObservedContainer[] from @gust/contracts). */
  containers: jsonb('containers').notNull().default(sql`'[]'::jsonb`),
  /** The engine no longer lists it: the stack was removed or moved. */
  gone: boolean('gone').notNull().default(false),
  firstSeenAt: createdAt(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
});
