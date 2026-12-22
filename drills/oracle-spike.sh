#!/usr/bin/env bash
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

: "${ORACLE_CONTRACT_ID:?ORACLE_CONTRACT_ID missing in .env}"
ORACLE_ASSET="${ORACLE_ASSET_SYMBOL:-USTRY}"

echo "=== DRILL: Oracle Price Spike (SEP-40 Manipulation) ==="
echo "[drill] Ward:     ${WARD_CONTRACT_ID}"
echo "[drill] Guardian: ${GUARDIAN_CONTRACT_ID}"
echo "[drill] Oracle:   ${ORACLE_CONTRACT_ID} (${ORACLE_ASSET}/USD)"
echo "[drill] Current paused: $(ward_read is_paused)"

echo "[drill] Step 1: Pushing fresh baseline price (1.00 USD)..."
stellar contract invoke \
  --id "${ORACLE_CONTRACT_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- push_price \
  --asset "{\"Other\":\"${ORACLE_ASSET}\"}" \
  --price 100000000000000

echo "[drill] Step 2: Fake oracle report when price is flat (must be REJECTED)..."
stellar contract invoke \
  --id "${GUARDIAN_CONTRACT_ID}" \
  --source-account "${WATCHER_SECRET}" \
  --network testnet \
  -- report \
  --watcher "${WATCHER_PUBLIC}" \
  --ward "${WARD_CONTRACT_ID}" \
  --tripwire_id 3

PAUSED_AFTER_FAKE="$(ward_read is_paused)"
echo "[drill] Ward paused after fake oracle report: ${PAUSED_AFTER_FAKE}"
if [ "${PAUSED_AFTER_FAKE}" != "false" ]; then
  echo "[drill] ERROR: Ward should NOT be paused after fake oracle report!" >&2
  exit 1
fi

ATTACK_START="$(get_latest_ledger)"
echo "[drill] Step 3: Pushing manipulated 10x price spike (10.00 USD) at ledger ${ATTACK_START}..."
stellar contract invoke \
  --id "${ORACLE_CONTRACT_ID}" \
  --source-account "${ADMIN_SECRET}" \
  --network testnet \
  -- push_price \
  --asset "{\"Other\":\"${ORACLE_ASSET}\"}" \
  --price 1000000000000000

echo "[drill] Step 4: Running watcher --once to detect spike and report to Guardian..."
npm --prefix "${REPO_ROOT}/watcher" run watch:once

LOCKDOWN_LEDGER="$(get_latest_ledger)"
PAUSED="$(ward_read is_paused)"
HOLD_UNTIL="$(ward_read hold_until)"
echo "[drill] Ward paused: ${PAUSED} (hold_until=${HOLD_UNTIL}, elapsed ~$((LOCKDOWN_LEDGER - ATTACK_START)) ledgers)"
if [ "${PAUSED}" != "true" ]; then
  echo "[drill] ERROR: Ward should be paused after 10x oracle spike!" >&2
  exit 1
fi

echo "[drill] Step 5: Attacker attempting withdraw(50 ${TEST_ASSET_CODE:-WUSDC}) during lockdown..."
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
  echo "[drill] PASS: Attacker's withdraw was blocked by the lockdown!"
fi

echo "[drill] PASS: Oracle spike drill complete."
