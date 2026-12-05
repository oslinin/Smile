// Reference market-maker agent (A1-A3). One loop:
//   data -> surface -> sigma -> fair value -> quote (signed, served on the board)
//   -> fills seen on-chain -> book risk -> delta-band hedge -> decision log.
// The model may only move sigma (persona B, clamped); the Greeks, hedge
// sizing and every limit are deterministic code here and in the contracts.

import { decodeEventLog, maxUint256 } from "viem";

import { bookRisk, applyFill, applyPurchase, shortUnitsAt } from "./lib/risk.mjs";
import { greeks, yearsUntil } from "./lib/pricing.mjs";
import { loadSurface, fitFor, sigmaFromFit } from "./lib/surface.mjs";
import { priceAsk, priceBid, rfqDomain, signBid, signQuote, strikeWad, usdToBidPerUnit, usdToPremiumPerUnit } from "./lib/quotes.mjs";
import { DEFAULT_LIMITS, decideHedge, planLegs, minOut, collateralForShort } from "./lib/hedge.mjs";
import { createLog } from "./lib/log.mjs";
import { createModelAdjuster, modelConfigFromEnv } from "./lib/model.mjs";
import { openInterestSource } from "./lib/oi.mjs";
import { startBoard } from "./lib/board.mjs";
import { AAVE_ABI, AQUA_ABI, ERC20_ABI, RFQ_ABI, ROUTER_ABI, makeClients, readSpot, send } from "./lib/chain.mjs";

const WAD = 10n ** 18n;
const STRIKE_ABI = [{ type: "function", name: "strikePrice", inputs: [], outputs: [{ type: "uint256" }], stateMutability: "view" }];

/** Persona B's model adjustment: a bounded σ shift. Deterministic fallback
 * when no model answers: a fixed view plus +0.5 vol point per option of
 * market-wide open interest at the strike (crowded demand), up to +2 points. */
export function fallbackAdjust({ openInterest = 0, baseShift = 0.04 }) {
  return baseShift + 0.005 * Math.min(Math.max(openInterest, 0), 4);
}
export const clampAdjust = (x, max = 0.05) => (Number.isFinite(x) ? Math.max(-max, Math.min(max, x)) : 0);

export function createAgent(cfg) {
  const name = cfg.name ?? "agent-A";
  const lp = makeClients(cfg.rpcUrl, cfg.chainId, cfg.lpKey);
  const hedger = makeClients(cfg.rpcUrl, cfg.chainId, cfg.hedgeKey ?? cfg.lpKey);
  const log = createLog(cfg.logPath ?? `logs/${name}.jsonl`, { agent: name, echo: cfg.echo ?? true, sink: cfg.logSink });
  const limits = { ...DEFAULT_LIMITS, ...(cfg.limits ?? {}) };
  const a = cfg.addresses;
  const state = {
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
    if (state.authId === undefined) await openAndShip();
    state.lastBlock = await lp.publicClient.getBlockNumber({ cacheTime: 0 });
    if (cfg.boardPort) {
      state.board = await startBoard(cfg.boardPort, () => ({ agent: name, lp: lp.account.address, rfq: a.rfq, chainId: cfg.chainId, quotes: state.quotes, bids: state.bids }));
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
    if (cfg.persona === "B") {
      const m = cfg.model?.get(strike);
      s += clampAdjust(m ? m.shift : cfg.adjust ? cfg.adjust({ strike, expiry, spot }) : fallbackAdjust({ openInterest: oiAt(strike) }));
    }
    if (cfg.sigmaOverride) s = cfg.sigmaOverride; // demo only: the off-market quote
    return s;
  }

  /** Market-wide open interest at `strike` when a source is configured, else this agent's own shorts. */
  const oiAt = (strike) => state.marketOI?.get(strike) ?? shortUnitsAt(state.positions, strike, true);

  /** Persona B: refresh market open interest (subgraph, or RfqVault events); a failure keeps the last view. */
  async function readOpenInterest() {
    try {
      const { source, byStrike } = await cfg.openInterest(state.expiry);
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

  /** Re-price and re-sign every strike's quote. */
  async function requote(now) {
    const { spot, updatedAt } = await readSpot(lp.publicClient, a.oracle);
    if (cfg.maxSpotAgeSec && now - updatedAt > cfg.maxSpotAgeSec) {
      state.quotes = [];
      state.bids = [];
      log.write("stop", { spot, updatedAt, reason: `oracle spot is ${now - updatedAt}s old: stop quoting` });
      return;
    }
    if (cfg.persona === "B" && cfg.openInterest) await readOpenInterest();
    if (cfg.persona === "B" && cfg.model) await askModel(spot, now);
    const domain = rfqDomain(cfg.chainId, a.rfq);
    const quotes = [];
    const bids = [];
    for (const K of cfg.strikes) {
      const sigma = sigmaFor(K, state.expiry, spot);
      const g = greeks(spot, K, yearsUntil(state.expiry, now), sigma, true);
      const inv = -shortUnitsAt(state.positions, K, true);
      const px = priceAsk({ fair: g.price, spot, halfSpread: cfg.halfSpread ?? 0.006, inventoryUnits: inv });
      if (!px.ok) { log.write("skip", { strike: K, sigma, fair: g.price, reason: px.reason }); continue; }
      const quote = {
        authId: state.authId,
        strike: strikeWad(K),
        maxAmount: BigInt(Math.round((cfg.maxUnits ?? 1) * 1e6)) * 10n ** 12n,
        premiumPerUnit: usdToPremiumPerUnit(px.ask),
        ttl: BigInt(now + (cfg.ttlSec ?? 45)),
        nonce: state.nonce++,
      };
      const signature = await signQuote(lp.account, domain, quote);
      quotes.push({ strike: K, isCall: true, expiry: state.expiry, sigma, fair: g.price, mid: px.mid, ask: px.ask, delta: g.delta, quote, signature });
      const bidUsd = cfg.bids ? priceBid({ mid: px.mid, fair: g.price, halfSpread: cfg.halfSpread ?? 0.006 }) : null;
      if (bidUsd) {
        const bid = { authId: state.authId, strike: strikeWad(K), maxAmount: quote.maxAmount, pricePerUnit: usdToBidPerUnit(bidUsd), ttl: quote.ttl, nonce: state.nonce++ };
        bids.push({ strike: K, isCall: true, expiry: state.expiry, sigma, fair: g.price, bidUsd, bid, signature: await signBid(lp.account, domain, bid) });
      }
      log.write("quote", { strike: K, spot, sigma: +sigma.toFixed(4), fair: +g.price.toFixed(2), mid: +px.mid.toFixed(2), ask: +px.ask.toFixed(2), delta: +g.delta.toFixed(4), skew: px.skew, ttl: quote.ttl, nonce: quote.nonce, reason: `K=${K} σ=${(sigma * 100).toFixed(1)}% fair $${g.price.toFixed(2)} ask $${px.ask.toFixed(2)}` });
    }
    state.quotes = quotes;
    state.bids = bids;
  }

  /** New fills against this LP's range since the last check. */
  async function scanFills() {
    const to = await lp.publicClient.getBlockNumber({ cacheTime: 0 });
    if (state.lastBlock !== undefined && to <= state.lastBlock) return [];
    const logs = await lp.publicClient.getLogs({ address: a.rfq, fromBlock: (state.lastBlock ?? 0n) + 1n, toBlock: to });
    state.lastBlock = to;
    const fills = [];
    for (const l of logs) {
      let ev;
      try { ev = decodeEventLog({ abi: RFQ_ABI, data: l.data, topics: l.topics }); } catch { continue; }
      if (ev.args?.authId !== state.authId) continue;
      if (ev.eventName === "BidFilled") {
        // A6a: a taker sold into our bid; we are now long the option.
        const strikeWadV = await lp.publicClient.readContract({ address: ev.args.optionToken, abi: STRIKE_ABI, functionName: "strikePrice" });
        const bought = { strike: Number(strikeWadV / WAD), expiry: state.expiry, isCall: true, units: Number(ev.args.amount) / 1e18, premium: Number(ev.args.paid) / 1e6 };
        applyPurchase(state.positions, bought);
        log.write("bought", { ...bought, seller: ev.args.seller, tx: l.transactionHash, reason: `bid filled: bought ${bought.units} x ${bought.strike} call from ${ev.args.seller} for $${bought.premium.toFixed(2)} (fee-free)` });
        continue;
      }
      if (ev.eventName !== "OptionBought") continue;
      const fill = { strike: Number(ev.args.strike / WAD), expiry: state.expiry, isCall: true, units: Number(ev.args.amount) / 1e18, premium: Number(ev.args.premium) / 1e6, buyer: ev.args.buyer, tx: l.transactionHash };
      applyFill(state.positions, fill);
      fills.push(fill);
      log.write("fill", { ...fill, reason: `sold ${fill.units} x ${fill.strike} call to ${fill.buyer} for $${fill.premium.toFixed(2)} (incl. fee)` });
    }
    return fills;
  }

  async function hedgeIfNeeded(now) {
    const { spot } = await readSpot(lp.publicClient, a.oracle);
    const day = Math.floor(now / 86400);
    if (day !== state.spentDay) { state.spentDay = day; state.spentTodayUsd = 0; }
    const risk = bookRisk({ positions: state.positions, hedgeEth: state.hedge.held - state.hedge.debt, spot, now, sigmaFor: (K, e) => sigmaFor(K, e, spot) });
    const decision = decideHedge({ netDelta: risk.delta, spot, spentTodayUsd: state.spentTodayUsd, limits });
    log.write("risk", { spot, delta: +risk.delta.toFixed(4), optionDelta: +risk.optionDelta.toFixed(4), hedgeEth: +risk.hedgeEth.toFixed(4), gamma: risk.gamma, vega: +risk.vega.toFixed(2), decision: decision.action, reason: decision.reason });
    if (decision.action === "none") return { risk, decision, txs: [] };
    const txs = [];
    for (const leg of planLegs(decision, state.hedge)) txs.push(...(await executeLeg(leg, spot)));
    state.spentTodayUsd += decision.eth * spot * limits.estCostBps / 1e4;
    await checkHealth(spot, txs);
    log.write("hedge", { action: decision.action, eth: +decision.eth.toFixed(4), held: +state.hedge.held.toFixed(4), debt: +state.hedge.debt.toFixed(4), txs, reason: decision.reason });
    return { risk, decision, txs };
  }

  async function executeLeg(leg, spot) {
    const me = hedger.account.address;
    const ethWei = BigInt(Math.round(leg.eth * 1e9)) * 10n ** 9n;
    const swap = async (wethToUsdc, amountIn) => {
      const [tin, tout] = wethToUsdc ? [a.weth, a.usdc] : [a.usdc, a.weth];
      await send(hedger, { address: tin, abi: ERC20_ABI, functionName: "approve", args: [a.router, amountIn] });
      const mo = minOut({ amountIn, spot, wethToUsdc, slippageBps: limits.slippageBps });
      const { hash } = await send(hedger, { address: a.router, abi: ROUTER_ABI, functionName: "exactInputSingle", args: [{ tokenIn: tin, tokenOut: tout, fee: cfg.poolFee ?? 500, recipient: me, amountIn, amountOutMinimum: mo, sqrtPriceLimitX96: 0n }] });
      return hash;
    };
    if (leg.kind === "buy") {
      // USDC needed for `eth` at spot plus slippage headroom; the router returns at least minOut WETH.
      const usdcIn = BigInt(Math.ceil(leg.eth * spot * (1 + limits.slippageBps / 1e4) * 1e6));
      const before = await bal(a.weth, me);
      const h = await swap(false, usdcIn);
      state.hedge.held += Number((await bal(a.weth, me)) - before) / 1e18;
      return [h];
    }
    if (leg.kind === "sell") {
      // `held` is a float; rounding it to wei can ask for dust more than the wallet holds (router STF).
      const w = await bal(a.weth, me);
      const amt = ethWei < w ? ethWei : w;
      const h = await swap(true, amt);
      state.hedge.held -= Number(amt) / 1e18;
      return [h];
    }
    if (leg.kind === "borrowAndSell") {
      const coll = collateralForShort({ eth: leg.eth, spot, minHealthFactor: limits.minHealthFactor });
      await send(hedger, { address: a.usdc, abi: ERC20_ABI, functionName: "approve", args: [a.aavePool, coll] });
      const s = await send(hedger, { address: a.aavePool, abi: AAVE_ABI, functionName: "supply", args: [a.usdc, coll, me, 0] });
      const b = await send(hedger, { address: a.aavePool, abi: AAVE_ABI, functionName: "borrow", args: [a.weth, ethWei, 2n, 0, me] });
      state.hedge.debt += leg.eth;
      const h = await swap(true, ethWei);
      return [s.hash, b.hash, h];
    }
    if (leg.kind === "buyAndRepay") {
      const usdcIn = BigInt(Math.ceil(leg.eth * spot * (1 + limits.slippageBps / 1e4) * 1e6));
      const before = await bal(a.weth, me);
      const h = await swap(false, usdcIn);
      const got = (await bal(a.weth, me)) - before;
      const repayWei = got < ethWei ? got : ethWei;
      await send(hedger, { address: a.weth, abi: ERC20_ABI, functionName: "approve", args: [a.aavePool, repayWei] });
      const r = await send(hedger, { address: a.aavePool, abi: AAVE_ABI, functionName: "repay", args: [a.weth, repayWei, 2n, me] });
      state.hedge.debt -= Number(repayWei) / 1e18;
      state.hedge.held += Number(got - repayWei) / 1e18;
      return [h, r.hash];
    }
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
      const fills = await scanFills();
      const hedge = await hedgeIfNeeded(now);
      await requote(now);
      return { fills, hedge, quotes: state.quotes };
    } catch (err) {
      log.write("error", { reason: String(err?.shortMessage ?? err?.message ?? err).slice(0, 300) });
      return { error: err };
    }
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

// CLI: node mm.mjs (config from env; see agents/README.md)
if (import.meta.url === `file://${process.argv[1]}`) {
  const env = process.env;
  const need = (k) => { if (!env[k]) { console.error(`missing ${k}`); process.exit(1); } return env[k]; };
  const agent = createAgent({
    name: env.AGENT_NAME ?? "agent-A",
    persona: env.PERSONA ?? "A",
    rpcUrl: env.RPC_URL ?? "http://127.0.0.1:8545",
    chainId: Number(env.CHAIN_ID ?? 31337),
    lpKey: need("LP_KEY"),
    hedgeKey: env.HEDGE_KEY,
    addresses: { rfq: need("RFQ_VAULT"), aqua: need("AQUA"), usdc: need("USDC"), weth: need("WETH"), oracle: need("ORACLE"), router: need("SWAP_ROUTER"), aavePool: env.AAVE_POOL },
    authId: env.AUTH_ID,
    expiry: Number(env.EXPIRY ?? Math.floor(Date.now() / 1000) + 30 * 86400),
    range: { strikeMin: 2500, strikeMax: 3500, capacityWeth: Number(env.CAPACITY_WETH ?? 2) },
    strikes: (env.STRIKES ?? "2800,3000,3200").split(",").map(Number),
    halfSpread: Number(env.HALF_SPREAD ?? 0.006),
    floorBps: env.FLOOR_BPS ? Number(env.FLOOR_BPS) : undefined,
    boardPort: Number(env.BOARD_PORT ?? 8601),
    fixturePath: new URL("./fixtures/deribit-eth-synthetic.json", import.meta.url).pathname,
    logPath: env.LOG_PATH ?? `logs/${env.AGENT_NAME ?? "agent-A"}.jsonl`,
    openInterest: env.PERSONA === "B" ? openInterestSource({ subgraphUrl: env.SUBGRAPH_URL, publicClient: makeClients(env.RPC_URL ?? "http://127.0.0.1:8545", Number(env.CHAIN_ID ?? 31337)).publicClient, rfq: env.RFQ_VAULT }) : undefined,
    model: env.PERSONA === "B" && modelConfigFromEnv(env) ? createModelAdjuster({ ...modelConfigFromEnv(env), news: (env.AGENT_NEWS ?? "").split("|").map((s) => s.trim()).filter(Boolean) }) : undefined,
  });
  await agent.start();
  const every = Number(env.TICK_MS ?? 15000);
  for (;;) { await agent.tick(); await new Promise((r) => setTimeout(r, every)); }
}
