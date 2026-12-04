# Agentic Markets 2026: Hackathon Plan

**Goal:** Bring retail options liquidity on-chain with agent market makers that price and hedge like professional options firms. The steps are in dependency order:

1. Fix 1 replaces the on-chain formula, which is not an option-pricing model, with Black-Scholes.
2. Fix 2 adds the oracle defenses that fair prices make necessary.
3. Fix 3 nets identical options, so an offsetting position frees capital.
4. Fix 4 gives each writer a vault-held book account (options and spot ETH) and locks only the book's worst case over all prices, so short calls covered by long calls or ETH qualify. No margin.
5. Fix 5 adds stress-tested margin for books a worst case cannot bound: partial delta hedges and borrowed ETH.
6. Hedge-fund-style agents quote, hedge and learn on top.

The hackathon (ends December 10) delivers Fixes 1-5 and the agents, so the demo can show hedges reducing collateral. A4 and A5 at full scope may follow (see Schedule).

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
- Check that Pyth has an ETH/USD feed on the target chain.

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

## Fix 4: Vault-held book account with worst-case collateral

The vault can only count hedges it controls: a hedge in the writer's own wallet can be closed a second after collateral is released. Fix 4 gives each writer a book account the vault controls, holding everything that offsets their short options, and locks only the book's worst case.

Fix 3 nets only identical options, and SpreadVault escrows an exact worst case only within one structure. An agent's hedges are at different strikes and in ETH: short a 3,000 put and hold a 2,800 put, and Fix 3 still locks $3,000, though the pair can never lose more than $200.

- **What the account holds:** USDC, spot WETH, and long options, all locked while they back the book. The writer's short options are sold from it. The writer, or an agent it names, can buy and sell WETH on Uniswap and buy options within limits, but cannot withdraw anything backing the book. It is a new sibling vault, or a per-writer contract like `FirmEscrow`.
- **The rule (no margin).** At one expiry, the book's value at settlement price S is USDC + WETH x S + long payoffs - short payoffs. That is piecewise linear, with kinks only at the strikes. The account must stay non-negative at S = 0 and at every strike, and above the top strike the slope (long calls + WETH - short calls) must not be negative. Lock exactly what that requires. The book never gets a margin call or liquidation, so "a written option always pays" holds.
- **What qualifies:**
  - Short puts hedged with long puts.
  - Short calls hedged with long calls or held ETH, as long as long calls plus ETH at least equal the short calls. A covered call (1 ETH per call) is the simplest case.
  - Mixed books such as condors and collars.
- **What does not:** a partial delta hedge. Short one call with 0.45 ETH held, and above the strike the book loses 0.55 for each $1 rise, with no ceiling. Borrowed ETH (an Aave short) is the same. Those go to Fix 5.
- **Every change re-checks the book:** a sale, a purchase, a swap, a burn, or expiry. Collateral is released when the worst case falls and pulled when it rises. A swap or withdrawal that would break the rule reverts.
- **Test first:** the computed worst case matches a brute-force scan over a price grid (fuzzed books including WETH); a covered call qualifies with 1 ETH and is rejected with 0.45 ETH; adding a long call releases collateral; a swap that would uncover a short call reverts; the writer and agent cannot withdraw backing assets; escrow is conserved through settlement.
- **Commit:** `feat(netting): vault-held book account with worst-case collateral`

## Fix 5: Stress-tested margin for partial and borrowed hedges

Delta hedging is usually partial, and shorting ETH means borrowing it, so most real hedges leave the book unbounded on one side and Fix 4 cannot count them. Fix 5 counts them under margin. It is an opt-in tier, like MarginVault: the "always pays" promise can break inside it, after the backstop is exhausted, and nowhere else.

- **The account from Fix 4 also holds the Aave position** (USDC deposited, WETH borrowed). The agent can rebalance within limits (target size, slippage, minimum Aave health factor) but cannot withdraw. The vault reads the position directly.
- **Margin by stress test, not by delta.** The requirement is the worst loss of options plus hedge across a set of price moves (and volatility shifts), plus a buffer. Illustration, ignoring time value: a short 30-day 3,000 put hedged with 0.45 ETH short, tested at plus or minus 30%, needs about $500 instead of $3,000.
- **When it fails:** margin calls first, then liquidation. Liquidation unwinds the hedge, and the options go through MarginVault-style takeover, backstop and insurance. The account must also deleverage before Aave liquidates it.
- **Dependencies:** Aave and Uniswap on the target chain, oracle quality for both Smile and Aave, and room for a separate contract (MarginVault has 1,113 bytes of headroom).
- **Test first:** the stress requirement matches a brute-force scan; the agent cannot withdraw the hedge or rebalance past its limits; liquidation conserves funds; an Aave health factor near its floor triggers deleveraging first.
- **Commit:** `feat(margin): stress-tested margin for partial and borrowed hedges`

## Hedge-fund-style agents

The goal is agents with the incentives and tools of a professional options firm: pricing and risk models, fundamental, technical and alternative data, hedging beyond delta, and a business that sells their skill. Smile's job is to be the venue such agents want to trade on. The model decides what to quote, when to stop and how to hedge. The Greeks, hedge sizing and every limit stay in deterministic code and in the contracts.

### A1: Reference market-maker agent

- An open-source agent that makes markets with its own money. It ships its own `RfqVault` range and signs its own quotes, which `fill` already accepts (`signer == r.lp`, `RfqVault.sol:288`), so no contract change is needed.
- Model calls can use the copilot's existing providers (Vercel AI SDK).

### A2: Pricing and risk models

- Price with Black-Scholes on a volatility surface fitted to market data (Deribit, already read by `frontend/lib/copilot/deribit.ts`), plus a premium for crowded strikes (subgraph open interest and its own inventory) and for hedging cost.
- Track the book's delta, gamma and vega. Sign short-lived quotes (30 to 60 seconds) and log every decision with its inputs.

### A3: Hedging

- **Delta, within a band:** rebalance only when net delta passes a threshold. Short ETH by depositing USDC on Aave, borrowing WETH and selling it on Uniswap; go long by buying WETH. Unwind in reverse.
- **Gamma and vega:** hedge with options across strikes and expiries, starting with SpreadVault spreads.
- **Optional:** ETH perps on Hyperliquid through an API wallet that can trade but not withdraw.
- **Guardrails:** a hedge account separate from Smile collateral, caps on hedge size and swap slippage, a minimum Aave health factor with automatic deleveraging, and a daily cost budget.
- **Collateral relief:** hedges count only inside the vault-held book account. Long options and held ETH that bound the book count under Fix 4's worst case; partial delta hedges and borrowed ETH count under Fix 5's margin. Hedges in the agent's own wallet or on Hyperliquid reduce risk but not collateral.

### A4: Data and learning

- Buy market data and analysis per request over x402.
- Learn from Smile's trade history (the subgraph) and from F2e's fill measurements.

### A5: Open participation and business models

- Keep the interfaces open (signed quotes, the trade history, a quote board) so third-party agents with their own models can compete for the same flow.
- **Managing passive LPs:** the delegated quote signer, with LP-set limits (a price floor relative to `formulaQuote`, a maximum quote lifetime, a daily fill cap, instant revoke). This includes fixing `cancelQuote`, which cancels quotes under the caller's own key. The agent is paid a share of realized profit at settlement.
- **Selling forecasts or quotes** over x402.
- **Identity and reputation:** an ERC-8004 identity, with reputation written from facts the contracts already record.
- **Protecting passive capital:** the same skill that makes agents good market makers makes them good snipers. Passive LPs hand pricing to agents rather than quote alone, the formula stays wide as a floor, and open entry keeps a few agents from setting prices together.

### A6: Demo

- Two agents with different models compete for the same flow. Each fills a quote end to end and hedges on Aave and Uniswap on a mainnet fork (`./local.sh` with `FORK_URL`).
- One action is rejected by a limit, on-chain.
- Collateral before and after hedging: a book netted to its worst case, including a short call covered by long calls and held ETH (Fix 4), and a partial delta hedge lowering the requirement under stress-tested margin (Fix 5).
- Show the decision log, a video of five minutes or less, and a README section on how the agents decide.
- On a fork, Chainlink's price is frozen. To show the agents reacting to a move, point Smile at a mock feed the demo moves, as the Arc deployment does. Aave's own oracle stays at the fork price.

## Schedule (event ends December 10)

| Day | Work |
|---|---|
| December 4 | Fix 1: Black-Scholes in a shared pricer, tests, frontend mirror, sizes |
| December 5 | Fix 2: F2a price-age setters, F2c delta-sized floor, F2f confidence band. F2b is a deploy-time setting. |
| December 6 | Fix 3: netting identical options in SpreadVault and RfqVault |
| December 7 | Fix 4: vault-held book account with worst-case collateral |
| December 8 | Fix 5: stress-tested margin for partial and borrowed hedges |
| December 9 | A1 to A3 and A6: reference agents, models, hedging through Fixes 4 and 5, demo on a mainnet fork |
| December 10 | Video, README, submission, Vercel unfreeze |
| After the event | A4 and A5 at full scope |

Inside the new vault, Fix 4's book account already cancels a long against a short of the same option, so Fix 3 is needed only for the existing SpreadVault and RfqVault.

The agent is the submission, so agents start on December 9 at the latest. A fix that is not finished by then ships after the event.

**Cut order if behind:** F2e and F2f first, then Fix 3 (Fix 4 covers its use for the agents), then the main-vault and router redeploy (Fix 1 ships under its fallback), then the second agent in the demo, then Fix 5. Never cut: Black-Scholes in the shared library, F2a if Pyth is on, Fix 4, A1 to A3, and a demo with one rejected action.

## Deployment during the hackathon

Vercel stays frozen until the end:

- Production builds from `EthOnline2026_continuation_track`, which gets no new pushes, so the live site does not change.
- `frontend/vercel.json` sets `git.deploymentEnabled` to false for `AgenticMarkets2026`, so pushes to this branch do not build preview deployments either.

At the end, in this order: delete `frontend/vercel.json`, push, then switch the Vercel project's production branch to `AgenticMarkets2026`. That push and the switch give one fresh production build. Redeploy any changed contracts first and update the address maps in `frontend/config/wagmi.ts`.

## Open questions

- The timezone of the December 10 deadline.
- Whether one project can enter several sponsor tracks.
- Whether Fix 1 can redeploy the main vault and router in time, or ships under the fallback.
- Whether testnet Aave and Uniswap deployments are worth using, or the demo stays on a mainnet fork.
