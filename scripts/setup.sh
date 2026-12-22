#!/usr/bin/env bash
set -euo pipefail

STELLAR_CLI_VERSION="30.0.1"
WASM_TARGET="wasm32v1-none"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "[setup] Repo root: ${REPO_ROOT}"

# 1. Rust & wasm target
if ! command -v rustc >/dev/null 2>&1 || ! command -v cargo >/dev/null 2>&1; then
  echo "[setup] Installing Rust via rustup..."
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable
  # shellcheck disable=SC1091
  source "${HOME}/.cargo/env"
fi

echo "[setup] Rust: $(rustc --version)"
if ! rustup target list --installed | grep -qx "${WASM_TARGET}"; then
  echo "[setup] Adding target ${WASM_TARGET}..."
  rustup target add "${WASM_TARGET}"
else
  echo "[setup] Target ${WASM_TARGET} already installed"
fi

# 2. Stellar CLI 30.0.1
NEED_STELLAR=1
if command -v stellar >/dev/null 2>&1; then
  CURRENT_STELLAR="$(stellar --version 2>/dev/null | head -n1 || true)"
  if echo "${CURRENT_STELLAR}" | grep -q "${STELLAR_CLI_VERSION}"; then
    echo "[setup] Stellar CLI already at ${CURRENT_STELLAR}"
    NEED_STELLAR=0
  else
    echo "[setup] Found ${CURRENT_STELLAR}, installing ${STELLAR_CLI_VERSION}..."
  fi
fi

if [ "${NEED_STELLAR}" -eq 1 ]; then
  ARCH="$(uname -m)"
  case "${ARCH}" in
    x86_64)  PLATFORM="x86_64-unknown-linux-gnu" ;;
    aarch64|arm64) PLATFORM="aarch64-unknown-linux-gnu" ;;
    *) echo "[setup] Unsupported architecture: ${ARCH}" >&2; exit 1 ;;
  esac

  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "${TMP_DIR}"' EXIT
  TAR_URL="https://github.com/stellar/stellar-cli/releases/download/v${STELLAR_CLI_VERSION}/stellar-cli-${STELLAR_CLI_VERSION}-${PLATFORM}.tar.gz"
  echo "[setup] Downloading ${TAR_URL}..."
  curl -fsSL "${TAR_URL}" -o "${TMP_DIR}/stellar-cli.tar.gz"
  tar -xzf "${TMP_DIR}/stellar-cli.tar.gz" -C "${TMP_DIR}"

  BIN_PATH="$(find "${TMP_DIR}" -type f -name stellar | head -n1)"
  if [ -z "${BIN_PATH}" ]; then
    echo "[setup] Could not find stellar binary in archive" >&2
    exit 1
  fi

  INSTALL_DIR="${HOME}/.local/bin"
  mkdir -p "${INSTALL_DIR}"
  install -m 0755 "${BIN_PATH}" "${INSTALL_DIR}/stellar"

  if [ -w /usr/local/bin ]; then
    install -m 0755 "${BIN_PATH}" /usr/local/bin/stellar
  elif command -v sudo >/dev/null 2>&1; then
    sudo install -m 0755 "${BIN_PATH}" /usr/local/bin/stellar || true
  fi

  export PATH="${INSTALL_DIR}:/usr/local/bin:${PATH}"
  echo "[setup] Installed: $(stellar --version | head -n1)"
fi

# 3. Node.js check
if ! command -v node >/dev/null 2>&1; then
  echo "[setup] Node.js not found. Please install Node.js 20+ (e.g. via nvm or nodesource)." >&2
  exit 1
fi
echo "[setup] Node: $(node --version), npm: $(npm --version)"

# 4. Configure testnet network alias in stellar CLI
if ! stellar network ls 2>/dev/null | grep -qx "testnet"; then
  stellar network add --global testnet \
    --rpc-url https://soroban-testnet.stellar.org \
    --network-passphrase "Test SDF Network ; September 2015" || true
fi

# 5. Install JS dependencies if package.json files are present
for dir in watcher dashboard; do
  if [ -f "${REPO_ROOT}/${dir}/package.json" ]; then
    echo "[setup] Installing npm dependencies in ${dir}/..."
    npm --prefix "${REPO_ROOT}/${dir}" install --no-audit --no-fund
  fi
done

echo "[setup] Done."
