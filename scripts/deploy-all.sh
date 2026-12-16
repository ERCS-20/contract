#!/usr/bin/env bash
# Sequentially deploy swap → spot → perps → pools.
# Usage:
#   ./scripts/deploy-all.sh
#   ./scripts/deploy-all.sh local_host
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NETWORK="${1:-local_host}"

run() {
  local dir="$1"
  local script="$2"
  echo ""
  echo "==> ${dir}/${script} --network ${NETWORK}"
  (cd "${ROOT}/${dir}" && npx hardhat run "${script}" --network "${NETWORK}")
}

run swap scripts/deploy.js
run spot scripts/deploy.ts
run perps scripts/deploy.ts
run pools scripts/deploy.ts

echo ""
echo "All deploys finished."
