# Uniswap developer feedback: Smile (Agentic Markets 2026)

Smile is a non-custodial ETH options protocol. At this event we built AI agent market makers that quote options and **delta-hedge every fill on Uniswap V3**, live on **Unichain Sepolia** (and Sepolia). The protocol's vol surface lives in **`OptionPricingHook`**, a contract built on Uniswap **v4's hook interface**.

## What we used

| Piece | Where |
|---|---|
| Uniswap V3 AMM: our WETH/USDC 0.05% pool on the official factory, Unichain Sepolia | [0x59Da…AD18](https://sepolia.uniscan.xyz/address/0x59Da6655a09c974395a326fefebB9a011633AD18) |
| Official SwapRouter02, Unichain Sepolia | [0xd1AA…B166](https://sepolia.uniscan.xyz/address/0xd1AAE39293221B77B0C71fBD6dCb7Ea29Bb5B166) |
| Agent hedge swap (`exactInputSingle`) | [`agents/mm.mjs#L362`](agents/mm.mjs#L362), ABI [`agents/lib/chain.mjs#L78`](agents/lib/chain.mjs#L78) |
| Re-centring the pool between demo runs (full-range V3 math) | [`agents/scripts/recenter-pool.mjs`](agents/scripts/recenter-pool.mjs) |
| v4 hook interface: vol surface, `beforeSwap` / `afterSwap` | [`src/hooks/OptionPricingHook.sol#L23`](src/hooks/OptionPricingHook.sol#L23) (L167, L200) |
| A live agent hedge on uniscan | [0xc652…634e](https://sepolia.uniscan.xyz/tx/0xc65270e2ebdcb62d1b41ff5b6edb0fbd3b7969390055b867f3356ebda34c634e) |

## What worked well

- **Unichain is a great fit for an agent that hedges.** One-second blocks let an agent re-hedge as fast as it re-quotes. A full two-agent run (deploys, quotes, fills, hedges, markouts) finishes on-chain in about 100 seconds, and a take costs about 0.00002 ETH in gas.
- **SwapRouter02 just worked.** The same `exactInputSingle` call and ABI worked unchanged on a local fork, Sepolia and Unichain Sepolia. Only the router address changed.
- **The official V3 deployments on testnets** (factory and router at documented addresses) meant we could create our own pool for test tokens rather than mock Uniswap.
- **The v4 `IHooks` interface** was a natural home for shared pricing state: every vault reads the vol surface from one contract.

## What was hard, and suggestions

1. **No liquid test pools for arbitrary test tokens.** Our protocol needs a WETH/USDC price that matches its own (settable) oracle, so we deployed mock tokens and seeded our own full-range pool. That works, but each demo run leaves the agents net long ~1 ETH, which moves the pool ~0.3%. After a few runs the first hedge failed `Too little received` against our oracle-based minimum. We wrote `recenter-pool.mjs` to swap the pool back to target before each run. **Suggestion:** a documented helper (or SDK example) to "set a test pool to price P" would save every testnet demo the same work.
2. **Public RPC lag on Unichain Sepolia.** Back-to-back transactions from one wallet sometimes got a stale nonce from the load-balanced public RPC (`replacement transaction underpriced`). We added a retry. **Suggestion:** note this in the Unichain testnet docs, or recommend an RPC that pins a node per client.
3. **Finding testnet addresses.** The SwapRouter02 and factory addresses for Unichain Sepolia took some searching across the docs and the deployments repo. **Suggestion:** one table per testnet with every periphery contract (router, quoter, position manager, Permit2, v4 PoolManager) on a single page.
4. **v4 hooks on testnet.** Attaching a hook to a live v4 pool needs a hook address mined for its permission flags and a pool for the hooked asset (for us, an option token). We didn't get there before the deadline, so our hook is deployed standalone, and every vault calls its pricing functions directly. **Suggestion:** a template that mines the address, deploys the hook and initializes a pool in one script, on each testnet, would make "ship a real v4 pool" a much smaller step.
5. **Explorer indexing.** Uniscan sometimes showed a transaction as not found for a minute or two after it was mined. A Blockscout fallback helped. A "pending indexing" state instead of "not found" would avoid confusion during live demos.

## What we'd like next

- An official Uniswap example of an **agent that hedges on Uniswap** (quote, swap, check slippage against an oracle).
- **v4 pools with our hook live** for option tokens, so secondary-market trades are vetted by `beforeSwap` and move the vol surface in `afterSwap`.
