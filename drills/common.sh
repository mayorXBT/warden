#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${REPO_ROOT}/.env"

if [ ! -f "${ENV_FILE}" ]; then
  echo "[drill] Missing .env. Run ./scripts/fund.sh and ./scripts/deploy.sh first." >&2
  exit 1
fi

# shellcheck disable=SC1090
set -a
source "${ENV_FILE}"
set +a

: "${WARD_CONTRACT_ID:?WARD_CONTRACT_ID missing in .env}"
: "${GUARDIAN_CONTRACT_ID:?GUARDIAN_CONTRACT_ID missing in .env}"
: "${ADMIN_SECRET:?ADMIN_SECRET missing in .env}"
: "${ADMIN_PUBLIC:?ADMIN_PUBLIC missing in .env}"
: "${WATCHER_SECRET:?WATCHER_SECRET missing in .env}"
: "${WATCHER_PUBLIC:?WATCHER_PUBLIC missing in .env}"
: "${ATTACKER_SECRET:?ATTACKER_SECRET missing in .env}"
: "${ATTACKER_PUBLIC:?ATTACKER_PUBLIC missing in .env}"

EXPLORER="${STELLAR_EXPLORER_URL:-https://stellar.expert/explorer/testnet}"
RPC_URL="${STELLAR_RPC_URL:-https://soroban-testnet.stellar.org}"

get_latest_ledger() {
  curl -fsSL -X POST "${RPC_URL}" \
    -H "Content-Type: application/json" \
    -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' | jq -r '.result.sequence'
}

wait_for_ledger() {
  local target="$1"
  while true; do
    local current
    current="$(get_latest_ledger)"
    if [ "${current}" -ge "${target}" ]; then
      echo "[drill] Reached ledger ${current} (target ${target})"
      return 0
    fi
    echo "[drill] Waiting for hold to expire: current ledger ${current} < ${target}..."
    sleep 5
  done
}

ward_read() {
  stellar contract invoke \
    --id "${WARD_CONTRACT_ID}" \
    --source-account "${ADMIN_SECRET}" \
    --network testnet \
    -- "$@" 2>/dev/null
}

guardian_read() {
  stellar contract invoke \
    --id "${GUARDIAN_CONTRACT_ID}" \
    --source-account "${ADMIN_SECRET}" \
    --network testnet \
    -- "$@" 2>/dev/null
}
