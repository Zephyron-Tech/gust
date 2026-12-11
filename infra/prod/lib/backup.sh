# shellcheck shell=bash
# Backups, the off-site copy and the full-server restore. Sourced by the `gust` command,
# which defines GUST_DIR, REQ, envval, dc and notify. See docs/disaster-recovery.md.
#
#   gust backup                     dump the Gust database to backups/ (quick, before an update)
#   gust backup nightly             the nightly run (gust-backup.timer): everything, then off-site
#   gust backup offsite-init        make the SSH key and restic password, create the repository
#   gust backup offsite-test        check the Mac Mini can be reached and the repository opened
#   gust backup snapshots           list the off-site snapshots
#   gust backup install-timer       install gust-backup.timer (03:15 Europe/Prague)
#   gust restore <file.sql.gz>      replace the Gust database with a quick dump (asks first)
#   gust restore-server [snapshot]  fresh server: everything back from the off-site copy
#
# Off-site: restic over SFTP. The Mac Mini sits behind NAT, so it keeps an SSH reverse
# tunnel open to this server (the same direction Orbit's backup pull uses); restic reaches
# it at 127.0.0.1:2222. Settings: OFFSITE_REPOSITORY in .env; the SSH key, ssh_config,
# known_hosts and the restic password are files in $GUST_DIR/offsite (root only).

OFFSITE="$GUST_DIR/offsite"
BACKUPS="$GUST_DIR/backups"
SERVER_DUMPS="$BACKUPS/server"
RESTIC_IMAGE="${RESTIC_IMAGE:-restic/restic:0.18.1}"
# Volumes are named after the compose project (gust_postgres, …). Another name is only for rehearsals.
export COMPOSE_PROJECT_NAME="${GUST_PROJECT:-gust}"
VOL="$COMPOSE_PROJECT_NAME"
# restic reaches the tunnel on the host's loopback. A rehearsal passes a Docker network instead.
RESTIC_NETWORK="${RESTIC_NETWORK:-host}"
KEEP=(--keep-daily 14 --keep-weekly 8 --keep-monthly 12)

say() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# restic in a container, so the host needs nothing installed. $1: ro or rw for $OFFSITE
# (rw only while known_hosts may still learn the Mac Mini's key). The rest: extra docker
# arguments up to --, then restic's.
restic_run() {
  local mode="$1" repo strict=yes docker_args=()
  shift
  while [ $# -gt 0 ] && [ "$1" != -- ]; do docker_args+=("$1"); shift; done
  [ "${1:-}" = -- ] && shift
  repo="${OFFSITE_REPOSITORY:-$(envval OFFSITE_REPOSITORY)}"
  [ -n "$repo" ] || { echo "OFFSITE_REPOSITORY is not set in $GUST_DIR/.env (docs/disaster-recovery.md)" >&2; return 2; }
  [ "$mode" = rw ] && strict=accept-new
  docker run --rm --network "$RESTIC_NETWORK" --hostname gust \
    -e RESTIC_REPOSITORY="$repo" -e RESTIC_PASSWORD_FILE=/offsite/restic-password \
    -v "$OFFSITE:/offsite:$mode" -v "${VOL}_restic-cache:/root/.cache/restic" \
    "${docker_args[@]}" "$RESTIC_IMAGE" \
    -o sftp.command="ssh -F /offsite/ssh_config -o StrictHostKeyChecking=$strict gust-offsite -s sftp" "$@"
}

offsite_ready() {
  [ -s "$OFFSITE/id_ed25519" ] && [ -s "$OFFSITE/restic-password" ] && [ -s "$OFFSITE/ssh_config" ] \
    && [ -n "${OFFSITE_REPOSITORY:-$(envval OFFSITE_REPOSITORY)}" ]
}

# The quick dump of the Gust database (plain SQL, gzip), kept 14 days. Taken before every update.
backup_quick() {
  local file
  mkdir -p "$BACKUPS"
  file="$BACKUPS/gust-$(date +%Y-%m-%d-%H%M).sql.gz"
  if ! dc exec -T postgres pg_dump -U gust --no-owner gust | gzip > "$file.tmp"; then
    rm -f "$file.tmp"
    notify "Gust backup failed on $(hostname). Run: sudo gust backup"
    return 1
  fi
  mv "$file.tmp" "$file"
  find "$BACKUPS" -maxdepth 1 -name 'gust-*.sql.gz' -mtime +14 -delete
  echo "$file"
}

# Writes requests/backup.json for the Settings page. Fields at, file, bytes as before; ok,
# offsite, snapshot and error describe the last nightly run.
write_backup_status() { # <ok> <file> <offsite: ok|failed|off> <snapshot> <error>
  local bytes=0
  mkdir -p "$REQ"
  [ -f "$2" ] && bytes="$(wc -c < "$2" | tr -d ' ')"
  printf '{"at":"%s","file":"%s","bytes":%s,"ok":%s,"offsite":"%s","snapshot":"%s","error":"%s"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(basename "$2")" "$bytes" "$1" "$3" "$4" "$(printf '%s' "$5" | tr -d '"\\')" \
    > "$REQ/backup.json.tmp"
  mv "$REQ/backup.json.tmp" "$REQ/backup.json"
}

# The one nightly run. Everything goes to $BACKUPS first, then the off-site snapshot takes
# that folder, .env and the volumes. A failed step does not stop the others; any failure
# sends a Discord alert and skips the heartbeat, so healthchecks.io alerts too.
backup_nightly() {
  local failed=() snap="" offsite=off hb
  mkdir -p "$SERVER_DUMPS"
  chmod 700 "$SERVER_DUMPS"
  exec 9> "$BACKUPS/.nightly.lock"
  flock -n 9 || { echo "Another backup is running." >&2; return 1; }
  say "nightly backup started"

  # 1. Every ready project database, as the Back up button does (the worker writes these and
  #    applies the 14-day retention). They are what the Databases page lists and restores.
  dc exec -T -w /gust/apps/worker worker node_modules/.bin/tsx src/backup-cli.ts || failed+=("project databases")

  # 2. The Gust database, the roles (with their password hashes) and all of Redis.
  if dc exec -T postgres pg_dump -U gust --format=custom gust > "$SERVER_DUMPS/gust.dump.tmp"; then
    mv "$SERVER_DUMPS/gust.dump.tmp" "$SERVER_DUMPS/gust.dump"
  else
    rm -f "$SERVER_DUMPS/gust.dump.tmp"; failed+=("gust database")
  fi
  if dc exec -T postgres pg_dumpall -U gust --globals-only > "$SERVER_DUMPS/globals.sql.tmp"; then
    mv "$SERVER_DUMPS/globals.sql.tmp" "$SERVER_DUMPS/globals.sql"
  else
    rm -f "$SERVER_DUMPS/globals.sql.tmp"; failed+=("roles")
  fi
  if dc exec -T redis sh -c 'redis-cli --no-auth-warning --rdb /tmp/gust-backup.rdb >/dev/null 2>&1 && cat /tmp/gust-backup.rdb; s=$?; rm -f /tmp/gust-backup.rdb; exit $s' \
    > "$SERVER_DUMPS/redis.rdb.tmp" && [ -s "$SERVER_DUMPS/redis.rdb.tmp" ]; then
    mv "$SERVER_DUMPS/redis.rdb.tmp" "$SERVER_DUMPS/redis.rdb"
  else
    rm -f "$SERVER_DUMPS/redis.rdb.tmp"; failed+=("redis")
  fi
  chmod 600 "$SERVER_DUMPS"/* 2>/dev/null || true

  # 3. Off-site: this folder, .env, the certificates, the registry accounts and the registry.
  if offsite_ready; then
    local mounts=(-v "$BACKUPS:/data/backups:ro" -v "$GUST_DIR/.env:/data/env/.env:ro"
      -v "${VOL}_letsencrypt:/data/letsencrypt:ro" -v "${VOL}_registry-auth:/data/registry-auth:ro")
    [ "$(envval BACKUP_REGISTRY)" = 0 ] || mounts+=(-v "${VOL}_zot:/data/zot:ro")
    local out
    if out="$(restic_run ro "${mounts[@]}" -- backup --tag nightly --exclude /data/backups/.nightly.lock /data 2>&1)"; then
      printf '%s\n' "$out" | tail -n 4
      snap="$(printf '%s\n' "$out" | sed -n 's/^snapshot \([0-9a-f]*\) saved.*/\1/p' | tail -n1)"
      if restic_run ro -- forget --host gust "${KEEP[@]}" --prune >/dev/null 2>&1; then offsite=ok; else
        offsite=failed; failed+=("off-site retention")
      fi
    else
      printf '%s\n' "$out" | tail -n 5 >&2
      offsite=failed; failed+=("off-site copy")
    fi
  else
    failed+=("off-site copy (not set up: gust backup offsite-init)")
  fi

  if [ ${#failed[@]} -eq 0 ]; then
    write_backup_status true "$SERVER_DUMPS/gust.dump" "$offsite" "$snap" ""
    hb="$(envval HEARTBEAT_URL)"
    if [ -n "$hb" ]; then curl -fsS -m 10 --retry 2 "$hb" >/dev/null || echo "Heartbeat ping failed" >&2; fi
    say "nightly backup ok, snapshot $snap"
    return 0
  fi
  local what
  what="$(IFS=,; echo "${failed[*]}" | sed 's/,/, /g')"
  write_backup_status false "$SERVER_DUMPS/gust.dump" "$offsite" "$snap" "Failed: $what"
  notify "Gust nightly backup failed on $(hostname): $what. Run: journalctl -u gust-backup -n 100"
  say "nightly backup FAILED: $what"
  return 1
}

# Key, password and ssh_config for the off-site copy, then the repository itself once the
# Mac Mini answers. Safe to run again: nothing that exists is replaced.
offsite_init() {
  mkdir -p "$OFFSITE"
  chmod 700 "$OFFSITE"
  if [ ! -s "$OFFSITE/id_ed25519" ]; then
    docker run --rm -v "$OFFSITE:/offsite" --entrypoint ssh-keygen "$RESTIC_IMAGE" \
      -q -t ed25519 -N '' -C "gust-backup@$(hostname)" -f /offsite/id_ed25519
    echo "Made the SSH key $OFFSITE/id_ed25519."
  fi
  if [ ! -s "$OFFSITE/restic-password" ]; then
    (umask 077; openssl rand -base64 48 | tr -d '\n' > "$OFFSITE/restic-password")
    echo "Made the restic password in $OFFSITE/restic-password."
    echo "Copy it into the password manager now (sudo cat $OFFSITE/restic-password): without it the off-site copy cannot be read."
  fi
  if [ ! -s "$OFFSITE/ssh_config" ]; then
    cat > "$OFFSITE/ssh_config" <<'EOF'
# The Mac Mini, through the reverse tunnel it keeps open to this server (docs/disaster-recovery.md).
Host gust-offsite
  HostName 127.0.0.1
  Port 2222
  User gust-backup
  IdentityFile /offsite/id_ed25519
  IdentitiesOnly yes
  UserKnownHostsFile /offsite/known_hosts
  ServerAliveInterval 30
  ServerAliveCountMax 4
EOF
    echo "Wrote $OFFSITE/ssh_config (Mac Mini at 127.0.0.1:2222, user gust-backup)."
  fi
  touch "$OFFSITE/known_hosts"
  chmod 600 "$OFFSITE"/*
  if ! grep -q '^OFFSITE_REPOSITORY=' "$GUST_DIR/.env"; then
    printf '\n# Off-site backup (restic over SFTP to the Mac Mini, docs/disaster-recovery.md).\nOFFSITE_REPOSITORY=sftp:gust-offsite:gust-restic\n' >> "$GUST_DIR/.env"
    echo "Added OFFSITE_REPOSITORY to .env."
  fi
  echo
  echo "Public key for the Mac Mini (~gust-backup/.ssh/authorized_keys):"
  echo "restrict $(cat "$OFFSITE/id_ed25519.pub")"
  echo
  if restic_run rw -- cat config >/dev/null 2>&1; then
    echo "The repository exists and opens."
  elif restic_run rw -- init; then
    echo "Repository created."
  else
    echo "The Mac Mini did not answer yet. Finish its setup, then run: gust backup offsite-init" >&2
    return 1
  fi
}

offsite_test() {
  offsite_ready || { echo "Off-site copy is not set up. Run: gust backup offsite-init" >&2; return 1; }
  echo "Repository: ${OFFSITE_REPOSITORY:-$(envval OFFSITE_REPOSITORY)}"
  if ! restic_run rw -- cat config >/dev/null; then
    echo "FAILED: the repository cannot be opened. Is the tunnel from the Mac Mini up? (docs/disaster-recovery.md)" >&2
    return 1
  fi
  restic_run rw -- snapshots --latest 3 --compact
  echo "OK: the Mac Mini answers and the password opens the repository."
}

install_timer() {
  cat > /etc/systemd/system/gust-backup.service <<UNIT
[Unit]
Description=Gust: nightly backup and off-site copy
After=docker.service

[Service]
Type=oneshot
Environment=GUST_DIR=$GUST_DIR
ExecStart=$GUST_DIR/gust backup nightly
UNIT
  cat > /etc/systemd/system/gust-backup.timer <<UNIT
[Unit]
Description=Gust: nightly backup at 03:15 Prague time

[Timer]
OnCalendar=*-*-* 03:15:00 Europe/Prague
Persistent=true
RandomizedDelaySec=120

[Install]
WantedBy=timers.target
UNIT
  # The older cron line ran only the Gust database dump; the timer is now the one schedule.
  rm -f /etc/cron.d/gust-backup
  systemctl daemon-reload
  systemctl enable --now gust-backup.timer
  systemctl list-timers gust-backup.timer --no-pager
}

backup_main() {
  case "${1:-}" in
    "") backup_quick ;;
    nightly) backup_nightly ;;
    offsite-init) offsite_init ;;
    offsite-test) offsite_test ;;
    snapshots) restic_run rw -- snapshots ;;
    install-timer) install_timer ;;
    *) echo "Unknown: gust backup $1 (nightly | offsite-init | offsite-test | snapshots | install-timer)" >&2; return 64 ;;
  esac
}

# Quick restore of the Gust database from a `gust backup` dump. Asks first.
restore_quick() {
  local file="${1:?usage: gust restore <file.sql.gz>}" answer
  [ -f "$file" ] || { echo "No such file: $file" >&2; return 1; }
  read -r -p "Replace the Gust database with $file? Type yes: " answer
  [ "$answer" = yes ] || { echo "Cancelled."; return 1; }
  gunzip -t "$file" || { echo "$file is not a readable backup" >&2; return 1; }
  # Web and worker come back up whatever happens below.
  trap 'dc start web worker >/dev/null' EXIT
  dc stop web worker
  # A fresh database, then the dump: pg-boss uses partitioned tables that a
  # dump's own DROP statements cannot remove.
  dc exec -T postgres psql -q -U gust -d postgres -v ON_ERROR_STOP=1 \
    -c 'DROP DATABASE IF EXISTS gust WITH (FORCE)' -c 'CREATE DATABASE gust OWNER gust'
  gunzip -c "$file" | dc exec -T postgres psql -q -U gust -d gust -v ON_ERROR_STOP=1 >/dev/null
  echo "Restored."
}

wait_healthy() { # <service>
  local id
  for _ in $(seq 1 60); do
    id="$(dc ps -q "$1")"
    [ -n "$id" ] && [ "$(docker inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null)" = healthy ] && return 0
    sleep 2
  done
  echo "$1 did not become healthy" >&2
  return 1
}

# Copies a restored folder into a volume, as it was. <volume> <folder>
fill_volume() {
  [ -d "$2" ] || { echo "  (no $(basename "$2") in the snapshot, $1 left empty)"; return 0; }
  docker run --rm -v "$1:/dst" -v "$2:/src:ro" alpine:3.22 sh -c 'cp -a /src/. /dst/'
}

# A fresh server, everything back from the off-site copy: .env, the Gust database, the
# roles, every project database, Redis, the certificates, the registry accounts and the
# registry. Run after install.sh (or with compose.yml and this script in place) and after
# putting the offsite files back (docs/disaster-recovery.md). Destroys this server's data.
restore_server() {
  local snap="${1:-latest}" answer stamp dest data
  offsite_ready || { echo "Put the off-site files in $OFFSITE and OFFSITE_REPOSITORY in .env first (docs/disaster-recovery.md)." >&2; return 1; }
  stamp="$(date -u +%Y%m%d-%H%M%S)"
  dest="$GUST_DIR/restore/$stamp"
  mkdir -p "$dest"
  chmod 700 "$GUST_DIR/restore"
  say "reading snapshot $snap from the Mac Mini into $dest"
  restic_run rw -v "$dest:/restore" -- restore "$snap" --host gust --target /restore
  data="$dest/data"
  for f in env/.env backups/server/gust.dump backups/server/globals.sql; do
    [ -s "$data/$f" ] || { echo "The snapshot has no $f; nothing was changed." >&2; return 1; }
  done

  echo
  echo "This replaces ALL Gust data on this server (database, Redis, registry, certificates, .env)"
  echo "with snapshot $snap. The current .env is kept as .env.before-restore."
  if [ "${GUST_RESTORE_YES:-}" != 1 ]; then
    read -r -p "Type restore to go on: " answer || answer=""
    [ "$answer" = restore ] || { echo "Cancelled. Nothing was changed."; return 1; }
  fi

  say "stopping Gust and removing its volumes"
  dc down --remove-orphans
  docker volume rm -f "${VOL}_postgres" "${VOL}_redis" "${VOL}_zot" "${VOL}_letsencrypt" "${VOL}_registry-auth" >/dev/null

  cp -p "$GUST_DIR/.env" "$GUST_DIR/.env.before-restore" 2>/dev/null || true
  (umask 077; cp "$data/env/.env" "$GUST_DIR/.env")
  chmod 600 "$GUST_DIR/.env"
  # The project dumps and the server dumps go back into the backups folder (existing files stay).
  mkdir -p "$BACKUPS"
  cp -an "$data/backups/." "$BACKUPS/"

  # Volumes made by compose (with its labels), then filled.
  dc up --no-start >/dev/null 2>&1 || dc create >/dev/null
  say "certificates, registry accounts, registry"
  fill_volume "${VOL}_letsencrypt" "$data/letsencrypt"
  fill_volume "${VOL}_registry-auth" "$data/registry-auth"
  fill_volume "${VOL}_zot" "$data/zot"
  if [ -s "$data/backups/server/redis.rdb" ]; then
    say "redis"
    # Redis runs with appendonly yes, and then ignores dump.rdb. The snapshot becomes the base
    # of a new multi-part AOF (Redis 7) instead, which it loads on start.
    docker run --rm -v "${VOL}_redis:/data" -v "$data/backups/server:/src:ro" redis:7-alpine sh -c '
      set -e
      d=/data/appendonlydir
      mkdir -p "$d"
      cp /src/redis.rdb "$d/appendonly.aof.1.base.rdb"
      : > "$d/appendonly.aof.1.incr.aof"
      printf "file appendonly.aof.1.base.rdb seq 1 type b\nfile appendonly.aof.1.incr.aof seq 1 type i\n" > "$d/appendonly.aof.manifest"
      chown -R redis:redis /data'
  fi

  say "postgres: roles, Gust database"
  dc up -d postgres redis
  wait_healthy postgres
  # The gust role exists already (the container made it from POSTGRES_PASSWORD in the restored .env).
  sed -e '/^CREATE ROLE gust;$/d' "$data/backups/server/globals.sql" \
    | dc exec -T postgres psql -q -U gust -d postgres -v ON_ERROR_STOP=1 >/dev/null
  dc exec -T postgres pg_restore -U gust -d gust --exit-on-error < "$data/backups/server/gust.dump"

  say "project databases"
  local database kind file restored=0 missing=()
  while IFS='|' read -r database kind; do
    [ -n "$database" ] || continue
    [ "$kind" = postgres ] || continue # Redis keys came back with redis.rdb
    file="$(find "$BACKUPS" -maxdepth 1 -name "${database}-*.dump" | sort | tail -n1)"
    if [ -z "$file" ]; then missing+=("$database"); continue; fi
    # --create makes the database with its owner and grants as they were dumped.
    dc exec -T postgres pg_restore -U gust -d postgres --create --exit-on-error < "$file"
    echo "  $database from $(basename "$file")"
    restored=$((restored + 1))
  done < <(dc exec -T postgres psql -At -U gust -d gust -c "select database, kind from project_databases where state = 'ready' order by database" | tr -d '\r')

  say "starting Gust"
  "$GUST_DIR/gust" up
  echo
  echo "Restored from snapshot $snap: $restored project database(s), Redis keys: $(dc exec -T redis redis-cli --no-auth-warning dbsize | tr -d '\r')."
  [ ${#missing[@]} -eq 0 ] || echo "No dump found for: ${missing[*]}. Restore those by hand from an older snapshot."
  echo "Next: point DNS at this server if its address changed, then check the Gust UI and each app."
  echo "The restored files stay in $dest until you remove them."
}
