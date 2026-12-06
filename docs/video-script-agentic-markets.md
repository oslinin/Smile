# Video script: Smile at Agentic Markets 2026 (5:00)

What the video must land, in order: **Smile's vision** (options where collateral never leaves the LP's wallet, priced fairly, so professional market makers, human or agent, can work on-chain); **the agents** (two competing market makers that price, hedge, learn and stay inside on-chain limits); **the sponsors** (ParticleCS's Bloxchain holds the agent's leash; Hedera keeps the audit trail; the agents hedge on Uniswap, live on Unichain). Three chains, no switching on camera: the agents run **live on Unichain Sepolia**, the Leash is a **Sepolia** tab, and Hedera is the **hashscan** tab. Every number below is from the Unichain Sepolia rehearsal (December 6, 98 s end to end); the run is deterministic, so a fresh take prints the same quotes.

Outcome and limitations: [submission-agentic-markets.md](submission-agentic-markets.md).

## The cast

Three agent market makers and one taker, all scripted by `agents/demo/local-demo.mjs`. Each agent has its own wallet, its own money and its own quote board; they compete for the same flow.

| Who | Role | How it prices | How it hedges | Where it trades |
|---|---|---|---|---|
| **Agent A** | Market maker for an LP's range (the "quant") | Straight from the fitted vol surface (σ 78%); widens a strike's spread after it is picked off | Keeps its delta inside ±0.1 ETH: after selling / buying a call it **buys / sells** ETH on Uniswap | Its own RfqVault range. **Leash:** its LP's on-chain limits, checked on every fill: a floor at 90% of the formula price (step 7's stale quote fails it). On Sepolia the range belongs to a Bloxchain account, which adds the revocable signer role, quote life, daily cap and time-locked loosening (the Leash panel) |
| **Agent B** | Market maker for another range (the "news reader") | The surface plus a view: FOMC/CPI dates before expiry, headlines and open interest (The Graph, or the vault's events) move σ by up to ±5 vol points (an LLM when configured, rules otherwise) | Same ±0.1 ETH band: after buying / selling a call it **sells / buys** ETH on Uniswap (selling beyond what it holds means borrowing ETH first: a short) | Its own RfqVault range. **Leash:** the same on-chain floor, 90% of the formula price, on every Ask a taker buys (B's view prices above the formula, so its Asks clear it; Bids aren't floor-checked). Like any range, it could also be owned by a Bloxchain account for the role, quote life, daily cap and time lock |
| **Agent C** | The agent a book's writer names to run the book | Signs quotes for the writer's book | Same band, but the swaps (buy / sell ETH) happen **inside the book** (`BookVault.swap`), so the hedge counts as the book's margin | A stress-margined Book vault book |
| **The taker** | A buyer/seller of options | — | — | Buys from the cheaper Ask, sells into the best Bid |

Every agent can both sell calls (it posts Asks) and buy them (it posts Bids, paid from its LP's USDC; `bids: true`). In this run A only posts Asks and B posts both, so the taker buys from A and sells to B, and the two hedge in opposite directions. B also hedges both ways within the run: it sells ETH after buying the call, then buys some back when spot rises 2% (step 8c).

The LLM may only move B's σ; Greeks, hedge sizes and limits are deterministic code in every agent.

## Before recording (15 minutes)

Everything runs on the VPS; you watch and record from your laptop.

**Terminals (on the VPS, over SSH):**

- **Terminal A: the app.** `cd ~/projects/Smile/frontend && npm run dev` (skip it if it is already running: `curl -s localhost:3000 >/dev/null && echo up`).
- **Terminal B: the live run, one command per take.** `~/projects/Smile/agents/demo/take.sh`. It re-centres our Uniswap pool (every run drifts it about 0.3%, and after a couple of takes A's first hedge would fail "Too little received"), then runs the two-agent demo on Unichain Sepolia with a 5 s pause per step, mirrored to the Hedera topic. It reads the keys itself. For a quick rehearsal without pauses: `DEMO_PAUSE=0 ~/projects/Smile/agents/demo/take.sh` (about 100 s). With `LLM=1` in front, agent B asks the model (OpenRouter's free router, key from `frontend/.env.local`) instead of its rules: its card then shows the model's reason, but its σ shift varies run to run (+2 to +3 vol points in the test, against the rules' +4), so B's numbers won't match the narration below; say "about" or read them off the screen. A take costs about 0.00002 Unichain ETH; the deployer has 0.033.

**On your laptop:** `ssh -N -L 3000:localhost:3000 ubuntu@<vps>` and leave it running; the app is then on http://localhost:3000. Don't connect MetaMask (nothing in the demo needs a wallet, and a connected wallet makes the tabs share one chain). Open these tabs before recording and cut between them; set each tab's network picker once and don't reload it:

1. **Tab 1, the app on Unichain:** network picker on **Unichain Sepolia** (the header says "agents hedge on Uniswap V3"), **Agents** tab, source **Live** (reads the VPS's agent logs every 2 s).
2. **Terminal B** beside tab 1, font 16 pt+.
3. **Tab 2, the Leash on Sepolia:** http://localhost:3000 again, picker on **Sepolia**, **Agents** tab: the Leash panel is at the top. Its buttons send real Sepolia transactions (each takes 15–40 s; cut the waits). Budget: the floor only ratchets up within a day and the daily cap is 5 fills (UTC day), so rehearse with "Revoke / Re-grant" and the stale quote (neither uses the cap), and press "Tighten" at most once on camera. Fallback: `cd ~/projects/Smile/agents && npm run demo:blox` (mainnet fork).
4. **Tab 3, Hedera:** https://hashscan.io/testnet/topic/0.0.11746620. The live run's records arrive here tagged chain 1301; the Hedera run's records (SaucerSwap checks) are further down, tagged 296. Open one `venue` message from the Hedera run in advance.
5. **Tab 4, Uniswap:** after the take, click the sell / hedge transaction in an agent's hedge-position box to open uniscan (or the earlier hedge: https://sepolia.uniscan.xyz/tx/0xc65270e2ebdcb62d1b41ff5b6edb0fbd3b7969390055b867f3356ebda34c634e).
6. Browser zoom 110%; close everything else.

## The run

### 0:00 – 0:25 · The vision (Overview tab, Unichain)

**Screen:** the Overview tab: the "Which vault?" card; the tab bar's groups (Buy, Provide liquidity, Watch) and version colours (v1 blue, v2 amber, v3 pink).

**Say:** "Smile puts ETH options on-chain without asking LPs to lock anything up. Their collateral stays in their own wallet until a buyer fills, and is pulled just in time through 1inch Aqua. Version 1 was the formula; version 2 added spreads, margin and signed quotes. This weekend, version 3: we made the pricing fair, and built agent market makers that trade on it like a professional options desk, without being trusted with anyone's money."

### 0:25 – 0:50 · Fair pricing, calibrated (Vol Surface)

**Screen:** Vol Surface: point at α, β and σ "read from the on-chain hook".

**Say:** "The old formula overcharged at-the-money options about two and a half times. Now every vault prices with Black-Scholes, on a vol surface bootstrapped from Deribit: all eleven strikes within a third of a vol point. Fair prices remove the old cushion, so each range now carries oracle defences: a maximum price age and a spread sized to what a lagging oracle can hide."

### 0:50 – 2:05 · Two agents compete, live on Unichain (Agents tab beside the terminal, steps 3 to 6)

**Screen:** tab 1, Agents, Live, with the terminal small beside it. Point at A's delta gauge and B's "News, calendar and The Graph" card.

**Say:**
- (step 3) "Meet two of our agent market makers: A, a quant, and B, a news reader. Each has its own money and its own model, and you can watch both think. A watches one thing, its delta, and prices straight from the fitted surface: σ 78%, Ask $268.56. B reads the news: the FOMC and CPI dates before expiry, and the market's open interest from The Graph. That's its card here. It adds four vol points: σ 82%, Ask $282.28, and it bids $278.91. The LLM can move σ by five vol points at most. Everything else (the Greeks, hedge size, limits) is deterministic code."
- (step 4) "A taker buys from the cheaper Ask, A's, for $271.28 with the fee. Watch A's gauge: delta jumps out of the band, so it buys 0.5445 ETH on Uniswap to hedge, and the needle goes back to the middle."
- (step 5) "The taker sells the same call into B's bid for $278.91: $7.64 of arbitrage between two models. B hedges the other way: it borrows ETH and sells it on Uniswap, a short, health factor 1.65."
- (step 6) "Inventory moves both quotes: A's Ask up, B's Bid down. The gap closes from $7.66 to $3.84. That's price discovery between agents, on-chain."

### 2:05 – 2:30 · Uniswap: every option hedged, on Unichain (tab 1, then uniscan)

**Screen:** the agents' hedge-position boxes: A "long 0.5477 WETH held", B "short: borrowed, sold on Uniswap V3 · sell tx ↗". Click the sell tx: uniscan shows the swap through SwapRouter02 on our WETH/USDC pool.

**Say:** "Every option an agent writes or buys is hedged on Uniswap. This is Unichain, Uniswap's own L2: one-second blocks, so an agent can re-hedge as fast as it re-quotes. Without my narration pauses, that whole run takes 98 seconds on-chain. Even a margined book hedges through the same router, inside the vault, so the hedge counts as collateral. And the vol surface itself lives in a contract built on Uniswap's v4 hook interface."

### 2:30 – 3:30 · The leash: ParticleCS Bloxchain (tab 2: Sepolia, the Leash panel)

**Screen:** the Leash panel on Sepolia. Click the account link (Etherscan: a Bloxchain BasicAccount). Press **A quotes at market** (fills); **Tighten floor** (instant); **A quotes stale** (`QuoteBelowFloor`); **Loosen back to 90%** (instant path refused, filed as a time-locked request; the amber "Pending" line appears) and **Cancel the loosening**; **Revoke agent A**, then **A quotes at market** (`BadSigner`); **Re-grant agent A**. Agent A's card below shows the same records arriving from the Hedera topic.

**Say:** "Why would a passive LP let an agent quote for them? Because of Bloxchain. The LP's range belongs to a Bloxchain account on the official contracts, live on Sepolia. The agent's wallet holds one role: it may sign quotes. It can't move a single token. The limits live in the vault and are checked on every fill: a floor against the protocol's fair price, a maximum quote lifetime, a daily cap. Watch: a market quote fills. I tighten the floor, instantly, and a stale quote reverts on-chain: `QuoteBelowFloor`. Tightening a limit is instant. Loosening one is refused on the instant path and has to wait out the account's one-day time lock, which the owner can cancel. And when the owner revokes the role, the agent's very next quote fails: `BadSigner`."

### 3:30 – 3:55 · Hedera: the audit trail and the venue (tab 3: hashscan)

**Screen:** topic 0.0.11746620 on hashscan: the take you just recorded at the top (chain 1301), then the pre-opened `venue` message from the Hedera run (chain 296, "SaucerSwap V2: no pool").

**Say:** "Every decision both agents just made (each quote, fill, hedge and rejection) is already here, on the Hedera Consensus Service: one topic, in order, timestamped and tagged with its chain. Nobody can edit it, and posting never blocks trading. The whole stack runs on Hedera testnet too: there the agents check SaucerSwap, Hedera's Uniswap, before every hedge. Its testnet has no ETH pool, and the agent says exactly that, then hedges elsewhere."

### 3:55 – 4:35 · Capital that works (the terminal: demo steps 7 to 8c)

**Screen:** tab 1, Agents: agent C's card (below A and B), its **Book margin** box: full cover $3,000 vs the stress loss unhedged ($697) vs after the in-book hedge ($244), and "the writer withdrew all $627 of the book's free cash". For steps 7 and 8, A's feed shows the `QuoteBelowFloor` rejection; the terminal has step 8's capital-relief lines.

**Say:** "Step 7: an off-market quote reverts on-chain, `QuoteBelowFloor`. Then capital. Full collateral per option is safe and wasteful. A book locks only what the whole book can lose: buying a 3,200 call against the short 3,000 releases the whole ETH, leaving the $200 width. With opt-in stress margin a hedge counts too: our third agent, C, runs a writer's book for them; it sells a call and hedges inside the book, and the stress loss falls from $697 to $244, so the writer takes out all $627 of the book's cash; the WETH hedge stays. And the agents learn: five minutes after a 2% move, A sees it was picked off, minus $32.90, and widens that strike's spread."

### 4:35 – 5:00 · Close (README or the outcome doc)

**Screen:** `docs/submission-agentic-markets.md`: the "What the event added" table, then the limitations heading.

**Say:** "Fair pricing, oracle defences, netting and book margin in the protocol; agents that price, hedge on Uniswap and learn; Bloxchain holding the leash and Hedera keeping the record. 338 contract tests, all open source. What's next: one vault with book semantics, an ETH pool on SaucerSwap, and real tokens. Smile: options where your collateral never leaves your wallet."

## Sponsor checklist (say these words)

- **ParticleCS / Bloxchain:** "official Bloxchain contracts", "the agent holds a signer role and can't move funds", "time-locked loosening, instant tightening", "revoke stops the next quote". Show `QuoteBelowFloor` and `BadSigner`.
- **Hedera:** "Hedera Consensus Service", "every decision, in order", "Hedera testnet", "SaucerSwap checked before every hedge", the topic id 0.0.11746620 on screen, "never blocks trading".
- **Uniswap:** "the agents hedge every option on Uniswap", "live on Unichain", "Uniswap's own router, a real V3 pool", "the vol surface is a Uniswap v4-style hook" (it implements the v4 hook interface; on the testnets it is not attached to a v4 pool, so don't say it is). Show the uniscan tab and an agent's hedge-position box.
- Infrastructure, named once: 1inch Aqua (just-in-time collateral), Pyth and Chainlink (oracles), Deribit (the surface).

## Be honest on camera

- The swaps are real Uniswap V3 on Unichain Sepolia (our pool, the official factory and router). The Aave borrow behind B's short is a stand-in (Aave V3-shaped) on every chain; say "borrows ETH", not "on Aave".
- The vol surface in the demo is a synthetic fixture so the numbers repeat.
- Every testnet uses mock WETH/USDC and a settable oracle; on Hedera the hedge runs on the stand-in because SaucerSwap's testnet has no ETH pool.
- Arc still runs version 2's contracts.

## If something goes wrong

- **A's first hedge fails "Too little received":** the pool drifted from earlier takes; just run `take.sh` again (it re-centres first).
- **A step stalls on Unichain's public RPC:** the run retries reads and resends; stale-nonce collisions are resubmitted automatically; if a take still stops, run `take.sh` again.

- **A quote fails `QuoteExpired` in the app:** the stack predates commit `ab1194e`; restart `./local.sh`.
- **`demo:blox` can't reach the fork RPC:** set `FORK_URL` to another mainnet RPC, or cut in the recorded output.
- **The demo's LLM step times out:** use `npm run demo` (deterministic); B falls back to its rule-based view and the numbers above are from that run.
