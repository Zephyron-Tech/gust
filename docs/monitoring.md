# Monitoring and alerts

The worker watches Gust and its host and tells Discord when something breaks,
once when it starts and once when it is over. A healthchecks.io check is the
dead-man switch: it alerts when the worker, the server or its network goes
quiet. Uptime Kuma runs on the same server, so it cannot be that switch.

Code: `apps/worker/src/health/` (checks, alerts, heartbeat), crash loops and
down services in `apps/worker/src/reconcile.ts`, outbound requests through
`apps/worker/src/net/safe-fetch.ts`. The engine's `GET /v1/monitor` lists
managed containers with their restart counts and says whether Traefik answers.

## What alerts

| Alert         | When                                                                                                                                                           | Over when                                             |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Engine down   | `GET /v1/monitor` fails for 2 minutes                                                                                                                          | it answers                                            |
| Postgres down | `select 1` fails for 2 minutes                                                                                                                                 | it answers                                            |
| Traefik down  | Traefik's `/ping` (through the engine) fails for 2 minutes                                                                                                     | it answers                                            |
| Disk full     | over 85 % for 5 minutes                                                                                                                                        | under 80 %                                            |
| Disk filling  | full in under 48 h at the pace of the last 24 h, for 15 minutes                                                                                                | over 72 h                                             |
| Crash loop    | a live container restarted 5 times in 10 minutes, or 3 restores of a gone container failed                                                                     | a new deploy is live, or 10 minutes without a restart |
| Service down  | a live service has no running, healthy container for `SERVICE_DOWN_ALERT_MIN` minutes                                                                          | it serves again                                       |
| Certificate   | a routed host serves an untrusted certificate (Traefik's own, when Let's Encrypt did not issue one) or one that expires within 14 days, on two checks in a row | it is valid                                           |

Failed deploys are sent as before, from the deploy itself.

The state of every alert is kept in the `alert_states` table, so a restart of
the worker neither repeats a firing alert nor forgets its recovery. A message
Discord did not take is sent again on the next check.

The disk forecast is a least-squares line over the host's samples in
`metrics.jsonl` (written every minute by `gust sample`, read from
`GUST_REQUESTS_DIR`). It needs at least half a day of samples and 0.5 GB of
growth before it counts as filling.

## Crash loops

A container that Docker keeps restarting is not gone: a restore of the same
image would crash the same way. Once a service is crash-looping the worker
stops restoring it until a new deploy goes live, and says so once. Restarting,
dead or exited containers of deployments that ended more than 10 minutes ago are
removed (only containers labelled `gust.managed`; volumes stay).

## Heartbeat (healthchecks.io)

Every 5 minutes the worker sends a ping to `HEALTHCHECKS_URL`, but only when the
engine, Postgres and Traefik answer. When one of them does not, it pings
`<url>/fail` with the reasons in the body, which healthchecks.io shows and
alerts on at once.

Set up the check:

1. healthchecks.io → Add Check. Name: `gust <server>`. Schedule: Simple,
   **period 5 minutes, grace 10 minutes**.
2. Integrations → Add Integration → Discord, and enable it for the check (use a
   channel other people watch too, not only Gust's own webhook).
3. Copy the ping URL (`https://hc-ping.com/<uuid>`) into `/opt/gust/.env` as
   `HEALTHCHECKS_URL` and run `gust restart worker`.
4. The check turns green within 5 minutes. Stop the worker for 15 minutes to
   see the alert arrive.

`HEARTBEAT_URL` is a different check: one ping after each nightly `gust backup`
(period 1 day).

## Settings

| Variable (worker)        | Default          |                                                                                      |
| ------------------------ | ---------------- | ------------------------------------------------------------------------------------ |
| `DISCORD_WEBHOOK_URL`    | none             | Discord webhook for alerts; without it nothing is sent                               |
| `HEALTHCHECKS_URL`       | none             | healthchecks.io ping URL; without it no heartbeat                                    |
| `GUST_REQUESTS_DIR`      | `/gust-requests` | where the host writes `metrics.jsonl` (mounted read-only)                            |
| `GUST_SERVER_IP`         | DNS              | certificates are checked on this address                                             |
| `GUST_DOMAIN`            |                  | Gust's own host, also checked for its certificate                                    |
| `SERVICE_DOWN_ALERT_MIN` | 5                | minutes a live service may be down before it alerts                                  |
| `HEALTH_CHECK_EVERY_S`   | 60               | engine, Postgres, Traefik and disk checks                                            |
| `HEALTHCHECK_EVERY_S`    | 300              | heartbeat                                                                            |
| `CERT_CHECK_EVERY_S`     | 1800             | certificate checks                                                                   |
| `GUST_OUTBOUND_ALLOW`    | none             | hosts a webhook may reach on a private address or over plain http (local tests only) |

Webhook URLs (Discord, healthchecks.io) go out through `safeFetch`: https only,
the host resolved once and refused when any address is private, loopback or
link-local, no redirects followed, 10 s timeout, at most 64 KiB read. The URL
never appears in a log line.
