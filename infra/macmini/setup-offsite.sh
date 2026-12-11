#!/usr/bin/env bash
# One-time setup of the Mac Mini as Gust's off-site backup target (docs/disaster-recovery.md).
# Run once on the Mac Mini as an admin:   sudo bash setup-offsite.sh
# Then, when the server's key exists:     sudo bash setup-offsite.sh 'ssh-ed25519 AAAA… gust-backup@<server>'
#
# Creates the standard user gust-backup (SFTP only, no shell, no port forwarding),
# its repository folder ~gust-backup/gust-restic, and lets it log in over SSH.
# Safe to run again. Changes nothing for Orbit or any other user.
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "Run with sudo." >&2; exit 1; }
USER_NAME=gust-backup
HOME_DIR=/Users/$USER_NAME
KEY="${1:-}"

if ! id "$USER_NAME" >/dev/null 2>&1; then
  echo "Creating $USER_NAME (asks for a password: store it in the password manager, SSH never uses it)"
  sysadminctl -addUser "$USER_NAME" -fullName "Gust backup" -home "$HOME_DIR" -shell /usr/bin/false -password -
  createhomedir -c -u "$USER_NAME" >/dev/null 2>&1 || true
fi

# Remote Login may be limited to members of this group.
dseditgroup -o edit -a "$USER_NAME" -t user com.apple.access_ssh 2>/dev/null || true

conf=/etc/ssh/sshd_config.d/200-gust-backup.conf
want='# Gust off-site backups (setup-offsite.sh): SFTP into the home folder only.
Match User gust-backup
  ForceCommand internal-sftp
  AllowTcpForwarding no
  AllowAgentForwarding no
  X11Forwarding no
  PermitTTY no
  PasswordAuthentication no
  KbdInteractiveAuthentication no
Match all'
if [ "$(cat "$conf" 2>/dev/null)" != "$want" ]; then
  printf '%s\n' "$want" >"$conf"
  chmod 644 "$conf"
  if /usr/sbin/sshd -t; then
    launchctl kickstart -k system/com.openssh.sshd 2>/dev/null || true
    echo "sshd: $conf written and reloaded"
  else
    rm -f "$conf"
    echo "sshd rejected the settings; removed $conf" >&2
    exit 1
  fi
fi

install -d -m 700 -o "$USER_NAME" -g staff "$HOME_DIR/.ssh" "$HOME_DIR/gust-restic"
touch "$HOME_DIR/.ssh/authorized_keys"
if [ -n "$KEY" ]; then
  case "$KEY" in ssh-ed25519\ *) ;; *) echo "Expected one ssh-ed25519 public key line." >&2; exit 1 ;; esac
  line="restrict $KEY"
  grep -qxF "$line" "$HOME_DIR/.ssh/authorized_keys" || printf '%s\n' "$line" >>"$HOME_DIR/.ssh/authorized_keys"
  echo "Key added for $USER_NAME"
fi
chown "$USER_NAME":staff "$HOME_DIR/.ssh/authorized_keys"
chmod 600 "$HOME_DIR/.ssh/authorized_keys"

# Backups run at night: the Mac Mini must not sleep.
pmset -a sleep 0 >/dev/null

echo "Done. Free space: $(df -h /System/Volumes/Data | awk 'NR==2 {print $4}')"
echo "Keys for $USER_NAME: $(grep -c . "$HOME_DIR/.ssh/authorized_keys" || true)"
