#!/usr/bin/env bash
# Local dev mode: test players enabled, loopback URL only.
set -euo pipefail
cd "$(dirname "$0")/.."
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 26 ? 0 : 1)' || { echo "Node 26+ needed (found $(node -v)); run: nvm use" >&2; exit 1; }
set -a
if [ -f ./.env ]; then source <(tr -d '\r' < ./.env); fi # tr tolerates CRLF files
set +a
export PUBLIC_URL="http://127.0.0.1:${PORT:-3000}"
export DEV_MODE=1
export APP_VERSION="$(git describe --tags --always --dirty 2>/dev/null || echo dev)"
exec node src/server.js
