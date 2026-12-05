# Known Limitations, Risks, and Recommendations

> L1 to L15 cover versions 1 and 2. Version 3 (Agentic Markets 2026) has its own list, AM1 to AM12, in [submission-agentic-markets.md](submission-agentic-markets.md#limitations).

This document is the honest record of Smile's design trade-offs. It captures a
series of design discussions from development so the reasoning survives the
sessions that produced it. It is written for three audiences:

- **LPs** deciding whether to ship a range — Part 1 explains, in plain
  language, the risk you are actually taking.
- **Integrators and auditors** — Part 2 enumerates the known limitations with
  code references.
- **Future contributors** — Part 3 is the sequenced roadmap of mitigations,
  with the rationale for the ordering.

Nothing here is a bug. Every limitation below is a *trade* the protocol made
deliberately, usually exchanging some market-making efficiency for
trustlessness. The point of this document is that you should know the price.

---

## Part 1 — The concepts, in plain language

### What an LP on Smile actually is

When you authorize a strike range, you are not "depositing into a pool." You
are becoming a **market maker**: someone who posts standing prices and waits
for other people to trade against them. The protocol quotes two prices on your
behalf for every strike in your range:

- the **Ask** — what a buyer pays you for an option;
- the **Bid** — what you pay a holder who sells the option back
  (`close()`).

The Ask is always higher than the Bid. That gap is the **bid-ask spread**, and
it is your compensation for standing in the market. Every round trip (someone
buys at the Ask, later sells at the Bid) pays you the spread.

The natural question is: why does the spread need to exist at all? Why not
quote one fair price? The answer is the single most important concept in this
document.

### Adverse selection, from zero

Start away from finance. You're selling a used car for a fixed, posted,
non-negotiable price of $10,000. Two kinds of buyers show up:

1. People who just need a car. Some think it's worth $9,500 and walk away;
   some think it's worth $10,500 and buy. Their errors are random — on
   average, you get a fair price from them.
2. A mechanic who inspects the engine and knows something you don't. The
   mechanic **only buys if the car is secretly worth more than $10,000**. If
   it's worth less, they walk away.

Notice the asymmetry: the mechanic never loses to you, and you never win
against the mechanic. You can't tell the two kinds of buyers apart — they
both just hand you $10,000. But the *composition of who chooses to trade with
you* is skewed against you. The trades you actually receive are **selected
adversely**. That is adverse selection: when the other side gets to decide
whether to trade at your fixed price, the ones who say yes are
disproportionately the ones who know your price is wrong.

Now translate to Smile, with real numbers:

- ETH trades at $3,000. The on-chain Chainlink feed says $3,000, and the
  vol surface prices a 3,100-strike call at **$68**.
- News hits. On Binance, ETH jumps to $3,020 within one second. Chainlink
  only publishes a new price when the change exceeds its **deviation
  threshold** (0.5% for ETH/USD) or a heartbeat timer expires — so on-chain,
  ETH is still "$3,000" and the call still costs $68.
- A fast trader (a **sniper**) sees both prices. The call is now genuinely
  worth about $74. They buy as many as your range allows at $68.
- Chainlink updates. Your quote catches up. The sniper is up ~$6 per option,
  and that money came out of your collateral's expected value.

You were **picked off**: filled at a **stale quote** — a posted price that no
longer reflects reality. The sniper is **informed flow** (they traded because
they knew something the price didn't reflect). The ordinary trader who buys a
call to hedge or speculate is **uninformed flow** — not stupid, just not
trading *against your error* specifically; their trades are roughly fair for
you and they pay you the spread. Flow that is systematically informed is
called **toxic flow**, because filling it systematically loses money.

The punchline, due to Glosten and Milgrom (1985): since you cannot tell the
mechanic from the ordinary buyer, your only defense is to charge *everyone*
a spread wide enough that your winnings from the uninformed cover your losses
to the informed. **The spread is an insurance premium against your own
ignorance of who you're trading with.** A market with more snipers needs wider
spreads; a market that could magically exclude snipers could quote nearly
zero spread. Every limitation in Part 2 is a variation on this theme, and
every recommendation in Part 3 is an attempt to shrink the insurance premium
honest users have to pay.

### The Greeks, briefly

The **Greeks** measure how an option position's value moves when market
conditions move. For a Smile LP the relevant four are:

| Greek | Measures sensitivity to… | A short-option LP has… | Plain meaning |
|---|---|---|---|
| **Delta (Δ)** | spot price | negative (short calls) | You lose as ETH rises past your strikes |
| **Gamma (Γ)** | *speed* of spot moves | negative | Big moves in either direction hurt more than proportionally |
| **Vega** | implied volatility | negative | You lose when the market gets more volatile |
| **Theta (Θ)** | passage of time | positive | You earn a little every calm day |

Short gamma + short vega + long theta is the classic market-maker profile:
**you are paid steadily for absorbing the risk of sudden moves.** Writing
options over a whole strike range makes this precise: by a classical result
(Carr–Madan static replication), a portfolio of options spread across all
strikes replicates a **variance swap** — a bet on realized volatility itself.
An LP whose range fills broadly is therefore, to first order, **short
volatility as an asset class**: profitable in calm markets, hit hardest in
turbulent ones. If that risk profile isn't what you want, don't ship a wide
range.

---

## Part 2 — The limitations

> **Status update:** since this document was written, the Phase 1–2
> mitigations have been implemented: L3 (post-trade-only repricing) is
> addressed by size-convex intra-trade pricing, L4 (unbounded per-block
> drain) by per-authorization block caps, L1/L2 partially by the
> staleness-scaled spread plus the optional Pyth quoting adapter, and L11
> (soft liquidity) by the firmness bond, reliability counters, and
> phantom-depth-aware `bestQuote` routing. The sections below describe the
> UNMITIGATED design so the reasoning stays legible; see
> [Solutions](#solutions) for what is now in place.
>
> **EthOnline 2026 (September 2026):** L8 is partially lifted by two opt-in
> sibling vaults — `SpreadVault` (S12) escrows a credit spread's true maximum
> loss and `MarginVault` (S13) lets a put writer post initial margin, at the
> price recorded in L13. L12a is lifted by the subgraph. R6 is built as
> `RfqVault`. Note that R1's per-authorization block cap lives in the main
> vault only; the three sibling vaults have no per-block cap, so L4 applies
> to them in full. Per-integration pages (Help → Integrations) collect the entries
> that touch each protocol. L14 records that the Uniswap v4 hook entrance
> (`beforeSwap`/`afterSwap`) has never run outside tests; L15 that
> self-fills are permitted and why the demo receipts are ones.

### L1. Stale-quote sniping — the oracle latency gap

The premium is computed from Chainlink's last published price
(`OptionPremiumInstruction.sol` reads `latestRoundData()`). Between real-world
price changes and the next Chainlink update, every quote is stale, and stale
quotes are free money for whoever notices first (Part 1). The
`maxStalenessSec` guard (`OptionPremiumInstruction.sol:190-194`, and
`AquaCollateralVault.sol:725-728` for the vault's put pricing) rejects quotes
against an *old* round — but it cannot reject quotes against a *fresh round
that is already wrong*.

### L2. The invisible window — sub-threshold drift is undetectable

Chainlink ETH/USD publishes on a 0.5% deviation or a heartbeat. Inside that
threshold the off-chain price can drift up to 0.5% with **no on-chain signal
of any kind**. No contract check can detect what the chain has never been
told; this window is invisible *by definition*, not by implementation. The
only defense is pricing: the LP's edge per trade must exceed the expected
adverse move within the threshold — roughly **Δ × 0.5% × spot** of premium per
option. The spread as first built (asymmetric Ask/Bid rounding plus the smile
markup) was not explicitly calibrated to this floor.

> **Addressed by Fix 2 (December 2026)** — see R4 below. Every pricing path
> now floors its half-spread at ceil(Δ × deviationBps × spot / price), with
> `deviationBps = 50` on every vault that quotes from Chainlink, so the edge
> covers the hidden move on the Ask and the Bid. SpreadVault sizes one such
> edge per structure from its net delta and caps the debit at the maximum
> payoff. **Caveat:** the floor stays inside the 20% half-spread cap, which
> cuts it short on short-dated options slightly out of the money (at
> S = 3,000, a 1-day K = 3,300 call or K = 2,700 put needs about a third);
> there the edge is still below Δ × 0.5% × spot. Behind Pyth, the window
> shrinks to the allowed price age instead (R5).

### L3. Repricing happens after the trade, not during it

Demand feedback exists — every buy bumps the tenor bucket's σ by
`GAMMA = 0.005e18` (0.5 vol points) and every sellback bumps it down
(`OptionPricingHook.sol:90-105`, called from `AquaCollateralVault.sol:405` and
`:558`) — but the bump lands **after** the fill. The trader always executes at
the pre-bump price. A market maker who repriced only after each fill would be
run over; the on-chain analog is that a sniper pays no price impact on the
trade where it matters.

### L4. One transaction can drain a whole range

There is no per-block or per-trade size limit — a single `buy()` may consume
an authorization's entire remaining `maxCollateral` at one price. Combined
with L1–L3, the worst case is: oracle goes stale → sniper drains the full
range in one transaction at one wrong price → σ bump fires too late to matter.
The loss per staleness event is bounded by `maxCollateral`, not by anything
smaller.

### L5. On-chain rules cannot reject informed traders

It is tempting to ask the contract (or the v4 hook) to "reject malicious
trades." It can't, for a structural reason: **every on-chain rule is public.**
A sniper simulates your rejection logic before submitting and only sends
transactions that pass. Rules can filter mechanically definable *patterns* —
staleness, size, rate — but never *information*, because informedness is not
observable on-chain. (If you could identify informed traders, Part 1 says you
wouldn't need a spread at all.) Rejection is therefore the wrong frame;
**pricing is the right one** — make toxic flow pay for its toxicity (see R1–R4).

### L6. Passive LPs inherit the protocol's pricing model

The LP delegates pricing entirely to on-chain state: the σ tenor buckets, the
smile curvature α, and the skew β. This creates a second-order exposure beyond
the ordinary Greeks — **parameter risk**: ∂P/∂α ∝ vega·ln²(K/S) and
∂P/∂β ∝ vega·ln(K/S) (the smile-space analogs of volga and vanna). In
trader-native terms these are the familiar desk exposures — sensitivity to
the **25Δ butterfly** (α) and the **25Δ risk reversal** (β) — not bespoke
protocol Greeks (see the Overview's "Reading the surface like a trader"). If
governance moves α/β, or the demand-feedback loop walks a σ bucket away from
fair, every open quote in every affected range marks against the LP with no
action on their part. There is currently no dashboard surfacing this exposure.

### L7. The demand-feedback loop is nudgeable

σ bumps are triggered by trades, and trades can be manufactured. Buying bumps
σ up; selling back bumps it down. An attacker who wants a cheaper entry could
sell back options to walk σ down before buying size. The attack is *costly* —
each round trip pays the full bid-ask spread, and the protocol fee (1% on the
Ask, none on sellbacks) taxes re-entry — and `GAMMA` is small, so moving σ
materially takes many paid round trips. It is a bounded nuisance rather than a
free lunch, but the loop is not manipulation-proof.

### L8. Full collateralization is capital-inefficient — on purpose

Every call locks 1 WETH per unit regardless of strike
(`AquaCollateralVault.sol:395`); every put locks the full strike value in USDC
(`:398`). A margin system would let the same capital write 5–20× the notional.
Smile chose full collateralization because it eliminates liquidation
machinery, margin oracles, and insolvency risk — an option, once written, can
*always* pay out. The cost is that LP returns on capital are structurally
lower than a margined venue's. Aqua softens this (collateral stays in the LP's
wallet, unrehypothecated, until the moment of sale) but does not remove it.

> **Update (EthOnline 2026):** two opt-in rungs now sit above the main
> vault. `SpreadVault` (S12) margins a credit spread at its true maximum
> loss — 0.0625 WETH instead of 1 WETH for a 3000/3200 call credit spread,
> 200 USDC instead of 3,200 for the put twin — without changing the
> "always pays" property. `MarginVault` (S13) locks initial margin (1,500
> USDC for an ATM 3000 put instead of 3,000) and *does* give up that
> property, which is why it is opt-in and why L13 exists. The main vault
> itself is unchanged.

### L9. Settlement still depends on one oracle

`settleWithChainlinkRound` is permissionless and verifies that the supplied
round actually brackets expiry — nobody can cherry-pick a favorable round —
but the *value* settled is still whatever Chainlink published. A wrong or
manipulated feed settles wrong, trustlessly. This is oracle risk, distinct
from the latency risk of L1/L2, and it is shared with essentially every
oracle-settled derivative on-chain.

On Arc testnet there is no Chainlink ETH/USD feed at all, so the deployment
there settles against a `MockV3Aggregator` that anyone can set; a keeper
mirrors Sepolia's Chainlink answer into it every 30 minutes so the price is
real, but the trust is not (the Arc deployment notes, "Oracle tick").
Settlement on Arc is a demonstration of the mechanism, not of the trust model.

### L10. The off-chain alternative has its own price

The known cure for L1–L5 is moving pricing off-chain (an RFQ model: the LP
runs a server that streams live vol, reprices in milliseconds, scores
counterparty toxicity, and signs short-lived quotes; the chain only verifies
signatures and settles). This works — it is how Hashflow, Paradigm, and
professional desks operate — but it trades away exactly what Smile is for:

- **The passive-LP thesis dies.** "Ship one balance and walk away" becomes
  "operate a quoting server 24/7, or trust someone who does."
- **Composability breaks.** Other contracts can't atomically request a signed
  quote; the on-chain surface is a lego, an RFQ endpoint is not.
- **The risk relocates rather than disappearing.** A signed quote is frozen
  for its TTL (time-to-live) while the market moves; snipers attack the TTL
  window (**quote fading**), makers respond with shorter TTLs and **last
  look** (the right to reject a trade after seeing it) — each a worse version
  of the fairness problem the chain solved.
- **Toxicity scoring is discrimination.** Refusing to quote addresses you
  dislike is precisely the permission the protocol promised not to require.

See R6 for the hybrid that captures most of the benefit without giving up the
on-chain floor.

### L11. Aqua liquidity is soft — quoted depth can be phantom

The flip side of unrehypothecation (L8's virtue): because the balance backing
a quote sits in the LP's own wallet, it can be spent, transferred, or
de-approved at any moment. A displayed quote is an unfunded intention until
the block it executes — the JIT `Aqua.pull()` simply reverts at fill time if
the collateral left. At small scale this is a UX annoyance (failed
transactions); at scale it is a market-quality problem: takers and
integrators cannot rely on displayed depth, and an adversarial LP could
display size they never intend to honor, learning takers' intentions for
free. Contrast: an order on Deribit's book is firm; an escrowed-vault quote
is firm; an Aqua quote is indicative. Mitigations — honest depth display,
slashable firmness bonds, fill-reliability scores, and a parallel firm tier
with yield-bearing escrowed collateral — are specified in
[Solutions](#solutions) (S1–S4).

### L12a. No indexer — lifted by the subgraph (EthOnline 2026)

**Was:** there was no subgraph or indexing service. `LPDashboard` found the
connected wallet's active range by scanning `RangeAuthorized` logs from
block 0 and reading each match; the copilot's `readAuths` looped every
`authId` up to a hard `MAX_AUTHS = 50` — past 50 ranges ever created it
went blind, including to its own wallet's position — and then walked a
40-strike grid per range with N+1 RPC calls to find option balances.
Cost grew with history, only one range per LP was ever shown, and a
public RPC rate-limited the whole thing.

**Now:** `subgraph/` indexes the vault into `Authorization`, `Fill`,
`Instrument` (open interest, last trade per strike) and `Position` (holder
balance) entities, live on Graph Studio for Sepolia (`smile-sepolia`) and
Arc (`smile-arc-testnet`). The LP dashboard, the copilot's position tools
and its trading tools (opportunities, liquidity map, portfolio greeks) read
that tape through `frontend/lib/tape.ts`; the price chart draws premium and
implied vol per instrument from it. On a public network there is **no RPC
path any more** — a missing subgraph is an error, not a capped scan. The
50-range cap is gone.

**What remains:** the local Anvil chain has no graph-node (no arm64 image),
so `lib/tape.ts` rebuilds the same entities from the vault's events there —
gated on chain id 31337/1337 only. ERC-20 transfers of option tokens between
wallets are not indexed (a data-source template per `OptionToken` would do
it — plan G6); a transferred position shows on the original buyer until it
is closed or redeemed. The Studio endpoints are rate-limited dev endpoints;
publishing to the network and querying through the gateway with an API key
(`SUBGRAPH_URL`, proxied by `/api/subgraph`) is the production path.

### L13. Bad debt in the opt-in margin tier

`MarginVault` (S13) is the one place Smile's "a written option always pays"
promise can break, and it is opt-in precisely because of that. What can go
wrong, honestly:

- **The haircut path exists.** If a writer's margin, their free balance, the
  takeover auction, the backstop pool, and the insurance fund are *all*
  exhausted at finalization, holders of that series are paid pro rata from
  the pot (`payoutPerUnit`, `haircutBps` on the series) and `HolderHaircut`
  is emitted. The naked-notional ceiling (7× the backstop) and the gap-40
  test bound this, they do not eliminate it — a gap larger than 40% from
  the maintenance point in one heartbeat can exceed the pool.
- **Settlement is a heartbeat wide.** Marks stop at expiry but the
  settlement round can land up to one Chainlink heartbeat later; the
  two-step design (per-writer waterfall, then `finalizeSeries`) is what
  keeps that gap from becoming an oracle race, and a writer who never
  settles is finalized around after 6 hours and repays the pool when they
  do.
- **The credit line is consent, not collateral.** A range's `autoTopUp`
  pulls from the same Aqua allowance the fill used — bounded by what is
  still shipped, in the wallet, and approved. The writer can dock or spend
  it at any time, so a margin call may find nothing there; the vault then
  flags rather than reverts.
- **Sigma still moves the trade, not the margin.** Premiums follow the vol
  hook (that is the product); margin requirements read the oracle only. A
  manipulated sigma can make a put expensive, it cannot drain margin.
- **`SpreadVault.releaseCollateral`-style admin risk does not exist here**,
  but the owner does set the naked-notional ceiling, the fee split, and
  the vol buffers — the buffers only ratchet up, with a 24 h delay on the
  maintenance side, so a parameter change cannot liquidate anyone who had
  no time to answer it.
- **Whole-position liquidation only.** Takeover and absorb move a writer's
  entire position in a series; partial-unit takeover is on the plan's cut
  list. Per-range `maxBlockNotional` (R1) is not implemented in this vault;
  the global ceiling bounds exposure instead.

### L14. The Uniswap v4 hook path has never run live

`OptionPricingHook` has two entrances. The one every trade uses is direct:
the vault reads `sigmaFor()` to price and calls `bumpSigma()` after each
fill and sellback (`AquaCollateralVault.sol:553`, `:830`), gated
`only vault`. The other is the Uniswap v4 interface — `beforeSwap`
(a 5% fair-value veto) and `afterSwap` (a surface-wide sigma bump) — gated
`msg.sender == poolManager`. That path is exercised in
`test/OptionPricingHook.t.sol` by pranking a fake pool-manager address and
nowhere else: `script/Deploy.s.sol` passes `address(1)` as the pool manager
on every network, no script creates a v4 pool, and Arc has no Uniswap
deployment at all. Consequences: there is no on-chain secondary market for
OptionTokens (holders exit only through `close()` at the Bid or by holding
to expiry), and the "afterSwap shifts the whole surface" feedback described
in the Overview's flow diagrams is a design, not a live mechanism. Nothing
about pricing or the demand loop depends on it: the vault path carries the
whole vol surface on Anvil, Sepolia and Arc alike. The fix is a deployment,
not code — a v4 pool per OptionToken on a chain with Uniswap v4, with the
hook's `poolManager` set to the real one (see the Uniswap page).

### L15. Self-fills are allowed — and economically null

An LP can buy from its own range: nothing in any vault requires
`buyer != lp`. A broker forbids this (a self-cross is a wash trade: it
prints volume and a price no counterparty agreed to), and can enforce it
because it sees both sides of one account. A public chain cannot see "the
same person" — a second wallet defeats any on-chain guard in seconds — so
Smile, like every permissionless venue, does not try (see L5: rejection is
the wrong frame, pricing is the right one).

What a self-fill *is* here: the premium goes from the buyer to the LP,
i.e. from one pocket to the other, minus the 1% protocol fee; collateral
moves from the LP's wallet into escrow and comes back at expiry as payout
plus reclaim. Because every option is fully collateralized, no
counterparty risk is created and solvency is never touched — the position
nullifies by construction. What it *does* do is what wash trades do
anywhere: print volume and open interest on the tape (the subgraph) that
is not real demand, and move the demand-feedback loop (each buy bumps the
traded tenor's sigma). That second effect is L7, and it is bounded by the
spread plus the fee paid per round trip.

Disclosure: the recorded demo fills on Sepolia and Arc
(the Sepolia and Arc deployment notes) are the
deployer buying from its own range, so the subgraph had a real trade to
index. They are labelled as self-fills. A `buyer != lp` check was
considered for the three sibling vaults as a guard against accidental
self-fills and left out on purpose: it would be cosmetic, and the main
vault is unchanged.

### L12. The per-trade gas floor — and where it actually comes from

Every fill pays a fixed gas overhead, which sets a minimum economical trade
size: below it, gas dominates the premium. Measured (`test/GasProbe.t.sol`,
reproduce with `forge test --match-contract GasProbeTest -vv`):

| Operation | Gas |
|---|---|
| First `buy()` at a (strike, expiry) — lazily deploys the series' ERC-20 | ~1,040,000 |
| Repeat `buy()` in an existing series — full pricing + swap + mint | ~199,000 |
| `close()` sellback at Bid | ~140–240k |
| `redeem()` / `reclaimCollateral()` after settlement | ~46–98k |

The instinctive reading — "computing option premiums on-chain is too
expensive" — is wrong here, and measurably so. The pricing is full
Black-Scholes (Overview, Mathematical Specification §2): `ln`, `exp` and an
Abramowitz-Stegun `N(d₁)`/`N(d₂)` in the linked `BlackScholes` library,
about 14–16.5k gas per evaluation including the smile's exact ln(K/S), plus
the staleness spread and two size-impact iterations. That is a small part
of the ~199k repeat-fill cost, which is in the range of an ordinary Uniswap
v3 swap, and it replaced a cruder formula that spent ~9.4k and was not a
real Black-Scholes price. What actually dominates is **series
bootstrapping**: ~840k of the first fill is the one-time deployment of
that series' plain-ERC-20 OptionToken — contract-creation bytes, not math. Moving the calculation off-chain would
therefore save almost nothing while paying L10's full price.

The real consequence: small first trades in a fresh series are
uneconomical on expensive blockspace, and the first taker at each strike
subsidizes everyone after. Mitigations, in order of value: deploy
OptionTokens as EIP-1167 clones (~45k instead of ~840k, costing ~2.6k of
delegatecall overhead on later transfers); let LPs or a keeper pre-deploy
the series for the strikes they quote, so no taker ever pays the deploy;
and cheaper blockspace, which shrinks the whole floor linearly — a
deployment choice, not a property of the code.

---

## Part 3 — Recommendations

> **Note:** these recommendations are expanded into a full sequenced build
> plan — with the soft-liquidity solutions, the LP-quoted-vol competitive
> pricing design, demand strategy, and phase gates — in
> [Solutions](#solutions).

Ordered by benefit-to-complexity. Phases 1–2 are contained contract changes;
each is testable in isolation. The guiding principle, from L5: **stop trying
to reject bad flow; price it.**

### Phase 1 — On-chain hardening (cheap, high value)

**R1. Per-block notional cap per authorization.** Track
`(lastTradeBlock, blockNotional)` per auth and cap fills per block at an
LP-chosen fraction of `maxCollateral`. Converts the L4 worst case from "lose
the whole range at one stale price" to "lose one block's cap," and forces a
sniper into multiple blocks — across which σ bumps and oracle updates catch
up. Small change to `AquaCollateralVault.buy()`.

**R2. Size-convex pricing (intra-trade impact).** Apply the σ bump *inside*
the premium calculation, proportional to trade size, so a trade of `n` units
pays the average of a σ that rises as it fills — the options analog of an AMM
curve, or of Kyle's lambda (price impact per unit of flow). Fixes L3: large
informed trades eat their own impact at execution time rather than gifting
the pre-bump price. Change to `SmileMath` + `OptionPremiumInstruction`.

**R3. Staleness-scaled spread.** Widen the Ask−Bid spread as a function of
`block.timestamp − updatedAt`, instead of the current cliff at
`maxStalenessSec`. A quote against a 2-second-old round is tight; against a
50-minute-old round, wide. Prices L1 continuously.

**R4. Spread floor calibrated to the deviation threshold.** Enforce
`spread ≥ Δ × deviationThreshold × spot` per option (with the 0.5% threshold
as an instruction arg). This is the L2 insurance premium made explicit — the
minimum edge at which quoting inside the invisible window is
positive-expected-value.

> **Implemented (Fix 2, December 2026)** — F2c in
> `docs/plans/2026-12-04-agentic-markets.md`. The rule lives in one place,
> `BlackScholes.quote` (reached through `SmileMath.quote` by the SwapVM call
> instruction, the main vault's puts and `SmilePremiumLib`):
> half-spread = min(20%, max(base + staleness slope,
> ceil(Δ × deviationBps × spot / price)) + k × confidence band). `deviationBps`
> is an owner default (`setOracleSpreadDefaults`) snapshotted into each new
> range, like the other spread knobs, and is carried in the shipped call
> strategy as a SwapVM instruction arg. `Deploy.s.sol` sets 50 behind
> Chainlink and `PYTH_DEVIATION_BPS` (default 0) behind Pyth. SpreadVault
> does not floor each leg: it adds one edge of |net delta| × deviationBps ×
> spot to the structure's net premium and caps the debit at the structure's
> maximum payoff. **Caveat:** the 20% half-spread cap wins over the floor,
> so short-dated, slightly out-of-the-money options (1 day, about 10% out of
> the money) are quoted below it. `test/OracleSpread.t.sol` checks the floor
> on a strike grid at 30, 7 and 1 days.

### Phase 2 — Shrink the staleness window itself

**R5. Pyth pull-oracle integration.** Pyth delivers ~400ms-fresh prices *in
the taker's own transaction* (the taker submits the signed price update
alongside the trade; the contract verifies and prices against it). This
closes most of the L1 latency gap and shrinks the L2 window from "0.5%
deviation" to "sub-second drift," while remaining fully composable and
deterministic — no LP server, no signatures from the LP, no last look.
Contained change to the instruction's oracle read plus a freshness check.
**Phases 1+2 together likely capture ~80% of the RFQ benefit at ~10% of its
complexity — ship these before considering R6.**

### Phase 3 — Hybrid RFQ, only if flow data demands it

**R6. Signed-quote tier on top of the on-chain floor.** Two tiers, tradfi's
"NBBO + price improvement" structure: tier 1 is the existing on-chain surface
— permissionless, composable, always live, and the guaranteed fallback for
`close()` so holders are never captive to a server. Tier 2 is a new
`signedPremium` instruction verifying an LP's EIP-712 quote
`(strike, expiry, premium, maxAmount, ttl, nonce)`, settling through the
identical Aqua pull/push. Takers query both and take the better price.
Sophisticated LPs run fast repricing and toxicity models off-chain and win
flow with tighter quotes; passive LPs keep the tier-1 spread. Build this only
if, after Phases 1–2, realized LP markouts (P&L measured a few minutes after
each fill) show flow is still systematically toxic.

> **Implemented (EthOnline 2026)** — as a sibling AquaApp rather than a
> SwapVM instruction: `src/periphery/RfqVault.sol`. The LP ships a range,
> signs `Quote(authId, strike, maxAmount, premiumPerUnit, ttl, nonce)` under
> the EIP-712 domain "Smile RFQ", and `fill()` recovers the signer, checks
> ttl / size / nonce, then settles like a tier-1 fill (premium + fee in,
> collateral pulled JIT through Aqua). `formulaQuote()` is the tier-1 Ask
> for the same range. Nonces are single-use and cancellable. The markout
> gate above was skipped; the tier is opt-in per range,
> so tier 1 is untouched for anyone who does not sign.

### Phase 4 — LP risk tooling

**R7. Range-Greeks panel in the LP dashboard.** Show, per authorization:
ex-post Greeks of actually-sold series; ex-ante expected Greeks under an
assumed fill distribution over `[strikeMin, strikeMax]`; worst-case Greeks
(full `maxCollateral` at the most adverse strike); and the parameter
sensitivities ∂P/∂α, ∂P/∂β from L6. An LP should be able to see "shipping
this range ≈ short X vega, worst case Y" *before* signing.

**R8. Markout monitoring.** Off-chain analytics job: for every fill, record
the surface's own re-quote 1/5/30 minutes later. Persistent negative markouts
are the empirical signature of adverse selection and the trigger condition
for R6. Without this measurement, the Phase-3 decision is a guess.

---

## Glossary

| Term | Meaning |
|---|---|
| **Adverse selection** | When counterparties choose whether to trade at your posted price, those who accept are disproportionately those who know the price is wrong. |
| **Informed / uninformed flow** | Trades motivated by knowledge your price doesn't reflect yet / trades motivated by hedging or opinion, fair to you on average. |
| **Toxic flow** | Order flow that is systematically informed; filling it loses money on average. |
| **Picked off / sniped** | Filled at a stale quote by a faster, informed trader. |
| **Stale quote** | A posted price that no longer reflects current information. |
| **Bid-ask spread** | Gap between the price you sell at (Ask) and buy back at (Bid); the market maker's compensation, and (Glosten–Milgrom) the insurance premium against informed flow. |
| **Glosten–Milgrom (1985)** | Model showing spreads exist *because* makers can't distinguish informed from uninformed traders. |
| **Kyle's lambda** | Price impact per unit of order flow; large trades move the price against themselves. |
| **Markout** | A fill's P&L measured against the market price some minutes later; the standard empirical test for toxic flow. |
| **Deviation threshold / heartbeat** | Chainlink publishes only when price moves >0.5% or a timer expires; between updates the chain is blind. |
| **RFQ (request-for-quote)** | Off-chain model where a maker signs short-lived quotes and the chain only verifies and settles. |
| **TTL / quote fading / last look** | A signed quote's validity window / attacking the maker within that window / the maker's right to reject after seeing the trade. |
| **Delta, Gamma, Vega, Theta** | Sensitivity of option value to spot, to speed of spot moves, to implied volatility, to time (see Part 1 table). |
| **Vanna / volga** | Second-order Greeks: sensitivity of vega to spot / to vol. Here: the LP's exposure to the surface parameters β and α — in trader terms, to the risk reversal and the butterfly. |
| **ATM vol / expected move** | The at-the-money implied volatility: the market's price for movement itself, direction-blind. ATM vol × √(time to expiry) ≈ the **expected move** — how far the market thinks spot could drift by expiry, which is what an option premium is fundamentally charging for. |
| **Risk reversal (25Δ RR)** | The vol of an out-of-the-money call minus a matching out-of-the-money put: which *direction* costs more. Negative = crash insurance is pricier (the usual state). Maps one-for-one to the smile's β (skew) parameter. |
| **Butterfly (25Δ BF)** | Average wing vol minus ATM vol: how much *extra* a big move costs versus a small one — the market's fat-tails charge over a perfect bell curve. Maps one-for-one to the smile's α (curvature) parameter. |
| **25-delta (25Δ) strikes** | The OTM call and put that each have ~25% probability of finishing in the money — the industry's standard reference points for measuring the wings of the smile (hence "25Δ RR", "25Δ BF"). |
| **Variance swap** | A contract paying realized variance; replicable by holding options across all strikes (Carr–Madan), which is why a broadly-filled range LP is "short volatility." |
| **Static replication (Carr–Madan)** | Result that any smooth payoff — including a variance exposure — decomposes into a strike-weighted portfolio of vanilla options. |
| **JIT / unrehypothecated** | Collateral stays in the LP's own wallet, unlent and unreused, and is pulled only at the moment an option is actually sold. |
| **NBBO + price improvement** | Tradfi structure where a public best price is the floor and competitive makers may beat it; the model for the R6 hybrid. |
