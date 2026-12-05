// Market-wide open interest by strike for one expiry: every LP's outstanding
// calls, not just this agent's. Two sources, one answer shape (Map strike USD
// -> option units):
//   - the Smile subgraph (`SUBGRAPH_URL`): Instrument.openInterest, which the
//     mapping keeps as bought - redeemed - covered (closed, on the main vault);
//   - RfqVault's own events, replayed the same way, where no subgraph is
//     indexing (Anvil): OptionBought adds, Redeemed and ShortCovered subtract.

import { decodeEventLog, parseAbi } from "viem";

import { RFQ_ABI } from "./chain.mjs";

const WAD = 10n ** 18n;
const EXTRA_ABI = parseAbi([
  "event Redeemed(address indexed optionToken, address indexed holder, uint256 amount, uint256 payout)",
  "event ShortCovered(address indexed optionToken, address indexed lp, uint256 amount, uint256 released)",
  "function ranges(uint256) view returns (address lp, uint256 strikeMin, uint256 strikeMax, uint256 expiry, uint256 maxCollateral, address collateralToken, address premiumToken, bool isCall, bool active, bytes32 strategyHash, uint32 feeBps, address feeRecipient)",
]);

const add = (m, strike, units) => m.set(strike, Math.max(0, (m.get(strike) ?? 0) + units));

/** Call open interest for `expiry` from the subgraph; instruments of the same strike (several ranges) are summed. */
export async function subgraphOpenInterest(url, expiry, fetchFn = fetch) {
  const query = `{ instruments(first: 1000, where: { expiry: "${BigInt(expiry)}", isCall: true, openInterest_gt: "0" }) { strike openInterest } }`;
  const r = await fetchFn(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`subgraph HTTP ${r.status}`);
  const j = await r.json();
  if (j.errors?.length) throw new Error(`subgraph: ${j.errors[0].message}`);
  const m = new Map();
  for (const i of j.data?.instruments ?? []) add(m, Number(BigInt(i.strike) / WAD), Number(BigInt(i.openInterest)) / 1e18);
  return m;
}

/** The same numbers from RfqVault's events (no indexer needed). */
export async function chainOpenInterest(publicClient, rfq, expiry, fromBlock = 0n) {
  // ponytail: rescans from fromBlock on every call; fine on a demo chain, use the subgraph on a real one.
  const logs = await publicClient.getLogs({ address: rfq, fromBlock, toBlock: "latest" });
  const abi = [...RFQ_ABI, ...EXTRA_ABI];
  const rangeExpiry = new Map(); // authId -> expiry, isCall
  const tokenStrike = new Map(); // option token -> strike, for our expiry's calls only
  const m = new Map();
  for (const l of logs) {
    let ev;
    try { ev = decodeEventLog({ abi, data: l.data, topics: l.topics }); } catch { continue; }
    if (ev.eventName === "OptionBought") {
      const id = ev.args.authId;
      if (!rangeExpiry.has(id)) {
        const r = await publicClient.readContract({ address: rfq, abi, functionName: "ranges", args: [id] });
        rangeExpiry.set(id, { expiry: Number(r[3]), isCall: r[7] });
      }
      const rg = rangeExpiry.get(id);
      if (rg.expiry !== Number(expiry) || !rg.isCall) continue;
      const strike = Number(ev.args.strike / WAD);
      tokenStrike.set(ev.args.optionToken.toLowerCase(), strike);
      add(m, strike, Number(ev.args.amount) / 1e18);
    } else if (ev.eventName === "Redeemed" || ev.eventName === "ShortCovered") {
      const strike = tokenStrike.get(ev.args.optionToken.toLowerCase());
      if (strike !== undefined) add(m, strike, -Number(ev.args.amount) / 1e18);
    }
  }
  return m;
}

/** `read(expiry)` -> { source, byStrike }: the subgraph when configured and reachable, else RfqVault's events. */
export function openInterestSource({ subgraphUrl, publicClient, rfq, fromBlock = 0n, fetchFn = fetch }) {
  return async (expiry) => {
    if (subgraphUrl) {
      try { return { source: "subgraph", byStrike: await subgraphOpenInterest(subgraphUrl, expiry, fetchFn) }; }
      catch (e) { if (!publicClient) throw e; /* fall through to the chain */ }
    }
    return { source: "rfq-events", byStrike: await chainOpenInterest(publicClient, rfq, expiry, fromBlock) };
  };
}
