# Smile: Agentic Markets 2026 outcome and limitations

**Smile** puts ETH options on-chain. LP collateral stays in the LP's wallet until a buyer matches, and is then pulled just-in-time through 1inch Aqua. The protocol is described in the [README](../README.md).

This is version 3 of Smile, built at Agentic Markets. Version 1 was the on-chain formula and the main vault; version 2 (EthOnline 2026) added SpreadVault, MarginVault, RfqVault and the subgraph. The app colours each tab and Help section by version: v1 blue, v2 amber, v3 pink.

At Agentic Markets we built **agent market makers** that price and hedge like a professional options desk, and changed the protocol so they can work on it safely:

- pricing that is an option model, calibrated to the market;
- oracle defences;
- netting and worst-case collateral, so hedges free capital;
- on-chain limits on what an agent may sign.

- **Repo:** https://github.com/oslinin/Smile, branch `AgenticMarkets2026`.
- **Event work:** everything after `45418f4`, the commit the branch was cut from: 53 commits and about 16,800 lines across 124 files (lockfiles excluded).
- **v3 on testnets:** [v3-updates.md](v3-updates.md): Unichain Sepolia (agents hedge on real Uniswap V3) and Hedera testnet (SaucerSwap venue, HCS log), every address and demo transaction as a link.
- **Video script:** [video-script-agentic-markets.md](video-script-agentic-markets.md) (5:00: vision, the agents, the sponsors).
- **Plan:** [version 1](plans/2026-12-04-agentic-markets.md) (the goals, Fixes 1 to 6 and agent items A1 to A6) and [version 2](plans/2026-12-05-agentic-markets-v2.md) (the working log). This document is the outcome.

## The agents in one paragraph

Each agent is a Node process (`agents/mm.mjs`) that makes markets with its own money, or with an LP's money under the LP's limits. It:

1. ships its own RfqVault range, or quotes for a Bloxchain account's range as a delegate, or sells from a writer's book;
2. bootstraps a volatility surface from Deribit ETH option marks;
3. prices each strike with Black-Scholes, using the same math as the on-chain library, so the two agree to the cent;
4. signs EIP-712 quotes and bids that live 30 to 60 seconds, and serves them on a quote board;
5. watches its fills on-chain, tracks its Greeks and the market's open interest;
6. hedges its delta back inside a 0.1 ETH band: buying WETH on Uniswap, shorting it through Aave, or swapping inside its book;
7. marks each fill 5 minutes later and widens that strike's spread after a pick-off;
8. writes every decision, with its inputs and transaction hashes, to a JSONL log, optionally mirrored to Hedera.

**What the LLM may change.** The LLM may only move σ, by at most ±5 vol points. Agent B's model reads spot, the surface, open interest, the FOMC and CPI dates before expiry, and optional headlines. Everything else is deterministic code: the Greeks, quote guards, hedge size, slippage, Aave health factor, daily cost budget and the on-chain limits. A prompt-injected answer of "+400 vol points" becomes +5.

See [How the agents decide](../agents/README.md#how-the-agents-decide).

## What the event added

| Before (`45418f4`) | Built at Agentic Markets |
|---|---|
| On-chain premium formula: one standard deviation of the move with linear moneyness damping. About 2.5× Black-Scholes at the money, up to ~200× for short-dated out-of-the-money strikes. | **Fix 1** (`fb62d8e`): Black-Scholes (r = 0) in a `BlackScholes` library shared by every pricing path, mirrored in the frontend. |
| A fixed smile shape (curvature α = 2); σ per expiry moved only by trades | **Calibrated surface** (`784202e`, `fa08ebb`): `OptionPricingHook.calibrate(σ per expiry, β, α)`. Every vault, the main vault included, copies β and α into each new range. `agents/scripts/calibrate.mjs` bootstraps all three from Deribit and runs on an interval. On the fixture, every strike lands within 0.27 vol points (5.65 with α fixed at 2). |
| Max oracle age only on the main vault | **Fix 2** (`af5cd2f`, `5e55711`): staleness bounds in every vault, a Pyth path, a delta-sized spread floor for a lagging Chainlink feed, widening by Pyth's confidence band, and a markout job. **Spread keeper** (`62bda7f`): widens the formula's spread while its markouts are negative. |
| RfqVault: only the LP signs, no limits | **A5a** (`56f1a8c`, `cdb00ba`): a Bloxchain-account LP delegates signing to an agent wallet. The LP sets a price floor against the formula, a maximum quote lifetime and a daily fill cap. Loosening a limit goes through the account's 1-day time lock; tightening is instant. |
| Every short fully collateralized on its own | **Fix 4** (`83b57c6`): `BookVault` locks only a book's worst case over all prices. **Fix 3** (`4251745`): identical RfqVault options net. **Fix 5** (`bf0781c`, opt-in): stress-tested margin, so a partial delta hedge counts. |
| RfqVault: Asks only | **A6a** (`b91ed52`): signed bids. A holder sells into an LP's bid, fee-free. |
| No agents | **A1–A4** (`cb8983e`, `01ea630`, `d86374d`): the agents, their markout feedback and book mode. **A6** (`9a8dc49`): the two-agent demo. **H1** (`6571138`): the Hedera decision log. **LLM σ view** (`d713be0`). **Open interest** (`d055808`). **Bloxchain** on a mainnet fork (`8a94fad`). |
| Frontend with tabs for v1 and v2 | **Every fix on screen** (`40665c3`, `dde1369`, `7b1f32e`): a Book tab (Fix 4/5), Net a short and range terms on RFQ (Fixes 1 to 3), the calibrated surface, My Positions split by version. |
| 200 Foundry tests | **338 Foundry tests**, **52 agent tests**, **19 keeper tests** |

## The demo: two competing agents

`cd agents && sh link-viem.sh && npm run demo` runs the whole loop on a fresh Anvil chain. `npm run demo:llm` adds agent B's LLM view; `BLOX=1 npm run demo` puts agent A's range in a real Bloxchain account on a mainnet fork; `npm run demo:full` does both. Numbers from the deterministic run:

| Step | Result |
|---|---|
| Quotes | A: σ 78.0%, Ask $268.56. B: σ 82.0%, Ask $282.28, Bid $278.91 |
| Flow 1 | A taker pays A $271.28 with the fee; A buys 0.5445 ETH on Uniswap |
| Flow 2 (A6a) | The taker sells into B's Bid for $278.91, fee-free: **$7.64 of arbitrage**. B borrows 0.5468 WETH on Aave, health factor 1.65 |
| Open interest | B sees one call outstanding at 3,000; its σ goes from 82.0% to 82.5% |
| Convergence | Inventory skew moves A's Ask up and B's Bid down: arbitrage after A's fee $7.66 → $3.84 |
| Guardrail | An off-market quote at a stale 68% σ **reverts on-chain: `QuoteBelowFloor`** |
| 7b (Bloxchain mode) | After the owner revokes A's signer role, A's fresh quote fails with `BadSigner` |
| Capital relief (Fix 4) | A short 3,000 call covered by 1 WETH, plus a long 3,200 call: the worst case falls from $3,000 to the $200 width and the 1 WETH is withdrawn |
| 8b: hedging inside a book (Fix 5) | Agent C sells a call from a stress book. Stress loss $696.93 unhedged → $241.66 after C buys 0.5456 WETH inside the book; the writer withdraws $626.92. One short call is backed by $1,636.72 instead of $3,000 |
| 8c: learning | Spot rises 2%. A's sale marks −$32.90 (picked off) and its half-spread widens 0.60% → 0.70%; B's bid fill marks +$37.99 |

**A live LLM run** (openrouter/free, Anvil). The model's answer: "Upcoming FOMC rate decision and CPI release heighten market uncertainty, so I add three volatility points." B then quoted at σ 81.0%. Timeouts fall back to the deterministic view; the agent never stops quoting.

## In the app

`./local.sh` deploys everything on Anvil, calibrates the hook, then seeds a 100-trade tape (so the seeded ranges carry the calibrated α, 1.17). Checked with a headless browser and a stand-in wallet:

- **Agents tab (v3):** watch the market makers think, read from their decision logs (live from `agents/logs`, refreshed every 2 s, or from the Hedera topic). Agent A trades off delta: net Δ on a gauge against the ±0.1 ETH band, Γ, vega, its hedge and venue. Agent B reads the FOMC/CPI calendar, headlines and open interest (The Graph's subgraph, or RfqVault events) to shift σ, by the rules or an LLM; each change is a `view` record. Both show their signed quotes (B's bid too), fills, markouts and a decision feed. `DEMO_PAUSE=5 npm run demo` paces the demo for narration.
- **Book tab (v3):** deposit, opt into stress margin, sell a call by signed quote, fill from another account, withdraw. Two 3,400 calls sold from a stress book lock **$1,435.62 instead of $6,840** of full collateral; withdrawing the free $1,600.30 leaves the stressed equity ($119.91) at the buffer ($119.90). (An earlier stack at a different spot: one call, $733.05 instead of $3,420.)
- **RFQ tab:** Net a short (Fix 3) and the range's terms: α and β (Fix 1), max oracle age next to the price's current age, spread, lagging-oracle floor and Pyth confidence term (Fix 2).
- **Vol Surface:** σ per expiry, β and α read from the hook (α 1.170, β −0.127 after calibration).
- **My Positions:** the wallet's main-vault range (v1), its Spread, Margin and RFQ ranges (v2), and its books (v3).

## Sponsor tracks

### ParticleCS: Bloxchain-governed agent signer (A5a)

**Pitch.** Passive LPs should be able to hand pricing to an agent without handing it their capital. The LP's ranges belong to a Bloxchain account:

- The LP is the OWNER; a second LP wallet is the BROADCASTER.
- The agent's wallet holds only a quote-signer role. It can sign quotes for the account's ranges, but it cannot move funds.
- Revoking the role stops the agent's next quote: RfqVault re-reads `hasRole` on every fill.

Bloxchain's guard checks only the target and the selector, never prices. So the limits that matter live in RfqVault and are enforced at fill time: a floor against the protocol's own formula price, a maximum quote lifetime and a daily fill cap. After setup the account keeps only the time-locked path for loosening them (`setSignerPolicy`): request, wait a day, approve, or cancel. Tightening (`tightenSignerPolicy`) stays instant.

**Live on Sepolia (the Leash).** An LP's RfqVault range belongs to a BasicAccount from the official Sepolia factory ([0x6Cc4…5078](https://sepolia.etherscan.io/address/0x6Cc41440566861E8B43142cf673f156348f55078)); agent A holds its signer role. The app's Agents tab on Sepolia shows the account, the role, the limits and any pending time-locked change, with buttons to quote, tighten, loosen, cancel, revoke and re-grant: tested on Sepolia, a market quote fills, a stale one fails `QuoteBelowFloor` after a tighten, loosening is refused on the instant path and filed through the time lock, and a revoked agent's quote fails `BadSigner` ([v3-updates.md](v3-updates.md#the-leash-agent-a-trades-for-a-bloxchain-account)).

**Status.** Also runs against the **official Bloxchain deployment** (`BasicFactory` `0xd0B7…8Da8`) on a mainnet fork, through `@bloxchain/sdk`: `npm run demo:blox` shows a fill from the account's WETH, the floor rejection, instant tightening, a refused instant loosening, a time-locked loosening approved after a day, the signer revoked, and the range closed. The forge tests (`test/RfqVaultDelegatedSigner.t.sol`, 13) use a test double.

**Code.** `src/periphery/RfqVault.sol` (`_isDelegate`, `setSignerPolicy`, `tightenSignerPolicy`, `cancelQuoteFor`, `fillBid`) · `agents/lib/blox.mjs` · `agents/demo/blox-fork.mjs`.

### Hedera: decision log on HCS (H1)

**Pitch.** An agent trading with other people's money should leave an audit trail nobody can edit. Every decision-log line of both agents is mirrored byte for byte to a Hedera Consensus Service topic: quotes, fills, hedges, model views and rejections. Posting is queued and serial, so topic order is log order. It never blocks or throws into the agent.

**Hedera testnet, December 6.** The full current stack is deployed on Hedera testnet (56 HBAR) and the two-agent demo ran end to end on it: fills, bids, hedges, the on-chain `QuoteBelowFloor` rejection and the markouts. Before every hedge the agents quote **SaucerSwap V2** (Hedera's Uniswap V3 fork); its testnet has no ETH pool, so each check logs "no pool" and the hedge uses the stand-in. Every record of this run, and of the Unichain Sepolia run, is on **topic [0.0.11746620](https://hashscan.io/testnet/topic/0.0.11746620)**, tagged with its chain id. Addresses and transactions: [v3-updates.md](v3-updates.md). (An earlier run on December 5, before A6a, used `DeployAgents.s.sol`: RfqVault `0x94327A2d…dd7b`, 34 records.)

**Code.** `agents/lib/hcs.mjs` · `agents/test/hcs.test.mjs` · `script/DeployAgents.s.sol`.

### Uniswap Foundation: agents that hedge on Uniswap, on Unichain

**Pitch.** An options market maker is only as good as its hedge. Smile's agents delta-hedge every option they write or buy by swapping on Uniswap, so the options market's risk ends up as spot flow in Uniswap pools.

- **Unichain Sepolia is the main v3 venue.** The full v3 stack is deployed on Unichain Sepolia (Uniswap's own L2, chain 1301), with our WETH/USDC pool ([0x59Da…AD18](https://sepolia.uniscan.xyz/address/0x59Da6655a09c974395a326fefebB9a011633AD18), 0.05%, 3M USDC + 1,000 WETH) on Uniswap's official V3 factory there. The two-agent demo ran end to end on it: A buys WETH after selling a call, B borrows and sells WETH after buying one, and agent C hedges inside its stress book, all through the official **SwapRouter02** ([A's hedge](https://sepolia.uniscan.xyz/tx/0xc65270e2ebdcb62d1b41ff5b6edb0fbd3b7969390055b867f3356ebda34c634e)). Unichain's one-second blocks fit an agent that re-quotes and re-hedges every few seconds: the full run there took minutes, against Sepolia's twelve-second blocks.
- **Sepolia too:** a second pool on Sepolia's official V3 factory; A's and B's hedges went through SwapRouter02 there as well.
- **The hedge loop:** after every fill an agent recomputes its book's delta (options plus hedge) and, outside a ±0.1 ETH band, swaps the difference (`exactInputSingle`); a book's hedge goes through `BookVault.swap`, so the vault holds it and counts it as margin (Fix 5). The app shows each agent's delta gauge, its hedge position (long WETH held, or short ETH borrowed and sold) and the swap's transaction.
- **The pricing hook:** `OptionPricingHook` implements Uniswap v4's hook interface (`beforeSwap` vetoes trades outside oracle bounds, `afterSwap` moves σ with demand) and holds the vol surface (σ per tenor, skew β, curvature α) the vaults price from; the calibrator fits it to the market. On the testnets it is deployed standalone: no v4 PoolManager is wired (the constructor takes a placeholder), and the vaults read σ from it directly. Hedges use V3 because that is where the official testnet routers and our pools are; the hook and the hedge venue are independent.

**Code.** `agents/mm.mjs` (`swap`, the delta band) · `agents/lib/hedge.mjs` · `src/periphery/BookVault.sol` (`swap`) · `src/hooks/OptionPricingHook.sol` · `agents/demo/local-demo.mjs` (`UNISWAP_ROUTER`). Addresses and receipts: [v3-updates.md](v3-updates.md#unichain-sepolia-1301-agents-hedge-on-real-uniswap-v3).

## Real versus stand-in

| Piece | In the demos |
|---|---|
| Bloxchain | Real: the official Sepolia deployment (the Leash, live) and the official mainnet deployment on a fork. The forge tests use a test double |
| Uniswap | **Real on Sepolia and Unichain Sepolia**: our WETH/USDC pools on the official V3 factories; the agents hedge through the official SwapRouter02. Stand-in (`DemoSwapRouter`) on Anvil and Hedera |
| SaucerSwap (Hedera) | Real testnet contracts, quoted before every hedge on chain 296 (`agents/lib/venues.mjs`). Its testnet has no ETH pool and takes only HTS tokens, so the agent logs "no pool" (to HCS too) and hedges on the stand-in. USDC/HBAR quotes live (10 USDC → 6.93 HBAR) |
| Aave | Stand-in (`DemoAavePool`). The real Aave V3 short leg fails: USDC's LTV is 0 on mainnet |
| Oracle | A settable mock feed, so the demo can move spot |
| WETH and USDC | Mocks |
| Vol surface | A synthetic fixture when Deribit is unreachable; the demo always uses it, for repeatability |
| LLM | Real (OpenRouter) in `demo:llm` and `demo:full`; deterministic otherwise |
| Open interest | Real computation, from RfqVault events on Anvil or the subgraph |
| HCS | A real Hedera testnet topic |

## Limitations

Numbered AM1 onwards, in the style of [limitations.md](limitations.md) (L1 to L15, which cover versions 1 and 2).

### AM1. Version 3 runs on Sepolia, Unichain Sepolia and Hedera, on mock tokens

Version 3 is deployed on Sepolia, Unichain Sepolia and Hedera testnet ([v3-updates.md](v3-updates.md)) with mock WETH/USDC and a settable oracle, so the demo can move spot; none has a v3 subgraph (the app reads event logs from the deployment block; the Sepolia subgraph indexes the v2 contracts). Arc still runs version 2.

### AM2. Stand-ins for Uniswap, Aave, the oracle and the tokens

See the table above. The Uniswap hedge legs are proven against the real router on a fork; the Aave short leg is not, because mainnet Aave gives USDC no borrowing power.

### AM3. The vol surface is synthetic in the demo

The agents and `calibrate.mjs` read Deribit when they can reach it, and a recorded synthetic fixture otherwise. The demo always uses the fixture so its numbers repeat. The 0.27 vol-point calibration result is on the fixture.

### AM4. The surface learns one way, and the calibrator is trusted

Main-vault trades bump σ for a whole expiry bucket, not one strike. RFQ and agent fills never move the hook, on purpose: an agent could trade with itself to move σ, and with it the floor its own quotes are checked against. Instead `calibrate.mjs` resets σ, β and α to the market on an interval, and each run overrides the trade bumps since the last. `calibrate` is admin-only and bounds α (at most 10) and σ (non-zero) but not σ's level, so the admin key is trusted. The markout job and the spread keeper value each fill with its range's own α snapshot (α = 2 on deployments that predate calibration).

### AM5. One wallet backing two tiers counts the same collateral twice

Aqua capacities are allowances, not reservations. An LP that ships a main-vault range and an RfqVault range from the same wallet shows both depths, but the first fill takes the collateral. After that, an RFQ fill reverts, and a main-vault buy fails soft: the buyer pays nothing, and the LP's formula range is switched off and counted in `failedPulls` (`test/SharedLiquidity.t.sol`). No buyer loses money. The remedy is one wallet per tier.

### AM6. Passive LPs get the flow agents pass on

Agents quote inside the formula where it is rich and leave it where it is cheap, so the formula tier sees the worse flow. The answers: delegate to an agent (A5a); keep the formula current (AM4); and the spread keeper, which widens the main vault's default spread while markouts are negative. The keeper sets one default for all new ranges, not per LP; covers the main vault only; and judges a window of recent blocks, so the window should be about one interval long or the same bad fills widen the spread again.

### AM7. No best-price routing for takers

The Trade tab's chain shows and buys only the main vault's formula Ask. Agent quotes live on each agent's quote board (`GET /quotes`), which only agents and demo scripts read; on the site a taker fills a signed quote by pasting it on the RFQ tab. A taker should see one best Ask per strike, routed to whichever tier is cheaper. About an hour of frontend work.

### AM8. The two tiers mint different tokens

A main-vault option is a token of one LP's range; an RfqVault option is one token per terms across all writers. They do not net against each other, and Fix 3's netting is in RfqVault only (not SpreadVault).

### AM9. Fix 5 does not count borrowed ETH

StressBookVault counts held WETH as a hedge, not an Aave short inside the book. A book agent that is long calls and needs to short ETH logs a skip. Isolated per-book Aave accounts, with margin calls and deleveraging, are about a day of contract work.

### AM10. Bloxchain on Sepolia needs a raised gas envelope, and the leash only ratchets within a day

The A5a flow runs against the official contracts on a mainnet fork and, as the Leash, live on Sepolia. Sepolia's repricing makes an account mint need over 60M gas (the SDK's 16.7M default leaves a half-made account) and the config batches several times the mainnet figures, so `lib/blox.mjs` scales them (`BLOX_GAS_SCALE`). A tightened floor cannot come back down for a day (by design), so a demo can tighten only so far before even a market quote is refused. The Leash buttons sign with the demo's keys from a local server route; a deployed app shows the panel read-only. The forge tests use a test double of the account behaviour A5a relies on.

### AM11. Smaller gaps in the app and the indexer

- My Positions lists a wallet's v2 ranges among each vault's last 50; heavier users need an indexer query.
- `coverShort` was not driven in the browser (it needs two writers and a buy-back); the contract tests cover it.
- The subgraph's RfqVault data source is build-verified only (no graph-node on the build machine), and its Sepolia address is a placeholder until a redeploy.

### AM12. Not built

Gamma and vega hedging with options; Hyperliquid perps; x402 data purchases; ERC-8004 identity; agent pay at settlement; hosting the agents (they run as local Node processes).

### AM13. Relays that trail the chain (Hedera, Sepolia's public RPC)

Hashio answers reads from a mirror node a few seconds behind consensus. `send()` re-simulates and deployments wait for code, but in the first December 6 Hedera run agent C scanned for its book fill before the fill was visible, so it never hedged that sale (the rerun caught it). A longer poll, or reading fills from the transaction receipt, fixes it. Sepolia's load-balanced public RPC does the same: on Sepolia agent A read its WETH balance from a node that had not seen its hedge and hedged twice, and the two-agent run stopped at step 8. Agents should read their own fills and balances from receipts, or from one pinned node.

## Verify

```bash
forge test                                   # 338 passed
cd agents && npm test                        # 52 passed
cd keeper && npm test                        # 19 passed
cd agents && npm run demo                    # two-agent walkthrough on Anvil, exit 0
npm run demo:blox                            # A5a against the official Bloxchain contracts
FORK_URL=<mainnet rpc> node demo/fork-hedge.mjs   # hedge legs vs real Uniswap V3
./local.sh                                   # the app on Anvil, every fix on screen
```
