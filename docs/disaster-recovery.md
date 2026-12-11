# Backups and disaster recovery

Status: implemented and rehearsed locally (see Rehearsal). The Mac Mini side and the tunnel
are one-time steps the user does by hand; they are not tested against the real Mac Mini yet.

## What is backed up, when, where

One run a night: `gust-backup.timer` on the server, 03:15 Europe/Prague, runs
`gust backup nightly` (`infra/prod/lib/backup.sh`). Nothing else schedules backups: the worker's
old pg-boss cron and the old `/etc/cron.d/gust-backup` line are gone.

| What                                                  | How                                                                                                                                               | Local copy (`/opt/gust/backups`)   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Every ready project database                          | the worker's dump (`src/backup-cli.ts`, same as the Back up button): Postgres custom format with owners and grants, Redis keys as `.redis.ndjson` | `<database>-<stamp>.dump`, 14 days |
| Gust's own database                                   | `pg_dump --format=custom`                                                                                                                         | `server/gust.dump`, last night     |
| Roles and their password hashes                       | `pg_dumpall --globals-only`                                                                                                                       | `server/globals.sql`, last night   |
| All of Redis                                          | `redis-cli --rdb`                                                                                                                                 | `server/redis.rdb`, last night     |
| `/opt/gust/.env` (holds `GUST_MASTER_KEY`)            | read in place                                                                                                                                     | only off-site                      |
| Traefik certificates (`acme.json`, `acme-wedos.json`) | `letsencrypt` volume                                                                                                                              | only off-site                      |
| Registry accounts (Zot config, htpasswd)              | `registry-auth` volume                                                                                                                            | only off-site                      |
| Registry images                                       | `zot` volume, whole                                                                                                                               | only off-site                      |

Then **restic** sends all of it to the Mac Mini as one snapshot (host `gust`, tag `nightly`) and
applies retention `--keep-daily 14 --keep-weekly 8 --keep-monthly 12 --prune`. restic runs in its
own container (`restic/restic:0.18.1`), so the server needs nothing installed. The snapshot is
encrypted with the restic password; the Mac Mini only ever sees ciphertext.

Registry: backed up whole. restic stores each layer once, so a night costs only the layers
pushed that day (the dev registry is 63 MB; a project image adds tens of MB). `BACKUP_REGISTRY=0`
in `.env` skips it; after a restore every project's workflow then has to push its image again
before it can be redeployed.

Result: `requests/backup.json` (`ok`, `offsite`, `snapshot`, `error`) for the Settings page. Any
failed step → Discord alert (`DISCORD_WEBHOOK_URL`) and **no** heartbeat. Everything ok → GET on
`HEARTBEAT_URL` (healthchecks.io: period 1 day, grace 2 h). A night that never runs is caught by
the heartbeat going late. An off-site copy that is not set up counts as a failure.

`gust backup` without arguments is still the quick dump of Gust's database before an update
(`gust-*.sql.gz`, 14 days, `gust restore <file>`).

## The route to the Mac Mini

The Mac Mini is in the office behind NAT; the VPN is for people, not for the server. Orbit
already solves this by letting the **Mac Mini dial out** to its VPS over SSH (it pulls with
rsync, the key on the VPS is limited by a forced `rrsync -ro`; Orbit's `docs/db-backup-restore.md`).
Gust uses the same direction, but turned into a tunnel so the server can push with restic:

```
Mac Mini ── ssh -N -R 127.0.0.1:2222:127.0.0.1:22 ──▶ VPS (user gust-tunnel, port forward only)
VPS restic ── sftp to 127.0.0.1:2222 ──▶ through the tunnel ──▶ Mac Mini sshd, user gust-backup (SFTP only)
```

No port opens at the office or on the VPS firewall; the tunnel listens on the VPS loopback only.
If the tunnel is down at 03:15 the off-site step fails and Discord says so; the local dumps are
still made.

## One-time setup

### On the server

```bash
sudo gust backup install-timer     # the nightly timer; removes the old cron line
sudo gust backup offsite-init      # SSH key, restic password, ssh_config, OFFSITE_REPOSITORY in .env
```

`offsite-init` prints the public key for the Mac Mini. **Copy the restic password into the
password manager now** (`sudo cat /opt/gust/offsite/restic-password`): without it no snapshot can
be read, and it is not inside the snapshots. Same for the SSH key if you want to restore without
setting up a new one (a new key on the Mac Mini works too).

Files in `/opt/gust/offsite` (root, 600): `id_ed25519`, `id_ed25519.pub`, `restic-password`,
`ssh_config` (Host `gust-offsite` = 127.0.0.1:2222, user `gust-backup`), `known_hosts`.
`.env`: `OFFSITE_REPOSITORY=sftp:gust-offsite:gust-restic` (a folder in gust-backup's home).

A user for the tunnel (only port forwarding to 127.0.0.1:2222, no shell):

```bash
sudo useradd --system --create-home --shell /usr/sbin/nologin gust-tunnel
sudo install -d -m 700 -o gust-tunnel -g gust-tunnel ~gust-tunnel/.ssh
# one line, the Mac Mini's tunnel key (below):
echo 'restrict,port-forwarding,permitlisten="127.0.0.1:2222" ssh-ed25519 AAAA… gust-tunnel@macmini' \
  | sudo tee ~gust-tunnel/.ssh/authorized_keys
sudo chown gust-tunnel: ~gust-tunnel/.ssh/authorized_keys && sudo chmod 600 ~gust-tunnel/.ssh/authorized_keys
```

If sshd is hardened with `AllowTcpForwarding no`, add
`Match User gust-tunnel` / `AllowTcpForwarding remote` / `PermitListen 127.0.0.1:2222`.

### On the Mac Mini (by hand; nothing here changes Orbit)

1. **User** `gust-backup`, standard, for the backups only:
   `sudo sysadminctl -addUser gust-backup -fullName "Gust backup" -password -` (asks for a password; store it, it is never used for SSH).
2. **Remote Login** on (System Settings → General → Sharing → Remote Login), access for
   `gust-backup` (and whoever already has it).
3. **SFTP only** for that user: `/etc/ssh/sshd_config.d/gust-backup.conf`

   ```
   Match User gust-backup
     ForceCommand internal-sftp
     AllowTcpForwarding no
     X11Forwarding no
     PermitTTY no
   ```

   then `sudo launchctl kickstart -k system/com.openssh.sshd`.
4. **Key** from `offsite-init` into `/Users/gust-backup/.ssh/authorized_keys` as
   `restrict ssh-ed25519 AAAA… gust-backup@<server>` (folder 700, file 600, owned by gust-backup).
5. **Space**: the repository lives in `/Users/gust-backup/gust-restic`. Keep 50 GB free to start;
   check growth with `sudo gust backup snapshots` and `restic stats` monthly. If the internal
   disk is tight, point the folder at an external disk (symlink owned by gust-backup).
6. **Tunnel key** for the user who runs the tunnel (an admin account, like Orbit's pull job):
   `ssh-keygen -t ed25519 -f ~/.ssh/gust_tunnel -C gust-tunnel@macmini`; its `.pub` goes into
   `gust-tunnel`'s authorized_keys on the server (above). Connect once by hand to accept the
   server's host key: `ssh -i ~/.ssh/gust_tunnel -N gust-tunnel@<server>` (Ctrl-C).
7. **Tunnel that stays up**: `~/Library/LaunchAgents/tech.zephyron.gust-tunnel.plist`

   ```xml
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0"><dict>
     <key>Label</key><string>tech.zephyron.gust-tunnel</string>
     <key>ProgramArguments</key><array>
       <string>/usr/bin/ssh</string><string>-N</string>
       <string>-i</string><string>/Users/ADMIN/.ssh/gust_tunnel</string>
       <string>-o</string><string>ExitOnForwardFailure=yes</string>
       <string>-o</string><string>ServerAliveInterval=30</string>
       <string>-o</string><string>ServerAliveCountMax=3</string>
       <string>-R</string><string>127.0.0.1:2222:127.0.0.1:22</string>
       <string>gust-tunnel@SERVER</string>
     </array>
     <key>KeepAlive</key><true/>
     <key>RunAtLoad</key><true/>
     <key>ThrottleInterval</key><integer>30</integer>
     <key>StandardErrorPath</key><string>/tmp/gust-tunnel.log</string>
   </dict></plist>
   ```

   `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/tech.zephyron.gust-tunnel.plist`.
   A LaunchAgent runs while that user is logged in; for a Mac Mini that reboots unattended put it
   in `/Library/LaunchDaemons` with `UserName` set instead.
8. **No sleep at night**: `sudo pmset -a sleep 0` (or the Energy settings), as Orbit's pull needs too.

Then on the server: `sudo gust backup offsite-init` (creates the repository) and
`sudo gust backup offsite-test` (must print OK). Run `sudo gust backup nightly` once and check
Discord stays quiet and healthchecks.io gets its ping.

## Restore

### One project database

Storage or the project's Databases tab, Backups list:

- **Restore** → into a new database next to the current one (nothing is touched).
- **Replace current** → in place: type the database's full name to confirm. The worker dumps
  the current data first (it appears in the list), then drops and recreates the database owned
  by the same role and loads the backup. The app keeps its `DATABASE_URL`; open connections are
  closed. Redis: the keys under the prefix are removed, then the backup's keys restored.

An older dump that is no longer on the server: `restic restore <snapshot> --include
/data/backups/<file>` into `/opt/gust/backups`, and it appears in the list.

### The whole server

New VPS (or the old one wiped), DNS not changed yet:

1. Run `install.sh` as for a new install (any answers; the `.env` it writes is replaced).
2. Put `/opt/gust/offsite` back: `restic-password` from the password manager, `ssh_config` and
   `known_hosts` (or run `sudo gust backup offsite-init`: it makes a new key, add it on the Mac
   Mini), and set `OFFSITE_REPOSITORY` in `.env`. Add the new server's tunnel user and the Mac
   Mini's key (above), and point the Mac Mini's tunnel at the new server.
3. `sudo gust backup offsite-test` → OK, lists the snapshots.
4. `sudo gust restore-server` (or `sudo gust restore-server <snapshot id>`), type `restore`.
   It reads the snapshot into `/opt/gust/restore/<stamp>`, stops Gust, removes its volumes,
   puts back `.env` (the fresh one stays as `.env.before-restore`), the certificates, the registry
   accounts and the registry, Redis (as the base of a new AOF), the roles, Gust's database, then
   every ready Postgres project database from its newest dump with `pg_restore --create`
   (owner and grants as dumped), and starts Gust. The worker sets the Redis ACL users again from
   the restored database within a minute.
5. Point DNS at the new server (`GUST_SERVER_IP` in `.env` too, if it changed), check the UI,
   redeploy each app once (`gust status`, Overview page).
6. `sudo gust backup install-timer` if install.sh did not, and remove `/opt/gust/restore/<stamp>`.

## Rehearsal (local, done 2026-12-11)

On a Mac with Docker Desktop. The `gust` command runs in a Linux container with the Docker
socket, and `GUST_DIR` lives on the Docker VM's own disk (a volume mounted at its real path):
restic gets I/O errors reading Docker Desktop bind mounts from macOS, which a Linux server does not
have. The prod `compose.yml` runs as project `w3r` with an override that removes host ports and
renames the networks, so it sits next to the dev stack. `atmoz/sftp` plays the Mac Mini on a
Docker network instead of the tunnel.

```bash
R=<scratch folder>; V=/var/lib/docker/volumes/w3r-gustdir/_data
docker build -t gust:w3 .
# GUST_DIR: compose.yml, compose.override.yml (ports: !reset [], networks renamed), traefik/dynamic.yml,
# gust, lib/backup.sh, a .env with random secrets and GUST_IMAGE=gust:w3 → copied into volume w3r-gustdir
gust() { docker run --rm -i -v /var/run/docker.sock:/var/run/docker.sock -v w3r-gustdir:$V -w $V \
  -e GUST_DIR=$V -e GUST_PROJECT=w3r -e RESTIC_NETWORK=w3r-offsite w3r-runner $V/gust "$@"; }
# w3r-runner = docker:28-cli + bash util-linux openssl curl coreutils findutils
gust up
gust project add demo --repo zephyron-tech/demo --service web --port 3000 --domain demo.rehearsal.test
# a Postgres (demo_main) and a Redis (demo_cache) database through the worker queue, then data:
#   demo_main.orders: rehearsal-apple, rehearsal-pear (as demo_main_app); demo_cache:greeting;
#   acme.json marker in letsencrypt; a file in zot
gust backup offsite-init            # key, password, ssh_config; HostName w3r-macmini, Port 22
docker network create w3r-offsite
docker run -d --name w3r-macmini --network w3r-offsite \
  -v $R/id_ed25519.pub:/home/gust-backup/.ssh/keys/id_ed25519.pub:ro atmoz/sftp:latest gust-backup::1001:100:gust-restic
# OFFSITE_REPOSITORY=sftp:gust-offsite:/gust-restic (atmoz chroots the user)
gust backup offsite-init            # → created restic repository … Repository created.
gust backup offsite-test            # → OK
gust backup nightly                 # → processed 21 files … nightly backup ok, snapshot 060f2929
# wipe: compose down, docker volume rm w3r_postgres w3r_redis w3r_zot w3r_letsencrypt w3r_registry-auth,
# empty backups/, a new .env with new secrets, gust up → 0 projects, no demo_main
echo restore | gust restore-server  # → 1 project database(s), Redis keys: 1
```

Seen after the restore:

- `projects`: demo; `project_databases`: demo_main ready, demo_cache ready.
- `demo_main.orders`: rehearsal-apple, rehearsal-pear; owner `demo_main_app`; database ACL
  `{demo_main_app=CTc/demo_main_app}` (PUBLIC still revoked).
- With the restored `GUST_MASTER_KEY`, the app's `DATABASE_URL` (scope production) logs in and
  counts 2 orders; `REDIS_URL_CACHE` logs in as the ACL user and reads "hello from before the wipe".
- `acme.json`, the zot file and `registry-auth/{config.json,htpasswd}` are back; `.env` is
  byte-identical to the original.
- Failure path: Mac Mini container stopped → `nightly backup FAILED: off-site copy`, Discord
  POST received, no heartbeat; with it running → heartbeat GET only. `backup.json` says which.
- In place: a row added, **Replace current** from the first dump → worker dumps the current data
  first, then the table has the two original rows again, owner kept, state ready.

Found and fixed during the rehearsal: `--one-file-system` skipped every mounted volume; the
restic container read the typed confirmation from stdin; Redis with `appendonly yes` ignores a
`dump.rdb`, so the snapshot is installed as the base of a new AOF.

Not covered: the real Mac Mini, the SSH tunnel itself, systemd (the timer was not run under
systemd), Traefik serving the restored certificates, and a real image in the registry (a file
stood in for it).
