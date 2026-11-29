#!/usr/bin/env bash
# Builds and deploys the globe-wallet and token-wrapper contracts to the
# local `stellar/quickstart` network started with:
#   docker compose --profile local up -d stellar
# (see ../../docker-compose.yml), and records the resulting contract IDs in
# deployments/local.json so backend/.env or the local E2E suite (#232) can
# point GLOBE_WALLET_CONTRACT_ID at a real local deployment instead of testnet
# (issues #109, #232).
#
# The globe-wallet admin is bound atomically at deploy time via the
# contract's `__constructor` (issue #262): the admin is a constructor argument
# of the same transaction that creates the contract, so there is no separate,
# front-runnable initialization call. After deploying, the script reads
# `admin()` back and aborts on mismatch.
#
# Requires: stellar CLI >= 25.2 (or set SOROBAN_CLI), the wasm32v1-none Rust
# target, and curl. The deployer identity defaults to a generated, Friendbot-
# funded `local-deployer` key; set IDENTITY to use another stellar-cli
# identity.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONTRACT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

HORIZON_URL="${HORIZON_URL:-http://localhost:8000}"
RPC_URL="${RPC_URL:-${HORIZON_URL}/soroban/rpc}"
FRIENDBOT_URL="${FRIENDBOT_URL:-${HORIZON_URL}/friendbot}"
NETWORK_PASSPHRASE="${NETWORK_PASSPHRASE:-Standalone Network ; February 2017}"
IDENTITY="${IDENTITY:-local-deployer}"
WAIT_ATTEMPTS="${WAIT_ATTEMPTS:-90}"
SKIP_BUILD="${SKIP_BUILD:-0}"

for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

if [ -n "${SOROBAN_CLI:-}" ]; then
  CLI="$SOROBAN_CLI"
elif command -v stellar >/dev/null 2>&1; then
  CLI="stellar"
else
  CLI="soroban"
fi

if ! command -v "$CLI" >/dev/null 2>&1; then
  echo "ERROR: '$CLI' CLI not found on PATH. Install stellar-cli or set SOROBAN_CLI." >&2
  exit 1
fi

echo "==> Waiting for local Stellar Horizon ($HORIZON_URL) and Soroban RPC ($RPC_URL)"
READY=0
for attempt in $(seq 1 "$WAIT_ATTEMPTS"); do
  if curl -sf "${HORIZON_URL}/" >/dev/null 2>&1; then
    RPC_HEALTH="$(curl -sf -X POST "$RPC_URL" \
      -H "Content-Type: application/json" \
      -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' 2>/dev/null || true)"
    if echo "$RPC_HEALTH" | grep -q '"healthy"'; then
      READY=1
      break
    fi
  fi
  if [ $((attempt % 10)) -eq 0 ]; then
    echo "    still waiting (${attempt}/${WAIT_ATTEMPTS})..."
  fi
  sleep 2
done

if [ "$READY" -ne 1 ]; then
  echo "ERROR: Local Stellar quickstart did not become healthy after $((WAIT_ATTEMPTS * 2))s." >&2
  exit 1
fi
echo "==> Local Stellar quickstart is healthy."

if [ "$SKIP_BUILD" != "1" ]; then
  # soroban-sdk >= 25 must be built by stellar-cli (wasm32v1-none); the SDK's
  # build script refuses a plain `cargo build` for wasm.
  echo "==> Building contracts (stellar contract build)"
  "$CLI" contract build --manifest-path "$CONTRACT_DIR/Cargo.toml"
else
  echo "==> Skipping contract build (--skip-build)"
fi

echo "==> Ensuring deployer identity '$IDENTITY' exists and is funded"
if ! "$CLI" keys address "$IDENTITY" >/dev/null 2>&1; then
  "$CLI" keys generate "$IDENTITY"
fi
DEPLOYER_ADDRESS="$("$CLI" keys address "$IDENTITY")"

FUNDED=0
for _ in $(seq 1 15); do
  if curl -sf "${FRIENDBOT_URL}?addr=${DEPLOYER_ADDRESS}" >/dev/null 2>&1 \
    || curl -sf "${HORIZON_URL}/accounts/${DEPLOYER_ADDRESS}" >/dev/null 2>&1; then
    FUNDED=1
    break
  fi
  sleep 2
done

if [ "$FUNDED" -ne 1 ]; then
  echo "ERROR: Failed to fund deployer account ${DEPLOYER_ADDRESS} via Friendbot." >&2
  exit 1
fi

find_wasm() {
  local name="$1" dir
  for dir in wasm32v1-none wasm32-unknown-unknown; do
    if [ -f "$CONTRACT_DIR/target/$dir/release/$name.wasm" ]; then
      echo "$CONTRACT_DIR/target/$dir/release/$name.wasm"
      return 0
    fi
  done
  echo "ERROR: Built WASM $name.wasm not found under $CONTRACT_DIR/target (run without --skip-build)" >&2
  exit 1
}

# deploy <wasm> [-- constructor args...]
deploy() {
  local wasm_path="$1"
  shift
  "$CLI" contract deploy \
    --wasm "$wasm_path" \
    --source "$IDENTITY" \
    --rpc-url "$RPC_URL" \
    --network-passphrase "$NETWORK_PASSPHRASE" \
    "$@" \
    | tail -1
}

invoke() {
  local id="$1"
  shift
  "$CLI" contract invoke \
    --id "$id" \
    --source "$IDENTITY" \
    --rpc-url "$RPC_URL" \
    --network-passphrase "$NETWORK_PASSPHRASE" \
    -- "$@"
}

GLOBE_WALLET_WASM="$(find_wasm globe_wallet)"
TOKEN_WRAPPER_WASM="$(find_wasm token_wrapper)"

echo "==> Deploying globe-wallet (constructor sets admin=$DEPLOYER_ADDRESS)"
GLOBE_WALLET_ID="$(deploy "$GLOBE_WALLET_WASM" -- --admin "$DEPLOYER_ADDRESS")"
if [ -z "$GLOBE_WALLET_ID" ]; then
  echo "ERROR: globe-wallet deploy did not return a contract id" >&2
  exit 1
fi

echo "==> Verifying admin() matches the deployer"
STORED_ADMIN="$(invoke "$GLOBE_WALLET_ID" admin | tail -1 | tr -d '"')"
if [ "$STORED_ADMIN" != "$DEPLOYER_ADDRESS" ]; then
  echo "ERROR: admin mismatch after deploy (expected $DEPLOYER_ADDRESS, got $STORED_ADMIN)" >&2
  exit 1
fi

echo "==> Deploying token-wrapper"
TOKEN_WRAPPER_ID="$(deploy "$TOKEN_WRAPPER_WASM")"
if [ -z "$TOKEN_WRAPPER_ID" ]; then
  echo "ERROR: token-wrapper deploy did not return a contract id" >&2
  exit 1
fi

echo "==> Wiring token-wrapper into globe-wallet"
invoke "$GLOBE_WALLET_ID" set_token_wrapper --admin "$DEPLOYER_ADDRESS" --token_wrapper_id "$TOKEN_WRAPPER_ID" >/dev/null

mkdir -p "$CONTRACT_DIR/deployments"
cat > "$CONTRACT_DIR/deployments/local.json" <<JSON
{
  "network": "local",
  "horizonUrl": "$HORIZON_URL",
  "rpcUrl": "$RPC_URL",
  "friendbotUrl": "$FRIENDBOT_URL",
  "networkPassphrase": "$NETWORK_PASSPHRASE",
  "deployerAddress": "$DEPLOYER_ADDRESS",
  "admin": "$STORED_ADMIN",
  "deployedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "contracts": {
    "globe-wallet": "$GLOBE_WALLET_ID",
    "token-wrapper": "$TOKEN_WRAPPER_ID"
  }
}
JSON

echo "==> Wrote $CONTRACT_DIR/deployments/local.json"
echo "    globe-wallet:   $GLOBE_WALLET_ID (admin $STORED_ADMIN)"
echo "    token-wrapper:  $TOKEN_WRAPPER_ID"
echo
echo "Point backend/.env at it with:"
echo "  HORIZON_URL=$HORIZON_URL"
echo "  NETWORK_PASSPHRASE=\"$NETWORK_PASSPHRASE\""
echo "  GLOBE_WALLET_CONTRACT_ID=$GLOBE_WALLET_ID"
echo "  TOKEN_WRAPPER_CONTRACT_ID=$TOKEN_WRAPPER_ID"
echo "  SOROBAN_RPC_URL=$RPC_URL"
echo "  SOROBAN_NETWORK_PASSPHRASE=\"$NETWORK_PASSPHRASE\""
