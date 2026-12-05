// Demo taker: read one or more quote boards, pick the best Ask for a strike,
// show it against RfqVault.formulaQuote, and fill it on-chain.

import { ERC20_ABI, RFQ_ABI, makeClients, send } from "./lib/chain.mjs";
import { bidFromJson, quoteFromJson } from "./lib/quotes.mjs";

export async function fetchBoard(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`board ${url}: HTTP ${res.status}`);
  return res.json();
}

/**
 * Best (lowest) live Ask for `strike` across boards, or null. With `rfq`, only
 * boards quoting for that RfqVault count: a board's own `rfq` field is data
 * from the board, and the taker must not approve or fill against an address it
 * did not configure.
 */
export function bestAsk(boards, strike, units, { rfq } = {}) {
  let best = null;
  for (const b of boards) {
    if (rfq !== undefined && String(b.rfq).toLowerCase() !== String(rfq).toLowerCase()) continue;
    for (const q of b.quotes ?? []) {
      if (q.strike !== strike || Number(q.quote.maxAmount) / 1e18 < units) continue;
      if (!best || q.ask < best.ask) best = { ...q, agent: b.agent, lp: b.lp, rfq: b.rfq };
    }
  }
  return best;
}

/** A6a: best (highest) live Bid for `strike` across boards, or null; `rfq` filters boards as in {@link bestAsk}. */
export function bestBid(boards, strike, units, { rfq } = {}) {
  let best = null;
  for (const b of boards) {
    if (rfq !== undefined && String(b.rfq).toLowerCase() !== String(rfq).toLowerCase()) continue;
    for (const q of b.bids ?? []) {
      if (q.strike !== strike || Number(q.bid.maxAmount) / 1e18 < units) continue;
      if (!best || q.bidUsd > best.bidUsd) best = { ...q, agent: b.agent, lp: b.lp, rfq: b.rfq };
    }
  }
  return best;
}

/** A6a: sell `units` of the series into a signed bid (fee-free); the option token is resolved by terms. */
export async function sellIntoBid({ clients, rfq, bid, signature, units, expiry, isCall = true, slippage = 0.02 }) {
  const b = bidFromJson(bid);
  const amount = BigInt(Math.round(units * 1e6)) * 10n ** 12n;
  const sid = await clients.publicClient.readContract({ address: rfq, abi: RFQ_ABI, functionName: "termsSeriesId", args: [BigInt(expiry), b.strike, isCall] });
  const token = await clients.publicClient.readContract({ address: rfq, abi: RFQ_ABI, functionName: "tokenOfSeries", args: [sid] });
  const proceeds = (b.pricePerUnit * amount) / 10n ** 18n;
  const minProceeds = proceeds - (proceeds * BigInt(Math.round(slippage * 1e4))) / 10_000n;
  await send(clients, { address: token, abi: ERC20_ABI, functionName: "approve", args: [rfq, amount] }); // exactly what is sold, never unlimited
  const { hash } = await send(clients, { address: rfq, abi: RFQ_ABI, functionName: "fillBid", args: [b, signature, amount, minProceeds] });
  return { hash, token, proceeds: Number(proceeds) / 1e6 };
}

/** Fill a signed quote. Approves USDC to `rfq` for exactly the most the taker will pay, never unlimited. */
export async function fillQuote({ clients, rfq, usdc, quote, signature, units, slippage = 0.02 }) {
  const q = quoteFromJson(quote);
  const amount = BigInt(Math.round(units * 1e6)) * 10n ** 12n;
  const [lpPremium, fee] = await clients.publicClient.readContract({ address: rfq, abi: RFQ_ABI, functionName: "fillCost", args: [q, amount] });
  let formula = null;
  try {
    const [f] = await clients.publicClient.readContract({ address: rfq, abi: RFQ_ABI, functionName: "formulaQuote", args: [q.authId, q.strike, amount] });
    formula = Number(f) / 1e6;
  } catch { /* formula unavailable (stale price): the signed fill does not need it */ }
  const total = lpPremium + fee;
  const maxPremium = total + (total * BigInt(Math.round(slippage * 1e4))) / 10_000n;
  await send(clients, { address: usdc, abi: ERC20_ABI, functionName: "approve", args: [rfq, maxPremium] });
  const { hash } = await send(clients, { address: rfq, abi: RFQ_ABI, functionName: "fill", args: [q, signature, amount, maxPremium] });
  return { hash, lpPremium: Number(lpPremium) / 1e6, fee: Number(fee) / 1e6, total: Number(total) / 1e6, formula };
}

// CLI: node taker.mjs --strike 3000 --units 1 --board http://127.0.0.1:8601/quotes [--board ...]
if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  const boards = argv.flatMap((v, i) => (argv[i - 1] === "--board" ? [v] : []));
  const strike = Number(opt("strike", 3000));
  const units = Number(opt("units", 1));
  const env = process.env;
  const clients = makeClients(env.RPC_URL ?? "http://127.0.0.1:8545", Number(env.CHAIN_ID ?? 31337), env.TAKER_KEY);
  const rfq = env.RFQ_VAULT;
  if (!rfq) { console.error("missing RFQ_VAULT (the RfqVault the taker fills against; boards for other vaults are ignored)"); process.exit(1); }
  const fetched = await Promise.all((boards.length ? boards : ["http://127.0.0.1:8601/quotes"]).map(fetchBoard));
  const best = bestAsk(fetched, strike, units, { rfq });
  if (!best) { console.error(`no live quote for ${units} x ${strike} on ${rfq}`); process.exit(1); }
  console.log(`best Ask: ${best.agent} $${best.ask.toFixed(2)} (σ ${(best.sigma * 100).toFixed(1)}%)`);
  const r = await fillQuote({ clients, rfq, usdc: env.USDC, quote: best.quote, signature: best.signature, units });
  console.log(`filled: $${r.lpPremium.toFixed(2)} + fee $${r.fee.toFixed(2)} = $${r.total.toFixed(2)}${r.formula ? ` (formula Ask $${r.formula.toFixed(2)})` : ""}  tx ${r.hash}`);
}
