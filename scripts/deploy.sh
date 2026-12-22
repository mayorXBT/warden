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

: "${ADMIN_SECRET:?ADMIN_SECRET missing in .env}"
: "${ADMIN_PUBLIC:?ADMIN_PUBLIC missing in .env}"
: "${WATCHER_PUBLIC:?WATCHER_PUBLIC missing in .env}"
: "${ATTACKER_SECRET:?ATTACKER_SECRET missing in .env}"
: "${ATTACKER_PUBLIC:?ATTACKER_PUBLIC missing in .env}"
: "${ISSUER_SECRET:?ISSUER_SECRET missing in .env}"
: "${ISSUER_PUBLIC:?ISSUER_PUBLIC missing in .env}"

ASSET_CODE="${TEST_ASSET_CODE:-WUSDC}"
ORACLE_ASSET="${ORACLE_ASSET_SYMBOL:-USTRY}"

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
ORACLE_WASM="${REPO_ROOT}/target/wasm32v1-none/release/oracle.wasm"

for wasm in "${GUARDIAN_WASM}" "${WARD_WASM}" "${ORACLE_WASM}"; do
  if [ ! -f "${wasm}" ]; then
    echo "[deploy] Expected WASM not found: ${wasm}" >&2
    exit 1
  fi
done

echo "[deploy] Deploying Stellar Asset Contract (SAC) for ${ASSET_CODE}:${ISSUER_PUBLIC}..."
TOKEN_ID="$(stellar contract asset deploy \
  --asset "${ASSET_CODE}:${ISSUER_PUBLIC}" \
  --source-account "${ISSUER_SECRET}" \
  --network testnet 2>/dev/null || \
  stellar contract id asset --asset "${ASSET_CODE}:${ISSUER_PUBLIC}" --network testnet)"
echo "[deploy] TOKEN_CONTRACT_ID=${TOKEN_ID}"

echo "[deploy] Deploying Guardian contract to testnet..."
GUARDIAN_ID="$(stellar contract deploy \
  --wasm "${GUARDIAN_WASM}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet)"
echo "[deploy] GUARDIAN_CONTRACT_ID=${GUARDIAN_ID}"

echo "[deploy] Deploying SEP-40 demo Oracle contract to testnet..."
ORACLE_ID="$(stellar contract deploy \
  --wasm "${ORACLE_WASM}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet)"
echo "[deploy] ORACLE_CONTRACT_ID=${ORACLE_ID}"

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

echo "[deploy] Initializing SEP-40 Oracle (base USD, 14 decimals, 300s resolution)..."
stellar contract invoke \
  --id "${ORACLE_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- init \
  --admin "${ADMIN_PUBLIC}" \
  --base '{"Other":"USD"}' \
  --decimals 14 \
  --resolution 300

echo "[deploy] Pushing baseline ${ORACLE_ASSET} price (1.00000000000000)..."
stellar contract invoke \
  --id "${ORACLE_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- push_price \
  --asset "{\"Other\":\"${ORACLE_ASSET}\"}" \
  --price 100000000000000

echo "[deploy] Initializing Ward with SAC token ${TOKEN_ID}..."
stellar contract invoke \
  --id "${WARD_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- init \
  --admin "${ADMIN_PUBLIC}" \
  --guardian "${GUARDIAN_ID}" \
  --token "${TOKEN_ID}" \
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

echo "[deploy] Adding tripwire #3 (OracleDeviation: ${ORACLE_ASSET} >20% in 10 ledgers, hold 10 ledgers)..."
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- add_oracle_tripwire \
  --ward "${WARD_ID}" \
  --id 3 \
  --kind 3 \
  --oracle "${ORACLE_ID}" \
  --asset_symbol "${ORACLE_ASSET}" \
  --threshold_bps 2000 \
  --window_ledgers 10 \
  --hold_ledgers 10

echo "[deploy] Adding tripwire #4 (OracleStale: ${ORACLE_ASSET} >12 ledgers / 60s, hold 10 ledgers)..."
stellar contract invoke \
  --id "${GUARDIAN_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- add_oracle_tripwire \
  --ward "${WARD_ID}" \
  --id 4 \
  --kind 4 \
  --oracle "${ORACLE_ID}" \
  --asset_symbol "${ORACLE_ASSET}" \
  --threshold_bps 0 \
  --window_ledgers 12 \
  --hold_ledgers 10

echo "[deploy] Seeding Ward with real ${ASSET_CODE} (admin: 600, attacker: 400 -> TVL 1000 ${ASSET_CODE})..."
stellar contract invoke \
  --id "${WARD_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- deposit --from "${ADMIN_PUBLIC}" --amount 6000000000

stellar contract invoke \
  --id "${WARD_ID}" \
  --source-account "${ATTACKER_SECRET}" \
  --network testnet \
  -- deposit --from "${ATTACKER_PUBLIC}" --amount 4000000000

update_env "TOKEN_CONTRACT_ID" "${TOKEN_ID}"
update_env "GUARDIAN_CONTRACT_ID" "${GUARDIAN_ID}"
update_env "ORACLE_CONTRACT_ID" "${ORACLE_ID}"
update_env "WARD_CONTRACT_ID" "${WARD_ID}"

DEPLOY_LEDGER="$(curl -fsSL -X POST "${STELLAR_RPC_URL:-https://soroban-testnet.stellar.org}" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' | jq -r '.result.sequence // 0')"

mkdir -p "${REPO_ROOT}/dashboard/public"
cat > "${REPO_ROOT}/dashboard/public/config.json" <<EOF
{
  "network": "testnet",
  "rpcUrl": "${STELLAR_RPC_URL:-https://soroban-testnet.stellar.org}",
  "networkPassphrase": "${STELLAR_NETWORK_PASSPHRASE:-Test SDF Network ; September 2015}",
  "explorerUrl": "${STELLAR_EXPLORER_URL:-https://stellar.expert/explorer/testnet}",
  "assetCode": "${ASSET_CODE}",
  "oracleAssetSymbol": "${ORACLE_ASSET}",
  "tokenContractId": "${TOKEN_ID}",
  "guardianContractId": "${GUARDIAN_ID}",
  "oracleContractId": "${ORACLE_ID}",
  "wardContractId": "${WARD_ID}",
  "adminPublic": "${ADMIN_PUBLIC}",
  "watcherPublic": "${WATCHER_PUBLIC}",
  "attackerPublic": "${ATTACKER_PUBLIC}",
  "deployLedger": ${DEPLOY_LEDGER}
}
EOF

echo "[deploy] Done!"
echo "[deploy]   TOKEN_CONTRACT_ID=${TOKEN_ID}"
echo "[deploy]   GUARDIAN_CONTRACT_ID=${GUARDIAN_ID}"
echo "[deploy]   ORACLE_CONTRACT_ID=${ORACLE_ID}"
echo "[deploy]   WARD_CONTRACT_ID=${WARD_ID}"
