#!/usr/bin/env bash
# Start (or stop) all PayFlow services locally without Docker.
# Usage: ./scripts/run-local.sh        start everything
#        ./scripts/run-local.sh stop   stop everything
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOGS="$ROOT/logs"
PIDS="$LOGS/pids"
mkdir -p "$LOGS"

if [[ "${1:-}" == "stop" ]]; then
  [[ -f "$PIDS" ]] && xargs kill < "$PIDS" 2>/dev/null || true
  rm -f "$PIDS"
  echo "stopped"
  exit 0
fi

export JWT_SECRET="${JWT_SECRET:-local-dev-secret-change-me}"
export REDIS_URL="${REDIS_URL:-redis://localhost:6379}"
export AUTH_SERVICE_URL=http://localhost:4001
export ACCOUNT_SERVICE_URL=http://localhost:4002
export PAYMENT_SERVICE_URL=http://localhost:4003
export NOTIFICATION_SERVICE_URL=http://localhost:4004
: > "$PIDS"

start() { # name, dir, command...
  local name=$1 dir=$2; shift 2
  (cd "$dir" && exec "$@") > "$LOGS/$name.log" 2>&1 &
  echo $! >> "$PIDS"
  echo "started $name (log: logs/$name.log)"
}

DATABASE_URL=postgresql://accounts_user:accounts_pass@localhost:5432/accounts_db \
  start account-service "$ROOT/services/account-service/src" ../.venv/bin/uvicorn main:app --port 4002
DATABASE_URL=postgres://auth_user:auth_pass@localhost:5432/auth_db \
  start auth-service "$ROOT/services/auth-service" node src/index.js
DATABASE_URL=postgres://payments_user:payments_pass@localhost:5432/payments_db \
  start payment-service "$ROOT/services/payment-service" node src/index.js
start notification-service "$ROOT/services/notification-service" ./notification-service
FRONTEND_DIR="$ROOT/frontend" \
  start api-gateway "$ROOT/services/api-gateway" node src/index.js

sleep 3
for port in 4001 4002 4003 4004 8080; do
  printf '%s  ' "$port"; curl -s "localhost:$port/ready" || printf 'not ready (check logs/)'; echo
done
echo "Open http://localhost:8080"
