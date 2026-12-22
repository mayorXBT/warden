#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${REPO_ROOT}/.env"

if [ ! -f "${ENV_FILE}" ]; then
  echo "[deploy] Missing .env. Run ./scripts/fund.sh first." >&2
  exit 1
fi

# shellcheck disable=SC1090
set -a
source "${ENV_FILE}"
set +a

update_env() {
  local key="$1"
  local val="$2"
  if grep -q "^${key}=" "${ENV_FILE}"; then
    sed -i "s|^${key}=.*|${key}=${val}|" "${ENV_FILE}"
  else
    echo "${key}=${val}" >> "${ENV_FILE}"
  fi
}

echo "[deploy] Building Soroban contracts with stellar contract build..."
stellar contract build

GUARDIAN_WASM="${REPO_ROOT}/target/wasm32v1-none/release/guardian.wasm"
WARD_WASM="${REPO_ROOT}/target/wasm32v1-none/release/ward.wasm"

for wasm in "${GUARDIAN_WASM}" "${WARD_WASM}"; do
  if [ ! -f "${wasm}" ]; then
    echo "[deploy] Expected WASM not found: ${wasm}" >&2
    exit 1
  fi
done

echo "[deploy] Deploying Guardian contract to testnet..."
GUARDIAN_ID="$(stellar contract deploy \
  --wasm "${GUARDIAN_WASM}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet)"
echo "[deploy] GUARDIAN_CONTRACT_ID=${GUARDIAN_ID}"

echo "[deploy] Deploying Ward contract to testnet..."
WARD_ID="$(stellar contract deploy \
  --wasm "${WARD_WASM}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet)"
echo "[deploy] WARD_CONTRACT_ID=${WARD_ID}"

echo "[deploy] Initializing Guardian..."
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- init --owner "${ADMIN_PUBLIC}"

echo "[deploy] Allowlisting watcher ${WATCHER_PUBLIC}..."
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- add_watcher --watcher "${WATCHER_PUBLIC}"

echo "[deploy] Initializing Ward (default window: 10 ledgers)..."
stellar contract invoke \
  --id "${WARD_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- init \
  --admin "${ADMIN_PUBLIC}" \
  --guardian "${GUARDIAN_ID}" \
  --default_window 10

echo "[deploy] Registering Ward in Guardian..."
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- register_ward \
  --ward "${WARD_ID}" \
  --admin "${ADMIN_PUBLIC}"

echo "[deploy] Adding tripwire #1 (VaultDrain: >20% in 10 ledgers, hold 10 ledgers)..."
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- add_tripwire \
  --ward "${WARD_ID}" \
  --id 1 \
  --kind 1 \
  --threshold_bps 2000 \
  --window_ledgers 10 \
  --hold_ledgers 10

echo "[deploy] Adding tripwire #2 (AdminChange: hold 10 ledgers)..."
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- add_tripwire \
  --ward "${WARD_ID}" \
  --id 2 \
  --kind 2 \
  --threshold_bps 0 \
  --window_ledgers 0 \
  --hold_ledgers 10

echo "[deploy] Seeding demo Ward balances (admin: 600, attacker: 400 -> TVL 1000)..."
stellar contract invoke \
  --id "${WARD_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- deposit --from "${ADMIN_PUBLIC}" --amount 600

stellar contract invoke \
  --id "${WARD_ID}" \
  --source-account "${ATTACKER_SECRET}" \
  --network testnet \
  -- deposit --from "${ATTACKER_PUBLIC}" --amount 400

update_env "GUARDIAN_CONTRACT_ID" "${GUARDIAN_ID}"
update_env "WARD_CONTRACT_ID" "${WARD_ID}"

mkdir -p "${REPO_ROOT}/dashboard/public"
cat > "${REPO_ROOT}/dashboard/public/config.json" <<EOF
{
  "network": "testnet",
  "rpcUrl": "${STELLAR_RPC_URL:-https://soroban-testnet.stellar.org}",
  "networkPassphrase": "${STELLAR_NETWORK_PASSPHRASE:-Test SDF Network ; September 2015}",
  "explorerUrl": "${STELLAR_EXPLORER_URL:-https://stellar.expert/explorer/testnet}",
  "guardianContractId": "${GUARDIAN_ID}",
  "wardContractId": "${WARD_ID}",
  "adminPublic": "${ADMIN_PUBLIC}",
  "watcherPublic": "${WATCHER_PUBLIC}",
  "attackerPublic": "${ATTACKER_PUBLIC}"
}
EOF

echo "[deploy] Done! Updated .env and dashboard/public/config.json."
echo "[deploy]   GUARDIAN_CONTRACT_ID=${GUARDIAN_ID}"
echo "[deploy]   WARD_CONTRACT_ID=${WARD_ID}"
