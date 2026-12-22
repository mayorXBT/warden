#!/usr/bin/env bash
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

echo "=== DRILL: Fake Report (Guardian On-Chain Re-Check) ==="
echo "[drill] Ward:     ${WARD_CONTRACT_ID}"
echo "[drill] Guardian: ${GUARDIAN_CONTRACT_ID}"
echo "[drill] Current paused state: $(ward_read is_paused)"
echo "[drill] Current TVL:          $(ward_read tvl)"
echo "[drill] Current outflow(10L): $(ward_read outflow_in_window --window_ledgers 10)"

echo "[drill] Watcher submitting FALSE report for tripwire #1 (VaultDrain)..."
OUT="$(stellar contract invoke \
  --id "${GUARDIAN_CONTRACT_ID}" \
  --source-account "${WATCHER_SECRET}" \
  --network testnet \
  -- report \
  --watcher "${WATCHER_PUBLIC}" \
  --ward "${WARD_CONTRACT_ID}" \
  --tripwire_id 1 2>&1)"
echo "${OUT}"

PAUSED="$(ward_read is_paused)"
echo "[drill] Ward paused state after fake report: ${PAUSED}"
if [ "${PAUSED}" != "false" ]; then
  echo "[drill] ERROR: Ward should NOT be paused after fake report!" >&2
  exit 1
fi
echo "[drill] PASS: Guardian re-checked on-chain state, rejected the fake report, and kept the Ward open."
