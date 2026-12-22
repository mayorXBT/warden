#!/usr/bin/env bash
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

: "${ORACLE_CONTRACT_ID:?ORACLE_CONTRACT_ID missing in .env}"
ORACLE_ASSET="${ORACLE_ASSET_SYMBOL:-USTRY}"
PAUSE_FILE="${REPO_ROOT}/watcher/.keepalive.pause"
MAX_AGE_SECS=65

cleanup() {
  rm -f "${PAUSE_FILE}"
  echo "[drill] Resumed oracle keep-alive (removed ${PAUSE_FILE})."
}
trap cleanup EXIT

echo "=== DRILL: Stale Oracle (SEP-40 Feed Timeout) ==="
echo "[drill] Ward:     ${WARD_CONTRACT_ID}"
echo "[drill] Guardian: ${GUARDIAN_CONTRACT_ID}"
echo "[drill] Oracle:   ${ORACLE_CONTRACT_ID} (${ORACLE_ASSET}/USD)"

echo "[drill] Pausing oracle keep-alive via ${PAUSE_FILE}..."
touch "${PAUSE_FILE}"

while true; do
  LAST_JSON="$(stellar contract invoke \
    --id "${ORACLE_CONTRACT_ID}" \
    --source-account "${ADMIN_SECRET}" \
    --network testnet \
    -- lastprice \
    --asset "{\"Other\":\"${ORACLE_ASSET}\"}" 2>/dev/null)"
  LAST_TS="$(echo "${LAST_JSON}" | jq -r '.timestamp // 0')"
  NOW_TS="$(date +%s)"
  AGE=$((NOW_TS - LAST_TS))
  if [ "${AGE}" -ge "${MAX_AGE_SECS}" ]; then
    echo "[drill] Oracle feed is now stale (${AGE}s old > 60s limit)."
    break
  fi
  REMAIN=$((MAX_AGE_SECS - AGE))
  echo "[drill] Waiting for feed to go stale: ${AGE}s old (waiting ~${REMAIN}s)..."
  sleep 5
done

echo "[drill] Running watcher --once to detect stale oracle and report to Guardian..."
npm --prefix "${REPO_ROOT}/watcher" run watch:once

PAUSED="$(ward_read is_paused)"
HOLD_UNTIL="$(ward_read hold_until)"
echo "[drill] Ward paused: ${PAUSED} (hold_until=${HOLD_UNTIL})"
if [ "${PAUSED}" != "true" ]; then
  echo "[drill] ERROR: Ward should be paused after stale oracle trip!" >&2
  exit 1
fi

echo "[drill] Attacker attempting withdraw(50 ${TEST_ASSET_CODE:-WUSDC}) during lockdown..."
if stellar contract invoke \
  --id "${WARD_CONTRACT_ID}" \
  --source-account "${ATTACKER_SECRET}" \
  --network testnet \
  -- withdraw \
  --to "${ATTACKER_PUBLIC}" \
  --amount 500000000 2>&1; then
  echo "[drill] ERROR: Withdraw should have failed during lockdown!" >&2
  exit 1
else
  echo "[drill] PASS: Attacker's withdraw was blocked by the stale-oracle lockdown!"
fi

echo "[drill] PASS: Stale oracle drill complete."
