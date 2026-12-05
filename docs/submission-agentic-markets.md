# Smile: Agentic Markets 2026 submission notes

**Smile** puts ETH options on-chain. LP collateral stays in the LP's wallet until a buyer matches, and is then pulled just-in-time through 1inch Aqua. The protocol is described in the [README](../README.md).

At Agentic Markets we built **agent market makers** that price and hedge like a professional options desk, and changed the protocol so they can work on it safely:

- pricing that is actually an option model;
- oracle defenses;
- netting and worst-case collateral, so hedges free capital;
- on-chain limits on what an agent may sign.

- **Repo:** https://github.com/oslinin/Smile, branch `AgenticMarkets2026`.
- **Event work:** everything after `45418f4`, the commit the branch was cut from. That is 27 commits and about 10,900 lines across 92 files (lockfiles excluded), one task per commit.
- **Plan:** [`docs/plans/2026-12-04-agentic-markets.md`](plans/2026-12-04-agentic-markets.md).

## The agents in one paragraph

Each agent is a Node process (`agents/mm.mjs`) that makes markets with its own money. It:

1. ships its own RfqVault range;
2. fits a volatility surface to Deribit ETH option marks;
3. prices each strike with Black-Scholes, using the same math as the on-chain library, so the two agree to the cent;
4. signs EIP-712 quotes (and, since A6a, bids) that live 30 to 60 seconds, and serves them on a quote board;
5. watches its fills on-chain and tracks its Greeks;
6. hedges its delta back inside a 0.1 ETH band, buying WETH on Uniswap or shorting it through Aave;
7. writes every decision, with its inputs and transaction hashes, to a JSONL log, optionally mirrored to Hedera.

**What the LLM may change.** The LLM may only move σ, by at most ±5 vol points. Agent B's model reads spot, the surface, its open interest, the FOMC and CPI dates before expiry, and optional headlines. Everything else is deterministic code: the Greeks, quote guards, hedge size, slippage, Aave health factor, daily cost budget and the on-chain limits. A prompt-injected answer of "+400 vol points" becomes +5.

See [How the agents decide](../agents/README.md#how-the-agents-decide).

## What the event added

| Before (`45418f4`) | Built at Agentic Markets |
|---|---|
| On-chain premium formula: one standard deviation of the move with linear moneyness damping. About 2.5× Black-Scholes at the money, up to ~200× for short-dated out-of-the-money strikes. | **Fix 1** (`fb62d8e`): Black-Scholes (r = 0) in a linked `BlackScholes` library shared by every pricing path. The frontend mirror was updated too, and an `lnWad` series bug was fixed. |
| Max oracle age only on the main vault | **Fix 2** (`af5cd2f`, `5e55711`): staleness bounds in every vault, a Pyth path, a delta-sized spread floor for a lagging Chainlink feed, widening by Pyth's confidence band, and a markout keeper. |
| RfqVault: only the LP signs, no limits | **A5a** (`56f1a8c`): a Bloxchain-account LP can delegate signing to an agent wallet through `hasRole`. The LP sets a price floor vs the formula, a maximum quote lifetime and a daily fill cap. Loosening a limit is time-locked; tightening is instant. |
| Every short fully collateralized on its own | **Fix 4** (`83b57c6`): `BookVault` locks only a book's worst case over all prices, so covered calls, call spreads and condors free capital. **Fix 3** (`4251745`): identical RfqVault options net. **Fix 5** (`bf0781c`, opt-in): stress-tested margin, so a partial delta hedge counts. |
| RfqVault: Asks only | **A6a** (`b91ed52`): signed bids. A holder sells into an LP's bid, fee-free. Only genuine RfqVault series tokens are accepted, with the same signer rules and limits as quotes. |
| No agents | **A1–A3** (`cb8983e`): the market-maker agents. **A6** (`9a8dc49`): the two-agent demo. **H1** (`6571138`): the Hedera decision log. **LLM σ view** (`d713be0`): agent B's model. A mainnet-fork hedge smoke test against real Uniswap V3 (`a3862bf`). |
| 200 Foundry tests | **323 Foundry tests** and **32 agent unit tests** |

## The demo: two competing agents

`cd agents && sh link-viem.sh && npm run demo` runs the whole loop on a fresh Anvil chain. `npm run demo:llm` runs the same demo with agent B's σ view from the copilot's LLM (OpenRouter). These numbers come from the deterministic run:

| Step | What happens | Numbers |
|---|---|---|
| Quotes | A prices from the fitted surface; B adds its model's view | A: σ 78%, fair $266.96, Ask $268.56. B: σ 82%, fair $280.60, Ask $282.28, Bid $278.91 |
| Flow 1 | A taker fills the best Ask (A); A's delta leaves the band and it buys WETH on Uniswap | $268.56 + 1% fee = $271.28. A buys 0.5445 ETH |
| Flow 2 (A6a) | The taker sells the call into B's signed Bid, fee-free; B shorts ETH on Aave (supply USDC, borrow WETH, sell) | Sold for $278.91: **$7.64 of arbitrage**. B borrows 0.5467 WETH, health factor 1.65 |
| Convergence | Inventory skew moves A's Ask up and B's Bid down | Arbitrage after A's fee: $7.66 → $1.99 |
| Guardrail | An off-market quote at a stale 68% σ is filled against A's range | **Reverts on-chain: `QuoteBelowFloor`** ($234.35 vs a $282.26 formula, with a 90% floor) |
| Capital relief (Fix 4) | A short 3,000 call covered by 1 WETH; the book buys B's 3,200 call | Worst case falls from $3,000 to the $200 width; the 1 WETH is withdrawn |

**A live LLM run** (openrouter/free, Anvil). The model's answer was: "Upcoming FOMC rate decision and CPI release heighten market uncertainty, so I add three volatility points." B then quoted at σ 81.0%. Timeouts fall back to the deterministic view; the agent never stops quoting.

## Sponsor tracks

### ParticleCS: Bloxchain-governed agent signer (A5a)

**Pitch.** Passive LPs should be able to hand pricing to an agent without handing it their capital. The LP's ranges belong to a Bloxchain account:

- The LP is the OWNER.
- The agent's wallet holds only a quote-signer role. It can sign quotes for the account's ranges, but it cannot move funds.
- Revoking the role stops the agent's next quote: RfqVault re-reads `hasRole` on every fill.

Bloxchain's guard checks only the target and the selector, never prices. So the limits that matter live in RfqVault and are enforced at fill time:

- a floor against the protocol's own formula price;
- a maximum quote lifetime;
- a daily fill cap.

Loosening a limit (`setSignerPolicy`) is meant to be granted only on the account's time-locked path, so it waits at least a day and the owner can cancel it. Tightening (`tightenSignerPolicy`) is instant and can revoke every delegate at once. A6a bids use the same signer rules.

**Code.** `src/periphery/RfqVault.sol` (`_isDelegate`, `setSignerPolicy`, `tightenSignerPolicy`, `cancelQuoteFor`, `fillBid`) · `test/RfqVaultDelegatedSigner.t.sol` (13) · `test/RfqVaultBid.t.sol` (`test_bid_delegatedSigner`).

**Status.** The forge tests run against a test double that copies the Bloxchain account behaviour A5a relies on: `hasRole` reverts after role removal, time-lock-only selectors, and a FAILED status instead of a revert. A test against Bloxchain's official `BasicFactory` on a mainnet fork, and an agent quoting through a real account, are the next step.

### Hedera: decision log on HCS (H1)

**Pitch.** An agent trading with other people's money should leave an audit trail nobody can edit. Every decision-log line of both agents is mirrored byte for byte to a Hedera Consensus Service topic, as a public, ordered, timestamped record: quotes, fills, hedges, model views and rejections. Posting is queued and serial, so topic order is log order. It never blocks or throws into the agent: a Hedera outage only counts failures.

**Hedera testnet run** (before A6a, Dec 5). The full two-agent demo ran on Hedera testnet with `DeployAgents.s.sol`, 15 transactions:

- RfqVault: `0x94327A2d3bb1C0a645db48838c825b5B5c76dd7b`
- BookVault: `0x7cf95e7cb3aff6439e21ad5a82cd860672f08f2e`
- Decision log: **topic [0.0.11746620](https://hashscan.io/testnet/topic/0.0.11746620)**, 34 records posted, 0 failed.

**Code.** `agents/lib/hcs.mjs` · `agents/test/hcs.test.mjs` · `script/DeployAgents.s.sol` · remote mode in `agents/demo/local-demo.mjs` (`DEMO_RPC`, `HCS_TOPIC`, `HCS_CREATE`).

## Honest limitations

- **Local stand-ins.** In the demo, Uniswap and Aave are local stand-ins (`DemoSwapRouter`, `DemoAavePool`) with the same interfaces. The Uniswap legs pass against real SwapRouter02 on a mainnet fork (`demo/fork-hedge.mjs`). The Aave short leg does not: Aave V3 mainnet sets USDC's LTV to 0, so "supply USDC, borrow WETH" reverts with `LtvValidationFailed`.
- **Synthetic surface.** The demo's vol surface comes from a recorded fixture of synthetic data (the agents fall back to it when Deribit is unreachable), not a market snapshot.
- **Not redeployed.** The main vault and router were not redeployed with Black-Scholes. Sepolia and Arc keep the legacy formula, and the frontend mirrors both.
- **Fix 5 gap.** Fix 5 does not count borrowed ETH (an Aave short inside a book); that needs isolated per-book Aave accounts.

## Verify

```bash
forge test                                   # 323 passed
cd agents && npm test                        # 32 passed
npm run demo                                 # two-agent walkthrough on Anvil, exit 0
FORK_URL=<mainnet rpc> node demo/fork-hedge.mjs   # hedge legs vs real Uniswap V3
```
