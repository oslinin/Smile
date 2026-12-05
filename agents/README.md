# Smile agents

These are reference market-maker agents for Smile. An agent makes markets with its own money:

1. It ships its own RfqVault range.
2. It prices each strike from a fitted volatility surface.
3. It signs short-lived quotes and serves them on a quote board.
4. It watches its fills.
5. It hedges its delta within a band on Uniswap and Aave.
6. It logs every decision.

## How the agents decide

```
data -> surface -> σ -> fair value -> quote -> (fill) -> risk -> hedge -> log
```

1. **Data.** The agent reads Deribit ETH option marks from the public API. If the API is unreachable, it uses a recorded fixture: `fixtures/deribit-eth-synthetic.json`, which is synthetic data, not a market snapshot. It reads spot from the same Chainlink-style oracle Smile uses.
2. **Surface.** For each expiry, a quadratic smile in log-moneyness is fitted to the out-of-the-money marks by least squares: iv = a + b·k + c·k², with k = ln(K/S). The resulting σ is clamped to the range 5% to 500%.
3. **σ: the only thing a model may change.**
   - **Persona A** uses the surface as is.
   - **Persona B** adds a σ adjustment proposed by an LLM (`lib/model.mjs`). It uses the copilot's own config (`COPILOT_PROVIDER=openrouter`, `COPILOT_MODEL`, `OPENROUTER_API_KEY`) and sends spot, the surface σ, days to expiry, B's open interest at the strike, the FOMC and CPI dates before expiry (the copilot's macro calendar) and optional headlines (`AGENT_NEWS`, `|`-separated). The model answers `{"volPoints", "reason"}`; each answer is cached per strike, logged as a `model` record with its reason, and refreshed at most once a minute. With no key, or on a timeout, HTTP error or unparseable answer, B uses a deterministic fallback: +4 vol points plus 0.5 per option of market open interest at the strike, up to +2.
   - **Market open interest** (`lib/oi.mjs`): every LP's outstanding calls by strike for the expiry, not just B's. It comes from the Smile subgraph's `Instrument.openInterest` when `SUBGRAPH_URL` is set, and otherwise from RfqVault's own events replayed the same way (`OptionBought` adds; `Redeemed` and `ShortCovered` subtract). That fallback is what runs on Anvil, where no graph-node is indexing. B logs an `oi` record when it changes, and the model's cached answer for a strike is refreshed when its open interest moves. Code clamps the adjustment to ±5 vol points. A parse failure, NaN or a huge value becomes 0 or the clamp, so prompt-injected text cannot move a quote further.
4. **Fair value.** Black-Scholes with r = 0 and T = seconds / 365 days. It uses the same math and the same normal-CDF approximation as Smile's on-chain `BlackScholes` library (`lib/pricing.mjs` reuses the keeper's port), so at equal σ the agent and the protocol agree to the cent.
5. **Quote.**
   - The mid is shaded against inventory: short inventory raises it, by up to 10%.
   - The Ask is mid × (1 + half-spread), 0.6% by default.
   - Guards (`lib/quotes.mjs`):
     - A NaN or negative fair value, a zero spot, or an absurd half-spread produces no quote.
     - The Ask never goes below 1 bp of spot (Smile's own floor) or above spot.
   - The agent signs the EIP-712 quote. The domain is "Smile RFQ" v1, and the type matches `RfqVault.sol` exactly; a test checks this against the Solidity source. Quotes live 30 to 60 seconds.
6. **Fill.** A taker fills the quote on-chain through `RfqVault.fill`. The agent reads `OptionBought` events for its range and updates its book. An agent run with `bids: true` also signs a Bid at mid × (1 − half-spread), never above fair value; a holder sells into it with `RfqVault.fillBid` (A6a: fee-free, only genuine RfqVault series tokens, same signer rules and limits as quotes), and the agent books the `BidFilled` as a purchase.
   - **Markout feedback (learning).** Each fill is marked to market `MARKOUT_SEC` later (default 300 s): sold at more than today's fair value, or bought below it, is a good fill. A negative markout means the agent was picked off (the price moved against a stale quote), and that strike's half-spread widens by 0.1%, up to 3%. A good fill eases it back by 0.1%, never below the base. Each one is logged as a `markout` record. The same measurement for every fill on the protocol runs in `keeper/markouts.mjs` (F2e).
7. **Risk.** The agent tracks delta, gamma, vega and theta for its options, plus its hedge ETH (WETH held minus WETH borrowed).
8. **Hedge** (`lib/hedge.mjs`). Nothing happens while |net delta| ≤ band, 0.1 ETH by default. Outside the band, the agent trades back to zero:
   - **Long ETH:** buy WETH with USDC on Uniswap (SwapRouter02 `exactInputSingle`).
   - **Short ETH:** supply USDC to Aave, borrow WETH, and sell it on Uniswap.
   - **Unwinding:** it unwinds first, selling held WETH before shorting and repaying the short before buying more.
9. **Log.** `logs/<agent>.jsonl` gets one JSON line per decision (quote, skip, fill, risk, hedge, deleverage, rejected, stop, error), with its inputs and transaction hashes. Keys are never logged.

### Book mode: hedging inside a vault-held book

With `cfg.book = { address, writer }`, the agent is a BookVault or StressBookVault book's named agent instead of an RfqVault LP:

- **Quotes:** it signs BookVault quotes for the writer's book. BookVault caps what the agent sells per day and refuses its own fills.
- **Fills:** it reads `OptionSold` events for the writer and expiry.
- **Hedge:** it trades inside the book with `BookVault.swap`, within the writer's slippage limit. In a stress-margin book (Fix 5), the hedge WETH counts in the stress test, so it frees collateral. A hedge in the agent's own wallet would lower its risk but free nothing.
- **Selling hedge WETH:** it sells only the WETH it bought, never the writer's deposit.
- **No short-ETH hedge:** a hedge for long calls needs an Aave position inside the book, which is not built (the Fix 5 gap). The agent logs a `skip` and sends nothing.

### Deterministic vs model-driven

| Model may change | Deterministic code decides |
|---|---|
| σ adjustment, within ±5 vol points | Greeks, fair value, inventory skew, the quote's price floor and cap |
| | Half-spread, widened and eased by markout feedback within fixed bounds |
| | Hedge size, band, maximum trade, slippage `minOut` |
| | Aave health-factor floor and deleveraging, daily cost budget |

### Guardrails

**In the agent (`lib/hedge.mjs`):**
- maximum hedge per trade (2 ETH);
- swap slippage cap against the oracle price (50 bps);
- minimum Aave health factor (1.5), with automatic deleveraging: buy back and repay a quarter of the debt;
- daily hedging-cost budget ($100);
- the hedge account (hedge key) is separate from the LP's Smile collateral (LP key);
- the agent stops quoting if the oracle spot is older than `maxSpotAgeSec` (CLI: `MAX_SPOT_AGE_SEC`, one hour by default);
- the Aave health factor is checked on every tick, not only after a delta trade, so a rally that leaves the book inside the band still deleverages;
- after expiry the agent withdraws its quotes and flattens its hedge's own ETH. The settled options carry no delta, so their intrinsic delta is not a hedge target; the Aave health floor still runs, since a short hedge account can be liquidated after expiry;
- every hedge step is written to the log as it succeeds (`hedge_state`), so a borrow or a swap that reverts leaves the recorded hedge equal to the wallet and Aave.

**On restart** (`AUTH_ID` set), the agent rebuilds its short book from every `OptionBought` event for its range since `FROM_BLOCK` (default 0), and its hedge from the last `hedge_state` in its log. Purchases it made on other ranges are not rebuilt; record them again with `recordPurchase`.

**On-chain (A5a, RfqVault):** the LP sets `setSignerPolicy`:
- a floor in bps of `formulaQuote` (CLI: `FLOOR_BPS`, 9000 by default, 0 turns it off);
- a maximum quote lifetime, which bounds the time left on a quote's `ttl` at fill, not when it was signed (a quote carries no issue time);
- a daily fill cap.

A delegated role must come with a floor or a daily cap: with neither, a delegate could sign zero-premium quotes against the LP's collateral, and `setSignerPolicy` refuses it.

A quote that breaks a limit cannot be filled. In the demo, a quote at a stale 68% σ ($234.35 against a $282.26 formula) reverts with `QuoteBelowFloor`.

## Run the local demo

You need Foundry (`forge`, `anvil`) and Node 22. Nothing else needs the network.

```bash
cd agents
sh link-viem.sh          # or: npm install
npm test                 # unit tests (control flow runs against fake chain clients)
npm run demo             # two agents, fills, hedges, a rejected quote, capital relief
npm run demo:llm         # the same, with B's σ view from the copilot's LLM (reads ../frontend/.env.local)
npm run demo:full        # the same on a mainnet fork, with B's LLM and A's range owned by a real Bloxchain account
npm run demo:blox        # Bloxchain alone: mint, allow, delegate, fill, floor, revoke (mainnet fork)
```

The demo runs the A6 walkthrough on a fresh Anvil chain:

1. **Deploy.** Smile (`script/Deploy.s.sol`), `DemoSwapRouter` and `DemoAavePool` (local stand-ins for Uniswap and Aave), and BookVault (Fix 4) with its settlement.
2. **Ranges.** Agents A and B each open and ship an RfqVault range. A sets a 90% floor on-chain (A5a).
3. **Quotes.** Both quote the 30-day 3,000 call:
   - A at σ 78%: fair $266.96, Ask $268.56.
   - B at σ 82%: fair $280.60, Ask $282.28.
4. **Flow 1.** A taker fills the lower Ask (A) for $271.28 with the 1% fee. A's net delta goes to −0.544, so A buys 0.5445 ETH.
5. **Flow 2 (A6a).** B also signs a Bid, $278.91. The taker sells the call into it through `RfqVault.fillBid`, fee-free: bought from A for $271.28, sold to B for $278.91, $7.64 of arbitrage. B sees the `BidFilled` event, is long 1 call, and shorts 0.547 ETH on Aave: supply USDC, borrow WETH, sell. Health factor 1.65.
6. **Convergence.** After Flow 1, B sees market open interest of 1 call at the 3000 strike, and its σ rises from 82.0% to 82.5%. Inventory skew moves A's Ask from $268.56 to $271.25 (short 1 call) and B's Bid from $278.91 to $277.80 (long 1 call, partly offset by the open-interest view). The arbitrage, B's Bid minus A's Ask with its 1% fee, falls from $7.66 to $3.84.
7. **Guardrail.** An off-market quote at a stale 68% σ ($234.35) is rejected on-chain with `QuoteBelowFloor`.
8. **Capital relief (Fix 4).** A short 3,000 call is covered by 1 WETH ($3,000 of ETH locked). The book buys B's 3,200 call, the worst case becomes the $200 width, and the 1 WETH is withdrawn.
9. **Hedging inside the book (8b, Fix 5).** A writer opts a book into stress margin (StressBookVault), deposits $2,000 USDC and names agent C as the book's agent (swaps within 1% of the oracle, at most 1 option sold a day). C, not the writer, signs a book quote; the taker pays $268.56. Unhedged, the stress test (spot ±30%, σ ±10 points) loses $696.93. C hedges by buying 0.5456 WETH inside the book with `BookVault.swap`, and the stress loss falls to $241.66. The writer withdraws the spare $626.92: one short call is now backed by 0.5456 WETH ($1,636.72) instead of Fix 4's full 1 WETH ($3,000).
10. **Learning (8c).** Spot rises 2% and the agents' clock moves 5 minutes on. A marks its sale: sold at $268.56, fair now $301.47, markout −$32.90, picked off, so A's 3000 half-spread widens from 0.60% to 0.70%. B's bid fill marks +$37.99, a good fill, and B's spread stays at the base.
11. **Summary.** The demo prints the three decision logs.

Set `SOLC_USE=<path to solc 0.8.30>` if forge cannot download the compiler.

## Remote networks and the Hedera decision log (H1)

The same demo runs against any EVM RPC. Give it one funded key; it derives the other six and sends each `DEMO_GAS_EACH` native coins (default 15; on Hedera that first transfer creates the account).

```bash
DEMO_RPC=https://testnet.hashio.io/api DEMO_CHAIN_ID=296 DEMO_KEY=0x... \
DEPLOY_SCRIPT=script/DeployAgents.s.sol:DeployAgents HCS_CREATE=1 npm run demo
```

- `DEPLOY_SCRIPT=script/DeployAgents.s.sol:DeployAgents` deploys only the agents' slice of Smile: mock tokens, a settable oracle, Aqua, the pricing hook, the token factory and RfqVault. That is 15 transactions and 9.43M gas, against 54 and 35.4M for `Deploy.s.sol`: about 19 HBAR at Hedera testnet's gas price.
- `HCS_CREATE=1` creates a Hedera Consensus Service topic; `HCS_TOPIC=0.0.x` reuses one. Every decision-log line of both agents is then mirrored, byte for byte, to that topic, as a public, ordered, timestamped audit trail (`lib/hcs.mjs`). The demo prints the topic's HashScan link. `HEDERA_NETWORK` is `testnet` by default.
- Posting is queued and serial, so topic order is log order. It never blocks or throws into the agent: a Hedera outage only counts failures, and the agent keeps quoting and hedging.

## Bloxchain-governed signer on a mainnet fork (A5a, real contracts)

`npm run demo:blox` forks mainnet (`FORK_URL`, default a public RPC) and runs A5a against Bloxchain's official deployment, not a test double:

1. The LP mints a `BasicAccount` from the official `BasicFactory` (`0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8`). The LP is the owner; a second wallet is the broadcaster; the time lock is 1 day.
2. Guard batches register and whitelist exactly eight calls: WETH `approve`; RfqVault `openRange`, `setSignerPolicy`, `tightenSignerPolicy`, `revokeRange` and `reclaim`; Aqua `ship` and `dock`. The agent cancels its own quotes directly with `RfqVault.cancelQuoteFor`, so the account needs no cancel call.
3. Role batches grant the owner meta-sign and the broadcaster meta-execute on those calls, create `SMILE_QUOTE_SIGNER` and add agent A's wallet. Batches are split to stay under mainnet's per-transaction gas cap (2^24, EIP-7825).
4. The account opens and ships a range and sets its limits: a 90% floor, a 120 s maximum quote life and a daily cap of 5. Then `lockLoosening` removes `setSignerPolicy`'s instant grants and gives the owner only the time-locked path. Every other call either tightens limits or opens, ships, closes or returns collateral, so it stays instant.
5. Agent A, which is not the LP, signs a quote. A taker fills it for $271.39, and the WETH collateral comes out of the account.
6. An off-market quote at a stale 68% σ is rejected: `QuoteBelowFloor`.
7. **Limits (5b).** `tightenSignerPolicy` runs at once (floor 95%, cap 4). `setSignerPolicy` on the instant path is refused (`NoPermission`). Requested through the time lock, it is pending for a day: approving early is refused (`BeforeReleaseTime`), and the owner cancels it.
8. The owner revokes the agent's wallet through a role batch. `hasRole` turns false, and the agent's next quote is rejected: `BadSigner`.
9. **A day later (7).** The fork's clock moves 1 day; a requested loosening (back to 90%, cap 5) is approved. The account closes the range with `revokeRange` and Aqua `dock`.

What the time lock protects against: loosening the agent's limits needs either the owner key and a public 1-day wait (cancellable), or the owner and broadcaster keys together re-granting the instant path. The agent's key can do neither.

`BLOX=1 npm run demo` (or `npm run demo:full`, which adds B's LLM) runs the whole two-agent demo this way: agent A's range belongs to the account, A's key only holds the role, the limits are locked behind the time lock after setup, and a step 7b revokes the role, after which A's fresh quote reverts `BadSigner`. On a mainnet fork, Anvil's public dev addresses carry EIP-7702 delegations set by sweeper bots, which would make ERC-1271-aware checks treat them as contracts; the demo clears their code with `anvil_setCode`.

Smile's own contracts on the fork use mock WETH and USDC and a settable oracle. `fixtures/bloxchain-official-addresses.json` is Bloxchain's official address catalog, copied from their repository at `a7fd898` (MPL-2.0).

## Fork mode (real Uniswap and Aave)

Run `./local.sh` with `FORK_URL` set. Then point the agent at the mainnet contracts. The addresses are in `lib/chain.mjs`; verify them on your fork:

- Uniswap V3 SwapRouter02: `0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45`
- Aave V3 Pool: `0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2`
- WETH: `0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2`
- USDC: `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`

```bash
RPC_URL=http://127.0.0.1:8545 LP_KEY=0x... HEDGE_KEY=0x... \
RFQ_VAULT=0x... AQUA=0x... USDC=0xA0b8... WETH=0xC02a... ORACLE=0x... \
SWAP_ROUTER=0x68b3... AAVE_POOL=0x8787... FLOOR_BPS=9000 MAX_SPOT_AGE_SEC=3600 node mm.mjs

RPC_URL=http://127.0.0.1:8545 TAKER_KEY=0x... USDC=0xA0b8... RFQ_VAULT=0x... \
node taker.mjs --strike 3000 --units 1 --board http://127.0.0.1:8601/quotes
```

The taker fills only quotes from boards that name `RFQ_VAULT`, and approves USDC for exactly the most the fill can cost.

On a fork, Chainlink's price is frozen. Point Smile at a mock feed if you want to move it.

`FORK_URL=<mainnet RPC> node demo/fork-hedge.mjs` checks the hedge legs against the real contracts: short calls are hedged by buying WETH through SwapRouter02, then sold back, priced off the live Chainlink feed. It also prints Aave's USDC LTV (see below).

## Not yet done

- The Aave short leg on mainnet. Aave V3 sets USDC's and USDT's LTV to 0 (checked on a fork at block 26,561,897), so "supply USDC, borrow WETH" reverts with `LtvValidationFailed`. The short leg runs only against the demo pool until it moves to another venue.
