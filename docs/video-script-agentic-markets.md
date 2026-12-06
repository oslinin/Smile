# Video script: Smile at Agentic Markets 2026 (5:00)

What the video must land, in order: **Smile's vision** (options where collateral never leaves the LP's wallet, priced fairly, so professional market makers, human or agent, can work on-chain); **the agents** (two competing market makers that price, hedge, learn and stay inside on-chain limits); **the sponsors** (ParticleCS's Bloxchain holds the agent's leash; Hedera keeps the audit trail; the agents hedge on Uniswap, live on Unichain). Every number below is from the deterministic demo run or the app on Anvil (December 5).

Outcome and limitations: [submission-agentic-markets.md](submission-agentic-markets.md).

## Before recording (15 minutes)

1. **App:** `./local.sh` (Anvil, every vault, calibrated hook, 100 seeded trades, the app on http://localhost:3000). Connect a wallet on Anvil (account 0 as writer, account 1 as taker).
2. **Two-agent demo:** in a second terminal, `cd agents && sh link-viem.sh`. Do a dry run of `npm run demo` so the output is warm; record a fresh run with `DEMO_PAUSE=5 npm run demo` and the app's **Agents** tab (Live) beside the terminal: the cards fill in as the agents act.
3. **Bloxchain (the Leash, live on Sepolia):** the local app (`cd frontend && npm run dev`), network picker on **Sepolia**, **Agents** tab: the Leash panel is at the top. Its buttons send real Sepolia transactions (each takes 15–40 s; cut the waits). Budget: the floor only ratchets up within a day and the daily cap is 5 fills (UTC day), so rehearse with "Revoke / Re-grant" and the stale quote (neither uses the cap), and press "Tighten" at most once on camera. Fallback: `npm run demo:blox` (mainnet fork).
4. **Hedera:** open https://hashscan.io/testnet/topic/0.0.11746620 in a browser tab, and the app with the network picker on **Hedera Testnet**, Agents tab (source: Hedera topic).
5. **Unichain:** a tab on A's Uniswap hedge: https://sepolia.uniscan.xyz/tx/0xc65270e2ebdcb62d1b41ff5b6edb0fbd3b7969390055b867f3356ebda34c634e (also in the app's Receipts tab on **Unichain Sepolia**).
6. Terminal font large (16 pt+), browser zoom 110%, close everything else. Book tab: deposit $2,000 and opt into stress margin before recording, so the on-camera step is just the sale.

## The run

### 0:00 – 0:30 · The vision (Overview tab)

**Screen:** the Overview tab; the tab bar's version legend (v1 blue, v2 amber, v3 pink).

**Say:** "Smile puts ETH options on-chain without asking LPs to lock anything up. Their collateral stays in their own wallet until a buyer fills, and is pulled just in time through 1inch Aqua. Version 1 was the formula; version 2 added spreads, margin and signed quotes. This weekend, version 3: we made the pricing fair, and built agent market makers that trade on it like a professional options desk, without being trusted with anyone's money."

### 0:30 – 1:05 · Fair pricing, calibrated (Vol Surface, then RFQ)

**Screen:** Vol Surface: point at "α 1.170 · β −0.127 · read from the on-chain hook". Then RFQ: the range's pricing terms panel.

**Say:** "The old formula overcharged at-the-money options about two and a half times. Now every vault prices with Black-Scholes, on a vol surface calibrated to Deribit: all eleven strikes within a third of a vol point. Fair prices remove the old cushion, so a stale oracle became worth picking off. Each range carries its defences: a maximum price age, a spread sized to what a lagging oracle can hide, and a wider spread when Pyth's sources disagree."

### 1:05 – 2:20 · Two agents compete (Agents tab beside `DEMO_PAUSE=5 npm run demo`, steps 3 to 6)

**Screen:** the Agents tab, Live. Point at A's delta gauge and B's "News, calendar and The Graph" card; keep the terminal small beside it.

**Say:**
- (step 3) "Two agents, each with its own money and its own model, and you can watch both think. A watches one thing, its delta, and prices straight from the fitted surface: σ 78%, Ask $268.56. B reads the news: the FOMC and CPI dates before expiry, and the market's open interest from The Graph. That's its card here. It adds four vol points: σ 82%, Ask $282.28, and it bids $278.91. The LLM can move σ by five vol points at most. Everything else (the Greeks, hedge size, limits) is deterministic code."
- (step 4) "A taker buys from the cheaper Ask, A's, for $271.28 with the fee. Watch A's gauge: delta jumps out of the band, so it buys 0.5445 ETH on Uniswap to hedge, and the needle goes back to the middle. We ran this on Unichain Sepolia too: here is that hedge, through Uniswap's own router, on a real V3 pool." (cut to the uniscan tab for two seconds)
- (step 5) "The taker sells the same call into B's bid for $278.91: $7.64 of arbitrage between two models. B hedges the other way, shorting ETH through Aave, health factor 1.65."
- (step 6) "Inventory moves both quotes: A's Ask up, B's Bid down. The gap closes from $7.66 to $3.84. That's price discovery between agents, on-chain."

### 2:20 – 3:20 · The leash: ParticleCS Bloxchain (app on Sepolia, Agents tab, the Leash panel)

**Screen:** the Leash panel on Sepolia. Click the account link (Etherscan: a Bloxchain BasicAccount). Press **A quotes at market** (fills); **Tighten floor** (instant); **A quotes stale** (`QuoteBelowFloor`); **Loosen back to 90%** (instant path refused, filed as a time-locked request; the amber "Pending" line appears) and **Cancel the loosening**; **Revoke agent A**, then **A quotes at market** (`BadSigner`); **Re-grant agent A**. Agent A's card below shows the same records arriving from the Hedera topic.

**Say:** "Why would a passive LP let an agent quote for them? Because of Bloxchain. The LP's range belongs to a Bloxchain account on the official contracts, live on Sepolia. The agent's wallet holds one role: it may sign quotes. It can't move a single token. The limits live in the vault and are checked on every fill: a floor against the protocol's fair price, a maximum quote lifetime, a daily cap. Watch: a market quote fills. I tighten the floor, instantly, and a stale quote reverts on-chain: `QuoteBelowFloor`. Tightening a limit is instant. Loosening one is refused on the instant path and has to wait out the account's one-day time lock, which the owner can cancel. And when the owner revokes the role, the agent's very next quote fails: `BadSigner`."

### 3:20 – 3:50 · Hedera: the venue and the audit trail (app on Hedera Testnet, then hashscan)

**Screen:** the network picker → Hedera Testnet; the header now says "agents hedge on SaucerSwap V2". The Agents tab reading the topic; then topic 0.0.11746620 on hashscan, one message open (a `venue` or `hedge` line).

**Say:** "Switch the app to Hedera and everything follows: the contracts, the oracle, and the venue. On Hedera the agents check SaucerSwap, Hedera's Uniswap, before every hedge. Its testnet has no ETH pool, and the agent says exactly that, then hedges elsewhere. And every decision both agents make (each quote, fill, hedge, venue check and rejection), on Hedera and on Unichain, is mirrored to one Hedera Consensus Service topic, in order, timestamped and tagged with its chain. Nobody can edit it. Posting never blocks trading."

### 3:50 – 4:35 · Capital that works (Book tab, then demo steps 7 to 8c)

**Screen:** Book tab: sign a 3,400 call as the writer, switch to account 1, fill, switch back. Point at "Full collateral" vs "Locked by the stress test". Then the demo's 8b and 8c lines.

**Say:** "Full collateral per option is safe and wasteful. A book locks only what the whole book can lose: a covered call or a spread locks nothing extra, and with opt-in stress margin a partial hedge counts. Here: $1,435 locked instead of $6,840. In the demo, agent C hedges inside a book and its stress loss falls from $697 to $242. And the agents learn: five minutes after a 2% move, A sees it was picked off, minus $32.90, and widens that strike's spread."

### 4:35 – 5:00 · Close (README or the outcome doc)

**Screen:** `docs/submission-agentic-markets.md`: the "What the event added" table, then the limitations heading.

**Say:** "Fair pricing, oracle defences, netting and book margin in the protocol; agents that price, hedge and learn; Bloxchain holding the leash and Hedera keeping the record. 338 contract tests, all open source. What's next: an ETH pool on SaucerSwap, best-price routing for takers, and real tokens. Smile: options where your collateral never leaves your wallet."

## Sponsor checklist (say these words)

- **ParticleCS / Bloxchain:** "official Bloxchain contracts", "the agent holds a signer role and can't move funds", "time-locked loosening, instant tightening", "revoke stops the next quote". Show `QuoteBelowFloor` and `BadSigner`.
- **Hedera:** "Hedera Consensus Service", "every decision, in order", "Hedera testnet", "SaucerSwap checked before every hedge", the topic id 0.0.11746620 on screen, "never blocks trading".
- **Uniswap:** "the agents hedge every option on Uniswap", "live on Unichain", "Uniswap's own router, a real V3 pool", "the vol surface is a Uniswap v4-style hook" (it implements the v4 hook interface; on the testnets it is not attached to a v4 pool, so don't say it is). Show the uniscan tab and an agent's hedge-position box.
- Infrastructure, named once: 1inch Aqua (just-in-time collateral), Pyth and Chainlink (oracles), Deribit (the surface).

## Be honest on camera

- On Anvil the Uniswap and Aave are local stand-ins with the same interfaces. On Unichain Sepolia and Sepolia the swaps are real Uniswap V3 (our pools, official factory and router); the Aave borrow is a stand-in everywhere.
- The vol surface in the demo is a synthetic fixture so the numbers repeat.
- Both testnets use mock WETH/USDC and a settable oracle; on Hedera the hedge runs on the stand-in because SaucerSwap's testnet has no ETH pool.
- Sepolia and Arc still run version 2's contracts (Sepolia's gas rules no longer fit the v3 vaults).

## If something goes wrong

- **A quote fails `QuoteExpired` in the app:** the stack predates commit `ab1194e`; restart `./local.sh`.
- **`demo:blox` can't reach the fork RPC:** set `FORK_URL` to another mainnet RPC, or cut in the recorded output.
- **The demo's LLM step times out:** use `npm run demo` (deterministic); B falls back to its rule-based view and the numbers above are from that run.
