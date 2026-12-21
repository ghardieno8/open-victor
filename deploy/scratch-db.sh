#!/usr/bin/env bash
# Optional step, called by install.sh when scratchDb.enabled is true in the
# config. Creates a Postgres role and database that only the bot uses, and
# writes its URL to $CONF_DIR/env as SCRATCH_DATABASE_URL. The bot passes that
# variable to the agent and to the mainSetup and worktreeSetup commands, which
# is where you point your app at it (for example by writing a .env file).
#
# PSQL is the command that reaches Postgres as a superuser, for example
#   sudo -u postgres psql
#   docker exec -i my-postgres psql -U postgres
# Safe to run again: it keeps the same password.
set -euo pipefail

: "${VICTOR_USER:?}" "${CONF_DIR:?}"
PSQL=${PSQL:-sudo -u postgres psql}
DB_NAME=${DB_NAME:-victor_scratch}
DB_HOST=${DB_HOST:-localhost}
DB_PORT=${DB_PORT:-5432}
DB_EXTENSIONS=${DB_EXTENSIONS:-}
ROLE=$DB_NAME

[[ "$DB_NAME" =~ ^[a-z_][a-z0-9_]*$ ]] || { echo "scratch-db: scratchDb.name must be lower-case letters, digits and underscores" >&2; exit 1; }
for ext in $DB_EXTENSIONS; do
  [[ "$ext" =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo "scratch-db: bad extension name: $ext" >&2; exit 1; }
done

PW_FILE="$CONF_DIR/scratch-db-password"
if ! sudo test -s "$PW_FILE"; then
  openssl rand -hex 24 | sudo tee "$PW_FILE" >/dev/null
  sudo chmod 600 "$PW_FILE"
fi
PW="$(sudo cat "$PW_FILE")"

# shellcheck disable=SC2086  # PSQL is a command line
psql_su() { $PSQL -v ON_ERROR_STOP=1 "$@"; }

psql_su -d postgres >/dev/null <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$ROLE') THEN
    CREATE ROLE $ROLE LOGIN PASSWORD '$PW';
  ELSE
    ALTER ROLE $ROLE LOGIN PASSWORD '$PW';
  END IF;
END \$\$;
SQL
if [ -z "$(psql_su -d postgres -Atc "SELECT 1 FROM pg_database WHERE datname = '$DB_NAME'")" ]; then
  psql_su -d postgres -c "CREATE DATABASE $DB_NAME OWNER $ROLE" >/dev/null
fi
for ext in $DB_EXTENSIONS; do
  psql_su -d "$DB_NAME" -c "CREATE EXTENSION IF NOT EXISTS \"$ext\"" >/dev/null
done

URL="postgresql://$ROLE:$PW@$DB_HOST:$DB_PORT/$DB_NAME"
ENV_FILE="$CONF_DIR/env"
sudo touch "$ENV_FILE"
sudo chmod 600 "$ENV_FILE"
sudo sed -i '/^SCRATCH_DATABASE_URL=/d' "$ENV_FILE"
echo "SCRATCH_DATABASE_URL=$URL" | sudo tee -a "$ENV_FILE" >/dev/null
echo "scratch database ready: postgresql://$ROLE:***@$DB_HOST:$DB_PORT/$DB_NAME (URL written to $ENV_FILE)"
