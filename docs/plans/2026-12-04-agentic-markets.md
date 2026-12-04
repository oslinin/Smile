# Agentic Markets 2026: Hackathon Plan

**Goal:** Bring retail options liquidity on-chain with agent market makers. The first fix is pricing: the on-chain formula is not an option-pricing model, so any agent, vault or trader that relies on it is misled. Fix 1 replaces it with Black-Scholes. Fix 2 adds the oracle defenses that fair prices make necessary.

**Branch:** `AgenticMarkets2026`, cut from `EthOnline2026_continuation_track` at `45418f4`.

**Event:** ETHGlobal Agentic Markets, online, December 2026. The end date is unconfirmed (sources say December 6 or December 10); check the dashboard. Tracks seen on the dashboard: Hedera "Smartest DeFi Agent" ($7,000), Tachi "Best Agentic App on Bitcoin" ($1,750), ParticleCS, ENS, Uniswap Foundation.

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

Today's markup hides stale-oracle losses: a 0.5% stale move is worth about $7.50 on an at-the-money option (0.5 delta x 0.5% x 3,000), against a formula price about $400 above fair. After Fix 1 that cushion is gone, so the LP's edge must come from deliberate defenses:

1. Quote from the existing Pyth adapter (`src/oracles/PythSpotAdapter.sol`) with a maximum price age of a few seconds. A looser bound lets a taker submit whichever recent price suits them.
2. Set the base spread to at least delta x Chainlink's 0.5% deviation threshold x spot (R4).
3. Keep per-block caps (R1) and size impact (R2).
4. Record, for every fill, how the price moved one, five and thirty minutes later (R8), to show whether flow is still one-sided.

## Candidates after Fixes 1 and 2 (not yet decided)

- **Delegated quote signer on `RfqVault`.** The LP names an agent key and sets limits: a floor relative to `formulaQuote`, a maximum quote lifetime, a daily fill cap, instant revoke. Also update `cancelQuote`: it cancels quotes under the caller's own key, so an agent's cancel would not reach the LP's quotes.
- **Agent loop.** Price with Black-Scholes plus a crowding premium, hedge delta by buying SpreadVault spreads within a daily budget, log each decision. Hedera extras: decision log on HCS, data paid for over x402, ERC-8004 or HCS-14 identity.
- **Deployment target.** Hedera needs an ETH/USD feed check and USDC token association; HBAR options on the HBAR/USD Chainlink feed are the alternative. Tachi on Bitcoin Signet needs an oracle check.
- **Early exits.** Pegged sell orders for SpreadVault and RfqVault holders, who can only hold to expiry today.

## Deployment during the hackathon

Vercel stays frozen until the end:

- Production builds from `EthOnline2026_continuation_track`, which gets no new pushes, so the live site does not change.
- `frontend/vercel.json` sets `git.deploymentEnabled` to false for `AgenticMarkets2026`, so pushes to this branch do not build preview deployments either.

At the end, in this order: delete `frontend/vercel.json`, push, then switch the Vercel project's production branch to `AgenticMarkets2026`. That push and the switch give one fresh production build. Redeploy any changed contracts first and update the address maps in `frontend/config/wagmi.ts`.

## Open questions

- The hackathon's end date and timezone.
- Whether one project can enter several sponsor tracks.
- Whether a fill on Hedera's EVM counts as "a DeFi action on Hedera" for the Hedera track.
- Whether Fix 1 can redeploy the main vault and router in time, or ships under the fallback.
