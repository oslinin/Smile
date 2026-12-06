# Deployments

Forge broadcast logs (`broadcast/` is gitignored) copied here so every
testnet address and transaction hash is in the repo:

| File | Chain | What |
|---|---|---|
| `sepolia-11155111-full-stack.json` | Sepolia | Full current stack, 2026-09-10 — see [docs/sepolia-deployment.md](../docs/sepolia-deployment.md) |
| `arc-5042002-base-stack.json` | Arc testnet | Base stack + SpreadVault on real USDC — see [docs/arc-testnet-deployment.md](../docs/arc-testnet-deployment.md) |
| `arc-5042002-margin-rfq.json` | Arc testnet | MarginVault + backstop + RfqVault added the same day |
| `sepolia-11155111-v3.env` | Sepolia | v3 full stack (MOCKS=true), 2026-12-06, plus our Uniswap V3 pool; the Leash account is in `frontend/lib/leash.json` — see [docs/v3-updates.md](../docs/v3-updates.md) |
| `unichain-sepolia-1301.env` | Unichain Sepolia | v3 full stack (MOCKS=true), 2026-12-06, plus our Uniswap V3 pool — see [docs/v3-updates.md](../docs/v3-updates.md) |
| `hedera-testnet-296.env` | Hedera testnet | v3 full stack (MOCKS=true), 2026-12-06 — see [docs/v3-updates.md](../docs/v3-updates.md) |
| `runs/*.jsonl` | Sepolia, Unichain Sepolia, Hedera | The agents' decision logs from the on-chain demo runs (the same records are on HCS topic 0.0.11746620) |

Demo transactions (fills, ships, the subgraph-indexed buy) are listed in
the two docs above; env files pointing the app at each deployment are
`.env.sepolia.example` and `.env.arc.example` at the repo root.
