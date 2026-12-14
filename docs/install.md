# Installing Gust on a server

Gust runs as one Docker Compose stack in `/opt/gust` on a single VPS:
Traefik (HTTPS with Let's Encrypt), the socket proxy, Postgres, Redis, the
Zot registry, and the Gust image in four roles (migrate, engine, web, worker).
Authentik can run beside it in `/opt/authentik` (see below).
`infra/prod/install.sh` sets it all up; the `gust` command runs it afterwards.

## Before you start

- **Server:** Debian 12/13 or Ubuntu 24.04, **x86-64** (the image is built for
  `linux/amd64`), 8 GB RAM or more (sized for the 12 GB Contabo Cloud VPS 6:
  Postgres gets 2 GB of shared buffers; smaller machines set the `PG_*` and
  `GUST_*_MEMORY` overrides in `.env`), a fresh install with SSH access as
  root or a sudo user, logged in with an SSH key.
- **DNS:** A records for `gust.zephyron.tech` and `registry.gust.zephyron.tech`
  pointing at the server, set at the domain's DNS provider (WEDOS for
  zephyron.tech). Certificates use the HTTP-01 challenge, so no DNS API
  token is needed; the names only have to resolve to the server.
  Optional: a wildcard record `*.zephyron.tech` and `*.gust.zephyron.tech` to
  the server, plus a WEDOS API user and WAPI password (installer asks), gives
  one wildcard certificate per zone over DNS-01 instead of one per host.
- **Image access:** a GitHub personal access token (classic) with only
  `read:packages`, from someone in Zephyron-Tech. The image is
  `ghcr.io/zephyron-tech/gust:latest`, published with a fixed
  `ghcr.io/zephyron-tech/gust:<commit sha>` tag by the `image` job of
  `.github/workflows/ci.yml` on every push to `main`, after the checks pass.
- **Optional, can be added later by running the installer again:**
  the Authentik client ID and secret (`docs/authentik.md`) and the GitHub App
  ID and private key (`docs/github.md`).

## Install

Copy the installer to the server, look at the plan, then run it:

```bash
scp infra/prod/install.sh root@<server>:/root/
ssh root@<server> 'bash /root/install.sh --dry-run'
ssh -t root@<server> 'bash /root/install.sh --harden-ssh --authentik=auth.zephyron.tech'
```

`--dry-run` runs the checks and prints every change it would make, without
making any. It asks for the domains, an e-mail for Let's Encrypt, the GitHub
token, and the optional Authentik and GitHub App values (the App key as a
path to the `.pem` on the server). Then it:

1. installs the base packages, unattended security upgrades, time sync
   (systemd-timesyncd) and 4 GB of swap (when there is none);
2. installs Docker from Docker's apt repository and merges log rotation and
   `live-restore` into `/etc/docker/daemon.json` (keys already there win);
3. opens the firewall (ufw) for the SSH ports sshd really listens on, 80 and
   443, and installs `gust-firewall.service`: Docker's published ports skip
   ufw, so a `DOCKER-USER` rule lets only 80 and 443 in from outside;
4. with `--harden-ssh`: keys only, root only with a key, fail2ban on SSH.
   It does this only after it sees a key login to the server (this session's
   own, when it can tell), so it cannot lock you out;
5. writes `/opt/gust/.env`: new random secrets, your answers, every value
   quoted. On a rerun it changes only the keys whose answer changed; keys and
   comments added by hand stay;
6. takes `compose.yml`, the Traefik routes, the Authentik templates and the
   `gust` command out of the image;
7. starts the stack, waits until every service reports healthy, and creates
   the break-glass admin;
8. installs `/usr/local/bin/gust`, a nightly backup at 03:15 and the systemd
   units behind the Settings page (updates, version check, host metrics);
9. with `--authentik`: Authentik beside Gust (below).

Running it again is safe, and is how Authentik or the GitHub App are added
later.

## A server that already runs projects

If another Traefik holds ports 80 and 443, the installer goes into adopt mode
and does not touch Docker's daemon, the firewall or SSH. See `adopt.md`.

## After the install

```bash
gust project add smart-targets --repo Zephyron-Tech/smart-targets-core \
  --service api --port 3000 --domain api.smarttargets.cz --health /health
```

Then point the app's domain at the server, add the repository to the
**Zephyron Gust** GitHub App installation and add the deploy workflow from
`docs/github.md`. The next push to the production branch deploys it with
HTTPS.

The break-glass password is `BREAK_GLASS_PASSWORD` in `/opt/gust/.env`; keep
a copy in the password manager.

## The gust command

| Command                                                             | What it does                                                                                  |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `gust status`                                                       | Containers and their state.                                                                   |
| `gust logs [service]`                                               | Follows logs: `web`, `engine`, `worker`, `traefik`, `zot`, `postgres`.                        |
| `gust update [sha]`                                                 | Backup, pull, migrate, restart, wait for health; rolls back by itself on failure. See below.  |
| `gust rollback [sha]`                                               | Back to the image that ran before the last update, or to `ghcr.io/zephyron-tech/gust:<sha>`.  |
| `gust restart [service]`                                            | Restarts everything or one service.                                                           |
| `gust project list`                                                 | Projects and services.                                                                        |
| `gust project add <slug> --repo … --service … --port … --domain …`  | New project with its first service. `--branch`, `--health`, `--memory`, `--cpu` are optional. |
| `gust project service <slug> <service> --port … --domain a.cz,b.cz` | Adds a service or changes one.                                                                |
| `gust project set <slug> --repo … --branch … --domain …`            | Changes a project.                                                                            |
| `gust break-glass`                                                  | Creates or resets the break-glass admin from `.env`.                                          |
| `gust registry rotate <slug>`                                       | New password for a project's registry account; Gust updates the GitHub secret.                |
| `gust registry revoke <slug>`                                       | Turns off a project's registry account; Zot drops it within a minute.                         |
| `gust backup`                                                       | Dumps the database into `/opt/gust/backups` (kept 14 days).                                   |
| `gust restore <file>`                                               | Replaces the database with a dump, after asking.                                              |
| `gust authentik install\|status\|update\|logs\|backup\|restore`     | Authentik beside Gust, below.                                                                 |

## Updates and rollback

`GUST_IMAGE` in `.env` is what an update pulls (`:latest`, or a fixed
`:<sha>`). `GUST_INSTALLED` is what runs: a local tag
`gust/installed:<image id>` that `gust` sets, so a restart never starts a
`:latest` that was pulled but not installed. `gust update`:

1. pulls the image; stops if it is the one already installed;
2. takes a backup (`gust backup`) and records the running image in
   `state/previous`;
3. lets running deploys finish, then stops the worker: new deploys wait in
   the queue and the new worker takes them;
4. copies the new image's `compose.yml`, Traefik routes and `gust`, runs the
   migrations and starts everything;
5. waits until every service reports healthy (`GUST_HEALTH_TIMEOUT`, 240 s).

If step 4 or 5 fails, it rolls back to the recorded image (with that image's
own files), sends a Discord alert and exits non-zero. The database is not
restored: migrations are expand-only (CLAUDE.md), so the previous code runs
on the newer schema. `gust restore` is the last resort.

## Housekeeping

- **App images:** the engine deletes app images (from Gust's registry or
  labelled `gust.managed`) beyond the newest `GUST_KEEP_IMAGES` (5) per
  repository, every `GUST_IMAGE_CLEANUP_HOURS` (6); images a container uses
  stay.
- **Database:** the worker deletes, every night at 04:30, deploy log lines
  older than 90 days (not of live deployments), audit events older than 12
  months, GitHub token uses older than 7 days and webhook deliveries older
  than 30 days. pg-boss deletes finished jobs itself after 7 days.

## Authentik beside Gust

`gust authentik install [domain]` (or `install.sh --authentik=<domain>`)
puts Authentik in `/opt/authentik`: server, worker and its own Postgres,
version pinned in `compose.yml` (`AUTHENTIK_TAG` in `/opt/authentik/.env`
overrides it). Traefik routes the domain to it over `gust_auth`, a network
only Traefik and Authentik's server are on, through
`/opt/gust/traefik/dynamic/authentik.yml`. Its `.env` holds the database
password and `AUTHENTIK_SECRET_KEY`; keep a copy in the password manager.

| Command                                    | What it does                                                                                              |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `gust authentik status`                    | Containers and the running version.                                                                       |
| `gust authentik update [version]`          | Backup, then the new version; Authentik migrates itself. No auto rollback.                                |
| `gust authentik logs [server\|worker]`     | Follows logs.                                                                                             |
| `gust authentik backup`                    | `pg_dump` plus `data/`, `custom-templates/` and `.env` into `backups/authentik` (nightly 03:45, 14 days). |
| `gust authentik restore <dump> [data.tgz]` | Replaces the database (and files) after asking.                                                           |

### Moving the existing Authentik (auth.zephyron.tech)

The repository does not say which server runs Authentik today, only its
address (`AUTHENTIK_ISSUER=https://auth.zephyron.tech/application/o/gust/`).
Find it from DNS (`dig +short auth.zephyron.tech`) and the people who set it
up. On 2026-12-11 the name resolved to `77.42.45.121` (Gust's
current address, `gust.zephyron.tech`, was `85.9.209.58`). Then:

1. **Lower the TTL** of `auth.zephyron.tech` to 300 s a day ahead.
2. **Note the old version** (Admin → System → About, or the image tag on the
   old server). Install the new one at the same version, without starting it:
   `AUTHENTIK_TAG` is read from `/opt/authentik/.env`, so
   `gust authentik install auth.zephyron.tech --no-start`, then set
   `AUTHENTIK_TAG='<old version>'` there.
3. **Copy the secret key.** Put the old `AUTHENTIK_SECRET_KEY` into
   `/opt/authentik/.env`. Without it, Authentik cannot read its own
   encrypted data (signing keys, provider secrets); keep the new `PG_PASS`.
4. **Freeze the old one:** stop its `server` and `worker` (Postgres stays up),
   so nothing changes after the dump.
5. **Dump and copy:** on the old server
   `docker compose exec -T postgresql pg_dump -U authentik -d authentik -Fc > authentik.dump`
   and `tar czf authentik-data.tgz media custom-templates` (`data/` instead
   of `media/` on 2025.10 and later); `scp` both to the new server.
6. **Restore:** `gust authentik restore authentik.dump authentik-data.tgz`.
   Media in an old-style `media/` folder goes into `/opt/authentik/data/media`.
7. **Switch DNS:** point `auth.zephyron.tech` at the new server; Traefik gets
   the certificate on the first request (HTTP-01). Check sign-in to the admin
   and to one app.
8. **Upgrade** if wanted: remove `AUTHENTIK_TAG` from `.env` and run
   `gust authentik update` (pinned version), or `gust authentik update <version>`.
9. Keep the old server stopped, not deleted, for a week.

### Bootstrap order on the new server

1. `install.sh` without the Authentik answers: Gust starts with only the
   break-glass admin (password in `/opt/gust/.env`).
2. Sign in to Gust with break-glass; it does not depend on Authentik.
3. Bring Authentik up (migrate it as above, or install fresh and finish
   `https://auth.zephyron.tech/if/flow/initial-setup/`).
4. In Authentik, create the Gust provider, application and `gust-admin`
   group per `docs/authentik.md`.
5. Run `install.sh` again with `AUTHENTIK_ISSUER`, `AUTHENTIK_CLIENT_ID` and
   `AUTHENTIK_CLIENT_SECRET`; it keeps every other value and restarts web.
6. Sign in through Authentik; keep the break-glass account for when
   Authentik is down.

## What runs where

| Service      | Networks                  | Notes                                                                                                                                                                                                                                                                                                              |
| ------------ | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| traefik      | edge, control, auth       | Ports 80 and 443. HTTP redirects to HTTPS. Routes for apps come from the engine, for Gust and the registry from `traefik/dynamic/gust.yml`. Its API listens on the unpublished :8080 and answers only the gust_control subnet. Static config from the environment, so the engine token is not on its command line. |
| socket-proxy | docker                    | The only container with the Docker socket; only the engine reaches it.                                                                                                                                                                                                                                             |
| postgres     | internal, data            | Volume `gust_postgres`. Tuned for 12 GB: 2 GB shared buffers, 6 GB cache size, 200 connections.                                                                                                                                                                                                                    |
| redis        | internal, data            | Shared Redis for project databases.                                                                                                                                                                                                                                                                                |
| zot          | edge, internal            | `registry.gust.zephyron.tech` through Traefik; `127.0.0.1:5050` for pulls by the Docker daemon on the host. Keeps the 20 newest tags per repository.                                                                                                                                                               |
| migrate      | internal                  | Runs the migrations and exits; web and worker wait for it. Also runs `gust project` and `gust break-glass` (the only place with that password).                                                                                                                                                                    |
| engine       | internal, control, docker | Deploys through the socket proxy, gives Traefik its config.                                                                                                                                                                                                                                                        |
| web          | edge, internal            | The UI and API on `gust.zephyron.tech`.                                                                                                                                                                                                                                                                            |
| worker       | internal                  | Runs deploy jobs, restores lost containers, writes commit statuses, nightly retention.                                                                                                                                                                                                                             |

`gust_control`, `gust_docker` and `gust_auth` are internal networks (no
internet). Apps deployed through Gust join `gust_edge` (and `gust_data` when
they have a database). Every service has a health check and a memory limit;
a missing secret in `.env` stops `docker compose` with its name.

## Not covered yet

- Off-server copies of the backups and of the registry volume.

## Trying the installer locally

`install.sh --dry-run` shows the plan on any Debian or Ubuntu machine.

The production stack also runs on a Mac (Docker Desktop). Build the image
(`docker build -t gust:local .`), stop the dev stack (`pnpm infra:down`),
then run the installer with `GUST_SKIP_SYSTEM=1 GUST_IMAGE=gust:local
GUST_DIR=<folder>` and the answers as environment variables
(`GUST_DOMAIN=gust.localhost REGISTRY_DOMAIN=registry.localhost
ACME_EMAIL=… GUST_SERVER_IP=127.0.0.1`). Let's Encrypt fails for
`*.localhost`, so Traefik serves its own certificate:
`curl -k https://gust.localhost/login`. Add `PG_SHARED_BUFFERS='256MB'` and
`PG_EFFECTIVE_CACHE_SIZE='1GB'` to `<folder>/.env` on a small machine.
