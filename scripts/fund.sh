#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${REPO_ROOT}/.env"

if [ ! -f "${ENV_FILE}" ]; then
  cp "${REPO_ROOT}/.env.example" "${ENV_FILE}"
  echo "[fund] Created .env from .env.example"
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

ensure_account() {
  local label="$1"
  local pub_var="${label}_PUBLIC"
  local sec_var="${label}_SECRET"
  local alias="warden-${label,,}"

  local pub="${!pub_var:-}"
  local sec="${!sec_var:-}"

  if [ -z "${pub}" ] || [ -z "${sec}" ]; then
    echo "[fund] Generating keypair for ${label} (${alias})..."
    stellar keys generate --overwrite "${alias}" >/dev/null
    pub="$(stellar keys address "${alias}")"
    sec="$(stellar keys show "${alias}")"
    update_env "${pub_var}" "${pub}"
    update_env "${sec_var}" "${sec}"
  else
    echo "[fund] Using existing ${label} key (${pub})"
    if ! stellar keys address "${alias}" >/dev/null 2>&1; then
      printf '%s' "${sec}" | stellar keys add "${alias}" --secret-key >/dev/null 2>&1 || true
    fi
  fi

  echo "[fund] Funding ${label} (${pub}) via Friendbot..."
  local resp
  resp="$(curl -fsSL "https://friendbot.stellar.org/?addr=${pub}" 2>&1 || true)"
  if echo "${resp}" | grep -q '"successful":true'; then
    echo "[fund] Funded ${label}"
  elif echo "${resp}" | grep -q 'createAccountAlreadyExist'; then
    echo "[fund] ${label} already funded"
  else
    if curl -fsSL "https://horizon-testnet.stellar.org/accounts/${pub}" >/dev/null 2>&1; then
      echo "[fund] ${label} already active on testnet"
    else
      echo "[fund] Warning: Friendbot response for ${label}: ${resp}" >&2
    fi
  fi
}

ensure_account "ADMIN"
ensure_account "WATCHER"
ensure_account "ATTACKER"
ensure_account "ISSUER"

# Reload .env so newly generated keys are exported for asset funding
set -a
source "${ENV_FILE}"
set +a

if [ -d "${REPO_ROOT}/watcher/node_modules/@stellar/stellar-sdk" ]; then
  echo "[fund] Opening trustlines and funding ${TEST_ASSET_CODE:-WUSDC}..."
  node "${REPO_ROOT}/watcher/src/fund-asset.mjs"
else
  echo "[fund] Skipping ${TEST_ASSET_CODE:-WUSDC} funding (run ./scripts/setup.sh first to install watcher deps)."
fi

echo "[fund] Done. Keys saved to .env (gitignored)."
