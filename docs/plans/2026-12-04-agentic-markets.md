# Agentic Markets 2026: Hackathon Plan

> Superseded in part by [version 2](2026-12-05-agentic-markets-v2.md) (status, December 5 additions, new terms). The designs below still apply.

**Goal:** Bring retail options liquidity on-chain with agent market makers that price and hedge like professional options firms. The steps are in dependency order:

1. Fix 1 replaces the on-chain formula, which is not an option-pricing model, with Black-Scholes. This cuts the pricing error: the old formula priced a 30-day at-the-money call about $400 above fair.
2. Fix 2 adds the oracle defenses that fair prices make necessary. It turns on Pyth (prices about 400 ms old instead of Chainlink's 0.5% update threshold), with a 10-second price-age limit and spreads sized to the remaining staleness. Stale prices were not a problem while the pricing error was so large, because the markup covered the loss.
3. Fix 3 nets identical options, so an offsetting position frees capital. A writer can exit by buying the option back, as in traditional finance, instead of leaving collateral locked until expiry.
4. Fix 4 gives each writer a vault-held book account (options and spot ETH) and locks only the book's worst case over all prices, so short calls covered by long calls or ETH qualify. No margin. Covered calls and spreads then lock only what they can lose, not full collateral for each leg.
5. Fix 5 adds stress-tested margin for books a worst case cannot bound: partial delta hedges and borrowed ETH. Hedges an agent actually runs then reduce collateral, as portfolio margin does at a broker.
6. Hedge-fund-style agents quote, hedge and learn on top. They supply the liquidity: they price every strike, keep spreads tight and hedge their risk, so retail traders always have a quote.

The agent work items (detailed under "Hedge-fund-style agents"):

- **A1:** a reference market-maker agent that quotes from its own RfqVault range with its own money.
- **A2:** pricing and risk models: Black-Scholes on a fitted vol surface, a premium for crowded strikes and hedging cost, and tracking of delta, gamma and vega.
- **A3:** hedging: delta within a band, gamma and vega with options, guardrails, and collateral relief inside the book account.
- **A4:** data and learning: data bought over x402, plus learning from the trade history and fill measurements.
- **A5:** open participation and business models, in two parts:
  - **A5a** (built for the event): the agent's quote signer sits behind a Bloxchain-governed account, so the agent can only sign within on-chain limits set by the LP.
  - **A5b** (out of scope, after the event): the rest of A5. That is selling forecasts or quotes over x402, an ERC-8004 identity with on-chain reputation, the agent's pay as a share of realized profit, and protecting passive capital at full scope.
- **A6:** the demo, with two competing agents, in two parts:
  - **A6a** (built for the event): signed bid quotes in RfqVault, so a holder can sell to an agent (needed for the demo's second flow).
  - **A6b** (the demo itself): the two-agent run on a mainnet fork: both flows, the guardrail rejection, and convergence.

The hackathon ends December 6 at noon Eastern (17:00 UTC). The core is Fixes 1, 2 and 4, the agents (A1 to A3 and A5a) and a demo with one rejected action, so the demo can show hedges reducing collateral. Everything else is in the cut order; A4 and A5 at full scope follow after the event (see Schedule).

**Branch:** `AgenticMarkets2026`, cut from `EthOnline2026_continuation_track` at `45418f4`.

**Event:** ETHGlobal Agentic Markets, online, ends Sunday, December 6, 2026 at noon Eastern (12:00 EST, 17:00 UTC). Tracks seen on the dashboard: Hedera "Smartest DeFi Agent" ($7,000), Tachi "Best Agentic App on Bitcoin" ($1,750), ParticleCS, ENS, Uniswap Foundation.

## Words used

- **LP:** liquidity provider, a writer who puts up collateral and sells options from it.
- **RfqVault:** Smile's request-for-quote vault. An LP opens a range (strikes, expiry, collateral cap) and signs quotes off-chain; a taker's `fill` checks the signature and mints the option.
- **Aqua:** 1inch's shared-liquidity protocol. An LP "ships" collateral to an app through Aqua and keeps it in its own wallet until a fill pulls it.
- **EOA:** an ordinary wallet controlled by a private key, as opposed to a contract account.
- **EIP-712:** the standard for signing typed, structured messages off-chain (a quote, a meta-transaction) that a contract can verify.
- **Intrinsic value:** what an option pays if it expired now, `max(S - K, 0)` for a call.
- **Time value:** the part of the price above intrinsic value; what the buyer pays for the chance of a bigger move.
- **σ (sigma):** the volatility input. Under Black-Scholes it is an implied volatility, the number options markets quote.
- **Spread (structure):** a long option and a short option at two strikes; its value lies between zero and the strike width.
- **Half-spread:** how far a quote sits from its own mid. With a 0.6% half-spread, Ask = mid x 1.006 and Bid = mid x 0.994.
- **Bid side:** quotes to buy. RfqVault today has only Ask-side quotes: an LP signs an offer to sell, and a taker fills it.
- **Arbitrageur:** a trader who buys where an option is cheap and sells where it is dear, until the gap no longer covers the fee.
- **Decision log:** an append-only file where an agent records each decision (quote, skip, hedge, stop) with its inputs and transaction hashes.
- **Bloxchain:** ParticleCS's account framework. An account contract holds the assets, and roles decide who may request, sign, approve or submit each call.
- **SecureOwnable, RuntimeRBAC, GuardController:** Bloxchain's three building blocks. SecureOwnable holds the fixed owner, broadcaster and recovery roles. RuntimeRBAC holds custom roles and which functions they may call. GuardController holds which target contracts each function may call.
- **Meta-transaction (meta-sign, meta-execute):** one wallet signs a call off-chain; another wallet submits it and pays the gas.
- **Broadcaster:** the Bloxchain role that submits signed calls. It can withhold a call but cannot change it.
- **Time lock:** a wait between requesting a call and running it, during which the owner can cancel. On a `BasicAccount` it is 1 to 90 days.
- **ERC-1271:** the standard that lets a contract approve a signature as its own (`isValidSignature`). Bloxchain accounts do not implement it.
- **HCS:** Hedera Consensus Service, an ordered, timestamped message log on Hedera.

## Sponsor tracks

| Track | Prize |
|---|---|
| Hedera | $15,000 in total, of which "Smartest DeFi Agent" is $7,000 |
| Uniswap Foundation | $5,000 |
| ENS | $5,000 |
| Tachi | $1,750 |
| ParticleCS (Bloxchain Protocol) | $1,750 |

- **Primary target: ParticleCS.** A5a puts the agent's quote signer behind a Bloxchain-governed account, so the LP keeps control and the agent can only sign within limits.
- **Secondary, only if time remains:** H1, a decision log on Hedera Consensus Service (HCS, an ordered, timestamped message log on Hedera) for the Hedera track.
- **Not planned:** a full Hedera port, or a Tachi (Bitcoin) deployment.
- The choice depends on an open question: can one project enter several tracks? If it can, the core demo does not change, and only H1 is added. If it cannot, enter ParticleCS alone.

### What Bloxchain provides

Read from the repository at commit `a7fd898` (`github.com/PracticalParticle/Bloxchain-Protocol`), its `docs/` folder and its contracts. docs.bloxchain.app could not be reached from the build container (the proxy refused it, and WebFetch could not resolve the host), so nothing below comes from the site.

- **Chains.** One official deployment, at the same addresses on every network: 10 mainnets (Ethereum, Base, Optimism, Arbitrum One, Polygon, BNB, Avalanche, Arc, Robinhood, Monad) and 6 testnets (Sepolia, Base Sepolia, OP Sepolia, Arbitrum Sepolia, Arc Testnet, Robinhood Testnet). Hedera is not on the list. A mainnet fork therefore already has the official factory (`BasicFactory`, `0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8`), if the fork block is after its deployment. Other chains can deploy their own copy, which is unofficial and unaudited. They need a Cancun-level EVM and a per-transaction gas limit of about 16.7M, because minting an account costs about 16.1M gas.
- **License.** MPL-2.0, applied file by file. Smile stays MIT. Calling the deployed contracts or using their ABIs adds no obligation. A Bloxchain file copied into Smile keeps its MPL-2.0 header. Bloxchain compiles with solc 0.8.35 for the Osaka EVM; Smile uses 0.8.30 for Cancun. So Smile talks to the official deployment through small hand-written interfaces and does not compile Bloxchain source.
- **Audit.** Nethermind NM-0828 (May 2026) covers the core contracts only: no critical, high or medium findings. `BasicAccount` and `BasicFactory` are outside its scope.
- **SecureOwnable** gives each account three fixed roles: one OWNER, up to three BROADCASTERs and one RECOVERY. A broadcaster change waits out the account's time lock unless the owner meta-approves it. An ownership transfer is always time-locked and requested by RECOVERY.
- **RuntimeRBAC** adds custom roles at run time: create a role, add or revoke a wallet, add or remove a function permission. Each change is a batch the owner meta-signs and a broadcaster submits. These changes take effect at once, with no time lock. A permission names a function selector and the actions allowed on it (request, approve or cancel on the time-locked path; sign or execute on the meta path). One grant cannot hold both meta-sign and meta-execute, so the signer and the broadcaster are always different wallets. Any contract can call `hasRole(role, wallet)`. It reverts once the role itself has been removed, so callers wrap it in try/catch.
- **GuardController** keeps a whitelist of target contracts for each function selector. An empty whitelist allows nothing. It checks only the target and the selector, never the call's parameters, so it cannot enforce a price, a lifetime or an amount. Those limits must live in Smile's contracts. If a guarded call reverts inside the target, the outer transaction still succeeds and the record is marked FAILED.
- **The flow.**
  - **Request:** a role holder calls `executeWithTimeLock`, which records a PENDING call with a release time of now plus the account's time lock (1 to 90 days on `BasicAccount`).
  - **Approve:** after the release time, an approver runs it with `approveTimeLockExecution`.
  - **Cancel:** any time while it is pending, with `cancelTimeLockExecution`.
  - **Meta-sign:** a role holder signs an EIP-712 message for one call.
  - **Meta-execute:** a broadcaster submits that signature and pays the gas, and the target sees the account as `msg.sender`. The broadcaster can withhold a call but cannot change it.
  - `requestAndApproveExecution` runs a meta-signed call at once, with no time lock, so the time lock binds only the request path.
  - Revoking a wallet from a role blocks its next action, including signed calls not yet submitted. A request it left pending survives, and the owner must cancel it.
- **No ERC-1271.** No Bloxchain contract implements `isValidSignature`, and accounts reject unknown calls. So a Bloxchain account cannot sign RfqVault quotes the way an EOA does. A5a changes RfqVault to check `hasRole` instead.

## Ground rules

- `forge build && forge test` green before every commit. Frontend changes also pass `cd frontend && npx tsc --noEmit`.
- Never edit `lib/`.
- One task, one commit. Write the failing test first.
- Record `forge build --sizes` in the commit body for every contract whose bytecode changes. The main vault is 24,364 bytes against the 24,576-byte EIP-170 limit.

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
- `test_surface_calibratesAcrossStrikes` (built, `test/SurfaceCalibration.t.sol`): one LP range funds many strikes, all priced from one shared surface (σ per expiry bucket in the hook, skew β, curvature α = 2). Set σ and β from a fit to market marks with α held at 2 (`fitOnchainSmile` in `agents/lib/surface.mjs`; the on-chain shape is the agents' quadratic with a = σ, b = σ·β, c = σ·α). Compare the formula's implied vol at every market strike, and record the error that α = 2 leaves.
- `test_surface_agentQuoteVsFloor` (built): an agent quoting the market's implied vol, plus its 0.6% half-spread, against the 90% floor at every strike, filled end to end at the money and in the first failing wing.
- `test_surface_bumpMovesWholeBucket` (built): one fill moves σ for every strike in its expiry bucket by the same factor, so the smile's shape is unchanged and strikes that did not trade reprice too. Order flow sets the level per expiry, not the shape across strikes.
- `test_surface_calibrate_onlyAdminAndBounded` (built): only the hook's admin calibrates, α is at most 10 and no σ is zero; a later calibration does not reshape an open range.
- **Results** (30-day expiry of the synthetic Deribit fixture). With α fixed at 2, the best σ and β missed by up to 5.65 vol points (2 of 11 strikes within 1 point), and a fair agent quote fell under the 90% floor in the upper wing. So α became a setting: `OptionPricingHook.calibrate(σ per bucket, β, α)`, snapshotted into each new RfqVault, SpreadVault and MarginVault range like β, with `agents/scripts/calibrate.mjs` fitting all three (`784202e`). Calibrated (σ 78.0% at 30 days, β −0.127, α 1.17), every strike is within 0.27 vol points and every fair agent quote clears the floor. The range opened at α = 2 still fails from the 4,000 strike up. Adding α to the main vault first went 236 bytes over the size limit; turning its string reverts into custom errors made room, so the main vault snapshots α too (`test_surface_mainVaultSnapshotsCalibratedAlpha`).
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

- **Commit:** `feat(netting): series keyed by terms and coverShort in SpreadVault and RfqVault`
- Pegged sell orders can come later, to help find the other side of an offset. Netting is what makes the offset free capital.

### Test first

Built in `test/RfqVaultNetting.t.sol` (RfqVault; SpreadVault netting is not built):

- `test_identicalTerms_mintTheSameToken`: two writers' ranges with the same strike, expiry and type mint one token.
- `test_coverShort_releasesExactEscrow_callAndPut`: `coverShort` burns the writer's tokens and releases exactly units x escrow per unit, for a call and a put.
- `test_coverShort_onlyLp_onlyOwnUnits_beforeExpiry`: only a writer, only up to its own short units, only before expiry.
- `test_netting_otherHoldersUnaffected`: one writer netting leaves other holders' payouts unchanged.
- `testFuzz_escrowConservedThroughSettlement`: escrow in equals payouts plus reclaims, through settlement.
- Also: `test_bid_thenCoverShort_netsTheWriter` (`test/RfqVaultBid.t.sol`): a writer buys its option back through its own bid and nets at once.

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
- **Commit:** `feat(netting): vault-held book account with worst-case collateral`

### Test first

Built in `test/BookVault.t.sol`:

- **The rule:**
  - `testFuzz_worstCase_matchesBruteForceGrid`: the computed worst case matches a brute-force scan over a price grid, for fuzzed books including WETH.
  - `test_coveredCall_oneEthQualifies`, `test_coveredCall_045EthRejected`: a covered call qualifies with 1 ETH and is rejected with 0.45 ETH.
  - `test_addingLongCall_releasesCollateral`; `test_putSpread_shortPutHedgedWithLongPut_locksWidthOnly`.
  - `test_depositLong_runsWorstCaseRule`; `test_depositLong_rejectsFakeOrWrongExpiryToken`.
- **Nothing backing the book leaves it:**
  - `test_writerCannotWithdrawBacking`, `test_agentCannotWithdraw`.
  - `test_swapThatUncoversShortCall_reverts`, `test_swap_respectsSlippageLimit`.
- **The named agent's limits:**
  - `test_fill_agentSigns`, `test_agentRevoked_cannotSignOrSwap`, `test_agentCannotFillItsOwnQuote`.
  - `test_agentSales_cappedPerDay`, `test_dailyBuyCap_enforced`.
- **Fills:** `test_fill_replayRejected`, `test_fill_expiredQuoteRejected`, `test_fill_erc1271WriterSigns`, `test_fill_feeMatchesRfqVaultConvention`.
- **Netting and settlement:**
  - `test_coverShort_burnsOwnTokens`.
  - `test_settlement_callPaidInWethThenUsdc`, `test_settlement_callSpread_usdcCoversRemainder`.
  - `testFuzz_settlement_conservesFunds`: escrow is conserved through settlement.

## Fix 5: Stress-tested margin for partial and borrowed hedges

Delta hedging is usually partial, and shorting ETH means borrowing it, so most real hedges leave the book unbounded on one side and Fix 4 cannot count them. Fix 5 counts them under margin. It is an opt-in tier, like MarginVault: the "always pays" promise can break inside it, after the backstop is exhausted, and nowhere else.

- **The account from Fix 4 also holds the Aave position** (USDC deposited, WETH borrowed). The agent can rebalance within limits (target size, slippage, minimum Aave health factor) but cannot withdraw. The vault reads the position directly.
- **Margin by stress test, not by delta.** The requirement is the worst loss of options plus hedge across a set of price moves (and volatility shifts), plus a buffer. Illustration, ignoring time value: a short 30-day 3,000 put hedged with 0.45 ETH short, tested at plus or minus 30%, needs about $500 instead of $3,000.
- **When it fails:** margin calls first, then liquidation. Liquidation unwinds the hedge, and the options go through MarginVault-style takeover, backstop and insurance. The account must also deleverage before Aave liquidates it.
- **Dependencies:** Aave and Uniswap on the target chain, oracle quality for both Smile and Aave, and room for a separate contract (MarginVault has 1,113 bytes of headroom).
- **Commit:** `feat(margin): stress-tested margin for partial and borrowed hedges`

### Test first

Built in `test/StressBookVault.t.sol` (partial hedges with held WETH; the Aave position inside the book is not built):

- `test_stressMatchesIndependentGrid`: the stress requirement matches an independent scan over spot x0.7 to x1.3 and σ plus or minus the vol shift.
- `test_partialHedge_fix4Rejects_stressAccepts`: a short call with a partial ETH hedge fails Fix 4's rule and passes the stress test.
- `test_writerCanWithdrawDownToTheStressLimit`.
- `test_marginCall_thenLiquidation_takeoverRestoresFullCoverage`: a margin call first, then liquidation; the takeover restores full coverage.
- `test_coverShort_allowedInMarginCall`.
- `test_enableStress_onlyOnEmptyBook`, `test_stressParams_onlyOwnerAndBounded`.
- `test_ownerParamChange_doesNotRepriceOpenBook`, `test_newBook_takesParamsCurrentWhenOpened`.
- Agents hedging inside the book: `book mode: the agent hedges by swapping inside the book` (`agents/test/mm.test.mjs`).
- **Not built (they need the Aave position):** the agent cannot rebalance the Aave hedge past its limits; an Aave health factor near its floor triggers deleveraging first; liquidation conserves funds with a borrowed hedge.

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

### Test first (A1 to A4)

The agents are JavaScript; their tests are in `agents/test/` (`npm test`, 52 tests).

- **A2, pricing** (`pricing.test.mjs`, `surface.test.mjs`):
  - The 30-day at-the-money call matches the Python reference within the normal-CDF error; put-call parity; Greeks agree with finite differences; an expired option gives intrinsic value and a step delta.
  - `fitSmile` recovers known smile parameters; the fixture's 30-day at-the-money σ is about 78%; Deribit instruments are parsed and grouped (out-of-the-money only).
  - `fitOnchainSmile` and `hookCalibration` produce the hook's σ, β and α (with `test/SurfaceCalibration.t.sol` under Fix 1).
- **A1, quotes** (`quotes.test.mjs`, `taker.test.mjs`):
  - The EIP-712 type strings and domains match RfqVault and BookVault; signatures recover to the signer.
  - Inventory skew: short inventory raises the Ask, long inventory lowers it, both clamped.
  - Bad inputs never produce a quote; the floor and cap hold; rounding never undercharges.
  - A bid never exceeds fair value (A6a).
  - The taker ignores boards for another RfqVault and approves exactly what it will pay.
- **A3, hedging** (`hedge.test.mjs`, `mm.test.mjs`):
  - No trade inside the band; outside it, trade back to zero with the right sign.
  - The maximum size and daily cost budget hold; unwind before adding the opposite position.
  - `minOut` is the oracle price less slippage; Aave collateral keeps the health factor; the health floor is checked even on ticks with no trade.
  - One short at-the-money call is about −0.545 ETH, and the hedge offsets it; a purchase flips delta, so the hedge becomes a short.
  - After expiry the agent trades nothing on settled options, flattens the hedge's own ETH and withdraws its quotes.
  - A failed sale or repayment leaves the recorded hedge matching the wallet and Aave; a restart rebuilds the book from chain events and the log.
  - A stale oracle withdraws the quotes.
  - Book mode hedges by swapping inside the book, never through the agent's wallet or Aave.
- **A4, data and learning** (`oi.test.mjs`, `model.test.mjs`, `quotes.test.mjs`, `mm.test.mjs`):
  - Subgraph open interest is summed per strike and falls back to RfqVault events when the subgraph is down; B's view rises 0.5 vol point per option of open interest, capped.
  - The model's answer becomes a clamped σ shift; junk, errors and timeouts leave the fallback; the model is asked at most once per refresh window; the prompt sees dates and macro events.
  - Markout feedback: a pick-off widens the strike's half-spread, and a good fill tightens it back, within bounds.
- **Decision log and H1** (`log.test.mjs`, `hcs.test.mjs`): JSONL records, keys redacted, torn lines skipped; each line posted to HCS as written, in order, and a Hedera outage never blocks trading.
- **Not built:** tests for x402 purchases and for gamma and vega hedging, because neither feature exists.

### A5: Open participation and business models

- Keep the interfaces open (signed quotes, the trade history, a quote board) so third-party agents with their own models can compete for the same flow.
- **Managing passive LPs: a Bloxchain-governed quote signer (A5a).** The LP's RfqVault ranges belong to a Bloxchain account.
  - **Roles.** The LP is the account's OWNER. The agent is a wallet in a quote-signer role: it can only request calls or meta-sign them, and a separate BROADCASTER submits them.
  - **Allowed calls.** RuntimeRBAC grants and GuardController's whitelist limit the account's own calls to the RfqVault and Aqua shipping calls: `openRange`, `revokeRange`, `cancelQuote`, `reclaim`, Aqua's `ship` and `dock`, and the token approvals they need. `RfqVault.fill` is not on the list, because the taker calls it, not the LP. The quote limits are checked when `fill` checks the quote's signer.
  - **Limits and who enforces them:**
    - Price floor relative to `formulaQuote`: RfqVault (new in A5a; `fill` enforces nothing like it today).
    - Maximum quote lifetime: RfqVault (new in A5a; today a quote only has its own `ttl` deadline).
    - Daily fill cap: RfqVault (new in A5a; today there is only `maxAmount` per quote and `maxCollateral` per range).
    - Loosening any of these: Bloxchain's time lock. The loosening setter is granted only on the time-locked request path, so it waits at least a day and the owner can cancel it. Tightening is instant.
    - Instant revoke: Bloxchain role removal. The owner revokes the agent's wallet from the role, `hasRole` turns false, and the agent's next quote fails.
  - **Cancelling quotes.** `cancelQuote` cancels quotes under the caller's own key. The agent therefore cancels through the account, as a meta-signed call.
  - **Pay.** The agent is paid a share of realized profit at settlement.
- **Selling forecasts or quotes** over x402.
- **Identity and reputation:** an ERC-8004 identity, with reputation written from facts the contracts already record.
- **Protecting passive capital:** the same skill that makes agents good market makers makes them good snipers. Passive LPs hand pricing to agents rather than quote alone, the formula stays wide as a floor, and open entry keeps a few agents from setting prices together.

### A5a: Bloxchain-governed quote signer

Periphery only. The main vault must not change for this: it has 212 bytes of headroom by the ground rules' figure, and 164 after Fix 2 (measured December 5).

- **The change, in RfqVault** (11,512 bytes of headroom after Fix 2):
  - `fill` accepts a quote signed by a wallet other than `r.lp` when `IBloxAccount(r.lp).hasRole(r.signerRole, signer)` returns true. The call is a staticcall in try/catch, so a removed role reads as false. EOA LPs work exactly as today.
  - Each range gets three limits, set by its LP: a floor (the minimum premium, in bps of `formulaQuote`), a maximum quote lifetime (`ttl - now`), and a daily fill cap (units per day).
  - The setters come in two kinds: tighten (instant) and loosen. The account grants the loosen setter only on the time-locked request path.
- **Bloxchain setup on the fork** (a script, run during the spike):
  - Mint an account from the official `BasicFactory`. OWNER is the LP wallet; BROADCASTER is a second wallet.
  - Create the quote-signer role and add the agent's wallet to it.
  - Whitelist RfqVault and Aqua for the allowed selectors, and grant the agent meta-sign on them.
  - Grant the loosen setters only `executeWithTimeLock`.
- **Test first** (forge). A small test double copies Bloxchain's `hasRole` and time-lock behaviour; a fork test against the official factory runs when `FORK_URL` is set.
  - `test_delegatedQuote_fills`: the agent in the role signs a quote, a taker fills it, and the collateral comes from the account.
  - `test_quoteBelowFloor_rejected`: Agent B's off-market quote (see A6) reverts with `QuoteBelowFloor`.
  - `test_quoteLifetimeAboveMax_rejected` and `test_dailyCap_rejected`.
  - `test_loosenLimit_waitsTimeLock_ownerCanCancel`: approving before the release time reverts, the owner can cancel, and approving after the release time applies the new limit.
  - `test_revokedSigner_nextQuoteRejected`: after the wallet is revoked from the role, the next quote fails `fill`.
  - `test_eoaLp_unchanged`.
  - When a Smile check rejects a call that Bloxchain submitted, the outer transaction succeeds and the record shows FAILED. The fork test asserts that status, not a revert.
- **Verify:** `forge test --match-contract RfqVaultDelegatedSigner`, then the full `forge test`; on the fork, `FORK_URL=<rpc> forge test --match-contract BloxchainFork`.
- **Commit:** `feat(rfq): Bloxchain-governed quote signer with on-chain quote limits (A5a)`. Record `forge build --sizes` in the body (RfqVault changes; the main vault does not).

### A6: Demo: two competing agents

The numbers are illustrative. They come from Black-Scholes with r = 0, spot 3,000 and a 30-day at-the-money call, whose fair value is $273.90 at σ = 80%. Recompute them with Fix 1's on-chain pricer before recording.

- **Agent A** prices from a fitted Deribit surface: σ about 78%, mid $267.08, Ask $268.68, Bid $265.47, delta 0.545.
- **Agent B** is a model that also reads news and subgraph open interest: σ about 82%, mid $280.71, Ask $282.40, Bid $279.03, delta 0.547.
- Each uses about a 0.6% half-spread, ships its own RfqVault range, and signs quotes that live 30 to 60 seconds.

The walkthrough:

1. **Flow 1.** A taker buys the call and fills against A, which has the lower Ask: $268.68 to A plus the 1% fee of $2.71, $271.39 in total. A's net delta leaves its band, so A buys about 0.55 ETH on Uniswap, and logs the decision with its inputs.
2. **Flow 2.** A taker sells the call to B at B's higher Bid, $279.03. This needs A6a, because RfqVault has no bid side today. B hedges by shorting about 0.55 ETH through Aave: it supplies USDC, borrows WETH and sells it on Uniswap. Without A6a, B lifts A's Ask itself, paying $271.39 for an option it values at $280.71, and hedges the same way.
3. **Convergence.** A sells at $268.68 while B buys at $279.03. An arbitrageur buys from A for $271.39 with the fee, and sells to B fee-free (the 1% protocol fee applies only on buys), making $7.63 per option. Both agents re-quote toward each other. The arbitrage stops once their mids are within about 2.2%, for example A at 79.1% and B at 80.9% (mids $270.88 and $276.91).
4. **Guardrail rejection** (the required one rejected action). B's model emits a quote at a stale 68% σ: Ask $234.35, 14.9% under `formulaQuote` ($275.44 at the deployed σ of 80%). A5a's floor, set at 10% under `formulaQuote` ($247.89), rejects the fill on-chain with `QuoteBelowFloor`. Show the revert.
5. **Capital relief.**
   - Before: A's short call in RfqVault locks 1 WETH, $3,000.
   - After, under Fix 5: with the 0.55 ETH hedge, the worst loss on a ±30% stress test is $495, or $226 counting the premium received.
   - The partial 0.55 ETH hedge counts only under Fix 5. If Fix 5 is cut, use Fix 4 for this part instead:
     - A covered call: the book holds 1 ETH, so it needs no extra collateral, and that ETH is also the hedge.
     - Or a 3000/3200 call spread: buying the 3200 call for about $189.54 cuts the worst case from $3,000 to $200.
6. **Output.** A decision log per agent, a video of five minutes or less, and a README section on how the agents decide.

Video script (5:00):

| Time | Step |
|---|---|
| 0:00-0:20 | What Smile is; two agents with different models compete for the same flow |
| 0:20-0:50 | Both quote boards: surfaces, σ, Asks and Bids |
| 0:50-1:40 | Flow 1: taker fills A; A's delta-band hedge on Uniswap; decision log |
| 1:40-2:20 | Flow 2: taker sells to B; B shorts through Aave |
| 2:20-3:00 | Convergence: the gap, the arbitrage, both agents re-quoting |
| 3:00-3:40 | Guardrail rejection: B's off-market quote reverts on-chain |
| 3:40-4:30 | Capital relief: collateral before and after the hedge |
| 4:30-5:00 | How the agents decide; what is deterministic; links |

**One-agent fallback**, if the second agent (and A6a with it) is cut: the demo is Agent A alone. Flow 1 (0:20-1:40), then the guardrail rejection with A's own off-market quote (1:40-2:40), then capital relief through a Fix 4 covered call or spread (2:40-4:00), then the wrap-up. Flow 2 and convergence are dropped.

On a fork, Chainlink's price is frozen. To show the agents reacting to a move, point Smile at a mock feed the demo moves, as the Arc deployment does. Aave's own oracle stays at the fork price.

### A6a: Signed bid quotes in RfqVault (needed for Flow 2; cut with the second agent)

- **The change** (periphery only):
  - An LP signs a Bid: the option token, a maximum amount, a price per unit, a `ttl` and a nonce.
  - A taker delivers the option tokens to the LP and receives the bid in USDC from the LP. Like closing, it is fee-free.
  - Only genuine RfqVault option tokens are accepted (checked against `optionTokens`).
  - With Fix 3, series are keyed by terms, so B can buy A's token and net it against its own shorts. Without Fix 3, B holds it to expiry.
- **Test first:**
  - `test_bidFill_movesTokensAndUsdc`.
  - `test_bid_replayAndExpiryRejected`.
  - `test_bid_onlyGenuineRfqTokens`.
  - `test_bid_feeFree`.
  - `test_bid_delegatedSigner` (works with A5a's role check).
- **Verify:** `forge test --match-contract RfqVaultBid`, then the full `forge test`.
- **Commit:** `feat(rfq): signed bid quotes (A6a)`.

### H1: HCS decision log (optional; cut first)

- Each agent action (quote, fill seen, hedge, rejection) writes a SHA-256 digest of its decision-log record to a Hedera Consensus Service topic, as an audit trail. Failing to post never blocks trading.
- **Test first:** the posted digest matches the local log record; a Hedera outage leaves the agent quoting and hedging.
- **Verify:** run one agent against a Hedera testnet topic and compare the topic's messages with the log.
- **Commit:** `feat(agents): HCS decision log (H1)`.
- A full Hedera port is out of scope. Aqua/SwapVM, Chainlink round history, Aave and Pyth availability on Hedera are all unverified, Hedera has no local fork like Anvil's, and Bloxchain is not deployed there.

## Schedule (event ends December 6 at noon Eastern, 17:00 UTC)

| Day | Work |
|---|---|
| December 4 | Fix 1: Black-Scholes in a shared pricer, tests, frontend mirror, sizes (done, `fb62d8e`) |
| December 5 | Fix 2 committed (`af5cd2f`, `5e55711`). Fix 4: vault-held book account. A half-day Bloxchain spike, before the agents: the official factory on the fork, the role and whitelist setup, `hasRole` read from RfqVault. A5a. A1 to A3 start alongside. |
| December 6 (to noon Eastern) | A1 to A3 finished; A6 demo on a mainnet fork; video, README, submission, Vercel unfreeze |
| After the event | Whatever was cut: Fix 3, Fix 5, the second agent and A6a, H1, the main-vault redeploy; A4 and A5 at full scope |

The deadline moved from December 10 to December 6, so the Bloxchain spike moved from December 8-9 to December 5. It still comes before the agents.

Inside the new vault, Fix 4's book account already cancels a long against a short of the same option, so Fix 3 is needed only for the existing SpreadVault and RfqVault.

The agent is the submission, so agent work starts on December 5, alongside Fix 4. A fix that is not finished by the morning of December 6 ships after the event.

**Cut order if behind:** H1 and F2e/F2f first, then Fix 3 (Fix 4 covers its use for the agents), then the main-vault and router redeploy (Fix 1 ships under its fallback), then the second agent in the demo (and A6a with it), then Fix 5. Never cut: Black-Scholes in the shared library, F2a if Pyth is on, Fix 4, A1 to A3, A5a, and a demo with one rejected action.

At a December 6 deadline, expect everything in the cut order to be cut unless time remains. F2e and F2f are already built, in the Fix 2 commits, so cutting them only means leaving them out of the demo.

## Deployment during the hackathon

Vercel stays frozen until the end:

- Production builds from `EthOnline2026_continuation_track`, which gets no new pushes, so the live site does not change.
- `frontend/vercel.json` sets `git.deploymentEnabled` to false for `AgenticMarkets2026`, so pushes to this branch do not build preview deployments either.

At the end, in this order: delete `frontend/vercel.json`, push, then switch the Vercel project's production branch to `AgenticMarkets2026`. That push and the switch give one fresh production build. Redeploy any changed contracts first and update the address maps in `frontend/config/wagmi.ts`.

## Open questions

- Whether one project can enter several sponsor tracks. The track choice depends on it (see Sponsor tracks).
- Bloxchain chain support for the demo: is the official catalog deployed at the mainnet fork block Smile will use? Does its Osaka-compiled bytecode run on a fork set to Smile's Cancun EVM? Do the ParticleCS rules accept a fork demo, or do they need Sepolia or Arc testnet, where Bloxchain is also official?
- How Smile reaches Bloxchain: the official factory on the fork through hand-written interfaces (planned), the published artifacts, or a separate compiler profile.
- Who is the broadcaster in the demo. A revoke needs an owner signature and a broadcaster submission, so a one-person instant revoke means the LP also holds a broadcaster slot.
- Whether a minimum time lock of one day for loosening a limit is acceptable. Owner plus broadcaster can always bypass it through an instant role change, so it protects against the agent, not against the LP.
- How the core at `a7fd898` differs from the audited commit (`cf91f1a2`), which the shallow clone cannot show.
- Whether HCS logging (H1) is worth the time.
- Whether Fix 1 can redeploy the main vault and router in time, or ships under the fallback.
- Whether testnet Aave and Uniswap deployments are worth using, or the demo stays on a mainnet fork.
