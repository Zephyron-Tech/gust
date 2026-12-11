#!/usr/bin/env bash
# The reverse tunnel the Gust server pushes its off-site backups through (docs/disaster-recovery.md).
# Run on the Mac Mini as the admin user that keeps the tunnel (not with sudo):
#   bash install-tunnel.sh                 make the tunnel key and print it for the server
#   bash install-tunnel.sh <server-ip>     install and start the LaunchAgent that keeps the tunnel up
# The server side: the key goes into gust-tunnel's authorized_keys (docs/disaster-recovery.md).
set -euo pipefail

KEY="$HOME/.ssh/gust_tunnel"
LABEL=tech.zephyron.gust-tunnel
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
SERVER="${1:-}"

[ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N '' -f "$KEY" -C "gust-tunnel@$(scutil --get LocalHostName 2>/dev/null || hostname -s)"
echo "Tunnel key for the server:"
cat "$KEY.pub"
[ -n "$SERVER" ] || exit 0

# First contact: accept the server's host key once, so launchd never has to.
# gust-tunnel has no shell, so the command itself fails; only the host key matters.
ssh -i "$KEY" -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o ConnectTimeout=10 -T "gust-tunnel@$SERVER" true 2>/dev/null || true
ssh-keygen -F "$SERVER" >/dev/null || { echo "Could not reach $SERVER over SSH." >&2; exit 1; }

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>
    <string>/usr/bin/ssh</string><string>-N</string>
    <string>-i</string><string>$KEY</string>
    <string>-o</string><string>BatchMode=yes</string>
    <string>-o</string><string>ExitOnForwardFailure=yes</string>
    <string>-o</string><string>ServerAliveInterval=30</string>
    <string>-o</string><string>ServerAliveCountMax=3</string>
    <string>-R</string><string>127.0.0.1:2222:127.0.0.1:22</string>
    <string>gust-tunnel@$SERVER</string>
  </array>
  <key>KeepAlive</key><true/>
  <key>RunAtLoad</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/gust-tunnel.log</string>
</dict></plist>
EOF
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Tunnel to $SERVER is kept up by launchd ($LABEL). Log: ~/Library/Logs/gust-tunnel.log"
