#!/usr/bin/env bash
set -euo pipefail

ANVIL_PID_FILE=/tmp/anvil-options.pid
NEXT_PID_FILE=/tmp/next-options.pid
VOLSURFACE_PID_FILE=/tmp/volsurface-options.pid
ENV_FILE="$(dirname "$0")/frontend/.env.local"

# Anvil default account 0 (LP / deployer) and account 1 (buyer)
DEPLOYER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
DEPLOYER_ADDR=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
BUYER_KEY=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
BUYER_ADDR=0x70997970C51812dc3A010C7d01b50e0d17dc79C8

# Canonical mainnet token addresses (used when forking)
WETH_MAINNET=0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2
USDC_MAINNET=0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48

stop_existing() {
  for pid_file in "$ANVIL_PID_FILE" "$NEXT_PID_FILE" "$VOLSURFACE_PID_FILE"; do
    if [ -f "$pid_file" ]; then
      pid=$(cat "$pid_file")
      if kill -0 "$pid" 2>/dev/null; then
        echo "Stopping PID $pid …"
        kill "$pid" 2>/dev/null || true
      fi
      rm -f "$pid_file"
    fi
  done
  # Belt-and-suspenders: kill anything on 8545 / 3000
  fuser -k 8545/tcp 2>/dev/null || true
  fuser -k 3000/tcp 2>/dev/null || true
  fuser -k 8000/tcp 2>/dev/null || true
}

# ── 0. Load persistent env vars (FORK_URL, API keys) ─────────────────────────
# Source before overwriting .env.local so values survive regeneration
[ -f "$ENV_FILE" ] && set -a && source "$ENV_FILE" && set +a || true

# ── 1. Stop any previous instances ───────────────────────────────────────────
stop_existing
sleep 1

# ── 2. Start Anvil ───────────────────────────────────────────────────────────
echo "Starting Anvil …"
FORK_ARGS=""
if [ -n "${FORK_URL:-}" ]; then
  echo "  Forking mainnet …"
  FORK_ARGS="--fork-url ${FORK_URL}"
  export FORK_MAINNET=true
fi

# Also listen on the docker bridge when one exists, so the local graph-node
# (subgraph/docker-compose.yml) can index this chain via host.docker.internal
# without exposing the dev RPC on a public interface.
DOCKER0_IP=$(ip -4 -o addr show docker0 2>/dev/null | awk '{print $4}' | cut -d/ -f1)
ANVIL_HOSTS="127.0.0.1${DOCKER0_IP:+,$DOCKER0_IP}"

anvil \
  --chain-id 31337 \
  --block-time 1 \
  --host "$ANVIL_HOSTS" \
  --port 8545 \
  ${FORK_ARGS} \
  > /tmp/anvil-options.log 2>&1 &
echo $! > "$ANVIL_PID_FILE"

# Wait for Anvil to be ready
for i in $(seq 1 20); do
  if curl -sf -X POST http://localhost:8545 \
      -H 'Content-Type: application/json' \
      -d '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}' > /dev/null 2>&1; then
    echo "Anvil ready."
    break
  fi
  sleep 0.5
done

# ── 3. Deploy contracts ───────────────────────────────────────────────────────
echo "Deploying contracts …"
cd "$(dirname "$0")"

DEPLOY_OUT=$(PRIVATE_KEY=$DEPLOYER_KEY forge script script/Deploy.s.sol:Deploy \
  --rpc-url http://localhost:8545 \
  --broadcast \
  --skip-simulation \
  2>&1)

echo "$DEPLOY_OUT" | grep "NEXT_PUBLIC_"

# ── 3b. Fund fork accounts (forge `deal` cheatcodes do NOT broadcast) ─────────
# On a mainnet fork the deploy script can't move real tokens, so fund here with
# real txs: wrap ETH→WETH for collateral, and set USDC balances via storage.
if [ -n "${FORK_URL:-}" ]; then
  echo "Funding fork accounts (WETH wrap + USDC storage) …"
  for pair in "$DEPLOYER_ADDR:$DEPLOYER_KEY" "$BUYER_ADDR:$BUYER_KEY"; do
    addr="${pair%%:*}"; key="${pair##*:}"
    cast send "$WETH_MAINNET" 'deposit()' --value 50ether \
      --private-key "$key" --rpc-url http://localhost:8545 >/dev/null 2>&1 || true
    # USDC (FiatTokenV2) balances live at storage slot 9 → set 1,000,000 USDC
    slot=$(cast index address "$addr" 9)
    cast rpc anvil_setStorageAt "$USDC_MAINNET" "$slot" \
      "$(cast to-uint256 1000000000000)" --rpc-url http://localhost:8545 >/dev/null 2>&1 || true
  done
  echo "  LP/buyer funded: 50 WETH each + 1,000,000 USDC each"
fi

# ── 4. Parse addresses and write .env.local ───────────────────────────────────
echo "Writing $ENV_FILE …"

# Preserve WC project ID, Uniswap API key, fork URL, and copilot vars if they exist
WC_KEY=$(grep NEXT_PUBLIC_WC_PROJECT_ID "$ENV_FILE" 2>/dev/null || true)
UNI_KEY=$(grep NEXT_PUBLIC_UNISWAP_API_KEY "$ENV_FILE" 2>/dev/null || true)
FORK_KEY=$(grep "^FORK_URL=" "$ENV_FILE" 2>/dev/null || true)
AI_KEYS=$(grep -E "^(COPILOT_|ANTHROPIC_|OPENAI_|GOOGLE_|OPENROUTER_|NEXT_PUBLIC_COPILOT)" "$ENV_FILE" 2>/dev/null || true)

# Extract addresses from forge output
parse() { echo "$DEPLOY_OUT" | grep "$1=" | tail -1 | cut -d= -f2 | tr -d '[:space:]'; }

# ── 3b2. Fix 1 surface calibration, before any range opens (ranges snapshot β and α) ──
echo "Calibrating the vol surface (sigma per tenor, beta, alpha) …"
(cd agents && LIVE=${CALIBRATE_LIVE:-0} RPC_URL=http://localhost:8545 HOOK=$(parse NEXT_PUBLIC_PRICING_HOOK) ADMIN_KEY=$DEPLOYER_KEY \
  node scripts/calibrate.mjs) || echo "  calibration skipped"

# ── 3c. Seed a trade tape (SEED_TRADES=0 skips; forks keep the real oracle) ──
SEED_TRADES=${SEED_TRADES:-100}
if [ "$SEED_TRADES" != 0 ] && [ -z "${FORK_URL:-}" ]; then
  echo "Seeding $SEED_TRADES trades …"
  VAULT=$(parse NEXT_PUBLIC_AQUA_VAULT) AQUA=$(parse NEXT_PUBLIC_AQUA) \
  WETH=$(parse NEXT_PUBLIC_WETH_ADDRESS) USDC=$(parse NEXT_PUBLIC_USDC_ADDRESS) \
  ORACLE=$(parse NEXT_PUBLIC_SPOT_ORACLE) SEED_TRADES=$SEED_TRADES ./script/seed-tape.sh
fi

# ── 3d. Fix 4/5 book vault ──────────────────
echo "Deploying StressBookVault (Fix 4 + Fix 5) …"
BOOK_OUT=$(PRIVATE_KEY=$DEPLOYER_KEY STRESS=true USDC=$(parse NEXT_PUBLIC_USDC_ADDRESS) WETH=$(parse NEXT_PUBLIC_WETH_ADDRESS) \
  ORACLE=$(parse NEXT_PUBLIC_SPOT_ORACLE) RFQ_VAULT=$(parse NEXT_PUBLIC_RFQ_VAULT) TOKEN_FACTORY=$(parse NEXT_PUBLIC_TOKEN_FACTORY) \
  SWAP_ROUTER=0x000000000000000000000000000000000000dEaD \
  forge script script/DeployBook.s.sol:DeployBook --rpc-url http://localhost:8545 --broadcast --skip-simulation 2>&1)
BOOK_VAULT=$(echo "$BOOK_OUT" | grep "NEXT_PUBLIC_BOOK_VAULT=" | tail -1 | cut -d= -f2 | tr -d '[:space:]')
echo "  book vault: ${BOOK_VAULT:-FAILED}"

cat > "$ENV_FILE" <<EOF
# Auto-generated by local.sh — $(date)
NEXT_PUBLIC_CHAIN_ID=31337
NEXT_PUBLIC_VOLSURFACE_URL=http://localhost:8000

NEXT_PUBLIC_USDC_ADDRESS=$(parse NEXT_PUBLIC_USDC_ADDRESS)
NEXT_PUBLIC_WETH_ADDRESS=$(parse NEXT_PUBLIC_WETH_ADDRESS)
NEXT_PUBLIC_AQUA=$(parse NEXT_PUBLIC_AQUA)
NEXT_PUBLIC_SWAPVM_ROUTER=$(parse NEXT_PUBLIC_SWAPVM_ROUTER)
NEXT_PUBLIC_SPOT_ORACLE=$(parse NEXT_PUBLIC_SPOT_ORACLE)
NEXT_PUBLIC_PRICING_ENGINE=$(parse NEXT_PUBLIC_PRICING_ENGINE)
NEXT_PUBLIC_PRICING_HOOK=$(parse NEXT_PUBLIC_PRICING_HOOK)
NEXT_PUBLIC_AQUA_VAULT=$(parse NEXT_PUBLIC_AQUA_VAULT)
NEXT_PUBLIC_QUOTE_LENS=$(parse NEXT_PUBLIC_QUOTE_LENS)
NEXT_PUBLIC_SETTLEMENT=$(parse NEXT_PUBLIC_SETTLEMENT)
NEXT_PUBLIC_SPREAD_VAULT=$(parse NEXT_PUBLIC_SPREAD_VAULT)
NEXT_PUBLIC_MARGIN_VAULT=$(parse NEXT_PUBLIC_MARGIN_VAULT)
NEXT_PUBLIC_MARGIN_BACKSTOP=$(parse NEXT_PUBLIC_MARGIN_BACKSTOP)
NEXT_PUBLIC_MARGIN_SETTLEMENT=$(parse NEXT_PUBLIC_MARGIN_SETTLEMENT)
NEXT_PUBLIC_RFQ_VAULT=$(parse NEXT_PUBLIC_RFQ_VAULT)
NEXT_PUBLIC_BOOK_VAULT=$BOOK_VAULT

# Preserve API keys from previous .env.local
${FORK_KEY}
${WC_KEY}
${UNI_KEY}
${AI_KEYS}
EOF

echo ""
echo "Deployed to Anvil (chain 31337):"
grep "NEXT_PUBLIC_" "$ENV_FILE" | grep -v "KEY\|API"

# ── 4b. Start Python vol-surface renderer ─────────────────────────────────────
echo ""
echo "Starting vol-surface renderer on http://localhost:8000 …"
"$(dirname "$0")/volsurface/run.sh" > /tmp/volsurface-options.log 2>&1 &
echo $! > "$VOLSURFACE_PID_FILE"

# ── 5. Start Next.js dev server ───────────────────────────────────────────────
echo ""
echo "Starting Next.js dev server on http://localhost:3000 …"
cd frontend
# Step 0 exported the previous run's NEXT_PUBLIC_* values; the process env would override
# the fresh .env.local in Next, so drop them before starting the server.
unset $(env | grep -o '^NEXT_PUBLIC_[A-Z0-9_]*') 2>/dev/null || true
pnpm run dev > /tmp/next-options.log 2>&1 &
echo $! > "$NEXT_PID_FILE"

# Tail logs until Next.js is ready
for i in $(seq 1 40); do
  if grep -q "Local:" /tmp/next-options.log 2>/dev/null || \
     grep -q "localhost:3000" /tmp/next-options.log 2>/dev/null; then
    break
  fi
  sleep 0.5
done

echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo " UI:          http://localhost:3000         (MetaMask)"
echo " Anvil RPC:   http://localhost:8545  (chain 31337)"
echo " Vol surface: http://localhost:8000  (Python · 'Vol Surface' tab)"
echo ""
echo " Anvil accounts (import into MetaMask, switch to the Anvil network):"
echo "   LP / Deployer  $DEPLOYER_ADDR"
echo "   Buyer          $BUYER_ADDR"
echo ""
echo " Logs:  tail -f /tmp/anvil-options.log"
echo "        tail -f /tmp/next-options.log"
echo "        tail -f /tmp/volsurface-options.log"
echo " Stop:  kill \$(cat $ANVIL_PID_FILE) \$(cat $NEXT_PID_FILE) \$(cat $VOLSURFACE_PID_FILE)"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
