# Agentic Markets 2026: Hackathon Plan, version 2 (December 5)

This version records where each item of [version 1](2026-12-04-agentic-markets.md) stands, what was added on December 5, the new terms, and what is left. Version 1 still holds the design of each item; this file does not repeat it. Version 1's opening lists what each label means: Fix 1 to Fix 5, and agent items A1 to A6, with A5a (the Bloxchain-governed quote signer), A5b (the rest of A5, out of scope), A6a (signed bid quotes) and A6b (the demo run).

- **Deadline:** December 6 at noon Eastern (17:00 UTC).
- **Branch:** `AgenticMarkets2026`. Nothing pushed yet.
- **Rule since December 5:** no testnet deploys until everything works on Anvil (the user's call). One final deploy at the end, with the user's OK.
- **Tests:** forge 334 passed; agents 52 passed (with the calibrated surface); before that, forge 333 and agents 51; before that, forge 330 and agents 50 (with markout feedback and book mode); before that, agents 47 (after merging the review fixes, `d7a39ce`). The plain Anvil demo, the `BLOX=1` demo and `demo:blox` all exit 0.
- **Pushed:** `AgenticMarkets2026` at `d7a39ce`. Vercel builds for the branch are still off (`frontend/vercel.json`).

## How a signed quote works, and what delegation adds

Smile has two kinds of price.

- **The formula price (main vault, the main tabs).** The contract computes it on-chain from the vol surface (Black-Scholes since Fix 1). The frontend only displays it. Nobody signs anything; the buyer's Buy transaction is the only transaction, and the contract checks the price itself.
- **A signed quote (RfqVault: the RFQ Desk tab and the agents).** The LP sets its own price. A quote is an EIP-712 message, not a transaction: "range #5, strike 3000, up to 1 option, $268.56 each, valid 60 s, nonce 7". Signing costs no gas and touches no chain (MetaMask's "Sign" popup, not "Confirm"). The quote reaches buyers off-chain: the RFQ Desk keeps the last one in the page (or takes pasted JSON); the agents publish theirs on a quote board, a small HTTP endpoint.

**The transaction is the buyer's fill**, `RfqVault.fill(quote, signature, amount, maxPremium)`. In it the contract:

1. recovers the signer from the signature;
2. checks the signer is the LP, or holds the LP's signer role (below);
3. checks the quote has not expired or been used, and is within the LP's limits;
4. takes the buyer's USDC, pulls the LP's WETH through Aqua, and mints the option.

The LP sends transactions only at setup (approve, `openRange`, `ship`, `setSignerPolicy`), never per trade. So an agent can re-price every few seconds for free; only trades reach the chain. A signed bid (A6a) is the same in reverse: the LP signs an offer to buy, and the holder's `fillBid` is the transaction.

**Why the signing key matters.** A signature saying "the LP sells at $X" sells the LP's collateral at $X. Without delegation, a 24/7 bot needs the LP's own key on a server, and that key controls all the LP's funds.

**Delegation (A5a).**

- **The account.** The LP's funds sit in a Bloxchain account. The account has a role, `SMILE_QUOTE_SIGNER`, and the agent's wallet is in it.
- **What the role can do.** RfqVault accepts a signature from a role member as the LP's (it asks the account with `hasRole`). The agent's key holds no funds and cannot move any.
- **Limits.** `setSignerPolicy` sets the delegate's limits, which RfqVault enforces at each fill:
  - **Floor:** a quote's premium must be at least `floorBps` of `formulaQuote` (`QuoteBelowFloor`).
  - **Maximum quote life** (`QuoteLifeTooLong`).
  - **Daily cap:** at most so many options per UTC day (`DailyCapExceeded`).
  - **Since the review fixes (`a1ded1b`):** a role must have a floor or a daily cap (`RoleNeedsLimit`).
  - **Since the merge (`d7a39ce`):** a delegate's bid may not pay more than `formulaQuote` (`BidAboveFormula`). Otherwise an agent could sell options it holds into its own bid and drain the LP's USDC.
  - **Tightening:** the LP can tighten the limits at any time (`tightenSignerPolicy`). The LP's own signatures are not limited.
- **Revoking.** The owner removes the agent's wallet from the role in one transaction. The next quote fails with `BadSigner`.
- **The three wallets.** The owner (the LP) signs every change to the account, and a broadcaster (a second LP wallet) submits it. The account may make only the four allowed calls.

## Review fixes merged (`a1ded1b`, merged in `d7a39ce`)

Another session reviewed `56f1a8c` through `4251745` and pushed fixes before this branch's December 5 work was pushed. Its commit message lists them in full. In short:

- **BookVault:** no agent self-fill, and a per-day cap on agent sales.
- **StressBookVault:** stress parameters are snapshotted per book, and `depositLong` is checked.
- **RfqVault:** `RoleNeedsLimit`.
- **Agents:**
  - The taker approves exact amounts and only fills against its configured RfqVault.
  - The health check runs on every tick, and the hedge is unwound after expiry.
  - The hedge state is recorded from balances.
  - The CLI's default floor is 90%.
  - The agent recovers its state on restart (`AUTH_ID`, `FROM_BLOCK`).

The merge added:

- `BidAboveFormula`.
- Log scans from the demo's start block (on a fork, scanning from block 0 hits the public RPC's archive limit).
- Bid fills rebuilt on restart.

## Status of version 1's items

| Item | Status | Commit(s) | Notes |
|---|---|---|---|
| Fix 1: Black-Scholes | Done | `fb62d8e` | The main vault and router were not redeployed (fallback: the frontend mirrors both formulas) |
| Fix 2: oracle defenses (F2a–F2f) | Done | `af5cd2f`, `5e55711` | |
| Fix 3: netting in RfqVault | Done | `4251745` | Was in the cut order; built anyway |
| Fix 4: vault-held book account | Done | `83b57c6` | |
| Fix 5: stress-tested margin | Done, opt-in | `bf0781c` | Borrowed ETH inside a book is not built |
| A1–A3: market-maker agents | Done | `cb8983e`, book mode in the December 5 late commits | Book mode hedges inside a stress-margin book for collateral relief (agent C). Gamma/vega hedging with options, Hyperliquid perps, and short-ETH hedges inside a book are not built |
| A4: data and learning | Partly | `d055808`, `01ea630` | Subgraph open interest feeds B's quotes; markout feedback adjusts spreads (below). x402 data purchases are not built |
| A5: open participation, business models | Partly | | Open quote boards and signed quotes, yes. x402, ERC-8004 identity and profit-share pay are not built |
| A5a: Bloxchain-governed signer | Done, **real contracts on a mainnet fork** | `56f1a8c`, `8a94fad`, `e95370a`, `cdb00ba` | See "Bloxchain on the fork" and "Time-locked loosening" |
| A6: two-agent demo | Done | `9a8dc49` and later | Numbers below |
| A6a: signed bids | Done | `b91ed52` | Was in the cut order; built anyway |
| H1: HCS decision log | Done, one testnet run | `6571138`, `20e545c` | That run predates A6a |
| Vercel unfreeze | Not done | | At the end |
| Submission write-up | Draft | `b5c0fcc` | Refresh last, against the final numbers |
| Video | Not done | | The user records it |

## Added on December 5 (not in version 1)

### Remote-network mode and DeployAgents (`6571138`, `bfee64b`)

- `local-demo.mjs` runs against any EVM RPC, given `DEMO_RPC`, `DEMO_CHAIN_ID` and one funded `DEMO_KEY`. The other six keys are derived from it and funded with native gas.
- `script/DeployAgents.s.sol` deploys only the agents' slice of Smile: 15 transactions and 9.43M gas, against 54 and 35.4M for `Deploy.s.sol`.

### Hedera testnet run and its fixes (`20e545c`)

The first full run happened before A6a:

- RfqVault: `0x94327A2d3bb1C0a645db48838c825b5B5c76dd7b`
- HCS topic: `0.0.11746620`, 34 records, 0 failed.

Two fixes came out of it:

- **Relay lag.** Hashio's `eth_call` reads a mirror node that trails consensus, so a fill simulated right after its `approve` saw zero allowance. `send()` re-simulates up to `SEND_RETRIES` times; remote mode sets 5.
- **Dated prompt.** Given only a day count, the model guessed the expiry date and dropped FOMC and CPI. The prompt now states today's date and the expiry date.

The Hedera key is kept outside the repository, in `~/.config/smile/hedera-testnet.env` (mode 600).

### Persona B's σ from an LLM (`d713be0`)

- `lib/model.mjs` uses the copilot's own configuration: `COPILOT_PROVIDER=openrouter`, `COPILOT_MODEL` and `OPENROUTER_API_KEY`, from `frontend/.env.local`.
- The model returns `{volPoints, reason}`. Code clamps the answer to ±5 vol points, caches it per strike, and logs it as a `model` record.
- A timeout, an HTTP error or an unparseable answer leaves the deterministic view in charge.
- `npm run demo:llm` runs the demo with the model. A sample answer: "+4 vol points: FOMC on December 9 and CPI on December 10 before expiry."

### Market open interest in B's quotes (`d055808`)

This is version 1's A2 "premium for crowded strikes".

- `lib/oi.mjs` returns every LP's outstanding calls by strike for the expiry.
- With `SUBGRAPH_URL` set, it reads the subgraph's `Instrument.openInterest`. Otherwise it replays RfqVault's events: `OptionBought` adds; `Redeemed` and `ShortCovered` subtract. The fallback is what runs on Anvil.
- B's deterministic view is +4 vol points, plus 0.5 per option of open interest at the strike, up to +2. The model sees market and own open interest, and is asked again when they move.
- **Subgraph:** a new RfqVault data source (`subgraph/src/rfq.ts`) feeds the same entities. Its ranges have ids `rfq-<authId>` and `venue: "rfq"`. It is build-verified only: graph-node does not run on the arm64 build box.
- The Sepolia RfqVault address in `subgraph/networks.json` is a zero placeholder until the final deploy.

### Bloxchain on the fork (`8a94fad`, `e95370a`)

Version 1's open questions on Bloxchain are answered:

- **The official factory is on mainnet.** `BasicFactory` `0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8` exists on mainnet, so an Anvil mainnet fork has it.
- **Osaka bytecode runs on the fork.** Its bytecode runs there, and Smile's Cancun contracts run alongside it.
- **Smile reaches it through the SDK.** Smile uses `@bloxchain/sdk` (MPL-2.0, called and not copied) plus the official address catalog, saved as `agents/fixtures/bloxchain-official-addresses.json`.
- **The broadcaster** is a second wallet the LP holds.

The flow, in `agents/lib/blox.mjs`:

1. **Mint.** The LP mints a BasicAccount with `cloneBlox`, sent from the owner's wallet. The time lock is 1 day.
2. **Guard batch.** Register and whitelist the four calls the account may make: WETH `approve`, RfqVault `openRange` and `setSignerPolicy`, and Aqua `ship`.
3. **Role batch.** Grant OWNER `SIGN_META_REQUEST_AND_APPROVE` and BROADCASTER `EXECUTE_META_REQUEST_AND_APPROVE` on each of those calls. Each grant names its own selector as its handler, because the selectors were registered at run time. Then create `SMILE_QUOTE_SIGNER` and add the agent's wallet.
4. **Calls.** Each call is owner-signed and broadcaster-submitted (`requestAndApproveExecution`, no time lock).
5. **Revoke.** A role batch with `REVOKE_WALLET`.

Findings:

- **Gas.** Config batches with 8 to 10 actions need far more gas than the SDK's one-action envelope: 8M for the guard batch, 12M for the role batch.
- **Dev keys on mainnet.** On mainnet, Anvil's public dev addresses carry EIP-7702 delegations set by sweeper bots. ERC-1271-aware checks (BookVault's `SignatureChecker`) then treat them as contracts. The fork demos clear their code with `anvil_setCode`. RfqVault uses plain `ECDSA.recover`, so it was unaffected.

The demos:

- **`npm run demo:blox`:** Bloxchain alone. The account's range fills from its WETH ($271.39); a 68%-vol quote fails with `QuoteBelowFloor`; after the revoke, the agent's quote fails with `BadSigner`.
- **`BLOX=1 npm run demo`** (or **`npm run demo:full`**, which adds B's LLM): the whole two-agent demo with agent A's range owned by the account. A's key holds only the role. A new step 7b revokes it.

## Added late on December 5

### Markout feedback: the agents learn from their fills (`01ea630`)

- **Markout:** what a fill looks like a few minutes later. Each fill is valued `MARKOUT_SEC` after it (default 5 minutes) at the agent's fair price of that moment. Selling above that price, or buying below it, is a good fill; the opposite means the agent was picked off.
- **Spread adjustment:** a negative markout widens that strike's half-spread by 0.1%, up to 3%; a good fill eases it back by 0.1%, never below the base (0.6%). Each fill is logged as a `markout` record.
- **Inputs:** sold fills are marked at the LP premium without the protocol fee (`QuoteFilled`).
- **Relation to F2e:** `keeper/markouts.mjs` (F2e) measures the same thing for every fill on the protocol; the agents now act on their own.
- **No ML:** no weights are trained; it is a bounded feedback rule.
- **Demo step 8c:** spot rises 2% and the agents' clock moves 5 minutes. A's sale marks −$32.90 (picked off) and its 3000 half-spread widens from 0.60% to 0.70%. B's bid fill marks +$37.99, and B's spread stays at the base.

### Time-locked loosening and the account's other calls (A5a)

- **Eight calls.** The Bloxchain account now allows eight calls: WETH `approve`; RfqVault `openRange`, `setSignerPolicy`, `tightenSignerPolicy`, `revokeRange` and `reclaim`; Aqua `ship` and `dock`. The agent cancels its own quotes with `RfqVault.cancelQuoteFor`, so the account needs no cancel call.
- **Loosening is time-locked.** After setup, `lockLoosening` removes `setSignerPolicy`'s instant grants and leaves the owner only the time-locked path: request, approve after the account's 1-day time lock, or cancel. `tightenSignerPolicy` stays instant.
- **What it protects against:** loosening now needs either the owner key and a public, cancellable 1-day wait, or the owner and broadcaster keys together re-granting the instant path (Bloxchain role changes are instant). The agent's key can do neither.
- **Gas cap:** config batches are split to stay under mainnet's per-transaction gas cap (2^24, EIP-7825).
- **`demo:blox`:**
  - **5b:** tightening (to a 95% floor, cap 4) is instant. Loosening on the instant path is refused (`NoPermission`). A time-locked request is pending for a day; approving early is refused (`BeforeReleaseTime`), and the owner cancels it.
  - **7:** the fork's clock moves 1 day and a requested loosening is approved. The account closes the range with `revokeRange` and Aqua `dock`.
- **Two-agent demo:** in the `BLOX=1` demo, A's limits are locked the same way after setup.

### Agents hedging inside a book (A3, Fix 5)

- **Book mode.** `cfg.book = { address, writer }` makes an agent a book's named agent instead of an RfqVault LP:
  - it signs BookVault quotes for the writer;
  - it books `OptionSold` fills;
  - it hedges with `BookVault.swap` inside the book, within the writer's slippage limit;
  - it sells only the WETH it bought.
- **Collateral relief.** In a StressBookVault book the hedge WETH counts in the stress test, so it frees collateral. This is version 1's A3 rule that "hedges count only inside the vault-held book account".
- **Short-ETH hedges** (for long calls) would need an Aave position inside the book. That is not built, so the agent logs a `skip` and sends nothing.
- **Demo step 8b (agent C):**
  - The writer opts a book into stress margin, deposits $2,000 and names agent C.
  - C signs a book quote; the taker pays $268.56.
  - Unhedged stress loss: $696.93. C buys 0.5456 WETH inside the book, and the stress loss falls to $241.66.
  - The writer withdraws the spare $626.92. One short call is now backed by 0.5456 WETH ($1,636.72) instead of Fix 4's 1 WETH ($3,000).
- **Supporting change:** the demo links the `BlackScholes` library when it deploys StressBookVault.

### The fixes in the frontend

Each fix now has a screen (checked on Anvil with `./local.sh` by a headless browser driving a stand-in wallet):

- **Fix 1, calibrated surface (Vol Surface tab):** reads σ per tenor, β and α from the hook and labels them as on-chain. `local.sh` runs `agents/scripts/calibrate.mjs` after deploying, so Anvil shows α 1.170 and β −0.127. The Trade tab's option chain uses the priced range's snapshotted α.
- **Fix 1 and Fix 2, range terms (RFQ tab):** the selected range's snapshotted α and β; its maximum oracle age next to the current price's age (F2a); the half-spread and its slope; the lagging-oracle floor (F2c); and the Pyth confidence multiplier (F2f).
- **Fix 3, netting (RFQ tab, "Net a short"):** the writer's short units and held tokens for a series, what covering releases, and a `coverShort` button.
- **Fix 4 and Fix 5 (new Book tab):** a writer's book for one expiry: legs, the full collateral a vault without books would lock, what the book locks (the Fix 4 worst case, or the Fix 5 stress test), what is free, and the stress status. Buttons deposit, opt the book into stress margin, withdraw the free USDC, and sell a call by signed quote and fill. On Anvil: one 3,400 call sold from a stress book locks $733.05 instead of $3,420, and withdrawing the free $1,585.52 leaves equity exactly at the $60 buffer.
- `local.sh` also deploys StressBookVault (`NEXT_PUBLIC_BOOK_VAULT`) and no longer lets the previous run's exported addresses override the new `.env.local`.

### Spread keeper (2b, extends F2e)

Passive LPs on the formula get the flow the agents pass on. `keeper/spreads.mjs` runs the F2e markout job over the main vault's recent fills and moves the vault's default base half-spread one step (25 bps): wider while the mean 5-minute LP markout is negative, back toward 50 bps once it is not, capped at 300 (`nextBaseSpread`, tested in `keeper/markouts.test.mjs`). It sends `setPricingDefaults`, so only new ranges are affected. On Anvil: a 40-trade tape earned the LP +$5.24 per unit at 5 minutes and the keeper kept 50 bps; after 11 staged buys followed by an 8% jump (−$144.61 per unit) it widened 50 → 75 → 100 → 125. Not done: RfqVault's formula fills.

### Not built (corrected list)

- **Aave short inside a book (Fix 5).** Version 1 put the Aave position (USDC supplied, WETH borrowed) inside the book, with margin calls and deleveraging. StressBookVault handles partial hedges with held WETH only. This is new contract work, about a day.
- ~~Agents hedging inside a book (A3).~~ **Built late on December 5** (see "Agents hedging inside a book" above). Agents A and B still hedge from their own wallets; agent C shows the book version.
- **Gamma and vega hedging** with options, and Hyperliquid perps (optional).
- **x402** data purchases and forecast sales; **ERC-8004** identity and reputation; **agent pay** (a profit share at settlement).
- **Fix 3 in SpreadVault:** netting is in RfqVault only.
- ~~Vol surface calibration (Fix 1).~~ **Built late on December 5** (`61812bb`, `784202e`). With α fixed at 2 the best fit missed by up to 5.65 vol points and fair agent quotes failed the floor in the upper wing. α is now set with σ and β by `OptionPricingHook.calibrate`, snapshotted per range in RfqVault, SpreadVault and MarginVault; `agents/scripts/calibrate.mjs` fits all three. Calibrated: every strike within 0.27 vol points, and every fair quote clears the floor. The main vault now snapshots α too: its 17 string reverts became custom errors, which freed the bytes (24,397 of 24,576). `calibrate.mjs` runs on an interval with `INTERVAL_SEC`, and `local.sh` calls it. Still open: trades bump σ for the whole expiry bucket, and RFQ fills never move the hook (on purpose: an agent could trade with itself to move its own floor). `test/SharedLiquidity.t.sol` pins down one wallet backing both tiers: after an RFQ fill empties it, a main-vault buy fails soft and switches the LP's formula range off. Version 1 now has "Test first" sections for Fixes 3 to 5 and the agents.
- **Fix 1 redeploy:** the main vault and router were not redeployed (the planned fallback).

## Demo numbers (Anvil, deterministic view)

| Step | Result |
|---|---|
| Quotes | A σ 78.0%, Ask $268.56. B σ 82.0%, Ask $282.28, Bid $278.91 |
| Flow 1 | Taker pays A $271.28 with the fee; A buys 0.5445 ETH |
| Flow 2 (A6a) | Taker sells into B's Bid for $278.91, fee-free: $7.64 of arbitrage. B borrows 0.5468 WETH on the demo Aave pool, health factor 1.65 |
| Open interest | B sees `3000: 1`; its σ goes from 82.0% to 82.5% |
| Convergence | Arbitrage after A's fee: $7.66 → $3.84 |
| Guardrail | 68%-vol quote fails with `QuoteBelowFloor` |
| 7b (BLOX only) | Revoked signer: A's fresh quote fails with `BadSigner` |
| Capital relief (Fix 4) | Worst case falls from $3,000 to the $200 width; the 1 WETH is withdrawn |
| 8b: hedging inside a book | C's short call: stress loss $696.93 unhedged → $241.66 after buying 0.5456 WETH in the book; the writer withdraws $626.92; backing $1,636.72 vs $3,000 under Fix 4 |
| 8c: learning | A's sale marks −$32.90 after a 2% spot rise: half-spread 0.60% → 0.70%. B's bid fill marks +$37.99 |

## Real versus stand-in

| Piece | In the demos |
|---|---|
| Bloxchain | Real: the official mainnet deployment on a fork (`demo:blox`, `demo:full`). The forge tests use a test double |
| Uniswap | Stand-in (`DemoSwapRouter`) in the demo. The real SwapRouter02 hedge legs pass on a fork (`demo/fork-hedge.mjs`) |
| Aave | Stand-in (`DemoAavePool`). The real Aave V3 short leg fails: USDC's LTV is 0 on mainnet |
| Oracle | A settable mock feed, so the demo can move spot. Chainlink is frozen on a fork |
| WETH and USDC | Mocks in Smile's demo deployments |
| Vol surface | A synthetic fixture when Deribit is unreachable (the demo always uses it, for repeatability) |
| LLM | Real (OpenRouter `openrouter/free`) in `demo:llm` and `demo:full`; deterministic otherwise |
| Open interest | Real computation. RfqVault events on Anvil, the subgraph where one is indexed |
| HCS | Real Hedera testnet topic, in remote mode only |

## New words

- **Persona:** an agent's pricing style. Persona A uses the fitted surface as is; persona B adds a σ shift from a model.
- **σ view:** persona B's σ shift in vol points, from the LLM or the deterministic fallback, clamped to ±5.
- **Market open interest:** every LP's outstanding options at a strike and expiry, as opposed to one agent's own inventory.
- **Signed quote:** an LP's EIP-712 offer to sell, signed off-chain at no gas; the buyer's `fill` is the transaction.
- **Delegate:** a wallet in the LP account's signer role. Its quotes count as the LP's, within the LP's limits.
- **Quote board:** an agent's HTTP endpoint listing its live signed quotes and bids.
- **Signed bid (A6a):** an LP's EIP-712 offer to buy options of its range's terms. A holder sells into it with `RfqVault.fillBid`, fee-free.
- **BasicAccount / BasicFactory:** Bloxchain's official account contract and the factory that mints it (EIP-1167 clone plus `initialize` in one transaction).
- **Guard batch / role batch:** Bloxchain configuration transactions. The guard batch registers functions and whitelists their targets; the role batch grants roles actions on functions and manages role members. The owner signs each one and the broadcaster submits it.
- **Request-and-approve (meta):** Bloxchain's instant path. The owner signs a call and the broadcaster submits it, with no time lock.
- **Remote mode:** the demo against a real RPC instead of a local Anvil.
- **Relay lag:** an RPC whose reads trail the chain's head (Hedera's Hashio reads a mirror node).
- **EIP-7702 delegation:** code an externally owned address can point at. Sweeper bots set it on well-known test keys on mainnet.
- **Venue (subgraph):** which vault an `Authorization` belongs to; `"rfq"` for RfqVault, null for the main vault.

## Left before the deadline

1. **Anything else on Anvil**, if the user asks. Not planned: Vercel-hosted agents (a cron tick with KV state, about 2 to 3 hours) and gamma/vega hedging.
2. **Final testnet deploy, with the user's OK.**
   - Hedera testnet: `DeployAgents` plus the demo with `HCS_TOPIC=0.0.11746620`, so the HCS record includes bids.
   - Optionally Sepolia: Bloxchain is official there, so the A5a flow can run without a fork.
   - Then update the subgraph's RfqVault address and the frontend address maps.
3. **Submission write-up:** refreshed on December 5 ([submission-agentic-markets.md](../submission-agentic-markets.md): outcome, demo, app, limitations AM1 to AM12). Update the addresses after the final deploy.
4. **Vercel unfreeze.** Delete `frontend/vercel.json`, push, and switch the production branch (version 1, "Deployment during the hackathon").
5. **Video** (the user records it). The script is in version 1's A6. Add step 7b and the open-interest line if the Bloxchain mode is shown.

## Open questions (still open)

- Whether one project can enter several sponsor tracks (ParticleCS and Hedera).
- Whether ParticleCS accepts a mainnet-fork demo, or wants Sepolia (see item 2 above).
- Whether to redeploy the main vault and router with Black-Scholes.
