#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="$ROOT/artifacts-app"
OUT_BIN="${OUT_BIN:-$ROOT/bin/artifacts-server}"

echo "[1/2] Building frontend SPA..."
(cd "$APP_DIR/frontend" && npm run build)

echo "[2/2] Building Go static binary (linux/amd64) -> $OUT_BIN"
mkdir -p "$(dirname "$OUT_BIN")"
(cd "$APP_DIR" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o "$OUT_BIN" ./cmd/artifacts-server)
ls -lh "$OUT_BIN"
