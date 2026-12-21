#!/usr/bin/env bash
# Installs or updates the bot on a Linux server with systemd. Run it from a
# checkout of this repo, as an admin user who can sudo (not as root):
#
#   bash deploy/install.sh
#
# It builds the app, creates the unprivileged user, installs the app read-only
# in /opt, writes the config file and the systemd unit, and starts the service
# once the config is filled in. Safe to run again: that is also how you update.
#
# Settings (environment variables):
#   VICTOR_USER   Linux user the bot runs as        (default: victor)
#   APP_DIR       where the built app goes          (default: /opt/open-victor)
#   CONF_DIR      where the config file goes        (default: /etc/victor)
#   SERVICE       systemd unit name                 (default: victor)
set -euo pipefail

VICTOR_USER=${VICTOR_USER:-victor}
APP_DIR=${APP_DIR:-/opt/open-victor}
CONF_DIR=${CONF_DIR:-/etc/victor}
SERVICE=${SERVICE:-victor}
SRC="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG="$CONF_DIR/victor.config.json"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { echo "install: $*" >&2; exit 1; }
# Reads one value from the config file. $1 is a JavaScript expression on `c`.
cfg() { sudo cat "$CONFIG" | node -e 'const c = JSON.parse(require("fs").readFileSync(0, "utf8")); const v = ('"$1"'); process.stdout.write(v === undefined || v === null ? "" : Array.isArray(v) ? v.join(" ") : String(v));'; }

say "1. Checks"
[ "$(id -u)" -ne 0 ] || die "run this as an admin user with sudo, not as root (the build should not run as root)"
[[ "$VICTOR_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "VICTOR_USER must be a plain Linux user name"
for tool in node bun git gh sudo systemctl rsync; do
  command -v "$tool" >/dev/null || die "$tool is not installed (needed: Node 20+, Bun, git, the GitHub CLI, rsync, systemd)"
done
NODE="$(command -v node)"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || die "Node 20 or newer is needed, found $(node --version)"
case "$NODE" in /usr/*|/opt/*) ;; *) die "node is at $NODE, inside a home directory the service cannot see. Install Node system-wide (for example from NodeSource) and run this again." ;; esac
echo "node $(node --version), bun $(bun --version), $(git --version), $(gh --version | head -1)"

say "2. Build"
(cd "$SRC" && bun install --frozen-lockfile && bun run build)

say "3. User $VICTOR_USER (no sudo, no docker)"
if ! id "$VICTOR_USER" >/dev/null 2>&1; then
  sudo useradd --create-home --shell /bin/bash "$VICTOR_USER"
fi
if id -nG "$VICTOR_USER" | tr ' ' '\n' | grep -qxE 'sudo|wheel|admin|docker|adm|lxd|root'; then
  die "$VICTOR_USER is in a privileged group ($(id -nG "$VICTOR_USER")). Remove it from that group, or pick another user."
fi
HOME_DIR="$(getent passwd "$VICTOR_USER" | cut -d: -f6)"
sudo chmod 750 "$HOME_DIR"

say "4. App in $APP_DIR (owned by root, so the agent cannot change its own code)"
sudo mkdir -p "$APP_DIR"
sudo rsync -a --delete --chown=root:root --chmod=D755,F644 \
  --include='/dist/***' --include='/bin/***' --include='/node_modules/***' --include='/package.json' --exclude='*' \
  "$SRC/" "$APP_DIR/"
sudo chmod 755 "$APP_DIR"/bin/*
# Native binaries the SDK ships must stay executable.
sudo find "$APP_DIR/node_modules" -type f \( -name claude -o -name rg -o -path '*/.bin/*' \) -exec chmod 755 {} +

say "5. Config $CONFIG"
sudo mkdir -p "$CONF_DIR"
sudo chmod 755 "$CONF_DIR"
if ! sudo test -f "$CONFIG"; then
  sudo install -o root -g "$VICTOR_USER" -m 640 "$SRC/victor.config.example.json" "$CONFIG"
  echo "created from victor.config.example.json"
else
  sudo chown "root:$VICTOR_USER" "$CONFIG"
  sudo chmod 640 "$CONFIG"
  echo "exists, left alone"
fi
cfg 'c' >/dev/null || die "$CONFIG is not valid JSON"

say "6. Scratch database (optional)"
if [ "$(cfg 'c.scratchDb && c.scratchDb.enabled')" = "true" ]; then
  VICTOR_USER="$VICTOR_USER" CONF_DIR="$CONF_DIR" \
    PSQL="$(cfg 'c.scratchDb.psql || "sudo -u postgres psql"')" \
    DB_NAME="$(cfg 'c.scratchDb.name || "victor_scratch"')" \
    DB_HOST="$(cfg 'c.scratchDb.host || "localhost"')" \
    DB_PORT="$(cfg 'c.scratchDb.port || 5432')" \
    DB_EXTENSIONS="$(cfg 'c.scratchDb.extensions || []')" \
    bash "$SRC/deploy/scratch-db.sh"
else
  echo "scratchDb.enabled is not true: skipped"
fi

say "7. systemd unit $SERVICE"
sed -e "s|@NAME@|$(cfg 'c.botName || "Victor"' | tr -d '|\n')|g" -e "s|@USER@|$VICTOR_USER|g" -e "s|@HOME@|$HOME_DIR|g" \
    -e "s|@CONF_DIR@|$CONF_DIR|g" -e "s|@APP_DIR@|$APP_DIR|g" -e "s|@NODE@|$NODE|g" \
    "$SRC/deploy/victor.service.in" | sudo tee "/etc/systemd/system/$SERVICE.service" >/dev/null
sudo chmod 644 "/etc/systemd/system/$SERVICE.service"
sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE" >/dev/null

say "8. Start"
MISSING="$(cfg '[
  !(c.repoUrl || "").trim() || /your-org\/your-repo/.test(c.repoUrl) ? "repoUrl" : "",
  !(c.allowedSlackUsers || []).length || (c.allowedSlackUsers || []).includes("U0123ABCDEF") ? "allowedSlackUsers" : "",
  ...["slackBotToken", "slackAppToken"].map((k) => ((c.secrets || {})[k] ? "" : "secrets." + k)),
  (c.secrets || {}).anthropicApiKey || (c.secrets || {}).claudeCodeOauthToken ? "" : "secrets.anthropicApiKey",
].filter(Boolean)')"
if [ -n "$MISSING" ] && ! sudo test -s "$CONF_DIR/env"; then
  cat <<NEXT
Not started yet. Still to fill in: $MISSING

  sudoedit $CONFIG
  sudo systemctl restart $SERVICE
  sudo journalctl -u $SERVICE -f
NEXT
else
  sudo systemctl restart "$SERVICE"
  sleep 5
  sudo systemctl --no-pager --lines=15 status "$SERVICE" || true
  printf '\nLogs: sudo journalctl -u %s -f\n' "$SERVICE"
fi
