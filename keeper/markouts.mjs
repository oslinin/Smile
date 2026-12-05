#!/usr/bin/env node
// F2e fill-markout job (docs/plans/2026-12-04-agentic-markets.md, Fix 2):
// how much each LP made on each fill, judged by the option's fair value
// 1, 5 and 30 minutes later.
//
// For every fill it reads, it prices the option at the oracle spot in effect
// at fill time + 1m / 5m / 30m, with the remaining time to expiry, and
// reports the LP's markout per unit:
//
//   LP sold (a buy):         premium received per unit - fair value later
//   LP bought back (close):  fair value later - payout per unit
//
// Negative markouts on average are the pick-off signal: takers trading
// against a stale price. The fix is a wider spread or a tighter allowed
// price age (F2a-F2c, F2f). Read-only: it sends no transactions.
//
// Each fill also records confBps, the vault's QUOTING oracle's confidence
// band (PythSpotAdapter.confidenceBps(), bps of the price) at the block
// before the fill, or null when that oracle has no such view (Chainlink,
// mocks). summary.byConfidenceBand repeats the summary per band (no band,
// 0-5, 5-20, >20 bps): that is how F2f's k is set (see
// AquaCollateralVault.setOracleSpreadDefaults).
//
// Fills read:
//   VAULT      AquaCollateralVault  OptionBought (taker buys, fee included)
//                                   OptionClosed (taker sells back at the Bid)
//   RFQ_VAULT  RfqVault             OptionBought + QuoteFilled (signed quotes)
//
// Usage:
//   cd keeper && npm install
//   RPC_URL=http://127.0.0.1:8545 VAULT=0x… [RFQ_VAULT=0x…] npm run markouts
//   OUT=markouts.json VAULT=0x… npm run markouts     # report to a file
//   npm test                                          # self-test, no RPC needed
//
// Env:
//   RPC_URL     RPC endpoint                                  (default http://127.0.0.1:8545)
//   VAULT       AquaCollateralVault                           (VAULT and/or RFQ_VAULT)
//   RFQ_VAULT   RfqVault                                      (optional)
//   ORACLE      Chainlink-style feed with getRoundData        (default: the vault's
//               settlement feed, else the vault's quoting oracle)
//   FROM_BLOCK  first block to scan                           (default 0)
//   TO_BLOCK    last block to scan                            (default latest)
//   LOG_CHUNK   blocks per eth_getLogs call, 0 = one call     (default 0)
//   MAX_ROUNDS  oracle rounds to walk back at most, a positive
//               integer (no separators)                       (default 5000)
//   OUT         write the JSON report here                    (default stdout)
//
// Output: the JSON report goes to OUT, or to stdout; the one-line summary
// goes to stdout when OUT is set and to stderr otherwise, so stdout stays
// parseable JSON. The report's `assumptions` lists the pricing conventions.

import { createPublicClient, http, parseAbi, parseAbiItem, parseEventLogs, zeroAddress } from "viem";
import { writeFileSync } from "node:fs";
import {
  ALPHA, DEFAULT_SIGMA, MIN_QUOTE_SIGMA, HORIZONS,
  isPositiveInt, lpNetFromGross, pairRfqLogs, loadRoundHistory, roundAt, markoutsForFill, summarize, summarizeByBand,
  humanSummary,
} from "./markouts-lib.mjs";

const env = (k, d) => process.env[k] ?? d;
const RPC_URL = env("RPC_URL", "http://127.0.0.1:8545");
const VAULT = env("VAULT", "");
const RFQ_VAULT = env("RFQ_VAULT", "");
const ORACLE_ENV = env("ORACLE", "");
const FROM_BLOCK = BigInt(env("FROM_BLOCK", "0"));
const TO_BLOCK = env("TO_BLOCK", "") ? BigInt(env("TO_BLOCK")) : null;
const LOG_CHUNK = BigInt(env("LOG_CHUNK", "0"));
const MAX_ROUNDS = Number(env("MAX_ROUNDS", "5000"));
const OUT = env("OUT", "");
if (!VAULT && !RFQ_VAULT) { console.error("set VAULT (AquaCollateralVault) and/or RFQ_VAULT (RfqVault)"); process.exit(1); }
if (!isPositiveInt(MAX_ROUNDS)) {
  console.error(`MAX_ROUNDS must be a positive integer with no separators, got "${env("MAX_ROUNDS")}"`);
  process.exit(1);
}

const pub = createPublicClient({ transport: http(RPC_URL) });

// Event signatures copied from the contracts: OptionBought and OptionClosed
// in src/vaults/AquaCollateralVault.sol; OptionBought and QuoteFilled in
// src/periphery/RfqVault.sol (OptionBought has the same ABI in both).
const BOUGHT = parseAbiItem("event OptionBought(uint256 indexed authId, address indexed optionToken, address indexed buyer, uint256 strike, uint256 amount, uint256 premium)");
const CLOSED = parseAbiItem("event OptionClosed(address indexed optionToken, address indexed holder, uint256 amount)");
const QUOTE_FILLED = parseAbiItem("event QuoteFilled(bytes32 indexed quoteHash, uint256 indexed authId, address indexed buyer, uint256 amount, uint256 premium, uint256 formulaPremium)");
const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

const VAULT_ABI = parseAbi([
  "function authorizations(uint256) view returns (address lp, uint256 strikeMin, uint256 strikeMax, uint256 expiry, uint256 maxCollateral, uint256 usedCollateral, address collateralToken, bool isCall, bool active, address premiumToken, address sigmaSource, uint8 premiumDecimals, bytes32 strategyHash, int256 beta, uint16 spotStaleness, uint32 feeBps, address feeRecipient)",
  "function pricingOf(uint256) view returns (uint16 baseSpreadBps, uint16 stalenessSpreadBpsPerHour, uint64 impactPerUnit, uint16 sigmaMulBps, uint128 maxBlockNotional, uint128 blockNotional, uint64 lastTradeBlock)",
  "function seriesOf(address) view returns (uint256 authId, uint256 strike)",
  "function settlement() view returns (address)",
  "function oracle() view returns (address)",
]);
const RFQ_ABI = parseAbi([
  "function ranges(uint256) view returns (address lp, uint256 strikeMin, uint256 strikeMax, uint256 expiry, uint256 maxCollateral, address collateralToken, address premiumToken, bool isCall, bool active, bytes32 strategyHash, uint32 feeBps, address feeRecipient)",
  "function pricingOf(uint256) view returns (uint16 baseSpreadBps, uint16 stalenessSpreadBpsPerHour, uint64 impactPerUnit, uint16 spotStaleness, int256 beta)",
  "function hook() view returns (address)",
  "function settlement() view returns (address)",
  "function oracle() view returns (address)",
]);
// Deployments with Fix 1's calibration append α (WAD) to pricingOf: the 10th
// output on the main vault, the 8th on RfqVault. Older ones revert to decode
// with these, and their ranges price with α = 2.
const VAULT_ALPHA_ABI = parseAbi(["function pricingOf(uint256) view returns (uint16, uint16, uint64, uint16, uint128, uint128, uint64, uint16, uint16, uint64 alpha)"]);
const RFQ_ALPHA_ABI = parseAbi(["function pricingOf(uint256) view returns (uint16, uint16, uint64, uint16, int256, uint16, uint16, uint64 alpha)"]);
const SETTLEMENT_ABI = parseAbi(["function feed() view returns (address)"]);
const ORACLE_ABI = parseAbi([
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80 roundId) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);
const HOOK_ABI = parseAbi(["function sigmaFor(uint256 timeToExpiry) view returns (uint256)"]);
const CONF_ABI = parseAbi(["function confidenceBps() view returns (uint256)"]);
const ERC20_ABI = parseAbi(["function decimals() view returns (uint8)"]);

const read = (address, abi, functionName, args = [], blockNumber) =>
  pub.readContract({ address, abi, functionName, args, ...(blockNumber === undefined ? {} : { blockNumber }) });
const memo = (fn) => { const m = new Map(); return (...a) => { const k = a.map(String).join("|"); if (!m.has(k)) m.set(k, fn(...a)); return m.get(k); }; };
const wad = (x) => Number(x) / 1e18;
const alphaOf = memo(async (vault, abi, authId) => {
  try { return wad((await read(vault, abi, "pricingOf", [authId])).at(-1)); } catch { return ALPHA; }
});
const inDecimals = (x, d) => Number(x) / 10 ** Number(d);

async function getLogs(address, event, fromBlock, toBlock) {
  if (LOG_CHUNK <= 0n) return pub.getLogs({ address, event, fromBlock, toBlock });
  const out = [];
  for (let a = fromBlock; a <= toBlock; a += LOG_CHUNK) {
    const b = a + LOG_CHUNK - 1n < toBlock ? a + LOG_CHUNK - 1n : toBlock;
    out.push(...(await pub.getLogs({ address, event, fromBlock: a, toBlock: b })));
  }
  return out;
}

const blockTime = memo(async (blockNumber) => Number((await pub.getBlock({ blockNumber })).timestamp));
const tokenDecimals = memo((token) => read(token, ERC20_ABI, "decimals"));

/// Tenor σ the fill was priced from: sigmaFor(expiry - fill time) at the
/// block before the fill; the latest value when the RPC cannot serve
/// historical calls; DEFAULT_SIGMA without a sigma source. `floor` is
/// SmilePremiumLib's MIN_QUOTE_SIGMA for the sibling vaults.
const sigmaAt = memo(async (source, timeToExpiry, blockNumber, floor) => {
  const f = Number(floor);
  if (!source || source.toLowerCase() === zeroAddress) return { tenor: Math.max(DEFAULT_SIGMA, f), read: "default 0.8 (range has no sigma source)" };
  const args = [BigInt(Math.max(Number(timeToExpiry), 0))];
  const parent = BigInt(blockNumber) - 1n;
  try {
    return { tenor: Math.max(wad(await read(source, HOOK_ABI, "sigmaFor", args, parent)), f), read: `block ${parent} (before the fill)` };
  } catch {
    try {
      return { tenor: Math.max(wad(await read(source, HOOK_ABI, "sigmaFor", args)), f), read: "latest (historical call unavailable)" };
    } catch {
      return { tenor: Math.max(DEFAULT_SIGMA, f), read: "default 0.8 (sigmaFor reverted)" };
    }
  }
});

/// Whether `oracle` has a confidenceBps() view at all (PythSpotAdapter does;
/// Chainlink feeds and mocks revert or return no data). Asked once per oracle.
const hasBand = memo(async (oracle) => {
  if (!oracle || oracle.toLowerCase() === zeroAddress) return false;
  try { await read(oracle, CONF_ABI, "confidenceBps"); return true; } catch { return false; }
});

/// F2f: the quoting oracle's confidence band (bps of the price) at the block
/// before the fill, like sigmaAt; the latest value when the RPC cannot serve
/// historical calls; null when the oracle has no confidenceBps() view. With a
/// Pyth adapter the parent block holds the last update posted before the
/// fill's block: a taker who posts an update in the fill's own transaction
/// trades at that newer price, whose band is not visible there.
const confAt = memo(async (oracle, blockNumber) => {
  if (!(await hasBand(oracle))) return { bps: null, read: "no band (the quoting oracle has no confidenceBps view)" };
  const parent = BigInt(blockNumber) - 1n;
  try {
    return { bps: Number(await read(oracle, CONF_ABI, "confidenceBps", [], parent)), read: `block ${parent} (before the fill)` };
  } catch {
    try {
      return { bps: Number(await read(oracle, CONF_ABI, "confidenceBps")), read: "latest (historical call unavailable)" };
    } catch {
      return { bps: null, read: "confidenceBps reverted" };
    }
  }
});

/// The vault's quoting oracle (its immutable `oracle()`), read once per vault.
const quoteOracleOf = memo(async (vault, abi) => {
  try { return await read(vault, abi, "oracle"); } catch { return null; }
});

async function mainVaultFills(vault, fromBlock, toBlock) {
  const auth = memo((authId) => read(vault, VAULT_ABI, "authorizations", [authId]));
  const pricing = memo((authId) => read(vault, VAULT_ABI, "pricingOf", [authId]));
  const series = memo((token) => read(vault, VAULT_ABI, "seriesOf", [token]));
  const [bought, closed, quoteOracle] = await Promise.all([
    getLogs(vault, BOUGHT, fromBlock, toBlock),
    getLogs(vault, CLOSED, fromBlock, toBlock),
    quoteOracleOf(vault, VAULT_ABI),
  ]);

  const base = async (log, authId, strike, amount) => {
    const [lp, , , expiry, , , , isCall, , premiumToken, sigmaSource, premiumDecimals, , beta, , feeBps] = await auth(authId);
    const [, , , sigmaMulBps] = await pricing(authId);
    const timestamp = await blockTime(log.blockNumber);
    const sigma = await sigmaAt(sigmaSource, Number(expiry) - timestamp, log.blockNumber, 0);
    const conf = await confAt(quoteOracle, log.blockNumber);
    return {
      raw: { premiumToken, premiumDecimals, feeBps },
      row: {
        vault: "main", txHash: log.transactionHash, logIndex: Number(log.logIndex),
        blockNumber: Number(log.blockNumber), timestamp, authId: authId.toString(), lp,
        isCall, strike: wad(strike), expiry: Number(expiry), units: wad(amount),
        feeBps: Number(feeBps), sigmaMulBps: Number(sigmaMulBps),
        sigmaTenor: sigma.tenor, sigmaRead: sigma.read, beta: wad(beta), alpha: await alphaOf(vault, VAULT_ALPHA_ABI, authId),
        quoteOracle, confBps: conf.bps, confRead: conf.read,
      },
    };
  };

  const receipt = memo((hash) => pub.getTransactionReceipt({ hash }));
  const fills = [];
  for (const l of bought) {
    const { authId, optionToken, buyer, strike, amount, premium } = l.args;
    const { raw, row } = await base(l, authId, strike, amount);
    fills.push({
      ...row, kind: "buy", optionToken, taker: buyer,
      premiumPaid: inDecimals(premium, raw.premiumDecimals),
      lpPremium: inDecimals(lpNetFromGross(premium, raw.feeBps), raw.premiumDecimals),
      lpPremiumSource: "OptionBought.premium net of the protocol fee",
    });
  }
  for (const l of closed) {
    const { optionToken, holder, amount } = l.args;
    const [authId, strike] = await series(optionToken);
    const { raw, row } = await base(l, authId, strike, amount);
    // OptionClosed carries no payout: the Bid goes from the LP straight to
    // the holder in premium token before the event, so sum those transfers
    // since the previous close in the same tx (if a batch closed several).
    const prevClose = Math.max(-1, ...closed
      .filter((c) => c.transactionHash === l.transactionHash && Number(c.logIndex) < Number(l.logIndex))
      .map((c) => Number(c.logIndex)));
    const transfers = parseEventLogs({ abi: [TRANSFER], logs: (await receipt(l.transactionHash)).logs, strict: false })
      .filter((t) => t.address.toLowerCase() === raw.premiumToken.toLowerCase()
        && t.args.to?.toLowerCase() === holder.toLowerCase()
        && Number(t.logIndex) > prevClose && Number(t.logIndex) < Number(l.logIndex));
    const payout = transfers.reduce((a, t) => a + t.args.value, 0n);
    fills.push({
      ...row, kind: "close", optionToken, taker: holder,
      premiumPaid: inDecimals(payout, raw.premiumDecimals),
      lpPremium: inDecimals(payout, raw.premiumDecimals),
      lpPremiumSource: transfers.length
        ? "premium-token transfers to the holder in the close tx (the Bid the LP paid)"
        : "no premium-token transfer to the holder found; Bid taken as 0",
    });
  }
  return fills;
}

async function rfqVaultFills(vault, fromBlock, toBlock) {
  const range = memo((authId) => read(vault, RFQ_ABI, "ranges", [authId]));
  const pricing = memo((authId) => read(vault, RFQ_ABI, "pricingOf", [authId]));
  const [bought, quotes, hook, quoteOracle] = await Promise.all([
    getLogs(vault, BOUGHT, fromBlock, toBlock),
    getLogs(vault, QUOTE_FILLED, fromBlock, toBlock),
    read(vault, RFQ_ABI, "hook"),
    quoteOracleOf(vault, RFQ_ABI),
  ]);
  const pairs = pairRfqLogs(bought, quotes);
  const fills = [];
  for (const l of bought) {
    const { authId, optionToken, buyer, strike, amount, premium } = l.args;
    const [lp, , , expiry, , , premiumToken, isCall, , , feeBps] = await range(authId);
    const [, , , , beta] = await pricing(authId);
    const dec = await tokenDecimals(premiumToken);
    const timestamp = await blockTime(l.blockNumber);
    const sigma = await sigmaAt(hook, Number(expiry) - timestamp, l.blockNumber, MIN_QUOTE_SIGMA);
    const conf = await confAt(quoteOracle, l.blockNumber);
    const q = pairs.get(`${l.transactionHash}:${l.logIndex}`);
    fills.push({
      vault: "rfq", kind: "buy", txHash: l.transactionHash, logIndex: Number(l.logIndex),
      blockNumber: Number(l.blockNumber), timestamp, authId: authId.toString(), lp, optionToken, taker: buyer,
      isCall, strike: wad(strike), expiry: Number(expiry), units: wad(amount),
      feeBps: Number(feeBps), sigmaMulBps: 0, sigmaTenor: sigma.tenor, sigmaRead: sigma.read, beta: wad(beta), alpha: await alphaOf(vault, RFQ_ALPHA_ABI, authId),
      quoteOracle, confBps: conf.bps, confRead: conf.read,
      premiumPaid: inDecimals(premium, dec),
      lpPremium: inDecimals(q ? q.args.premium : lpNetFromGross(premium, feeBps), dec),
      lpPremiumSource: q ? "QuoteFilled.premium (signed quote, fee excluded)" : "OptionBought.premium net of the protocol fee (no QuoteFilled found)",
      // 0 when the formula could not quote at fill time (RfqVault.fill
      // reads it non-blocking, e.g. behind a Pyth price past its age bound).
      formulaPremium: q ? (q.args.formulaPremium === 0n ? null : inDecimals(q.args.formulaPremium, dec)) : null,
      formulaPremiumSource: !q ? "no QuoteFilled found"
        : q.args.formulaPremium === 0n ? "QuoteFilled.formulaPremium = 0: the formula could not quote at fill time"
          : "QuoteFilled.formulaPremium",
    });
  }
  return fills;
}

/// The feed to walk: ORACLE, else a vault's settlement feed (Chainlink, with
/// round history even when quoting runs through the Pyth adapter), else the
/// vault's quoting oracle.
async function pickOracle() {
  if (ORACLE_ENV) return { address: ORACLE_ENV, source: "ORACLE env" };
  const vaults = [[VAULT, VAULT_ABI, "VAULT"], [RFQ_VAULT, RFQ_ABI, "RFQ_VAULT"]].filter(([v]) => v);
  for (const [v, abi, name] of vaults) {
    try {
      const s = await read(v, abi, "settlement");
      if (s.toLowerCase() !== zeroAddress) {
        const f = await read(s, SETTLEMENT_ABI, "feed");
        if (f.toLowerCase() !== zeroAddress) return { address: f, source: `${name}.settlement().feed()` };
      }
    } catch { /* no settlement wired: fall through */ }
  }
  for (const [v, abi, name] of vaults) {
    try { return { address: await read(v, abi, "oracle"), source: `${name}.oracle()` }; } catch { /* next */ }
  }
  return null;
}

async function main() {
  const [chainId, head] = await Promise.all([pub.getChainId(), pub.getBlock()]);
  const now = Number(head.timestamp);
  const toBlock = TO_BLOCK ?? head.number;

  const fills = [
    ...(VAULT ? await mainVaultFills(VAULT, FROM_BLOCK, toBlock) : []),
    ...(RFQ_VAULT ? await rfqVaultFills(RFQ_VAULT, FROM_BLOCK, toBlock) : []),
  ].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);

  const oracle = await pickOracle();
  let history = { rounds: [], complete: false, stopReason: "no oracle found" };
  let decimals = null;
  if (oracle) {
    try {
      decimals = await read(oracle.address, ORACLE_ABI, "decimals");
      // One second before the first fill: atFill may need the round in
      // effect just before a fill's block (roundBeforeFill).
      const notBefore = (fills.length ? Math.min(...fills.map((f) => f.timestamp)) : now) - 1;
      history = await loadRoundHistory({
        decimals,
        notBefore,
        maxRounds: MAX_ROUNDS,
        readLatest: async () => {
          const [roundId, answer, , updatedAt] = await read(oracle.address, ORACLE_ABI, "latestRoundData");
          return { roundId, answer, updatedAt };
        },
        readRound: async (id) => {
          const [roundId, answer, , updatedAt] = await read(oracle.address, ORACLE_ABI, "getRoundData", [id]);
          return { roundId, answer, updatedAt };
        },
      });
    } catch (e) {
      history = { rounds: [], complete: false, stopReason: `oracle read failed: ${String(e.shortMessage ?? e.message).split("\n")[0]}` };
    }
  }
  const spotAt = (t) => roundAt(history.rounds, t);
  const rows = fills.map((f) => ({ ...f, ...markoutsForFill(f, spotAt, now) }));
  const summary = { ...summarize(rows), byConfidenceBand: summarizeByBand(rows) };

  const report = {
    generatedAt: new Date().toISOString(),
    chainId,
    blocks: { from: Number(FROM_BLOCK), to: Number(toBlock), headTime: now },
    vaults: { main: VAULT || null, rfq: RFQ_VAULT || null },
    oracle: {
      address: oracle?.address ?? null,
      source: oracle?.source ?? null,
      decimals: decimals === null ? null : Number(decimals),
      roundsLoaded: history.rounds.length,
      oldestRoundAt: history.rounds[0]?.updatedAt ?? null,
      latestRoundAt: history.rounds.at(-1)?.updatedAt ?? null,
      historyComplete: history.complete,
      stopReason: history.stopReason,
    },
    horizons: Object.fromEntries(HORIZONS.map(({ key, sec }) => [key, sec])),
    assumptions: [
      "Fair value: Black-Scholes, r = 0, T = seconds to expiry / 365 days, at the smile sigma for the strike, sigma_tenor * max(0.1, 1 + alpha ln(K/S)^2 + beta ln(K/S)) with the range's alpha snapshot (2 before calibration), the convention of frontend/lib/options.ts and SmileMath. The LP's own vol multiplier (sigmaMulBps), size impact, spreads and fee are left out, so the atFill markout is the LP's edge over the surface mid.",
      "sigma_tenor: the range's sigma source sigmaFor(expiry - fill time) read at the block before the fill (the state the quote was priced from), or the latest value when the RPC cannot serve historical calls (each fill's sigmaRead says which); 0.8 when the range has no sigma source. RFQ fills floor it at 0.2 (SmilePremiumLib.MIN_QUOTE_SIGMA). It is held fixed at every horizon, so markouts move with spot and time only.",
      "Spot: the oracle round in effect at each time (the latest round with updatedAt <= t), found by walking getRoundData back from latestRoundData. Markouts are only as fresh as that feed: a move inside its deviation threshold does not show. Fills older than the walked history are reported as missing. The walk ends only at a getRoundData revert, round 0, an empty round or MAX_ROUNDS; an RPC error that persists after retries stops it with stopReason 'RPC error at round N', which is not the end of the feed's history.",
      "atFill: a round whose updatedAt equals the fill's block time landed in the fill's own block, before or after the fill; it is taken to have landed after, so atFill (and spotAtFill) use the round in effect just before (t - 1). The later horizons use the round in effect at t + h.",
      "confBps: the vault's quoting oracle's confidenceBps() (Pyth conf / price, bps) at the block before the fill, or the latest value when the RPC cannot serve historical calls (confRead says which); null when that oracle has no such view (Chainlink, mocks). With Pyth, a taker who posts an update in the fill's own transaction trades at a newer price than the parent block shows. summary.byConfidenceBand repeats the summary for no band, 0-5, 5-20 and >20 bps (5-20 means 5 < confBps <= 20).",
      "LP premium: main-vault buys emit the fee-inclusive premium; the LP's share is premium * (1e9 - feeBps) / 1e9 (within 1 wei). RFQ fills use QuoteFilled.premium. Main-vault closes use the premium-token transfers to the holder in the close transaction (the Bid the LP paid).",
      "Horizons past expiry stop at expiry (the option is worth its payoff there); horizons after the latest block are pending.",
    ],
    summary,
    fills: rows,
  };

  const json = JSON.stringify(report, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2);
  const line = humanSummary(summary);
  if (OUT) {
    writeFileSync(OUT, json + "\n");
    console.log(`${line} Report: ${OUT}`);
  } else {
    process.stdout.write(json + "\n");
    console.error(line);
  }
}

main().catch((e) => { console.error("markouts failed:", e.shortMessage ?? e.message); process.exit(1); });
