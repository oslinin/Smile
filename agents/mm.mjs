// Reference market-maker agent (A1-A3). One loop:
//   data -> surface -> sigma -> fair value -> quote (signed, served on the board)
//   -> fills seen on-chain -> book risk -> delta-band hedge -> decision log.
// The model may only move sigma (persona B, clamped); the Greeks, hedge
// sizing and every limit are deterministic code here and in the contracts.

import { decodeEventLog, maxUint256 } from "viem";

import { bookRisk, applyFill, applyPurchase, shortUnitsAt } from "./lib/risk.mjs";
import { greeks, yearsUntil } from "./lib/pricing.mjs";
import { loadSurface, fitFor, sigmaFromFit } from "./lib/surface.mjs";
import { adjustHalfSpread, bookDomain, signBookQuote, priceAsk, priceBid, rfqDomain, signBid, signQuote, strikeWad, usdToBidPerUnit, usdToPremiumPerUnit } from "./lib/quotes.mjs";
import { DEFAULT_LIMITS, decideHedge, planLegs, minOut, collateralForShort } from "./lib/hedge.mjs";
import { createLog, readLog } from "./lib/log.mjs";
import { createModelAdjuster, eventsUntil, modelConfigFromEnv } from "./lib/model.mjs";
import { openInterestSource } from "./lib/oi.mjs";
import { startBoard } from "./lib/board.mjs";
import { SAUCER_ABI, saucerQuote } from "./lib/venues.mjs";
import { AAVE_ABI, AQUA_ABI, BOOK_ABI, ERC20_ABI, RFQ_ABI, ROUTER_ABI, makeClients, readSpot, send } from "./lib/chain.mjs";

const WAD = 10n ** 18n;
const STRIKE_ABI = [{ type: "function", name: "strikePrice", inputs: [], outputs: [{ type: "uint256" }], stateMutability: "view" }];

/** Persona B's model adjustment: a bounded σ shift. Deterministic fallback
 * when no model answers: a fixed view plus +0.5 vol point per option of
 * market-wide open interest at the strike (crowded demand), up to +2 points. */
export function fallbackAdjust({ openInterest = 0, baseShift = 0.04 }) {
  return baseShift + 0.005 * Math.min(Math.max(openInterest, 0), 4);
}
export const clampAdjust = (x, max = 0.05) => (Number.isFinite(x) ? Math.max(-max, Math.min(max, x)) : 0);

/**
 * cfg.book = { address, writer }: book mode (Fix 4 / Fix 5). The agent is the book's named
 * agent: it signs BookVault quotes for the writer's book and hedges by swapping inside the
 * book (BookVault.swap), so the hedge counts toward the book's collateral rule. A short-ETH
 * hedge needs an Aave position inside the book, which is not built: the agent logs and skips it.
 */
export function createAgent(cfg) {
  const name = cfg.name ?? "agent-A";
  const book = cfg.book;
  const mk = cfg.makeClients ?? makeClients; // the injection point for tests
  const lp = mk(cfg.rpcUrl, cfg.chainId, cfg.lpKey);
  const hedger = mk(cfg.rpcUrl, cfg.chainId, cfg.hedgeKey ?? cfg.lpKey);
  const log = createLog(cfg.logPath ?? `logs/${name}.jsonl`, { agent: name, echo: cfg.echo ?? true, sink: cfg.logSink, chainId: cfg.chainId });
  const limits = { ...DEFAULT_LIMITS, ...(cfg.limits ?? {}) };
  const a = cfg.addresses;
  const state = {
    marks: [],          // fills waiting to be marked to market (markout feedback)
    halfSpread: {},     // per-strike half-spread after markout feedback
    authId: cfg.authId !== undefined ? BigInt(cfg.authId) : undefined,
    expiry: cfg.expiry,
    positions: [],
    quotes: [],
    bids: [],
    marketOI: undefined, // Map strike -> market-wide call open interest (cfg.openInterest), persona B
    nonce: BigInt(Date.now()) * 1000n,
    lastBlock: undefined,
    hedge: { held: 0, debt: 0 },
    spentDay: 0,
    spentTodayUsd: 0,
    surface: undefined,
    board: undefined,
  };

  async function start() {
    state.surface = await loadSurface({ fixturePath: cfg.fixturePath, live: cfg.liveData ?? true });
    log.write("surface", { source: state.surface.source, spot: state.surface.spot, expiries: state.surface.expiries.length, reason: `vol surface from ${state.surface.source}` });
    if (book) state.lastBlock = await lp.publicClient.getBlockNumber({ cacheTime: 0 }); // the writer set the book up
    else if (state.authId === undefined) await openAndShip();
    if (!book && cfg.authId !== undefined) await recoverState(); // a restart on an existing range
    else if (!book) state.lastBlock = await lp.publicClient.getBlockNumber({ cacheTime: 0 });
    if (cfg.boardPort) {
      state.board = await startBoard(cfg.boardPort, () => (book
        ? { agent: name, venue: "book", book: book.address, writer: book.writer, chainId: cfg.chainId, quotes: state.quotes, bids: [] }
        : { agent: name, lp: lp.account.address, rfq: a.rfq, chainId: cfg.chainId, quotes: state.quotes, bids: state.bids }));
      log.write("board", { port: cfg.boardPort, reason: `quote board on http://127.0.0.1:${cfg.boardPort}/quotes` });
    }
    // A6a: bids are paid from the LP wallet's USDC.
    if (cfg.bids) await send(lp, { address: a.usdc, abi: ERC20_ABI, functionName: "approve", args: [a.rfq, maxUint256] });
    if (cfg.floorBps) {
      // The LP's own on-chain limit (A5a): quotes below floorBps of the formula are rejected by RfqVault.
      const { hash } = await send(lp, { address: a.rfq, abi: RFQ_ABI, functionName: "setSignerPolicy", args: [state.authId, `0x${"0".repeat(64)}`, cfg.floorBps, cfg.maxQuoteLife ?? 0, 0n] });
      log.write("limit", { floorBps: cfg.floorBps, tx: hash, reason: `on-chain floor: quotes below ${cfg.floorBps / 100}% of formulaQuote are rejected` });
    }
  }

  async function openAndShip() {
    const { strikeMin, strikeMax, capacityWeth } = cfg.range;
    await send(lp, { address: a.weth, abi: ERC20_ABI, functionName: "approve", args: [a.aqua, maxUint256] });
    const { hash, receipt } = await send(lp, {
      address: a.rfq, abi: RFQ_ABI, functionName: "openRange",
      args: [strikeWad(strikeMin), strikeWad(strikeMax), BigInt(state.expiry), BigInt(Math.round(capacityWeth * 1e6)) * 10n ** 12n, true],
    });
    state.authId = (await lp.publicClient.readContract({ address: a.rfq, abi: RFQ_ABI, functionName: "nextAuthId", blockNumber: receipt.blockNumber })) - 1n;
    const [app, strategy, tokens, amounts] = await lp.publicClient.readContract({ address: a.rfq, abi: RFQ_ABI, functionName: "getShipParams", args: [state.authId] });
    const ship = await send(lp, { address: a.aqua, abi: AQUA_ABI, functionName: "ship", args: [app, strategy, tokens, amounts] });
    log.write("range", { authId: state.authId, strikeMin, strikeMax, capacityWeth, expiry: state.expiry, txs: [hash, ship.hash], reason: `opened and shipped call range #${state.authId}` });
  }

  function sigmaFor(strike, expiry, spot) {
    const fit = fitFor(state.surface, expiry);
    let s = sigmaFromFit(fit, spot, strike);
    if (cfg.persona === "B") s += viewShift(strike, expiry, spot);
    if (cfg.sigmaOverride) s = cfg.sigmaOverride; // demo only: the off-market quote
    return s;
  }

  /** Persona B's clamped σ shift: the LLM's answer when it has one, else the rules. */
  function viewShift(strike, expiry, spot) {
    const m = cfg.model?.get(strike);
    return clampAdjust(m ? m.shift : cfg.adjust ? cfg.adjust({ strike, expiry, spot }) : fallbackAdjust({ openInterest: oiAt(strike) }));
  }

  /** Market-wide open interest at `strike` when a source is configured, else this agent's own shorts. */
  const oiAt = (strike) => state.marketOI?.get(strike) ?? shortUnitsAt(state.positions, strike, true);

  /** Persona B: refresh market open interest (subgraph, or RfqVault events); a failure keeps the last view. */
  async function readOpenInterest() {
    try {
      const { source, byStrike } = await cfg.openInterest(state.expiry);
      state.oiSource = source;
      const key = JSON.stringify([...byStrike]);
      if (key !== state.marketOIKey) log.write("oi", { source, byStrike: Object.fromEntries(byStrike), reason: `market open interest (${source}): ${[...byStrike].map(([k, v]) => `${k}: ${v}`).join(", ") || "none"}` });
      state.marketOI = byStrike;
      state.marketOIKey = key;
    } catch (e) {
      log.write("oi", { error: e.message, reason: `open interest unavailable, keeping the last view: ${e.message}` });
    }
  }

  /** Persona B: refresh the model's σ view per strike (cached; never throws). */
  async function askModel(spot, now) {
    for (const K of cfg.strikes) {
      const sigma = sigmaFromFit(fitFor(state.surface, state.expiry), spot, K);
      const r = await cfg.model.refresh({ strike: K, expiry: state.expiry, spot, sigma, days: yearsUntil(state.expiry, now) * 365, openInterest: shortUnitsAt(state.positions, K, true), marketOpenInterest: state.marketOI?.get(K) ?? 0 }, now);
      if (r.cached) continue;
      if (r.error) log.write("model", { strike: K, model: cfg.model.model, error: r.error, reason: `model unavailable, fallback σ shift: ${r.error}` });
      else log.write("model", { strike: K, model: r.model, volPoints: +(r.shift * 100).toFixed(2), applied: +(clampAdjust(r.shift) * 100).toFixed(2), reason: `model: ${(r.shift * 100).toFixed(1)} vol pts (clamped ${(clampAdjust(r.shift) * 100).toFixed(1)}): ${r.reason}` });
    }
  }

  /** Persona B: what its σ view is built from (calendar, headlines, open interest), logged when it changes. */
  function logView(now) {
    const events = eventsUntil(state.expiry, now);
    const news = cfg.news ?? [];
    for (const K of cfg.strikes) {
      const m = cfg.model?.get(K);
      const shift = viewShift(K, state.expiry);
      const view = { strike: K, events, news, oiSource: state.oiSource ?? "own fills", marketOI: oiAt(K), ownShort: shortUnitsAt(state.positions, K, true), source: m ? "llm" : "rules", volPoints: +(shift * 100).toFixed(2) };
      const key = JSON.stringify(view);
      if (state.viewKey?.[K] === key) continue;
      (state.viewKey ??= {})[K] = key;
      log.write("view", { ...view, reason: `K=${K}: ${events.length} scheduled events before expiry, ${news.length} headlines, open interest ${view.marketOI} (${view.oiSource}) -> σ ${shift >= 0 ? "+" : ""}${(shift * 100).toFixed(1)} vol pts (${m ? "LLM" : "rules: +4 base, +0.5 per option of open interest"})` });
    }
  }

  const baseHalfSpread = cfg.halfSpread ?? 0.006;
  const hsFor = (K) => state.halfSpread[K] ?? baseHalfSpread;

  /**
   * Markout feedback: each fill older than cfg.markoutSec (default 5 min) is valued
   * at today's fair price. Sold above today's fair, or bought below it: a good fill.
   * Otherwise the agent was picked off, and that strike's half-spread widens.
   */
  function markToMarket(spot, now) {
    const due = state.marks.filter((f) => now - f.at >= (cfg.markoutSec ?? 300));
    if (!due.length) return;
    state.marks = state.marks.filter((f) => !due.includes(f));
    for (const f of due) {
      const fair = greeks(spot, f.strike, yearsUntil(state.expiry, now), sigmaFor(f.strike, state.expiry, spot), true).price;
      const markout = f.side === "sold" ? f.perUnit - fair : fair - f.perUnit;
      const from = hsFor(f.strike);
      const to = adjustHalfSpread({ halfSpread: from, base: baseHalfSpread, markout, step: cfg.markoutStep ?? 0.001, max: cfg.maxHalfSpread ?? 0.03 });
      state.halfSpread[f.strike] = to;
      log.write("markout", { strike: f.strike, side: f.side, price: +f.perUnit.toFixed(2), fair: +fair.toFixed(2), markout: +markout.toFixed(2), ageSec: now - f.at, halfSpread: { from, to },
        reason: `${f.side} ${f.strike} at $${f.perUnit.toFixed(2)}, fair now $${fair.toFixed(2)}: markout ${markout >= 0 ? "+" : "-"}$${Math.abs(markout).toFixed(2)}${markout < 0 ? " (picked off)" : ""}; half-spread ${(from * 100).toFixed(2)}% -> ${(to * 100).toFixed(2)}%` });
    }
  }

  /** Re-price and re-sign every strike's quote. */
  async function requote(now) {
    const { spot, updatedAt } = await readSpot(lp.publicClient, a.oracle);
    if (cfg.maxSpotAgeSec && now - updatedAt > cfg.maxSpotAgeSec) {
      state.quotes = [];
      state.bids = [];
      log.write("stop", { spot, updatedAt, reason: `oracle spot is ${now - updatedAt}s old: stop quoting` });
      return;
    }
    markToMarket(spot, now);
    if (cfg.persona === "B" && cfg.openInterest) await readOpenInterest();
    if (cfg.persona === "B" && cfg.model) await askModel(spot, now);
    if (cfg.persona === "B") logView(now);
    const domain = book ? bookDomain(cfg.chainId, book.address) : rfqDomain(cfg.chainId, a.rfq);
    const quotes = [];
    const bids = [];
    for (const K of cfg.strikes) {
      const sigma = sigmaFor(K, state.expiry, spot);
      const g = greeks(spot, K, yearsUntil(state.expiry, now), sigma, true);
      const inv = -shortUnitsAt(state.positions, K, true);
      const px = priceAsk({ fair: g.price, spot, halfSpread: hsFor(K), inventoryUnits: inv });
      if (!px.ok) { log.write("skip", { strike: K, sigma, fair: g.price, reason: px.reason }); continue; }
      const terms = {
        strike: strikeWad(K),
        maxAmount: BigInt(Math.round((cfg.maxUnits ?? 1) * 1e6)) * 10n ** 12n,
        premiumPerUnit: usdToPremiumPerUnit(px.ask),
        ttl: BigInt(now + (cfg.ttlSec ?? 45)),
        nonce: state.nonce++,
      };
      const quote = book
        ? { writer: book.writer, expiry: BigInt(state.expiry), strike: terms.strike, isCall: true, maxAmount: terms.maxAmount, premiumPerUnit: terms.premiumPerUnit, ttl: terms.ttl, nonce: terms.nonce }
        : { authId: state.authId, ...terms };
      const signature = book ? await signBookQuote(lp.account, domain, quote) : await signQuote(lp.account, domain, quote);
      quotes.push({ strike: K, isCall: true, expiry: state.expiry, sigma, fair: g.price, mid: px.mid, ask: px.ask, delta: g.delta, quote, signature });
      const bidUsd = cfg.bids && !book ? priceBid({ mid: px.mid, fair: g.price, halfSpread: hsFor(K) }) : null;
      if (bidUsd) {
        const bid = { authId: state.authId, strike: strikeWad(K), maxAmount: quote.maxAmount, pricePerUnit: usdToBidPerUnit(bidUsd), ttl: quote.ttl, nonce: state.nonce++ };
        bids.push({ strike: K, isCall: true, expiry: state.expiry, sigma, fair: g.price, bidUsd, bid, signature: await signBid(lp.account, domain, bid) });
      }
      log.write("quote", { strike: K, spot, sigma: +sigma.toFixed(4), fair: +g.price.toFixed(2), mid: +px.mid.toFixed(2), ask: +px.ask.toFixed(2), ...(bidUsd ? { bid: +bidUsd.toFixed(2) } : {}), delta: +g.delta.toFixed(4), skew: px.skew, ttl: quote.ttl, nonce: quote.nonce, reason: `K=${K} σ=${(sigma * 100).toFixed(1)}% fair $${g.price.toFixed(2)}${bidUsd ? ` bid $${bidUsd.toFixed(2)}` : ""} ask $${px.ask.toFixed(2)}` });
    }
    state.quotes = quotes;
    state.bids = bids;
  }

  /** A6a: if `l` is a BidFilled on this range, book the purchase (we are now long) and return true. */
  async function recordBidFill(l, now) {
    let ev;
    try { ev = decodeEventLog({ abi: RFQ_ABI, data: l.data, topics: l.topics }); } catch { return false; }
    if (ev.eventName !== "BidFilled" || ev.args.authId !== state.authId) return false;
    const strikeWadV = await lp.publicClient.readContract({ address: ev.args.optionToken, abi: STRIKE_ABI, functionName: "strikePrice" });
    const bought = { strike: Number(strikeWadV / WAD), expiry: state.expiry, isCall: true, units: Number(ev.args.amount) / 1e18, premium: Number(ev.args.paid) / 1e6 };
    applyPurchase(state.positions, bought);
    if (now !== undefined) state.marks.push({ strike: bought.strike, side: "bought", perUnit: bought.premium / bought.units, at: now });
    log.write("bought", { ...bought, seller: ev.args.seller, tx: l.transactionHash, reason: `bid filled: bought ${bought.units} x ${bought.strike} call from ${ev.args.seller} for $${bought.premium.toFixed(2)} (fee-free)` });
    return true;
  }

  /** Book mode: this writer's OptionSold call at our expiry as a fill, or null. */
  function decodeBookFill(l) {
    let ev;
    try { ev = decodeEventLog({ abi: BOOK_ABI, data: l.data, topics: l.topics }); } catch { return null; }
    if (ev.eventName !== "OptionSold" || ev.args.writer.toLowerCase() !== book.writer.toLowerCase() || Number(ev.args.expiry) !== state.expiry || !ev.args.isCall) return null;
    return { strike: Number(ev.args.strike / WAD), expiry: state.expiry, isCall: true, units: Number(ev.args.amount) / 1e18, premium: Number(ev.args.lpPremium) / 1e6, buyer: ev.args.buyer, tx: l.transactionHash };
  }

  /** This range's OptionBought event as a fill, or null for any other log. */
  function decodeOwnFill(l) {
    let ev;
    try { ev = decodeEventLog({ abi: RFQ_ABI, data: l.data, topics: l.topics }); } catch { return null; }
    if (ev.eventName !== "OptionBought" || ev.args.authId !== state.authId) return null;
    return { strike: Number(ev.args.strike / WAD), expiry: state.expiry, isCall: true, units: Number(ev.args.amount) / 1e18, premium: Number(ev.args.premium) / 1e6, buyer: ev.args.buyer, tx: l.transactionHash };
  }

  /** New fills against this LP's range since the last check. */
  async function scanFills(now) {
    const to = await lp.publicClient.getBlockNumber({ cacheTime: 0 });
    if (state.lastBlock !== undefined && to <= state.lastBlock) return [];
    const logs = await lp.publicClient.getLogs({ address: book ? book.address : a.rfq, fromBlock: (state.lastBlock ?? 0n) + 1n, toBlock: to });
    state.lastBlock = to;
    const fills = [];
    if (book) {
      for (const l of logs) {
        const fill = decodeBookFill(l);
        if (!fill) continue;
        applyFill(state.positions, fill);
        fills.push(fill);
        state.marks.push({ strike: fill.strike, side: "sold", perUnit: fill.premium / fill.units, at: now });
        log.write("fill", { ...fill, reason: `book sold ${fill.units} x ${fill.strike} call to ${fill.buyer} for $${fill.premium.toFixed(2)} (LP premium)` });
      }
      return fills;
    }
    const lpPremium = new Map(); // tx -> the LP's premium without the protocol fee (QuoteFilled)
    for (const l of logs) {
      if (await recordBidFill(l, now)) continue; // A6a: a taker sold into our bid
      try {
        const ev = decodeEventLog({ abi: RFQ_ABI, data: l.data, topics: l.topics });
        if (ev.eventName === "QuoteFilled" && ev.args.authId === state.authId) lpPremium.set(l.transactionHash, Number(ev.args.premium) / 1e6);
      } catch { /* not ours */ }
      const fill = decodeOwnFill(l);
      if (!fill) continue;
      applyFill(state.positions, fill);
      fills.push(fill);
      state.marks.push({ strike: fill.strike, side: "sold", perUnit: (lpPremium.get(fill.tx) ?? fill.premium) / fill.units, at: now });
      log.write("fill", { ...fill, reason: `sold ${fill.units} x ${fill.strike} call to ${fill.buyer} for $${fill.premium.toFixed(2)} (incl. fee)` });
    }
    return fills;
  }

  /** Restart on an existing range. The short book is rebuilt from every OptionBought
   * event since cfg.fromBlock (fills during downtime included), and the hedge from the
   * last hedge_state in this agent's log. Purchases the agent made elsewhere are not
   * rebuilt: record them again with recordPurchase. */
  async function recoverState() {
    const to = await lp.publicClient.getBlockNumber({ cacheTime: 0 });
    const logs = await lp.publicClient.getLogs({ address: a.rfq, fromBlock: cfg.fromBlock ?? 0n, toBlock: to });
    let fills = 0;
    for (const l of logs) {
      if (await recordBidFill(l)) continue; // A6a purchases on our own range are rebuilt too
      const fill = decodeOwnFill(l);
      if (!fill) continue;
      applyFill(state.positions, fill);
      fills++;
    }
    const last = readLog(log.path).filter((r) => r.type === "hedge_state").at(-1);
    if (last) state.hedge = { held: Number(last.held), debt: Number(last.debt) };
    state.lastBlock = to;
    const shortUnits = -state.positions.reduce((s, p) => s + p.units, 0);
    log.write("recovered", { fills, shortUnits, hedge: { held: state.hedge.held, debt: state.hedge.debt }, reason: `restart: rebuilt ${fills} fills from the chain and hedge ${state.hedge.held.toFixed(4)} WETH held, ${state.hedge.debt.toFixed(4)} borrowed from the log` });
  }

  /** Every hedge change is written as it happens, so a restart reads the hedge back. */
  const persistHedge = (step) => log.write("hedge_state", { held: state.hedge.held, debt: state.hedge.debt, step, quiet: true });

  async function hedgeIfNeeded(now) {
    const { spot } = await readSpot(lp.publicClient, a.oracle);
    const day = Math.floor(now / 86400);
    if (day !== state.spentDay) { state.spentDay = day; state.spentTodayUsd = 0; }
    const risk = bookRisk({ positions: state.positions, hedgeEth: state.hedge.held - state.hedge.debt, spot, now, sigmaFor: (K, e) => sigmaFor(K, e, spot) });
    // Once expired the options have settled and carry no delta, so the intrinsic step
    // delta is not a hedge target. What is left is the hedge's own ETH: flatten it.
    const expired = now >= state.expiry;
    const decision = expired
      ? decideHedge({ netDelta: risk.hedgeEth, spot, spentTodayUsd: state.spentTodayUsd, limits })
      : decideHedge({ netDelta: risk.delta, spot, spentTodayUsd: state.spentTodayUsd, limits });
    if (expired) decision.reason = `options expired at ${state.expiry}; flattening the hedge's ETH: ${decision.reason}`;
    log.write("risk", { spot, delta: +risk.delta.toFixed(4), optionDelta: +risk.optionDelta.toFixed(4), hedgeEth: +risk.hedgeEth.toFixed(4), gamma: risk.gamma, vega: +risk.vega.toFixed(2), decision: decision.action, reason: decision.reason });
    const txs = [];
    if (decision.action !== "none") {
      for (const leg of planLegs(decision, state.hedge)) txs.push(...(await executeLeg(leg, spot)));
      state.spentTodayUsd += decision.eth * spot * limits.estCostBps / 1e4;
    }
    // The Aave health floor runs on every tick, not only after a trade: a rally can
    // leave the book inside the delta band while the short's health factor falls.
    await checkHealth(spot, txs);
    if (decision.action !== "none") {
      log.write("hedge", { action: decision.action, eth: +decision.eth.toFixed(4), held: +state.hedge.held.toFixed(4), debt: +state.hedge.debt.toFixed(4), txs, reason: decision.reason });
    }
    return { risk, decision, txs };
  }

  async function executeLeg(leg, spot) {
    if (book) return executeBookLeg(leg, spot);
    const me = hedger.account.address;
    const ethWei = BigInt(Math.round(leg.eth * 1e9)) * 10n ** 9n;
    const swap = async (wethToUsdc, amountIn) => {
      const [tin, tout] = wethToUsdc ? [a.weth, a.usdc] : [a.usdc, a.weth];
      const mo = minOut({ amountIn, spot, wethToUsdc, slippageBps: limits.slippageBps });
      if (cfg.saucerswap) {
        // Hedera: try SaucerSwap first; route there only if it quotes at least minOut.
        const ss = cfg.saucerswap;
        const q = await saucerQuote(hedger.publicClient, ss, { tokenIn: tin, tokenOut: tout, amountIn });
        const use = q.ok && q.amountOut >= mo;
        log.write("venue", { venue: "saucerswap", ok: q.ok, used: use, amountIn, amountOut: q.amountOut, minOut: mo, reason: use ? q.reason : `${q.ok ? `quote ${q.amountOut} below minOut ${mo}` : q.reason}; hedging on the fallback router` });
        if (use) {
          await send(hedger, { address: tin, abi: ERC20_ABI, functionName: "approve", args: [ss.router, amountIn] });
          const deadline = (await hedger.publicClient.getBlock()).timestamp + 300n;
          const { hash } = await send(hedger, { address: ss.router, abi: SAUCER_ABI, functionName: "exactInputSingle", args: [{ tokenIn: tin, tokenOut: tout, fee: ss.fee ?? 3000, recipient: me, deadline, amountIn, amountOutMinimum: mo, sqrtPriceLimitX96: 0n }] });
          return hash;
        }
      }
      await send(hedger, { address: tin, abi: ERC20_ABI, functionName: "approve", args: [a.router, amountIn] });
      const { hash } = await send(hedger, { address: a.router, abi: ROUTER_ABI, functionName: "exactInputSingle", args: [{ tokenIn: tin, tokenOut: tout, fee: cfg.poolFee ?? 500, recipient: me, amountIn, amountOutMinimum: mo, sqrtPriceLimitX96: 0n }] });
      return hash;
    };
    if (leg.kind === "buy") {
      // USDC needed for `eth` at spot plus slippage headroom; the router returns at least minOut WETH.
      const usdcIn = BigInt(Math.ceil(leg.eth * spot * (1 + limits.slippageBps / 1e4) * 1e6));
      const before = await bal(a.weth, me);
      const h = await swap(false, usdcIn);
      state.hedge.held += Number((await bal(a.weth, me)) - before) / 1e18;
      persistHedge("bought WETH");
      return [h];
    }
    if (leg.kind === "sell") {
      // `held` is a float; rounding it to wei can ask for dust more than the wallet holds (router STF).
      const w = await bal(a.weth, me);
      const amt = ethWei < w ? ethWei : w;
      const h = await swap(true, amt);
      state.hedge.held -= Number(amt) / 1e18;
      persistHedge("sold WETH");
      return [h];
    }
    if (leg.kind === "borrowAndSell") {
      const coll = collateralForShort({ eth: leg.eth, spot, minHealthFactor: limits.minHealthFactor });
      await send(hedger, { address: a.usdc, abi: ERC20_ABI, functionName: "approve", args: [a.aavePool, coll] });
      const s = await send(hedger, { address: a.aavePool, abi: AAVE_ABI, functionName: "supply", args: [a.usdc, coll, me, 0] });
      const b = await send(hedger, { address: a.aavePool, abi: AAVE_ABI, functionName: "borrow", args: [a.weth, ethWei, 2n, 0, me] });
      // The borrow has happened: the debt is owed and the WETH sits in the wallet, whether or not the sale goes through.
      const eth = Number(ethWei) / 1e18;
      state.hedge.debt += eth;
      state.hedge.held += eth;
      persistHedge("borrowed WETH");
      const h = await swap(true, ethWei);
      state.hedge.held -= eth;
      persistHedge("sold borrowed WETH");
      return [s.hash, b.hash, h];
    }
    if (leg.kind === "buyAndRepay") {
      const usdcIn = BigInt(Math.ceil(leg.eth * spot * (1 + limits.slippageBps / 1e4) * 1e6));
      const before = await bal(a.weth, me);
      const h = await swap(false, usdcIn);
      const got = (await bal(a.weth, me)) - before;
      // The WETH is in the wallet from here on, whether or not the repayment goes through.
      state.hedge.held += Number(got) / 1e18;
      persistHedge("bought WETH to repay");
      const repayWei = got < ethWei ? got : ethWei;
      await send(hedger, { address: a.weth, abi: ERC20_ABI, functionName: "approve", args: [a.aavePool, repayWei] });
      const r = await send(hedger, { address: a.aavePool, abi: AAVE_ABI, functionName: "repay", args: [a.weth, repayWei, 2n, me] });
      state.hedge.debt -= Number(repayWei) / 1e18;
      state.hedge.held -= Number(repayWei) / 1e18;
      persistHedge("repaid");
      return [h, r.hash];
    }
    return [];
  }

  /**
   * Book mode: the hedge trades inside the book (BookVault.swap, the agent's permission),
   * so the WETH counts toward the book's collateral rule. Held WETH is read from the book.
   */
  async function executeBookLeg(leg, spot) {
    const bookWeth = async () => (await lp.publicClient.readContract({ address: book.address, abi: BOOK_ABI, functionName: "bookOf", args: [book.writer, BigInt(state.expiry)] })).weth;
    const swap = async (wethToUsdc, amountIn) => {
      const before = await bookWeth();
      const { hash } = await send(hedger, { address: book.address, abi: BOOK_ABI, functionName: "swap", args: [book.writer, BigInt(state.expiry), wethToUsdc, amountIn, minOut({ amountIn, spot, wethToUsdc, slippageBps: limits.slippageBps })] });
      state.hedge.held += Number((await bookWeth()) - before) / 1e18;
      persistHedge(wethToUsdc ? "sold WETH in the book" : "bought WETH in the book");
      return [hash];
    };
    if (leg.kind === "buy") return swap(false, BigInt(Math.ceil(leg.eth * spot * (1 + limits.slippageBps / 1e4) * 1e6)));
    if (leg.kind === "sell") {
      const want = BigInt(Math.round(leg.eth * 1e9)) * 10n ** 9n;
      const held = BigInt(Math.floor(state.hedge.held * 1e9)) * 10n ** 9n; // only the hedge's own WETH, never the writer's collateral
      return swap(true, want < held ? want : held);
    }
    log.write("skip", { leg: leg.kind, eth: leg.eth, reason: `${leg.kind}: a short-ETH hedge needs an Aave position inside the book, which is not built (Fix 5 gap)` });
    return [];
  }

  /** Deleverage first if the Aave health factor is under the floor: buy back and repay a quarter. */
  async function checkHealth(spot, txs) {
    if (!(state.hedge.debt > 0) || !a.aavePool) return;
    const d = await hedger.publicClient.readContract({ address: a.aavePool, abi: AAVE_ABI, functionName: "getUserAccountData", args: [hedger.account.address] });
    const hf = Number(d[5]) / 1e18;
    if (hf >= limits.minHealthFactor) return;
    const eth = state.hedge.debt / 4;
    txs.push(...(await executeLeg({ kind: "buyAndRepay", eth }, spot)));
    log.write("deleverage", { healthFactor: hf, repaidEth: eth, reason: `Aave health factor ${hf.toFixed(2)} below ${limits.minHealthFactor}: repay ${eth.toFixed(4)} ETH` });
  }

  const bal = (token, who) => hedger.publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: "balanceOf", args: [who] });

  /** One full cycle. Errors are logged and the loop stays alive. */
  async function tick(now = Math.floor(Date.now() / 1000)) {
    try {
      const fills = await scanFills(now);
      const hedge = await hedgeIfNeeded(now);
      if (now >= state.expiry) withdrawQuotes();
      else await requote(now);
      return { fills, hedge, quotes: state.quotes };
    } catch (err) {
      log.write("error", { reason: String(err?.shortMessage ?? err?.message ?? err).slice(0, 300) });
      return { error: err };
    }
  }

  /** After expiry the agent quotes nothing: a fill would revert with Expired anyway. */
  function withdrawQuotes() {
    if (state.quotes.length === 0) return;
    state.quotes = [];
    log.write("stop", { reason: `options expired at ${state.expiry}: quotes withdrawn` });
  }

  async function stop() {
    state.quotes = [];
    if (state.board) await new Promise((r) => state.board.close(r));
    log.write("stop", { reason: "agent stopped" });
  }

  /** Record an option the agent bought as a taker (it is now long). */
  function recordPurchase(fill) {
    applyPurchase(state.positions, fill);
    log.write("bought", { ...fill, reason: `bought ${fill.units} x ${fill.strike} ${fill.isCall ? "call" : "put"} for $${fill.premium.toFixed(2)} (incl. fee)` });
  }

  return { start, tick, stop, state, log, lp, hedger, sigmaFor, recordPurchase, hedgeIfNeeded, model: cfg.model };
}

/**
 * The CLI's config from the environment. Guardrails that were only reachable
 * by code are wired here: the stale-spot stop (MAX_SPOT_AGE_SEC, default one
 * hour, 0 turns it off) and the LP's on-chain floor (FLOOR_BPS, default 90% of
 * formulaQuote, 0 turns it off). AUTH_ID restarts on an existing range; FROM_BLOCK
 * sets where the restart scan starts.
 */
export function configFromEnv(env = process.env) {
  const need = (k) => { if (!env[k]) throw new Error(`missing ${k}`); return env[k]; };
  const name = env.AGENT_NAME ?? "agent-A";
  return {
    name,
    persona: env.PERSONA ?? "A",
    rpcUrl: env.RPC_URL ?? "http://127.0.0.1:8545",
    chainId: Number(env.CHAIN_ID ?? 31337),
    lpKey: need("LP_KEY"),
    hedgeKey: env.HEDGE_KEY,
    addresses: { rfq: need("RFQ_VAULT"), aqua: need("AQUA"), usdc: need("USDC"), weth: need("WETH"), oracle: need("ORACLE"), router: need("SWAP_ROUTER"), aavePool: env.AAVE_POOL },
    authId: env.AUTH_ID,
    fromBlock: BigInt(env.FROM_BLOCK ?? 0),
    expiry: Number(env.EXPIRY ?? Math.floor(Date.now() / 1000) + 30 * 86400),
    range: { strikeMin: 2500, strikeMax: 3500, capacityWeth: Number(env.CAPACITY_WETH ?? 2) },
    strikes: (env.STRIKES ?? "2800,3000,3200").split(",").map(Number),
    halfSpread: Number(env.HALF_SPREAD ?? 0.006),
    markoutSec: Number(env.MARKOUT_SEC ?? 300),
    floorBps: Number(env.FLOOR_BPS ?? 9000) || undefined,
    maxSpotAgeSec: Number(env.MAX_SPOT_AGE_SEC ?? 3600) || undefined,
    boardPort: Number(env.BOARD_PORT ?? 8601),
    fixturePath: new URL("./fixtures/deribit-eth-synthetic.json", import.meta.url).pathname,
    logPath: env.LOG_PATH ?? `logs/${name}.jsonl`,
    openInterest: env.PERSONA === "B" ? openInterestSource({ subgraphUrl: env.SUBGRAPH_URL, publicClient: makeClients(env.RPC_URL ?? "http://127.0.0.1:8545", Number(env.CHAIN_ID ?? 31337)).publicClient, rfq: env.RFQ_VAULT }) : undefined,
    news: (env.AGENT_NEWS ?? "").split("|").map((x) => x.trim()).filter(Boolean),
    model: env.PERSONA === "B" && modelConfigFromEnv(env) ? createModelAdjuster({ ...modelConfigFromEnv(env), news: (env.AGENT_NEWS ?? "").split("|").map((x) => x.trim()).filter(Boolean) }) : undefined,
  };
}

// CLI: node mm.mjs (config from env; see agents/README.md)
if (import.meta.url === `file://${process.argv[1]}`) {
  let cfg;
  try { cfg = configFromEnv(process.env); } catch (err) { console.error(err.message); process.exit(1); }
  const agent = createAgent(cfg);
  await agent.start();
  const every = Number(process.env.TICK_MS ?? 15000);
  for (;;) { await agent.tick(); await new Promise((r) => setTimeout(r, every)); }
}
