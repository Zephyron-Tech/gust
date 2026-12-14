# Gust on a server that already runs projects

Status: coexist install, discovery, start/stop/restart, logs and alerts are
implemented. Not built yet: backups of adopted databases, taking an app over
into Gust deploys, migration to a second server (see the plan in
`docs/goals.md` when it is written up).

Gust does not need a clean server. On a host that already has a Traefik on
ports 80 and 443 and a number of Docker Compose stacks, `install.sh` goes into
**adopt mode** by itself and changes as little as possible.

## What adopt mode does

| Part               | Clean server (`compose.yml` alone)     | Adopt mode (`+ compose.adopt.yml`)                                                 |
| ------------------ | -------------------------------------- | ---------------------------------------------------------------------------------- |
| Traefik            | Gust runs its own                      | The existing one serves Gust                                                       |
| Gust web, registry | Routes in `traefik/dynamic/gust.yml`   | Docker labels on `web` and `zot`, on the existing Traefik's network                |
| Apps Gust deploys  | Join `gust_edge`                       | Join the existing Traefik's network (`GUST_EDGE_NETWORK`)                          |
| Their routes       | Engine HTTP provider in Gust's Traefik | Engine HTTP provider added to the existing Traefik (`gust adopt traefik`)          |
| Docker daemon      | `daemon.json` merged, daemon restarted | **Untouched.** A restart with `live-restore` off stops every container on the host |
| Firewall           | `DOCKER-USER` allows 80 and 443 only   | **Untouched.** It would close any other published port (a database, for instance)  |
| sysctl, SSH, swap  | Set                                    | Left alone (SSH hardening only with `--harden-ssh`)                                |
| Limits             | 12 GB profile                          | `GUST_PROFILE=small` under 6 GB RAM: Postgres 384 MB, web 384 MB, others smaller   |

`install.sh --dry-run` reads the host and prints this plan without changing
anything. It also lists the ports published today and the stacks it will
watch.

## The existing Traefik

`gust adopt traefik` writes a Compose override file next to the Traefik's own
compose file (`docker-compose.override.yml`, marked "Written by Gust"). Its
compose file is not edited. The override:

- keeps the Traefik's current command line and adds the engine's HTTP provider
  (polled every second, with the engine token), an unpublished API entrypoint on
  `:8080` and `--ping`;
- adds a router that serves `/api` on that entrypoint only to clients on
  `gust_control` (the engine), the same rule Gust's own Traefik uses;
- joins the Traefik to `gust_control`;
- when `GUST_WILDCARD_ZONES` and the WEDOS credentials are set, adds the
  `wedos` DNS-01 resolver (storage `acme-wedos.json` next to the compose file)
  and the WEDOS API user and password as environment variables of the Traefik.
  They sit in the override file, mode 600, root only.

It recreates the Traefik container: every site behind it is without routing for
a few seconds. The command asks first, checks that the engine reaches the API
afterwards, and undoes everything by itself if it does not.

```bash
gust adopt status
gust adopt traefik
gust adopt traefik-rollback   # deletes the override file and recreates the Traefik
```

Until the patch is made, Gust's web UI and registry already work (they use
labels); only apps deployed through Gust wait for it.

Needs: the Traefik was started by Compose with its settings as command-line
flags and the Docker provider. Anything else (a `traefik.yml` file, no Compose)
stops the installer with the reason, and the patch is done by hand.

## Observed stacks

Every Compose project whose folder is inside `OBSERVED_ROOTS` (comma-separated
in `.env`, set by the installer from the folders it finds) and that is neither
Gust's own project nor labelled `gust.managed` is listed under **Observed
stacks** and in a section of the Projects page. For each container Gust shows
image, state, health, restarts, memory, published ports, bind mounts and
volumes, and whether it is a database (Postgres, MySQL or Redis).

What Gust can do with them, for admins, each with an audit row:

- start, stop and restart a whole stack;
- stream a container's logs.

What it never does: create, change or remove them, run commands in them, or read
their environment. Every engine route checks the container's Compose labels
against `OBSERVED_ROOTS`, the same way the routes for Gust's own containers
check `gust.managed`.

The worker refreshes `adopted_stacks` every minute and alerts (Discord) when a
container keeps restarting, is dead, exited with an error, or fails its health
check, after `SERVICE_DOWN_ALERT_MIN` minutes. A container that exited with 0
(a migration job) or was stopped on purpose is not an alert.

## Memory on a small server

The `small` profile is chosen once, when `.env` has no `GUST_PROFILE`. The
limits are in `.env` (`GUST_*_MEMORY`, `PG_*`, `GUST_NODE_OPTIONS`); change them
there. On a 4 GB host that also runs other projects, watch the Server page and
the memory alert before deploying more through Gust.

## Accepted in adopt mode

- `web` shares the existing Traefik's network, so other containers there can
  reach `web:3100` without Traefik and could send their own `X-Forwarded-For`
  header, which the rate limits read. They are ours. A clean server keeps web
  behind Traefik only.
- The engine token sits in the Traefik's command line (Docker's HTTP provider
  has no other way to send a header), readable to anyone who may run
  `docker inspect`, which on this host already means root.
