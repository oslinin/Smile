# Agentic Markets 2026: Hackathon Plan

**Goal:** Bring retail options liquidity on-chain with agent market makers. First fix the protocol, then add the agents. Fix 1 replaces the on-chain formula, which is not an option-pricing model, with Black-Scholes. Fix 2 adds the oracle defenses that fair prices make necessary. Fix 3 adds netting, so an offsetting position frees capital. Then agents quote, hedge and log their decisions on top of the fixed protocol.

**Branch:** `AgenticMarkets2026`, cut from `EthOnline2026_continuation_track` at `45418f4`.

**Event:** ETHGlobal Agentic Markets, online, ends December 10, 2026 (timezone unconfirmed). Tracks seen on the dashboard: Hedera "Smartest DeFi Agent" ($7,000), Tachi "Best Agentic App on Bitcoin" ($1,750), ParticleCS, ENS, Uniswap Foundation.

## Ground rules

- `forge build && forge test` green before every commit. Frontend changes also pass `cd frontend && npx tsc --noEmit`.
- Never edit `lib/`.
- One task, one commit. Write the failing test first.
- Record `forge build --sizes` in the commit body for every contract whose bytecode changes. The main vault is 24,364 bytes against the 24,576-byte EIP-170 limit.

## Words used

- **Intrinsic value:** what an option pays if it expired now, `max(S - K, 0)` for a call.
- **Time value:** the part of the price above intrinsic value; what the buyer pays for the chance of a bigger move.
- **σ (sigma):** the volatility input. Under Black-Scholes it is an implied volatility, the number options markets quote.
- **Spread (structure):** a long option and a short option at two strikes; its value lies between zero and the strike width.

## Fix 1: Black-Scholes pricing

### The problem

`SmileMath.premium` (`src/swapvm/SmileMath.sol`) computes

    price = intrinsic + S * sigma_strike * sqrt(T) * min(S, K) / max(S, K)

It is wrong in two ways:

1. **Level.** It charges about one standard deviation of the move. Black-Scholes charges the expected payoff, about 0.4 of it at the money (the 1/sqrt(2*pi) factor). At the money the formula is about 2.5x fair value for any sigma.
2. **Shape across strikes.** Time value shrinks only linearly with distance from spot, but real value falls off sharply, especially near expiry. Far strikes are overpriced, and spreads (the difference between two nearby strikes) are underpriced.

Spot 3,000, sigma 80% with the default smile (alpha = 2, beta = 0), before the vault spread and fee:

| Instrument | Formula | Black-Scholes | Ratio |
|---|---|---|---|
| 30-day at-the-money call | $688 | $274 | 2.5x |
| 7-day 3,600 call (20% out of the money) | $295 | $10 | 29x |
| 1-day 3,300 call (10% out of the money) | $116 | $0.59 | ~200x |
| 30-day 3,000/3,200 call spread | $37.6 | $77.5 | 0.49x |
| 30-day 2,800/3,000 put spread | $39.8 | $94.9 | 0.42x |

Consequences:

- Short-dated out-of-the-money options, the product retail buys most, cost close to the at-the-money price, so they do not trade.
- SpreadVault writers are paid about half of fair value, and an agent hedging with spreads is buying from them at a discount.
- The protocol's "80%" is not comparable to any market's implied volatility, so agents, arbitrageurs and the copilot's Deribit comparison cannot calibrate against it.

The README already plans this change and measures its cost: about 5k more gas per evaluation (9.4k to 14.7k).

### The change

- Add to `SmileMath`: `expWad`, a normal CDF approximation with a documented error bound, and `blackScholes(spot, strike, timeToExpiry, sigma, isCall)` returning a WAD price per unit, with r = 0 as today.
- In `premium()`, replace the time-value term with the Black-Scholes value. When T or sigma * sqrt(T) is too small for the approximation, return intrinsic value.
- Keep everything around it unchanged: the smile (alpha, beta, the LP's `sigmaMulBps`), size impact (R2), the base and staleness spreads (R3, R4), Ask-up / Bid-down rounding, the fee gross-up, and `MIN_QUOTE_SIGMA` in `SmilePremiumLib`.

`premium()` is an internal library function, so it is compiled into each caller. All four pricing paths change together:

| Caller | Line | Path |
|---|---|---|
| `src/swapvm/OptionPremiumInstruction.sol` | 227 | SwapVM opcode 33, main-vault calls |
| `src/vaults/AquaCollateralVault.sol` | 1014 | main-vault puts |
| `src/periphery/SmilePremiumLib.sol` | 89 | SpreadVault, RfqVault, MarginVault |
| `src/swapvm/OptionPricingEngine.sol` | 59 | hook pricing engine |

### Bytecode limit (decide after measuring)

The main vault has 212 bytes of headroom, and MarginVault is about 23.5 KB per the docs. The extra math will probably not fit inline in the main vault.

1. Implement in `SmileMath`, build, and record `forge build --sizes`.
2. If a contract goes over 24,576 bytes, move the math into one external `SmilePricer` view contract and call it from the oversize contracts. Redeploy.
3. Hackathon fallback, if the redeploy does not fit the schedule: switch `SmilePremiumLib` (Spread, RFQ, Margin) and the agent first, leave the main vault and router on the old formula, and document the mismatch in the submission.

`test_quote_putLegMatchesVaultPutQuote` (`test/SpreadVault.t.sol:172`) asserts that the library and `vault.putQuote` agree to the wei. Switch them together, or under the fallback rewrite the test to check each against the Black-Scholes reference instead.

`test/MarginInvariants.t.sol:110` pins the main vault at exactly 24,364 bytes ("AquaCollateralVault untouched"). Changing the vault means updating that guard deliberately, with the new size.

### Sigma calibration

Under Black-Scholes, sigma means implied volatility. Today's default (`DEFAULT_SIGMA = 0.8e18`, and the hook's `initialSigma` at deploy) was a parametric level. Set the deploy sigma near the market's at-the-money implied volatility (the copilot already reads Deribit in `frontend/lib/copilot/deribit.ts`) and record the source. The hook still moves sigma only on fills.

### Frontend mirror

`protocolPremium` in `frontend/lib/options.ts` mirrors the on-chain formula. Switch it in the same commit so the quoted price equals the chain price. Check the strategy builder's curves and anything that back-solves implied volatility from fills; that IV will now be close to sigma.

### Test first

- `test_bs_matchesReferenceVectors`: a grid of spot, strike, expiry and sigma against reference values computed off-chain. Set the tolerance from the approximation's measured error.
- `test_bs_putCallParity`: call minus put equals S minus K within tolerance.
- `test_bs_monotoneInStrike`: call prices fall and put prices rise as the strike rises.
- `test_bs_spreadBounds`: every spread is worth between zero and its strike width.
- `test_bs_expiryLimit`: as T goes to zero, the price goes to intrinsic value.
- Update tests that hard-code formula outputs. Record the new repeat-buy gas from `GasProbe`.

**Verify:** `forge build --sizes`; `forge test`; `cd frontend && npx tsc --noEmit`; on Anvil, `cast call` a put quote and compare it with an off-chain Black-Scholes value.

**Commit:** `feat(pricing): Black-Scholes time value in SmileMath; sigma becomes implied volatility`

## Fix 2: Oracle pick-off defenses

Ship with Fix 1, never after it. Today's markup hides stale-oracle losses. Chainlink updates only after a 0.5% move, so a quote can be up to 0.5% stale with no on-chain signal. On a 30-day at-the-money option (Black-Scholes delta 0.55) that is worth about $8 to a fast trader, against a formula price about $400 above fair. After Fix 1 the cushion is gone, so the LP's edge must come from deliberate defenses. Pick-offs cannot be blocked outright, because contract rules are public (L5); they can only be made unprofitable.

### What is set today

- **Spreads:** `Deploy.s.sol` calls `setPricingDefaults(50, 25, 0.001e18)` on the main vault, SpreadVault, RfqVault and MarginVault (lines 61, 82, 108, 280): a 0.5% half-spread, plus 0.25% per hour of oracle age (capped at 20%), plus size impact.
- **Pyth:** already wired as an option. Setting `PYTH` and `PYTH_PRICE_ID` at deploy (`Deploy.s.sol:225-233`) puts `PythSpotAdapter` in front of the quoting oracle. The taker posts a signed Pyth update in their own transaction and trades against a price about 400 ms old. Settlement stays on Chainlink, whose round history makes expiry settlement verifiable.
- **Allowed price age:** `maxSpotStaleness` defaults to 1 hour in every vault and is copied into each range when the range is created. Only the main vault can change it (`setMaxSpotStaleness`, `AquaCollateralVault.sol:192`). SpreadVault (`:94`), RfqVault (`:99`) and MarginVault (`:142`) hard-code 1 hour.

**The hole:** with Pyth on, the taker chooses which signed update to post. Under a 1-hour bound they can pick the most favorable price from up to an hour of history, which is worse than Chainlink. The adapter's own comment calls this bound the security parameter of a pull oracle.

### F2a: Tight price age in every vault

- Add an owner-only `setMaxSpotStaleness` to SpreadVault, RfqVault and MarginVault, matching the main vault. It applies to ranges created afterwards, as today. MarginVault has 1,113 bytes of headroom, enough for a setter.
- **Test first:** `test_setMaxSpotStaleness_onlyOwner` per vault; `test_newRange_snapshotsStaleness`; with a mock Pyth feed, a quote against an 11-second-old price reverts at a 10-second bound and a fresh one passes.
- **Commit:** `feat(oracle): settable max price age in the sibling vaults`

### F2b: Turn Pyth on where it exists

- On every chain with a Pyth ETH/USD feed, deploy with `PYTH` and `PYTH_PRICE_ID`, and set the allowed price age to about 10 seconds in all four vaults.
- A price at most 5 seconds old has typically moved about 0.03% at 80% volatility, so the at-the-money option above needs a half-spread of only about 0.2%. The current 0.5% default covers it.
- Check which oracle each vault is constructed with in `Deploy.s.sol`. MarginVault's worst-of-hour mark walks Chainlink rounds with `getRoundData`, which the Pyth adapter does not provide, so margin must stay on Chainlink.
- Check Pyth availability per target chain. The Arc deployment notes say Pyth does not list Arc; Hedera is unchecked.

### F2c: A delta-sized spread floor where Pyth is missing (R4)

- Without Pyth the floor is half-spread >= delta x 0.5% x spot / price: about 3% for the at-the-money option above, less for far strikes and spreads.
- Fix 1's Black-Scholes code computes delta (N(d1)) anyway, so the pricer can apply `max(base spread, delta x deviation x spot)` per option instead of one flat number. This belongs in the shared pricer if Fix 1 uses one.
- **Test first:** `test_spreadFloor_coversDeviationMove`: for a grid of strikes, Ask minus fair value >= delta x 0.5% x spot.
- **Commit:** `feat(pricing): delta-sized spread floor for feeds without fresh prices`

### F2d: Keep the existing protections

Keep the per-block notional caps (R1), size impact (R2) and the staleness slope (R3). No change needed.

### F2e: Measure (R8)

- An off-chain job: for every fill in the subgraph's `Fill` entities, record the fair price 1, 5 and 30 minutes later.
- Fills that keep losing value soon after are the sign of pick-offs. Widen the spread or tighten the price age.
- The agent's decision log can use the same numbers.

### F2f: Widen the spread by Pyth's confidence band

- With each price, Pyth publishes a confidence band (`conf`, in the same units as the price). It widens when its sources disagree or the market moves fast, which is when stale-price risk is highest.
- `PythSpotAdapter.latestRoundData()` returns only the price and publish time (`return (0, int256(p.price), 0, p.publishTime, 0)`), so the band is dropped today.
- Add a view to the adapter, for example `confidenceBps()`, returning `conf / price` in basis points from the same `getPriceUnsafe` read as the price. The adapter is 1,561 bytes, so there is plenty of room.
- In the pricing path, add `k x confidenceBps` to the half-spread on both the Ask and the Bid, inside the existing 20% cap. Put it in the shared pricer if Fix 1 creates one; otherwise in `SmilePremiumLib`, which covers SpreadVault, RfqVault and MarginVault. The main vault, with 212 bytes of headroom, gets it only through a shared pricer.
- Feeds without a band (Chainlink, mocks) contribute zero, so quotes there are unchanged. Detect support with a `try` call or a constructor flag.
- Set `k` from F2e's fill measurements.
- Fallback if the pricing change does not fit: the adapter reverts when the band exceeds a threshold. That halts quoting in turbulent markets instead of pricing the risk, so use it only as a last resort.
- **Test first:** `test_conf_zero_leavesQuoteUnchanged`; `test_conf_widensAskAndBid`; `test_conf_readFromSamePriceAsSpot`; `test_nonPythFeed_quoteUnchanged`.
- **Commit:** `feat(oracle): widen quotes by Pyth's confidence band`

**Verify:** `forge test`; on Anvil with a mock Pyth feed, a stale update reverts, a fresh one quotes, and a wider confidence band widens the quote.

## Fix 3: Netting, so an offsetting position frees capital

Tradfi has no special early exit: you trade the same contract back, and the clearinghouse nets your long against your short. MarginVault already works this way. It keys each series by its terms (`seriesId(strike, expiry)`, `MarginVault.sol:436`), so every writer's options are the same token, and `coverShort` (`:769`) burns a writer's tokens against their short and releases the margin at once. SpreadVault keys series by structure (`seriesId(authId)`, `SpreadVault.sol:349`) and RfqVault by range and strike (`seriesId(authId, strike)`, `RfqVault.sol:323`). An offsetting position there is a different token, nothing nets, and the escrow stays locked until expiry.

1. Key series by terms: kind, strikes and expiry in SpreadVault; strike, expiry and call/put in RfqVault. Track escrow per writer inside each series, as MarginVault tracks `positions[sid][writer]`. Each writer's full escrow still covers their own units, so a holder's payout never depends on another writer.
2. Add a `coverShort`-style call to both: a writer burns tokens of a series they are short and reclaims that escrow immediately.
3. Leave the main vault alone; its `close()` already buys back at the Bid.

- **Test first:** two writers' identical structures mint the same token; `coverShort` releases exactly units x escrow per unit; one writer netting leaves other holders' payouts unchanged; escrow is conserved through settlement.
- **Commit:** `feat(netting): series keyed by terms and coverShort in SpreadVault and RfqVault`
- Pegged sell orders can come later, to help find the other side of an offset. Netting is what makes the offset free capital.

## Agents

The agent is the hackathon submission: both target tracks qualify on an AI agent that decides and acts. It is built on the fixed protocol. The model decides what to quote, when to stop and when to hedge; the pricing math and the limits stay in deterministic code and in the contracts. The copilot's existing model providers (Vercel AI SDK) can supply the model.

### A1: Delegated quote signer on `RfqVault`

- The LP names an agent key for a range and sets limits: a price floor relative to `formulaQuote` (meaningful once Fix 1 makes the formula fair), a maximum quote lifetime, a daily fill cap, and instant revoke. `fill` accepts a quote signed by the LP or the named agent, within the limits.
- Update `cancelQuote`: it cancels quotes under the caller's own key, so an agent's cancel would not reach the LP's quotes.
- The agent can never withdraw, move collateral or change the limits.
- **Test first:** an agent-signed quote fills; one below the floor, past its lifetime or over the daily cap reverts; a revoked agent's quotes revert; the agent's cancel stops the LP's quote.
- **Commit:** `feat(rfq): delegated quote signer with LP-set limits`

### A2: Quoting loop

- Inputs: a live spot price (Pyth where available) and volatility (Deribit, already read by `frontend/lib/copilot/deribit.ts`, or the hook's sigma).
- Price: Black-Scholes, plus a premium for crowded strikes (open interest from the subgraph and the agent's own inventory), plus a premium as its range fills.
- Sign short-lived quotes (30 to 60 seconds) and publish them where takers can read them. Log every decision with its inputs.

### A3: Hedging loop

- Compute the agent's delta from its fills. Past a threshold, buy SpreadVault spreads at the same expiry within a daily budget: bull call spreads to add delta, bear put spreads to remove it.
- The hedge has no margin and no liquidation; its cost is the premium. It reduces risk, not collateral.
- This on-chain buy is the "DeFi action" the Hedera track requires.

### A4: Demo

- A taker fills an agent quote end to end, and one action is rejected by the LP's limits on-chain. Both tracks reward showing both.
- A video of five minutes or less, and a README section on how the agent decides.

### A5: Hedera extras (only if Hedera is the target)

- Decision log on an HCS topic, market data paid for over x402, and an on-chain agent identity (ERC-8004 or HCS-14).

### Deployment target (decide by December 8)

- Hedera pays the most but needs checks: an ETH/USD feed (unconfirmed) or HBAR options on the HBAR/USD Chainlink feed, plus USDC token association for every account and vault.
- Sepolia and Arc work today. Tachi on Bitcoin Signet needs an oracle check.

## Schedule (event ends December 10)

| Day | Work |
|---|---|
| December 4-5 | Fix 1: Black-Scholes in a shared pricer, tests, frontend mirror, sizes |
| December 6 | Fix 2: F2a price-age setters, F2c delta-sized floor, F2f confidence band. F2b is a deploy-time setting. |
| December 7 | Fix 3: netting in SpreadVault and RfqVault |
| December 8 | A1 and A2: delegated signer, quoting loop. Choose the deployment target. |
| December 9 | A3 and A4: hedging loop, deploy, demo run |
| December 10 | Video, README, submission, Vercel unfreeze |

Agents start on December 8 whatever state the fixes are in, because the agent is the submission. Unfinished fix work ships under its fallback or moves after the event.

**Cut order if behind:** Fix 3 first (the largest refactor, not needed for the demo), then F2e and F2f, then the main-vault and router redeploy (Fix 1 ships under its fallback). Never cut: Black-Scholes in the shared library, F2a if Pyth is on, and A1 to A4.

## Deployment during the hackathon

Vercel stays frozen until the end:

- Production builds from `EthOnline2026_continuation_track`, which gets no new pushes, so the live site does not change.
- `frontend/vercel.json` sets `git.deploymentEnabled` to false for `AgenticMarkets2026`, so pushes to this branch do not build preview deployments either.

At the end, in this order: delete `frontend/vercel.json`, push, then switch the Vercel project's production branch to `AgenticMarkets2026`. That push and the switch give one fresh production build. Redeploy any changed contracts first and update the address maps in `frontend/config/wagmi.ts`.

## Open questions

- The timezone of the December 10 deadline.
- Whether one project can enter several sponsor tracks.
- Whether a fill on Hedera's EVM counts as "a DeFi action on Hedera" for the Hedera track.
- Whether Fix 1 can redeploy the main vault and router in time, or ships under the fallback.
