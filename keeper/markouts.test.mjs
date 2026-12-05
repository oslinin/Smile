// Self-test for the markout job's math: `node --test markouts.test.mjs`
// (or `npm test`) in keeper/. No RPC and no npm install needed.
//
// Reference values come from python3 with an exact normal CDF (math.erf):
//
//   N  = lambda x: 0.5 * (1 + math.erf(x / math.sqrt(2)))
//   smile(S, K, s, b) = s * max(0.1, 1 + 2 ln(K/S)^2 + b ln(K/S))
//   bs(S, K, T_sec, s, call): v = s * sqrt(T_sec / (365 * 86400)),
//       d1 = (ln(S/K) + v^2/2) / v, call = S N(d1) - K N(d1 - v), put = call - S + K
//
// The port uses the on-chain Abramowitz-Stegun CDF (abs error <= 7.5e-8), so
// it may differ from the exact value by at most (S + K) * 7.5e-8.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  YEAR_SECONDS, FEE_DENOM, bsPrice, smileSigma, fairValue, normCdf, lpNetFromGross, pairRfqLogs,
  loadRoundHistory, roundAt, roundBeforeFill, markoutsForFill, summarize, summarizeByBand, humanSummary, median,
  isRevertError, isPositiveInt, confBand, CONF_BANDS,
} from "./markouts-lib.mjs";

const DAY = 86400;
const close = (actual, expected, tol, msg) =>
  assert.ok(Math.abs(actual - expected) <= tol, `${msg}: got ${actual}, expected ${expected} (tol ${tol})`);
const cdfTol = (S, K) => (S + K) * 7.5e-8 + 1e-9;

// ── Black-Scholes port vs python3 ────────────────────────────────────────────

const PY_CASES = [
  // [name, S, K, T seconds, sigma tenor, beta, isCall, python sigmaStrike, python price]
  ["30-day ATM call, sigma 0.80", 3000, 3000, 30 * DAY, 0.8, 0, true, 0.8, 273.89522345538853],
  ["7-day 3,600 call, sigma 0.80 smiled", 3000, 3600, 7 * DAY, 0.8, 0, true, 0.853185840114834, 10.294335767297298],
  ["14-day 2,700 put, sigma 0.65, beta -0.3", 3000, 2700, 14 * DAY, 0.65, -0.3, false, 0.6849763902908642, 47.026722784607955],
];

for (const [name, S, K, T, sig, beta, isCall, pySigma, pyPrice] of PY_CASES) {
  test(`Black-Scholes port matches python3: ${name}`, () => {
    const s = smileSigma(S, K, sig, beta);
    close(s, pySigma, 1e-12, "smile sigma");
    close(bsPrice(S, K, T / YEAR_SECONDS, s, isCall), pyPrice, cdfTol(S, K), "bsPrice");
    // fairValue wires the same smile and T = (expiry - at) / 365 days.
    close(fairValue({ spot: S, strike: K, expiry: 1_000_000 + T, at: 1_000_000, sigmaTenor: sig, beta, isCall }), pyPrice, cdfTol(S, K), "fairValue");
  });
}

test("Black-Scholes edges: parity, intrinsic at expiry, CDF symmetry", () => {
  const S = 3000, K = 3200, t = 20 / 365, s = 0.9;
  close(bsPrice(S, K, t, s, true) - bsPrice(S, K, t, s, false), S - K, 1e-9, "put-call parity");
  assert.equal(bsPrice(3060, 3000, 0, 0.8, true), 60);
  assert.equal(bsPrice(3060, 3100, 0, 0.8, false), 40);
  assert.equal(bsPrice(3060, 3100, 0, 0.8, true), 0);
  assert.equal(normCdf(0), 0.5);
  close(normCdf(1.3) + normCdf(-1.3), 1, 1e-15, "N(x) + N(-x)");
  // Past expiry, fairValue is the payoff (T clamps at 0).
  assert.equal(fairValue({ spot: 2950, strike: 3100, expiry: 100, at: 500, sigmaTenor: 0.8, isCall: false }), 150);
});

// ── Fee netting and RFQ pairing ──────────────────────────────────────────────

test("lpNetFromGross inverts the vaults' fee gross-up to within 1 wei", () => {
  for (const feeBps of [0n, 1_000_000n, 5_000_000n, 50_000_000n]) {
    for (const lp of [1n, 999_999n, 274_123_456n, 10n ** 12n + 7n]) {
      const fee = feeBps > 0n ? (lp * feeBps + (FEE_DENOM - feeBps) - 1n) / (FEE_DENOM - feeBps) : 0n; // ceilDiv
      const net = lpNetFromGross(lp + fee, feeBps);
      assert.ok(net === lp || net === lp - 1n || net === lp + 1n, `fee ${feeBps} lp ${lp}: net ${net}`);
    }
  }
});

test("pairRfqLogs pairs OptionBought with the QuoteFilled just before it", () => {
  const b = (tx, i, authId, amount, buyer = "0xAa") => ({ transactionHash: tx, logIndex: i, args: { authId, amount, buyer } });
  const q = (tx, i, authId, amount, premium, buyer = "0xaa") => ({ transactionHash: tx, logIndex: i, args: { authId, amount, buyer, premium } });
  const bought = [b("0x1", 5, 1n, 10n), b("0x1", 9, 2n, 20n), b("0x2", 3, 1n, 10n)];
  const quotes = [q("0x1", 4, 1n, 10n, 111n), q("0x1", 8, 2n, 20n, 222n)];
  const pairs = pairRfqLogs(bought, quotes);
  assert.equal(pairs.get("0x1:5").args.premium, 111n);
  assert.equal(pairs.get("0x1:9").args.premium, 222n);
  assert.equal(pairs.has("0x2:3"), false);
});

// ── Oracle history walk ──────────────────────────────────────────────────────

// The errors viem throws: a contract revert is a ContractFunctionExecutionError
// whose cause is a ContractFunctionRevertedError; an RPC failure is an
// HttpRequestError (status 429 here) or a TimeoutError.
const revertError = (reason) => Object.assign(new Error(`The contract function "getRoundData" reverted with the following reason:\n${reason}`), {
  name: "ContractFunctionExecutionError",
  shortMessage: `The contract function "getRoundData" reverted with the following reason:\n${reason}`,
  cause: Object.assign(new Error(reason), { name: "ContractFunctionRevertedError", reason }),
});
const http429 = () => Object.assign(new Error("HTTP request failed.\n\nStatus: 429\nURL: https://rpc.example\nDetails: Too Many Requests"), {
  name: "HttpRequestError", shortMessage: "HTTP request failed.", status: 429, details: "Too Many Requests",
});
const timeoutError = () => Object.assign(new Error("The request took too long to respond."), {
  name: "TimeoutError", shortMessage: "The request took too long to respond.",
});

function fakeFeed(rounds, { revertBelow = 0, failing = new Map() } = {}) {
  // rounds: [[id, answer, updatedAt]] with 8 decimals answers.
  // failing: Map(round id → number of RPC errors (HTTP 429) to throw first;
  // Infinity = always).
  const byId = new Map(rounds.map(([id, answer, updatedAt]) => [BigInt(id), { roundId: BigInt(id), answer: BigInt(answer), updatedAt: BigInt(updatedAt) }]));
  const last = rounds[rounds.length - 1][0];
  const left = new Map([...failing].map(([id, n]) => [BigInt(id), n]));
  let calls = 0;
  return {
    calls: () => calls,
    readLatest: async () => byId.get(BigInt(last)),
    readRound: async (id) => {
      calls++;
      if ((left.get(id) ?? 0) > 0) { left.set(id, left.get(id) - 1); throw http429(); }
      if (id < BigInt(revertBelow) || !byId.has(id)) throw revertError("No data present");
      return byId.get(id);
    },
  };
}

test("loadRoundHistory walks back to the round in effect at notBefore", async () => {
  const feed = fakeFeed(Array.from({ length: 10 }, (_, i) => [i + 1, (3000 + i) * 1e8, (i + 1) * 100]));
  const h = await loadRoundHistory({ ...feed, decimals: 8, notBefore: 450, batch: 3 });
  assert.equal(h.complete, true);
  assert.deepEqual(h.rounds.map((r) => r.updatedAt), [400, 500, 600, 700, 800, 900, 1000]);
  assert.equal(h.rounds[0].spot, 3003);
  assert.equal(roundAt(h.rounds, 450).updatedAt, 400);
  assert.equal(roundAt(h.rounds, 500).updatedAt, 500);
  assert.equal(roundAt(h.rounds, 99999).updatedAt, 1000);
  assert.equal(roundAt(h.rounds, 399), null);
});

test("loadRoundHistory stops gracefully when history is missing", async () => {
  const feed = fakeFeed(Array.from({ length: 10 }, (_, i) => [i + 1, 3000e8, (i + 1) * 100]), { revertBelow: 6 });
  const h = await loadRoundHistory({ ...feed, decimals: 8, notBefore: 150, batch: 4 });
  assert.equal(h.complete, false);
  assert.match(h.stopReason, /getRoundData\(5\) reverted/);
  assert.equal(h.rounds[0].updatedAt, 600);

  const capped = await loadRoundHistory({ ...fakeFeed(Array.from({ length: 50 }, (_, i) => [i + 1, 3000e8, (i + 1) * 10])), decimals: 8, notBefore: 0, maxRounds: 7 });
  assert.equal(capped.rounds.length, 7);
  assert.match(capped.stopReason, /MAX_ROUNDS = 7/);
});

test("loadRoundHistory never spins: a maxRounds or batch that yields no ids stops the walk", async () => {
  const rounds = Array.from({ length: 10 }, (_, i) => [i + 1, 3000e8, (i + 1) * 100]);
  // MAX_ROUNDS="5,000" parses to NaN; "0" and "-3" are not positive either.
  for (const maxRounds of [NaN, 0, -3, 2.5]) {
    const h = await loadRoundHistory({ ...fakeFeed(rounds), decimals: 8, notBefore: 150, maxRounds, retryDelayMs: 0 });
    assert.equal(h.complete, false, `maxRounds ${maxRounds}`);
    assert.ok(h.stopReason, `maxRounds ${maxRounds}: a stop reason`);
  }
  const nan = await loadRoundHistory({ ...fakeFeed(rounds), decimals: 8, notBefore: 150, maxRounds: NaN });
  assert.match(nan.stopReason, /no round ids to read \(maxRounds = NaN/);
  const noBatch = await loadRoundHistory({ ...fakeFeed(rounds), decimals: 8, notBefore: 150, batch: 0 });
  assert.match(noBatch.stopReason, /no round ids to read/);
  assert.equal(noBatch.rounds.length, 1, "only the latest round");
  // The CLI rejects it before any RPC call.
  assert.equal(isPositiveInt(Number("5,000")), false);
  assert.equal(isPositiveInt(Number("5000")), true);
  assert.equal(isPositiveInt(Number("0")), false);
  assert.equal(isPositiveInt(Number("12.5")), false);
});

test("isRevertError: only a contract revert ends the walk; RPC failures do not", () => {
  assert.equal(isRevertError(revertError("No data present")), true, "viem ContractFunctionRevertedError");
  assert.equal(isRevertError(Object.assign(new Error("returned no data (\"0x\")"), { name: "ContractFunctionZeroDataError" })), true);
  assert.equal(isRevertError({ name: "CallExecutionError", cause: { name: "RpcRequestError", details: "execution reverted" } }), true, "node says execution reverted");
  assert.equal(isRevertError(http429()), false, "HTTP 429");
  assert.equal(isRevertError(timeoutError()), false, "timeout");
  assert.equal(isRevertError(new Error("fetch failed")), false, "network");
});

test("loadRoundHistory retries RPC errors, and a persistent one is not the end of history", async () => {
  const rounds = Array.from({ length: 10 }, (_, i) => [i + 1, (3000 + i) * 1e8, (i + 1) * 100]);
  // Two 429s on round 7, then it answers: the walk completes as if nothing happened.
  const flaky = fakeFeed(rounds, { failing: new Map([[7, 2]]) });
  const h = await loadRoundHistory({ ...flaky, decimals: 8, notBefore: 450, batch: 3, retryDelayMs: 0 });
  assert.equal(h.complete, true);
  assert.equal(h.stopReason, null);
  assert.deepEqual(h.rounds.map((r) => r.updatedAt), [400, 500, 600, 700, 800, 900, 1000]);

  // Round 6 keeps failing: three retries (four reads), then a distinct stop
  // reason; the rounds above it are kept and the history is incomplete.
  const down = fakeFeed(rounds, { failing: new Map([[6, Infinity]]) });
  const d = await loadRoundHistory({ ...down, decimals: 8, notBefore: 150, batch: 1, retries: 3, retryDelayMs: 0 });
  assert.equal(d.complete, false);
  assert.match(d.stopReason, /^RPC error at round 6: HTTP request failed\.$/);
  assert.doesNotMatch(d.stopReason, /reverted/);
  assert.deepEqual(d.rounds.map((r) => r.updatedAt), [700, 800, 900, 1000]);
  assert.equal(down.calls(), 3 + 4, "rounds 9, 8, 7 once; round 6 four times");
});

// ── Markout arithmetic on synthetic fills ────────────────────────────────────

const T0 = 1_700_000_000;
const D30 = 30 * DAY;
// Oracle: 3,000 until a 2% jump at T0 + 45, then 2,950 at T0 + 400, 3,010 at T0 + 2,000.
const ROUNDS = [
  { roundId: 1n, spot: 3000, updatedAt: T0 - 3600 },
  { roundId: 2n, spot: 3060, updatedAt: T0 + 45 },
  { roundId: 3n, spot: 2950, updatedAt: T0 + 400 },
  { roundId: 4n, spot: 3010, updatedAt: T0 + 2000 },
];
const NOW = T0 + 4000;
const spotAt = (t) => roundAt(ROUNDS, t);

const FILLS = {
  // A: a pick-off. The LP sells 2 thirty-day ATM calls at $280 each just
  // before a stale feed catches up with a 2% rally.
  pickOff: { kind: "buy", timestamp: T0, expiry: T0 + D30, strike: 3000, isCall: true, units: 2, lpPremium: 560, sigmaTenor: 0.8, beta: 0 },
  // B: a ten-minute put sold for $45; past expiry it is worth its payoff.
  shortPut: { kind: "buy", timestamp: T0 + 10, expiry: T0 + 600, strike: 3100, isCall: false, units: 1, lpPremium: 45, sigmaTenor: 0.8, beta: 0 },
  // C: the LP buys back a call for $30 that expires $60 in the money.
  buyback: { kind: "close", timestamp: T0 + 20, expiry: T0 + 120, strike: 3000, isCall: true, units: 1, lpPremium: 30, sigmaTenor: 0.8, beta: 0 },
  // D: older than the oracle history: every horizon is missing.
  ancient: { kind: "buy", timestamp: T0 - 7200, expiry: T0 + D30, strike: 3000, isCall: true, units: 1, lpPremium: 300, sigmaTenor: 0.8, beta: 0 },
  // E: too recent for 5m and 30m.
  recent: { kind: "buy", timestamp: NOW - 100, expiry: T0 + D30, strike: 3000, isCall: true, units: 1, lpPremium: 300, sigmaTenor: 0.8, beta: 0 },
};

test("markoutsForFill: a pick-off turns negative after the feed catches up", () => {
  const { markouts: m, spotAtFill, lpPremiumPerUnit } = markoutsForFill(FILLS.pickOff, spotAt, NOW);
  assert.equal(spotAtFill, 3000);
  assert.equal(lpPremiumPerUnit, 280);
  const tol = cdfTol(3060, 3000);
  close(m.atFill.perUnit, 280 - 273.89522345538853, tol, "atFill");
  close(m.atFill.usd, 2 * (280 - 273.89522345538853), 2 * tol, "atFill usd");
  close(m["1m"].perUnit, 280 - 307.87213217341355, tol, "1m");
  close(m["5m"].perUnit, 280 - 307.85941879105167, tol, "5m");
  close(m["30m"].perUnit, 280 - 247.3971646028201, tol, "30m");
  assert.equal(m["1m"].spot, 3060);
  assert.equal(m["1m"].round, "2");
  assert.equal(m["30m"].spot, 2950);
  close(m["1m"].bps, ((280 - 307.87213217341355) / 3000) * 1e4, 1e-3, "1m bps");
});

test("markoutsForFill: horizons stop at expiry; closes flip the sign", () => {
  const put = markoutsForFill(FILLS.shortPut, spotAt, NOW).markouts;
  close(put["1m"].perUnit, 45 - 40.00008666380381, cdfTol(3060, 3100), "put 1m");
  close(put["5m"].perUnit, 45 - 40.000000057227226, cdfTol(3060, 3100), "put 5m");
  assert.equal(put["30m"].at, T0 + 600); // capped at expiry
  assert.equal(put["30m"].fair, 150); // 3,100 - 2,950
  assert.equal(put["30m"].perUnit, -105);

  const back = markoutsForFill(FILLS.buyback, spotAt, NOW).markouts;
  assert.equal(back["5m"].at, T0 + 120);
  assert.equal(back["5m"].fair, 60);
  assert.equal(back["5m"].perUnit, 30); // fair 60 - paid 30
  assert.equal(back["30m"].perUnit, 30);
});

test("markoutsForFill: missing history and pending horizons", () => {
  const old = markoutsForFill(FILLS.ancient, spotAt, NOW);
  assert.equal(old.spotAtFill, null);
  for (const k of ["atFill", "1m", "5m", "30m"]) assert.ok(old.markouts[k].missing, k);

  const fresh = markoutsForFill(FILLS.recent, spotAt, NOW).markouts;
  assert.equal(typeof fresh.atFill.perUnit, "number");
  assert.equal(typeof fresh["1m"].perUnit, "number");
  assert.deepEqual(fresh["5m"], { pending: true });
  assert.deepEqual(fresh["30m"], { pending: true });
});

test("atFill: a round updated in the fill's own block is taken to land after the fill", () => {
  // Round 2 (3,060) has updatedAt T0 + 45; a fill in that same block.
  const sameBlock = { ...FILLS.pickOff, timestamp: T0 + 45 };
  assert.equal(roundBeforeFill(spotAt, T0 + 45).roundId, 1n, "the round in effect just before");
  assert.equal(roundBeforeFill(spotAt, T0 + 46).roundId, 2n, "a later block sees round 2");
  assert.equal(roundBeforeFill(spotAt, T0 - 3600), null, "nothing before the oldest round: missing");

  const { markouts: m, spotAtFill } = markoutsForFill(sameBlock, spotAt, NOW);
  assert.equal(spotAtFill, 3000, "spot at fill from round 1, not the same-block round 2");
  assert.equal(m.atFill.spot, 3000);
  assert.equal(m.atFill.round, "1");
  // Same fair value as a fill at T0 + 45 against 3,000 with 45 s less to expiry.
  close(m.atFill.fair, fairValue({ spot: 3000, strike: 3000, expiry: T0 + D30, at: T0 + 45, sigmaTenor: 0.8, isCall: true }), 1e-9, "atFill fair");
  // Later horizons are unchanged: 1m (T0 + 105) is round 2.
  assert.equal(m["1m"].spot, 3060);
  assert.equal(m["1m"].round, "2");

  // Only for the exact same second: one second later the round counts.
  const after = markoutsForFill({ ...sameBlock, timestamp: T0 + 46 }, spotAt, NOW);
  assert.equal(after.markouts.atFill.spot, 3060);

  // A round at the fill time with no round before it: atFill is missing.
  const only = [{ roundId: 9n, spot: 3000, updatedAt: T0 }];
  const lone = markoutsForFill(FILLS.pickOff, (t) => roundAt(only, t), NOW);
  assert.ok(lone.markouts.atFill.missing);
  assert.equal(lone.spotAtFill, null);
  assert.equal(lone.markouts["1m"].spot, 3000, "1m still priced from that round");
});

test("confidence bands: no band / 0-5 / 5-20 / >20 bps, summarized per band", () => {
  assert.deepEqual(CONF_BANDS, ["no band", "0-5", "5-20", ">20"]);
  assert.equal(confBand(null), "no band");
  assert.equal(confBand(undefined), "no band");
  assert.equal(confBand(0), "0-5");
  assert.equal(confBand(5), "0-5");
  assert.equal(confBand(6), "5-20");
  assert.equal(confBand(20), "5-20");
  assert.equal(confBand(21), ">20");
  assert.equal(confBand(400), ">20");

  // The pick-off fill quoted in a wide band, the calm ones in a tight band,
  // the buyback on a feed with no band.
  const rows = [
    { ...FILLS.pickOff, confBps: 35 },
    { ...FILLS.shortPut, confBps: 3 },
    { ...FILLS.buyback, confBps: null },
    { ...FILLS.recent, confBps: 4 },
  ].map((f) => ({ ...f, ...markoutsForFill(f, spotAt, NOW) }));
  const b = summarizeByBand(rows);
  assert.deepEqual(Object.keys(b), CONF_BANDS);
  assert.equal(b["no band"].count, 1);
  assert.equal(b["0-5"].count, 2);
  assert.equal(b["5-20"].count, 0);
  assert.equal(b["5-20"].horizons["5m"].n, 0);
  assert.equal(b[">20"].count, 1);
  // The wide band holds the pick-off: negative at 1m and 5m.
  close(b[">20"].horizons["1m"].meanPerUnit, 280 - 307.87213217341355, cdfTol(3060, 3000), ">20 1m");
  close(b[">20"].horizons["5m"].meanPerUnit, 280 - 307.85941879105167, cdfTol(3060, 3000), ">20 5m");
  assert.equal(b[">20"].pickOffSignal, true);
  assert.deepEqual(b[">20"].negativeHorizons, ["1m", "5m"]);
  assert.equal(b["0-5"].horizons["1m"].n, 2, "short put and the recent fill");
  assert.equal(b["no band"].horizons["5m"].meanPerUnit, 30, "the buyback");

  const s = { ...summarize(rows), byConfidenceBand: b };
  assert.match(humanSummary(s), /By confidence band, 5m mean: no band \+\$30\.00 \(fills=1\) \| 0-5 bps .* \| >20 bps -\$27\.86 \(fills=1\)\.$/);
  // No band anywhere (a Chainlink-quoted vault): no band line.
  const plain = summarizeByBand(rows.map((r) => ({ ...r, confBps: null })));
  assert.doesNotMatch(humanSummary({ ...summarize(rows), byConfidenceBand: plain }), /By confidence band/);
});

test("summarize: count, mean, median, share negative and the pick-off verdict", () => {
  const rows = Object.values(FILLS).map((f) => ({ ...f, ...markoutsForFill(f, spotAt, NOW) }));
  const s = summarize(rows);
  assert.equal(s.count, 5);

  const h30 = s.horizons["30m"];
  // Priced at 30m: pick-off (+32.60), short put (-105), buyback (+30).
  const a30 = 280 - 247.3971646028201;
  assert.equal(h30.n, 3);
  assert.equal(h30.pending, 1);
  assert.equal(h30.missing, 1);
  close(h30.meanPerUnit, (a30 - 105 + 30) / 3, 1e-4, "30m mean");
  close(h30.medianPerUnit, 30, 1e-9, "30m median");
  close(h30.shareNegative, 1 / 3, 1e-12, "30m share negative");
  close(h30.totalUsd, 2 * a30 - 105 + 30, 1e-3, "30m total usd");

  const h1 = s.horizons["1m"];
  assert.equal(h1.n, 4); // pick-off, put, buyback, recent
  assert.equal(h1.shareNegative, 1 / 4); // only the pick-off is under water at 1m
  assert.ok(h1.meanPerUnit > 0); // the other three outweigh it
  assert.equal(s.pickOffSignal, true);
  assert.deepEqual(s.negativeHorizons, ["30m"]);
  assert.match(s.verdict, /PICK-OFF SIGNAL/);
  assert.match(humanSummary(s), /^markouts: 5 fill\(s\); mean LP markout per unit atFill .* PICK-OFF SIGNAL/);

  // Fills priced well above fair, with no move: no signal.
  const calm = [{ ...FILLS.pickOff, timestamp: T0 - 3000, lpPremium: 700 }];
  const flat = [{ roundId: 1n, spot: 3000, updatedAt: T0 - 3600 }];
  const cs = summarize(calm.map((f) => ({ ...f, ...markoutsForFill(f, (t) => roundAt(flat, t), NOW) })));
  assert.equal(cs.pickOffSignal, false);
  assert.match(cs.verdict, /No pick-off signal/);

  assert.equal(summarize([]).verdict, "No fills found.");
  assert.equal(median([3, 1, 2, 10]), 2.5);
});

// ── nextBaseSpread (spread keeper, 2b) ───────────────────────────────────────

import { nextBaseSpread } from "./markouts-lib.mjs";
test("nextBaseSpread widens on negative markouts, narrows back, keeps when thin", () => {
  const s = (meanPerUnit, n = 10) => ({ horizons: { "5m": { n, meanPerUnit } } });
  assert.equal(nextBaseSpread(s(-3), 50).bps, 75);
  assert.equal(nextBaseSpread(s(-3), 290).bps, 300, "capped");
  assert.equal(nextBaseSpread(s(-3), 300).bps, 300);
  assert.equal(nextBaseSpread(s(2), 100).bps, 75);
  assert.equal(nextBaseSpread(s(2), 60).bps, 50, "not below the floor");
  assert.equal(nextBaseSpread(s(2), 50).bps, 50);
  assert.equal(nextBaseSpread(s(-3, 4), 50).bps, 50, "too few fills");
  assert.equal(nextBaseSpread({ horizons: {} }, 50).bps, 50);
});

test("fairValue and markouts use the range's alpha (calibrated surface)", async () => {
  const { fairValue, markoutsForFill: mk } = await import("./markouts-lib.mjs");
  const base = { spot: 3000, strike: 4000, expiry: 30 * DAY, at: 0, sigmaTenor: 0.78, beta: -0.127, isCall: true };
  const a2 = fairValue(base), a117 = fairValue({ ...base, alpha: 1.17 });
  assert.ok(a117 < a2, "lower curvature prices the wing lower");
  assert.equal(fairValue({ ...base, alpha: 2 }), a2, "default alpha is 2");
  const fill = { kind: "buy", units: 1, lpPremium: 100, timestamp: 10, expiry: 30 * DAY, strike: 4000, sigmaTenor: 0.78, beta: -0.127, isCall: true, alpha: 1.17 };
  const spotAt = () => ({ spot: 3000, roundId: 1n });
  const h = [{ key: "5m", sec: 300 }];
  close(mk(fill, spotAt, 10_000, h).markouts["5m"].fair, fairValue({ ...base, at: 310, alpha: 1.17 }), 1e-9, "fill alpha used");
});
