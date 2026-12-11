#!/usr/bin/env bash
# Installs Gust on a fresh Debian 12/13 or Ubuntu 24.04 server.
#
#   sudo bash install.sh              install, or bring an existing install in line
#   sudo bash install.sh --dry-run    print the plan; change nothing
#
# Options:
#   --dry-run            checks and the plan only
#   --harden-ssh         keys only and no root password over SSH, plus fail2ban.
#                        Done only after a key login to this server is seen.
#   --authentik[=DOMAIN] run Authentik beside Gust (default auth.zephyron.tech)
#   -h, --help
#
# Before running it, point both domains (default gust.zephyron.tech and
# registry.gust.zephyron.tech) at this server, so Let's Encrypt can issue
# certificates. Safe to run again: every key in /opt/gust/.env is kept,
# including ones added by hand; only answers that changed are rewritten.
#
# Answers can be given as environment variables instead of prompts:
#   GUST_DOMAIN REGISTRY_DOMAIN ACME_EMAIL GHCR_USER GHCR_TOKEN
#   AUTHENTIK_ISSUER AUTHENTIK_CLIENT_ID AUTHENTIK_CLIENT_SECRET
#   GITHUB_APP_ID GITHUB_APP_KEY_FILE BREAK_GLASS_EMAIL
#   GUST_HARDEN_SSH=1 GUST_AUTHENTIK_DOMAIN=<domain>
# GUST_SKIP_SYSTEM=1 skips the system setup (packages, Docker, firewall, SSH,
# swap, systemd units), for trying the script on a machine that has Docker.
set -euo pipefail

export GUST_DIR="${GUST_DIR:-/opt/gust}"
GUST_IMAGE="${GUST_IMAGE:-ghcr.io/zephyron-tech/gust:latest}"
SKIP_SYSTEM="${GUST_SKIP_SYSTEM:-0}"
DRY=0
HARDEN_SSH="${GUST_HARDEN_SSH:-0}"
AUTHENTIK_DOMAIN="${GUST_AUTHENTIK_DOMAIN:-}"
ENV_FILE="$GUST_DIR/.env"

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY=1 ;;
    --harden-ssh) HARDEN_SSH=1 ;;
    --authentik) AUTHENTIK_DOMAIN="${AUTHENTIK_DOMAIN:-auth.zephyron.tech}" ;;
    --authentik=*) AUTHENTIK_DOMAIN="${arg#--authentik=}" ;;
    -h | --help) sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (see --help)" >&2; exit 64 ;;
  esac
done

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*"; }
die() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }
dry() { [ "$DRY" = 1 ]; }
# Runs a command, or in a dry run only prints it.
run() { if dry; then printf '    would run: %s\n' "$*"; else "$@"; fi; }
# Writes stdin to a file when its content differs. Returns 0 when it changed.
put() { # put <path> <mode>
  local new
  new="$(cat)"
  if [ -f "$1" ] && [ "$(cat "$1")" = "$new" ]; then return 1; fi
  if dry; then printf '    would write %s\n' "$1"; return 0; fi
  mkdir -p "$(dirname "$1")"
  printf '%s\n' "$new" > "$1.tmp" && chmod "$2" "$1.tmp" && mv "$1.tmp" "$1"
}

ask() { # ask VAR "Question" default [secret]
  local var="$1" q="$2" def="${3:-}" secret="${4:-}" val="${!1:-}"
  # Prompt only when the value was not given and someone is at the keyboard.
  if [ -z "$val" ] && [ -t 0 ] && ! dry; then
    if [ -n "$secret" ]; then read -r -s -p "$q: " val; echo
    else read -r -p "$q${def:+ [$def]}: " val; fi
  fi
  val="${val:-$def}"
  printf -v "$var" '%s' "$val"
}

rand() { if dry; then echo new-secret; else openssl rand -base64 "$1" | tr -d '\n'; fi; }
randpw() { if dry; then echo new-secret; else openssl rand -base64 64 | tr -dc 'A-Za-z0-9' | head -c "$1"; fi; }

# A value already in .env (quoted or not), so running the script again changes nothing.
existing() { [ -f "$ENV_FILE" ] && sed -n "s/^$1=//p" "$ENV_FILE" | head -n1 | sed -e "s/^[\"']//" -e "s/[\"']\$//" || true; }

# Sets KEY in .env, in place when it is there, else at the end; every other line
# (hand-added keys, comments) stays. Values are single-quoted, so compose takes
# $ and # literally; dq writes double quotes for values with \n escapes (the App key).
ENV_CHANGED=()
env_set() { # env_set KEY value [dq]
  local key="$1" val="$2" line
  case "$val" in *"'"*) [ "${3:-}" = dq ] || die "$key contains a single quote, which .env cannot hold." ;; esac
  if [ -z "$val" ]; then line="$key="
  elif [ "${3:-}" = dq ]; then line="$key=\"$val\""
  else line="$key='$val'"; fi
  if [ -f "$ENV_FILE" ] && grep -qxF -- "$line" "$ENV_FILE"; then return 0; fi
  ENV_CHANGED+=("$key")
  dry && return 0
  if grep -q "^$key=" "$ENV_FILE"; then
    L="$line" awk -v k="$key" 'index($0, k "=") == 1 && !done { print ENVIRON["L"]; done = 1; next } { print }' "$ENV_FILE" > "$ENV_FILE.tmp"
    cat "$ENV_FILE.tmp" > "$ENV_FILE" && rm -f "$ENV_FILE.tmp"
  else
    printf '%s\n' "$line" >> "$ENV_FILE"
  fi
}
# A secret: the one in .env, else a new one.
env_secret() { local v; v="$(existing "$1")"; env_set "$1" "${v:-$2}"; }

# ── Checks ──────────────────────────────────────────────────────────────────
say "Gust installer$(dry && echo ' (dry run: nothing is changed)')"
if [ "$SKIP_SYSTEM" != 1 ]; then
  [ "$(id -u)" = 0 ] || dry || die "Run as root: sudo bash install.sh"
  # shellcheck disable=SC1091
  . /etc/os-release
  case "$ID" in debian | ubuntu) ;; *) die "Debian or Ubuntu only (found $ID)." ;; esac
  arch="$(uname -m)"
  [ "$arch" = x86_64 ] || warn "This is $arch; the Gust image is built for x86-64 (linux/amd64) only."
  echo "  $PRETTY_NAME, $arch, $(nproc) vCPU, $(awk '/MemTotal/ {printf "%.1f", $2/1048576}' /proc/meminfo) GB RAM, $(df -BG --output=avail / | tail -n1 | tr -d ' ') free on /"
  for p in 80 443; do
    if command -v ss >/dev/null && [ -n "$(ss -Hltn "sport = :$p")" ] && [[ "$(docker ps --format '{{.Names}}' 2>/dev/null || true)" != *gust-traefik* ]]; then
      warn "  Port $p is in use by something other than Gust's Traefik."
    fi
  done
fi

# ── Answers ─────────────────────────────────────────────────────────────────
ask GUST_DOMAIN "Gust domain" "$(existing GUST_DOMAIN | grep . || echo gust.zephyron.tech)"
ask REGISTRY_DOMAIN "Registry domain" "$(existing REGISTRY_DOMAIN | grep . || echo "registry.$GUST_DOMAIN")"
ask ACME_EMAIL "E-mail for Let's Encrypt" "$(existing ACME_EMAIL)"
[ -n "$ACME_EMAIL" ] || dry || die "An e-mail for Let's Encrypt is required."
ask GUST_TEMP_DOMAIN "Temporary domain for a project's main branch (<slug>.<domain>, empty: none)" "$(existing GUST_TEMP_DOMAIN)"
ask GUST_WILDCARD_ZONES "Zones with a wildcard DNS record, comma-separated (empty: per-host certificates only)" "$(existing GUST_WILDCARD_ZONES)"
WEDOS_USERNAME="${WEDOS_USERNAME:-}"
WEDOS_WAPI_PASSWORD="${WEDOS_WAPI_PASSWORD:-}"
if [ -n "$GUST_WILDCARD_ZONES" ]; then
  ask WEDOS_USERNAME "WEDOS API user (for DNS-01 wildcard certificates)" "$(existing WEDOS_USERNAME)"
  ask WEDOS_WAPI_PASSWORD "WEDOS WAPI password" "$(existing WEDOS_WAPI_PASSWORD)" secret
fi
ask GHCR_USER "GitHub user for pulling the Gust image (empty: already logged in)" ""
GHCR_TOKEN="${GHCR_TOKEN:-}"
if [ -n "$GHCR_USER" ]; then ask GHCR_TOKEN "GitHub token with read:packages" "" secret; fi
ask AUTHENTIK_ISSUER "Authentik issuer (empty: break-glass only)" "$(existing AUTHENTIK_ISSUER)"
AUTHENTIK_CLIENT_ID="${AUTHENTIK_CLIENT_ID:-}"
AUTHENTIK_CLIENT_SECRET="${AUTHENTIK_CLIENT_SECRET:-}"
if [ -n "$AUTHENTIK_ISSUER" ]; then
  ask AUTHENTIK_CLIENT_ID "Authentik client ID" "$(existing AUTHENTIK_CLIENT_ID)"
  prev="$(existing AUTHENTIK_CLIENT_SECRET)"
  ask AUTHENTIK_CLIENT_SECRET "Authentik client secret${prev:+ (Enter keeps the current one)}" "" secret
  AUTHENTIK_CLIENT_SECRET="${AUTHENTIK_CLIENT_SECRET:-$prev}"
fi
ask GITHUB_APP_ID "GitHub App ID (empty: no commit statuses)" "$(existing GITHUB_APP_ID)"
GITHUB_APP_KEY=""
if [ -n "$GITHUB_APP_ID" ]; then
  ask GITHUB_APP_KEY_FILE "Path to the GitHub App private key (.pem, Enter keeps the current one)" ""
  if [ -n "${GITHUB_APP_KEY_FILE:-}" ]; then
    [ -f "$GITHUB_APP_KEY_FILE" ] || die "No such file: $GITHUB_APP_KEY_FILE"
    GITHUB_APP_KEY="$(awk '{printf "%s\\n", $0}' "$GITHUB_APP_KEY_FILE")"
  else
    GITHUB_APP_KEY="$(existing GITHUB_APP_PRIVATE_KEY)"
  fi
fi
# Public IP of this server, shown in Domains (A record target). Kept if already set.
GUST_SERVER_IP_DEFAULT="$(existing GUST_SERVER_IP)"
[ -n "$GUST_SERVER_IP_DEFAULT" ] || dry || GUST_SERVER_IP_DEFAULT="$(curl -4 -fsS --max-time 5 https://ifconfig.me 2>/dev/null || true)"
ask GUST_SERVER_IP "Public IP of this server" "$GUST_SERVER_IP_DEFAULT"
ask BREAK_GLASS_EMAIL "Break-glass admin e-mail" "$(existing BREAK_GLASS_EMAIL)"
BREAK_GLASS_EMAIL="${BREAK_GLASS_EMAIL:-admin@$GUST_DOMAIN}"

# ── System ──────────────────────────────────────────────────────────────────
# The SSH ports sshd listens on, so the firewall never locks out the session.
ssh_ports() {
  local p
  p="$(sshd -T 2>/dev/null | awk '$1 == "port" {print $2}' | sort -u | tr '\n' ' ' | sed 's/ $//')"
  echo "${p:-22}"
}

# Whether a key login to this server has worked: this session's own login when
# SSH_CONNECTION is known, else any key login in the last 7 days.
key_login_seen() {
  local logs ip port
  logs="$({ journalctl -q --no-pager --since -7d -t sshd -t sshd-session 2>/dev/null; cat /var/log/auth.log 2>/dev/null; } | grep -F 'Accepted publickey for ' || true)"
  [ -n "$logs" ] || return 1
  if [ -n "${SSH_CONNECTION:-}" ]; then
    read -r ip port _ <<<"$SSH_CONNECTION"
    grep -qF "from $ip port $port " <<<"$logs"
  else
    return 0
  fi
}

step_packages() {
  say "System packages"
  export DEBIAN_FRONTEND=noninteractive
  local want=(ca-certificates curl gnupg openssl jq ufw unattended-upgrades cron gzip iptables util-linux) missing=() p
  for p in "${want[@]}"; do dpkg -s "$p" >/dev/null 2>&1 || missing+=("$p"); done
  if [ ${#missing[@]} -gt 0 ]; then
    run apt-get update -q
    run apt-get install -yq "${missing[@]}"
  else echo "  all present"; fi
  # Security updates install themselves.
  put /etc/apt/apt.conf.d/20auto-upgrades 644 <<'EOF' || true
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
}

step_time() {
  say "Time sync"
  if systemctl is-active -q chrony 2>/dev/null || systemctl is-active -q ntp 2>/dev/null || systemctl is-active -q ntpsec 2>/dev/null; then
    echo "  another NTP daemon runs; left alone"; return
  fi
  dpkg -s systemd-timesyncd >/dev/null 2>&1 || run apt-get install -yq systemd-timesyncd
  run timedatectl set-ntp true
}

step_swap() {
  say "Swap (4 GB)"
  if [ -n "$(swapon --show --noheadings 2>/dev/null)" ]; then echo "  swap already on: $(swapon --show --noheadings | awk '{print $1, $3}' | tr '\n' ' ')"
  else
    [ -f /swapfile ] || run fallocate -l 4G /swapfile
    run chmod 600 /swapfile
    run mkswap /swapfile
    run swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || { dry && echo "    would add /swapfile to /etc/fstab" || echo '/swapfile none swap sw 0 0' >> /etc/fstab; }
  fi
  if put /etc/sysctl.d/90-gust.conf 644 <<'EOF'; then run sysctl -q -p /etc/sysctl.d/90-gust.conf; fi
# Gust: use swap only under real memory pressure.
vm.swappiness=10
EOF
}

step_docker() {
  say "Docker (Docker's apt repository)"
  if ! command -v docker >/dev/null; then
    run install -m 0755 -d /etc/apt/keyrings
    run curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
    run chmod a+r /etc/apt/keyrings/docker.asc
    put /etc/apt/sources.list.d/docker.list 644 <<EOF || true
deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable
EOF
    run apt-get update -q
    run apt-get install -yq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  else
    echo "  $(docker --version)"
    docker compose version >/dev/null 2>&1 || run apt-get install -yq docker-compose-plugin
  fi
  # Log rotation and live-restore merged into daemon.json; keys already set there win.
  local cur merged
  if ! command -v jq >/dev/null; then echo "    would merge log rotation and live-restore into /etc/docker/daemon.json"; return; fi
  cur="$(cat /etc/docker/daemon.json 2>/dev/null || echo '{}')"
  merged="$(jq -S -n --argjson cur "$cur" '{"log-driver":"json-file","log-opts":{"max-size":"20m","max-file":"5"},"live-restore":true} * $cur')"
  if put /etc/docker/daemon.json 644 <<<"$merged"; then
    run systemctl restart docker
  fi
  run systemctl enable --now docker
}

step_firewall() {
  local ports p
  ports="$(ssh_ports)"
  say "Firewall: SSH ($ports), HTTP and HTTPS only"
  for p in $ports; do run ufw allow "$p/tcp" >/dev/null; done
  run ufw allow 80/tcp >/dev/null
  run ufw allow 443/tcp >/dev/null
  run ufw --force enable >/dev/null
  # Docker's published ports skip ufw. DOCKER-USER lets only 80 and 443 in from
  # outside; 127.0.0.1:5050 (the registry) is loopback only anyway.
  put /usr/local/sbin/gust-firewall 755 <<'EOF' || true
#!/bin/sh
# Installed by Gust's install.sh. From the internet only ports 80 and 443 of
# the ports Docker publishes are reachable (DOCKER-USER chain). Extra ports:
# GUST_FIREWALL_PORTS="80 443 8443" in /etc/default/gust-firewall.
set -e
GUST_FIREWALL_PORTS="80 443"
[ -f /etc/default/gust-firewall ] && . /etc/default/gust-firewall
ext="$(ip -o route show default | awk '{print $5; exit}')"
[ -n "$ext" ] || { echo "gust-firewall: no default route, nothing done" >&2; exit 0; }
for ipt in iptables ip6tables; do
  command -v "$ipt" >/dev/null || continue
  "$ipt" -n -L DOCKER-USER >/dev/null 2>&1 || continue
  "$ipt" -N GUST-FIREWALL 2>/dev/null || "$ipt" -F GUST-FIREWALL
  "$ipt" -A GUST-FIREWALL ! -i "$ext" -j RETURN
  "$ipt" -A GUST-FIREWALL -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
  for p in $GUST_FIREWALL_PORTS; do
    "$ipt" -A GUST-FIREWALL -p tcp -m conntrack --ctorigdstport "$p" --ctdir ORIGINAL -j RETURN
  done
  "$ipt" -A GUST-FIREWALL -j DROP
  "$ipt" -C DOCKER-USER -j GUST-FIREWALL 2>/dev/null || "$ipt" -I DOCKER-USER -j GUST-FIREWALL
done
EOF
  if put /etc/systemd/system/gust-firewall.service 644 <<'EOF'; then run systemctl daemon-reload; fi
[Unit]
Description=Gust: only ports 80 and 443 of Docker's published ports reach the internet
After=docker.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/gust-firewall

[Install]
WantedBy=docker.service
EOF
  run systemctl enable gust-firewall.service >/dev/null 2>&1
  run systemctl restart gust-firewall.service
}

step_ssh() {
  say "SSH: keys only, no root password, fail2ban"
  if ! command -v sshd >/dev/null; then echo "  no sshd here; skipped"; return; fi
  if ! key_login_seen; then
    warn "  No key login to this server seen${SSH_CONNECTION:+ for this session}. Left as it is: log in with an SSH key, then run again with --harden-ssh."
    return
  fi
  local ports
  ports="$(ssh_ports | tr ' ' ',' | sed 's/,$//')"
  # 00- so it wins over cloud images' 50-cloud-init.conf (sshd keeps the first value).
  if put /etc/ssh/sshd_config.d/00-gust.conf 644 <<'EOF'; then
# Gust install.sh --harden-ssh: keys only, root only with a key.
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
EOF
    if dry; then echo "    would check (sshd -t) and reload ssh"
    elif sshd -t; then systemctl reload ssh 2>/dev/null || systemctl reload sshd
    else rm -f /etc/ssh/sshd_config.d/00-gust.conf; die "sshd rejected the new settings; they were removed."; fi
  fi
  dpkg -s fail2ban >/dev/null 2>&1 || run apt-get install -yq fail2ban python3-systemd
  if put /etc/fail2ban/jail.d/gust.local 644 <<EOF; then run systemctl restart fail2ban; fi
[sshd]
enabled = true
port = $ports
backend = systemd
maxretry = 5
findtime = 10m
bantime = 1h
EOF
  run systemctl enable --now fail2ban >/dev/null 2>&1
}

if [ "$SKIP_SYSTEM" != 1 ]; then
  step_packages
  step_time
  step_swap
  step_docker
  step_firewall
  if [ "$HARDEN_SSH" = 1 ]; then step_ssh
  else echo; echo "SSH left as it is (add --harden-ssh for keys only and fail2ban)."; fi
fi

command -v docker >/dev/null || dry || die "Docker is missing."

say "Checking DNS"
for d in "$GUST_DOMAIN" "$REGISTRY_DOMAIN" ${AUTHENTIK_DOMAIN:+"$AUTHENTIK_DOMAIN"}; do
  ip="$(getent ahostsv4 "$d" 2>/dev/null | awk 'NR==1{print $1}' || true)"
  if [ -z "$ip" ]; then warn "  $d does not resolve yet. Certificates will follow once it points here."
  elif [ -n "$GUST_SERVER_IP" ] && [ "$ip" != "$GUST_SERVER_IP" ]; then warn "  $d -> $ip, not this server ($GUST_SERVER_IP)"
  else echo "  $d -> $ip"; fi
done

say "Gust image"
run mkdir -p "$GUST_DIR"
run chmod 700 "$GUST_DIR"
if [ -n "$GHCR_TOKEN" ] && ! dry; then
  printf '%s' "$GHCR_TOKEN" | docker login ghcr.io -u "$GHCR_USER" --password-stdin >/dev/null
fi
if dry; then echo "    would pull $GUST_IMAGE"
else
  docker pull -q "$GUST_IMAGE" 2>/dev/null || docker image inspect "$GUST_IMAGE" >/dev/null 2>&1 || die "Cannot pull $GUST_IMAGE. Check the GitHub token."
fi

say "Configuration in $ENV_FILE"
if [ ! -f "$ENV_FILE" ] && ! dry; then
  (umask 077; printf '# Gust configuration, written by install.sh and kept across reruns.\n# Keys added by hand stay. Keep it private (chmod 600).\n' > "$ENV_FILE")
fi
env_set GUST_IMAGE "$GUST_IMAGE"
env_set GUST_DOMAIN "$GUST_DOMAIN"
env_set REGISTRY_DOMAIN "$REGISTRY_DOMAIN"
env_set GUST_SERVER_IP "$GUST_SERVER_IP"
env_set ACME_EMAIL "$ACME_EMAIL"
env_set GUST_TEMP_DOMAIN "$GUST_TEMP_DOMAIN"
env_set GUST_WILDCARD_ZONES "$GUST_WILDCARD_ZONES"
env_set WEDOS_USERNAME "$WEDOS_USERNAME"
env_set WEDOS_WAPI_PASSWORD "$WEDOS_WAPI_PASSWORD"
env_secret POSTGRES_PASSWORD "$(randpw 32)"
env_secret BETTER_AUTH_SECRET "$(rand 32)"
env_secret GUST_MASTER_KEY "$(rand 32)"
env_secret ENGINE_TOKEN "$(randpw 40)"
env_secret REGISTRY_PULL_PASSWORD "$(randpw 32)"
env_secret REGISTRY_ADMIN_PASSWORD "$(randpw 32)"
# Signs the GitHub App webhook (pull request previews). Set the same value in the App settings.
env_secret GITHUB_WEBHOOK_SECRET "$(randpw 40)"
env_secret REDIS_PASSWORD "$(randpw 40)"
env_set AUTHENTIK_ISSUER "$AUTHENTIK_ISSUER"
env_set AUTHENTIK_CLIENT_ID "$AUTHENTIK_CLIENT_ID"
env_set AUTHENTIK_CLIENT_SECRET "$AUTHENTIK_CLIENT_SECRET"
env_set GUST_ADMIN_GROUP "$(existing GUST_ADMIN_GROUP | grep . || echo gust-admin)"
env_set GITHUB_APP_ID "$GITHUB_APP_ID"
env_set GITHUB_APP_PRIVATE_KEY "$GITHUB_APP_KEY" dq
env_set GITHUB_ALLOWED_OWNERS "$(existing GITHUB_ALLOWED_OWNERS | grep . || echo Zephyron-Tech)"
env_set BREAK_GLASS_EMAIL "$BREAK_GLASS_EMAIL"
env_secret BREAK_GLASS_PASSWORD "$(randpw 24)"
# Optional alerts, set by hand in this file; kept across reruns.
grep -q '^DISCORD_WEBHOOK_URL=' "$ENV_FILE" 2>/dev/null || env_set DISCORD_WEBHOOK_URL ""
grep -q '^HEARTBEAT_URL=' "$ENV_FILE" 2>/dev/null || env_set HEARTBEAT_URL ""
# healthchecks.io ping URL for the 5-minute dead-man switch (docs/monitoring.md).
grep -q '^HEALTHCHECKS_URL=' "$ENV_FILE" 2>/dev/null || env_set HEALTHCHECKS_URL ""
run chmod 600 "$ENV_FILE"
if [ ${#ENV_CHANGED[@]} -gt 0 ]; then echo "  set: ${ENV_CHANGED[*]}"; else echo "  unchanged"; fi

say "Files from the image"
if dry; then echo "    would copy compose.yml, traefik/dynamic/gust.yml, authentik/, lib/ and gust out of $GUST_IMAGE"
else
  cid="$(docker create "$GUST_IMAGE")"
  mkdir -p "$GUST_DIR/traefik/dynamic" "$GUST_DIR/backups" "$GUST_DIR/state" "$GUST_DIR/requests"
  # The image runs as node (uid 1000): the worker writes dumps, web writes update requests.
  chown 1000:1000 "$GUST_DIR/backups" "$GUST_DIR/requests"
  docker cp "$cid:/gust/infra/prod/gust" "$GUST_DIR/gust"
  docker rm "$cid" >/dev/null
  chmod +x "$GUST_DIR/gust"
  # The rest comes from the same image, through the same code `gust update` uses.
  "$GUST_DIR/gust" sync-files
fi
# The registry's login file and push rules are written by the worker into the registry-auth volume.
run mkdir -p "$GUST_DIR/requests"

say "Starting Gust"
if dry; then echo "    would run: gust up --wait, gust break-glass"
else
  "$GUST_DIR/gust" up --wait || die "Gust did not become healthy. See: gust status, gust logs web"
  # The web container writes update requests into this folder as the user the image runs as.
  uid="$(cd "$GUST_DIR" && docker compose exec -T web id -u 2>/dev/null | tr -d '\r' || true)"
  if [ -n "$uid" ]; then chown "$uid" "$GUST_DIR/requests"; chmod 775 "$GUST_DIR/requests"; fi
  "$GUST_DIR/gust" break-glass
fi

unit() { # unit <name> ; content on stdin
  if put "/etc/systemd/system/$1" 644; then UNITS_CHANGED=1; fi
}
if [ "$SKIP_SYSTEM" != 1 ]; then
  say "gust command, nightly backup, systemd units"
  run ln -sf "$GUST_DIR/gust" /usr/local/bin/gust
  # Nightly backup: gust-backup.timer, 03:15 Europe/Prague (lib/backup.sh). Removes the old cron line.
  if [ -d /run/systemd/system ]; then run "$GUST_DIR/gust" backup install-timer
  else put /etc/cron.d/gust-backup 644 <<EOF || true
15 3 * * * root GUST_DIR=$GUST_DIR /usr/local/bin/gust backup nightly >/dev/null 2>&1
EOF
  fi
  # The Mac Mini keeps a reverse tunnel open to this user for the off-site copy
  # (docs/disaster-recovery.md). No shell, only a listener on 127.0.0.1:2222.
  if ! id gust-tunnel >/dev/null 2>&1; then run useradd --system --create-home --shell /usr/sbin/nologin gust-tunnel; fi
  if ! dry; then
    install -d -m 700 -o gust-tunnel -g gust-tunnel "$(getent passwd gust-tunnel | cut -d: -f6)/.ssh"
    if put /etc/ssh/sshd_config.d/10-gust-tunnel.conf 644 <<'EOF'; then
Match User gust-tunnel
  AllowTcpForwarding remote
  PermitListen 127.0.0.1:2222
  PermitTTY no
  X11Forwarding no
  AllowAgentForwarding no
# Ends the block so nothing read after this file is limited to gust-tunnel.
Match all
EOF
      if sshd -t 2>/dev/null; then systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
      else rm -f /etc/ssh/sshd_config.d/10-gust-tunnel.conf; warn "sshd rejected the gust-tunnel settings; removed them."; fi
    fi
  fi
  if [ -d /run/systemd/system ]; then
    UNITS_CHANGED=0
    # Runs gust requests-run whenever the web UI creates install or check in requests/.
    unit gust-requests.path <<UNIT
[Unit]
Description=Gust: update requests from the web UI

[Path]
PathExists=$GUST_DIR/requests/install
PathExists=$GUST_DIR/requests/check
Unit=gust-requests.service

[Install]
WantedBy=multi-user.target
UNIT
    unit gust-requests.service <<UNIT
[Unit]
Description=Gust: handle update requests from the web UI

[Service]
Type=oneshot
Environment=GUST_DIR=$GUST_DIR
ExecStart=$GUST_DIR/gust requests-run
TimeoutStartSec=30min
UNIT
    # Checks the registry for a newer image every 10 minutes.
    unit gust-version-check.service <<UNIT
[Unit]
Description=Gust: check the registry for a newer image

[Service]
Type=oneshot
Environment=GUST_DIR=$GUST_DIR
ExecStart=$GUST_DIR/gust version-check
UNIT
    unit gust-version-check.timer <<UNIT
[Unit]
Description=Gust: check for a newer image every 10 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=10min
Unit=gust-version-check.service

[Install]
WantedBy=timers.target
UNIT
    # Samples CPU, RAM, disk and containers for the Server page every minute.
    unit gust-metrics.service <<UNIT
[Unit]
Description=Gust: sample the host for the Server page

[Service]
Type=oneshot
Environment=GUST_DIR=$GUST_DIR
ExecStart=$GUST_DIR/gust sample
UNIT
    unit gust-metrics.timer <<UNIT
[Unit]
Description=Gust: sample the host every minute

[Timer]
OnBootSec=1min
OnUnitActiveSec=1min
Unit=gust-metrics.service

[Install]
WantedBy=timers.target
UNIT
    [ "$UNITS_CHANGED" = 1 ] && run systemctl daemon-reload
    run systemctl enable --now gust-requests.path gust-version-check.timer gust-metrics.timer
    if ! dry; then
      "$GUST_DIR/gust" version-check || warn "The first version check failed. It runs again in 10 minutes."
      "$GUST_DIR/gust" sample || warn "The first host sample failed. It runs again in a minute."
    fi
  fi
fi

if [ -n "$AUTHENTIK_DOMAIN" ]; then
  say "Authentik on $AUTHENTIK_DOMAIN"
  if [ -f /opt/authentik/.env ]; then echo "  already installed; update it with: gust authentik update"
  else run "$GUST_DIR/gust" authentik install "$AUTHENTIK_DOMAIN"; fi
fi

if dry; then say "Dry run complete. Nothing was changed."; exit 0; fi

say "Gust is running"
cat <<EOF
  UI:           https://$GUST_DOMAIN
  Break-glass:  $BREAK_GLASS_EMAIL, password in $ENV_FILE (BREAK_GLASS_PASSWORD)
  Registry:     https://$REGISTRY_DOMAIN

Next:
  1. Add a project:  gust project add <slug> --repo Zephyron-Tech/<repo> --service web --port 3000 --domain <domain>
     (Gust creates the project's registry account and sets its GitHub secrets.)
  2. Add the repository to the Zephyron Gust GitHub App installation and its deploy workflow (docs/github.md).

Backups run every night at 03:15 into $GUST_DIR/backups. Updates: Settings in the web UI, or gust update
(rolls back by itself when the new version does not come up healthy).
EOF
