#!/usr/bin/env bash
# One take of the video's live run on Unichain Sepolia: re-centre our Uniswap pool (each run
# drifts it ~0.3%), then the two-agent demo, mirrored to the Hedera topic. Run from anywhere:
#   ~/projects/Smile/agents/demo/take.sh            (DEMO_PAUSE=5 by default; DEMO_PAUSE=0 for a rehearsal)
# Keys: the deployer's PRIVATE_KEY from .env.sepolia, the Hedera DEMO_KEY from ~/.config/smile.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ../.env.sepolia; HEDERA_KEY=$(. ~/.config/smile/hedera-testnet.env; echo "$DEMO_KEY"); set +a
RPC=https://unichain-sepolia-rpc.publicnode.com
ROUTER=0xd1AAE39293221B77B0C71fBD6dCb7Ea29Bb5B166
ADDR=../deployments/unichain-sepolia-1301.env
[ -e node_modules/viem ] || sh link-viem.sh

RPC_URL=$RPC CHAIN_ID=1301 KEY=$PRIVATE_KEY ADDRESSES=$ADDR \
  POOL=0x59Da6655a09c974395a326fefebB9a011633AD18 ROUTER=$ROUTER node scripts/recenter-pool.mjs

HEDERA_KEY=$HEDERA_KEY HCS_TOPIC=0.0.11746620 DEMO_RPC=$RPC DEMO_CHAIN_ID=1301 DEMO_KEY=$PRIVATE_KEY \
  DEMO_GAS_EACH=0.003 DEMO_ADDRESSES=$ADDR UNISWAP_ROUTER=$ROUTER DEMO_PAUSE=${DEMO_PAUSE:-5} npm run demo
