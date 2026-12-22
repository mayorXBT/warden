#!/usr/bin/env bash
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

echo "=== DRILL: All Clear (Unpause After Hold) ==="
HOLD_UNTIL="$(ward_read hold_until)"
echo "[drill] Current paused: $(ward_read is_paused), hold_until: ${HOLD_UNTIL}"

if [ "${HOLD_UNTIL}" -gt 0 ]; then
  wait_for_ledger "${HOLD_UNTIL}"
fi

echo "[drill] Admin calling guardian.all_clear(${WARD_CONTRACT_ID})..."
stellar contract invoke \
  --id "${GUARDIAN_CONTRACT_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- all_clear \
  --ward "${WARD_CONTRACT_ID}"

PAUSED="$(ward_read is_paused)"
echo "[drill] Ward paused after all_clear: ${PAUSED}"
if [ "${PAUSED}" != "false" ]; then
  echo "[drill] ERROR: Ward should be unpaused after all_clear!" >&2
  exit 1
fi
echo "[drill] PASS: All clear succeeded and Ward is open again."
