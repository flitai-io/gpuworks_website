#!/usr/bin/env bash
set -euo pipefail

# Build artifacts-server locally and deploy to mirror1 (/home/zstack/gpuworks-site).
HOST="${HOST:-mirror1}"
REMOTE_DIR="${REMOTE_DIR:-/home/zstack/gpuworks-site}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

"$ROOT/deploy/build-artifacts-app.sh"

echo "[deploy] Uploading binary to $HOST:$REMOTE_DIR/bin/artifacts-server.new"
ssh "$HOST" "mkdir -p '$REMOTE_DIR/bin'"
scp "$ROOT/bin/artifacts-server" "$HOST:$REMOTE_DIR/bin/artifacts-server.new"

echo "[deploy] Installing binary, systemd unit, and reloading Caddy on $HOST"
ssh "$HOST" "bash -s" <<EOF
set -euo pipefail
cd "$REMOTE_DIR"
mv bin/artifacts-server.new bin/artifacts-server
chmod 0755 bin/artifacts-server

sudo -n install -m 0644 deploy/gpuworks-artifacts.service /etc/systemd/system/gpuworks-artifacts.service
sudo -n systemctl daemon-reload

# Disable legacy hourly static Hugo timer if still active
if systemctl is-enabled gpuworks-site-artifacts.timer >/dev/null 2>&1; then
  sudo -n systemctl disable --now gpuworks-site-artifacts.timer || true
fi

sudo -n systemctl enable gpuworks-artifacts.service
sudo -n systemctl restart gpuworks-artifacts.service

# Wait briefly for healthz
for i in \$(seq 1 30); do
  if curl -fsS http://127.0.0.1:8791/healthz >/dev/null 2>&1; then
    echo "artifacts-server healthy:"
    curl -s http://127.0.0.1:8791/healthz
    echo ""
    break
  fi
  sleep 1
done

sudo -n caddy validate --config /etc/caddy/Caddyfile
sudo -n systemctl reload caddy
EOF
