#!/usr/bin/env bash
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

echo "=== DRILL: Admin Takeover Attack ==="
echo "[drill] Registered admin: ${ADMIN_PUBLIC}"
echo "[drill] Current admin:    $(ward_read admin)"
echo "[drill] Current paused:   $(ward_read is_paused)"

echo "[drill] Simulating unauthorized admin transfer to attacker (${ATTACKER_PUBLIC})..."
stellar contract invoke \
  --id "${WARD_CONTRACT_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- set_admin \
  --new_admin "${ATTACKER_PUBLIC}"

echo "[drill] Running watcher --once to detect admin change and report to Guardian..."
npm --prefix "${REPO_ROOT}/watcher" run watch:once

PAUSED="$(ward_read is_paused)"
HOLD_UNTIL="$(ward_read hold_until)"
echo "[drill] Ward paused: ${PAUSED} (hold_until=${HOLD_UNTIL})"
if [ "${PAUSED}" != "true" ]; then
  echo "[drill] ERROR: Ward should be paused after admin change!" >&2
  exit 1
fi

echo "[drill] Restoring admin key back to registered admin (${ADMIN_PUBLIC}) so all_clear can run after hold..."
stellar contract invoke \
  --id "${WARD_CONTRACT_ID}" \
  --source-account "${ATTACKER_SECRET}" \
  --network testnet \
  -- set_admin \
  --new_admin "${ADMIN_PUBLIC}"

echo "[drill] PASS: Admin-takeover drill complete."
