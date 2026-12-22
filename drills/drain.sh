#!/usr/bin/env bash
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

echo "=== DRILL: Vault Drain Attack ==="
echo "[drill] Ward:     ${WARD_CONTRACT_ID}"
echo "[drill] Guardian: ${GUARDIAN_CONTRACT_ID}"
echo "[drill] Pre-attack TVL:      $(ward_read tvl)"
echo "[drill] Pre-attack attacker: $(ward_read balance_of --user "${ATTACKER_PUBLIC}")"
echo "[drill] Pre-attack paused:   $(ward_read is_paused)"

ATTACK_START="$(get_latest_ledger)"
echo "[drill] Attack starts at ledger ${ATTACK_START}. Attacker withdrawing 300 (30% of TVL > 20% threshold)..."

stellar contract invoke \
  --id "${WARD_CONTRACT_ID}" \
  --source-account "${ATTACKER_SECRET}" \
  --network testnet \
  -- withdraw \
  --to "${ATTACKER_PUBLIC}" \
  --amount 300

echo "[drill] Post-withdraw TVL:         $(ward_read tvl)"
echo "[drill] Post-withdraw outflow(10L): $(ward_read outflow_in_window --window_ledgers 10)"

echo "[drill] Running watcher --once to detect drain and report to Guardian..."
npm --prefix "${REPO_ROOT}/watcher" run watch:once

LOCKDOWN_LEDGER="$(get_latest_ledger)"
PAUSED="$(ward_read is_paused)"
HOLD_UNTIL="$(ward_read hold_until)"
echo "[drill] Ward paused: ${PAUSED} (hold_until=${HOLD_UNTIL}, detected within ~$((LOCKDOWN_LEDGER - ATTACK_START)) ledgers)"

if [ "${PAUSED}" != "true" ]; then
  echo "[drill] ERROR: Ward should be paused after drain!" >&2
  exit 1
fi

echo "[drill] Attacker attempting a SECOND withdraw(50) while Ward is in lockdown..."
if stellar contract invoke \
  --id "${WARD_CONTRACT_ID}" \
  --source-account "${ATTACKER_SECRET}" \
  --network testnet \
  -- withdraw \
  --to "${ATTACKER_PUBLIC}" \
  --amount 50 2>&1; then
  echo "[drill] ERROR: Second withdraw should have failed!" >&2
  exit 1
else
  echo "[drill] PASS: Attacker's next withdraw was blocked by the lockdown!"
fi

echo "[drill] Re-funding watcher duplicate report test during hold..."
stellar contract invoke \
  --id "${GUARDIAN_CONTRACT_ID}" \
  --source-account "${WATCHER_SECRET}" \
  --network testnet \
  -- report \
  --watcher "${WATCHER_PUBLIC}" \
  --ward "${WARD_CONTRACT_ID}" \
  --tripwire_id 1
echo "[drill] PASS: Drain drill complete."
