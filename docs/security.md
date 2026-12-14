# Security

What protects Gust and the apps it runs, and how to check it. Values from
[goals.md](goals.md): admin-grade access only, secrets stay secret, traceable.

## Roles

Two roles, from Authentik groups (see [authentik.md](authentik.md)):

- **admin** (`gust-admin`): everything.
- **member** (`gust-member`): read-only. Sees projects, deployments, domains,
  env variable names, server metrics and containers. Cannot deploy, roll back,
  read app logs or app database rows, reveal secrets, or change anything.

Anyone in neither group is refused at sign-in, even if Authentik lets them through.

### Role freshness

- A session lasts **24 hours** from sign-in and is not extended by activity.
- There is no cookie cache: every request reads the session from Postgres, so a
  revoked session ends at its next request.
- For Authentik users, `apps/web/src/lib/role-check.ts` re-reads the groups from
  Authentik's userinfo endpoint every `GUST_ROLE_CHECK_SECONDS` (default 300),
  refreshing the access token with the refresh token when needed
  (`offline_access` scope). Result:
  - groups changed: the role in the `user` table changes (`auth.role-changed`);
  - in no Gust group, or Authentik refuses the refresh token: all sessions of the
    user are deleted (`auth.access-revoked`);
  - Authentik unreachable: the user keeps member access, not admin, until a check
    succeeds (retried every 30 s). Use the break-glass account while Authentik is down.
- The break-glass account has no Authentik account and keeps its role.
- **Settings → Sessions** (admins) lists every active session and signs any of them
  out (`auth.session-revoked`).

### API route matrix

Every handler under `apps/web/src/app/api`. `apps/web/src/app/api/roles.test.ts`
checks this table against the code and fails when a route is added without
an entry. Pages check the session in `(app)/layout.tsx`.

| Route                                                                                | Method                             | Needs                                 |
| ------------------------------------------------------------------------------------ | ---------------------------------- | ------------------------------------- |
| `/api/auth/*`                                                                        | GET, POST                          | public (Better Auth; rate limited)    |
| `/api/deploy`                                                                        | POST                               | GitHub OIDC token; 30/min per address |
| `/api/deploy/:id`                                                                    | GET                                | GitHub OIDC token; 240/min            |
| `/api/github/webhook`                                                                | POST                               | HMAC signature; 120/min               |
| `/api/deployments`                                                                   | GET                                | member                                |
| `/api/deployments`                                                                   | POST (deploy, rollback)            | admin                                 |
| `/api/deployments/:id`                                                               | GET                                | member                                |
| `/api/engine/containers`                                                             | GET                                | member                                |
| `/api/engine/logs/:id`                                                               | GET (log stream)                   | admin                                 |
| `/api/github/repos`, `/api/github/repos/:owner/:name`                                | GET                                | admin                                 |
| `/api/observed`                                                                      | GET                                | member                                |
| `/api/observed/:project/:action` (restart, stop, start)                              | POST                               | admin                                 |
| `/api/observed/containers/:id/logs`                                                  | GET                                | admin                                 |
| `/api/projects`                                                                      | GET / POST                         | member / admin                        |
| `/api/projects/:slug`                                                                | PATCH, DELETE                      | admin                                 |
| `/api/projects/:slug/:service/domains`                                               | GET / POST                         | member / admin                        |
| `/api/projects/:slug/:service/domains/:host`                                         | DELETE                             | admin                                 |
| `/api/projects/:slug/:service/domains/:host/primary`                                 | POST                               | admin                                 |
| `/api/projects/:slug/:service/env`                                                   | GET (names, secrets masked) / POST | member / admin                        |
| `/api/projects/:slug/:service/env/:id`                                               | PUT, DELETE                        | admin                                 |
| `/api/projects/:slug/:service/env/:id/reveal`                                        | POST                               | admin                                 |
| `/api/projects/:slug/:service/power`, `/api/projects/:slug/power`                    | POST                               | admin                                 |
| `/api/projects/:slug/databases`                                                      | GET / POST                         | member / admin                        |
| `/api/projects/:slug/databases/:id` (+ `backup`, `rotate`), `…/restore`, `…/replace` | DELETE, POST                       | admin                                 |
| `/api/projects/:slug/icon`                                                           | GET / PUT, POST, DELETE            | member / admin                        |
| `/api/projects/:slug/registry`                                                       | POST                               | admin                                 |
| `/api/projects/:slug/build`                                                          | POST, GET                          | admin                                 |
| `/api/registry/tags`                                                                 | GET / DELETE                       | member / admin                        |
| `/api/server/metrics`                                                                | GET                                | member                                |
| `/api/sessions`                                                                      | GET                                | admin                                 |
| `/api/sessions/:id`                                                                  | DELETE                             | admin                                 |
| `/api/storage/:slug/:name/tables`, `…/tables/:table`                                 | GET (rows)                         | admin                                 |
| `/api/storage/:slug/:name/query`                                                     | POST (read or write)               | admin                                 |
| `/api/system/cleanup`                                                                | GET / POST                         | member / admin                        |
| `/api/system/update`                                                                 | GET / POST                         | member / admin                        |
| `/api/system/update/check`                                                           | POST                               | admin                                 |

## Requests

- `apps/web/src/proxy.ts` runs for every request except static files. It refuses
  cross-site state-changing API requests (Origin / Sec-Fetch-Site), sends requests
  without a session cookie to `/login` (401 for the API), and sets the CSP.
- **CSP** (per page, fresh nonce): `default-src 'self'; script-src 'self'
  'nonce-…' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; img-src 'self'
  data: blob: https:; font-src 'self'; connect-src 'self'; frame-ancestors 'none';
  base-uri 'self'; form-action 'self'; object-src 'none'; upgrade-insecure-requests`
  (the last only when `BETTER_AUTH_URL` is https; dev adds `'unsafe-eval'` and
  `ws:`). Inline `style` attributes stay allowed because React renders them.
  The static 404 page (`_not-found`) is prerendered without a nonce, so its
  scripts do not run; the page still shows.
- Static headers (`next.config.ts`): `X-Frame-Options: DENY`, `nosniff`,
  `Referrer-Policy: same-origin`, `Permissions-Policy`, COOP `same-origin`, HSTS.
- **Rate limits**, per client address (`X-Real-Ip` / `X-Forwarded-For` as Traefik
  sets them), in memory: password sign-in 5/min, Authentik sign-in start and
  callback 20/min, other `/api/auth` 60/min, plus the GitHub routes above.

## Audit

Besides every change to state, sign-in events are in `audit_events`, never with a
password, token or secret:

| action                                               | when                                                                       |
| ---------------------------------------------------- | -------------------------------------------------------------------------- |
| `auth.sign-in`                                       | a session was created (role, address)                                      |
| `auth.sign-out`                                      | the user signed out                                                        |
| `auth.sign-in-failed`                                | wrong password (address tried, client address), refused Authentik callback |
| `auth.role-changed`                                  | the re-check found other groups                                            |
| `auth.access-revoked`                                | the re-check signed the user out                                           |
| `auth.session-revoked`                               | an admin signed a session out                                              |
| `auth.break-glass-created`, `auth.break-glass-reset` | `gust break-glass`                                                         |

## Break-glass account

Only the account-creation step needs the password (`gust break-glass`, the
`break-glass` role of the image). The web container gets `BREAK_GLASS_EMAIL` only
(to show it in Settings). Without `BREAK_GLASS_PASSWORD` the script reads the
password from stdin, so it need not be stored on the server at all.

## Containers

**App containers** (created by the engine, `apps/engine/src/deploy.ts`):

- `CapDrop: ALL`, `CapAdd: CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID,
  NET_BIND_SERVICE, KILL` (enough for nginx, node, and images that start as root
  and drop to their own user with su-exec or gosu);
- `SecurityOpt: no-new-privileges`;
- `PidsLimit` 512 (`GUST_APP_PIDS_LIMIT`);
- memory and CPU limits from the service, 512 MB and 1 CPU when it has none;
  swap capped at the memory limit.

Checked with the node demo app, `nginx:alpine`, `nginx:latest` and
`postgres:17-alpine` (gosu entrypoint).

**Gust's own image** runs every role as `node` (uid 1000). The code is owned by
root and read-only to it; only Next's cache, `/backups`, `/gust-requests` and
`/registry-auth` are writable. Bind mounts from the host (`/opt/gust/backups`,
`/opt/gust/requests`) must be owned by 1000:1000. `.dockerignore` keeps env
files, worker backups, dumps, keys and `.git` out of the build context.

## Checks

```bash
pnpm --filter @gust/web test           # role matrix, roles, rate limit, CSP
pnpm --filter @gust/engine test        # container hardening options
docker inspect <app container> --format '{{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}} {{.HostConfig.PidsLimit}}'
curl -sI https://gust.zephyron.tech/login | grep -i content-security-policy
```
