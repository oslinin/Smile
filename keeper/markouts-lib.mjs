// Pure math and bookkeeping for keeper/markouts.mjs (F2e of
// docs/plans/2026-12-04-agentic-markets.md). No dependencies, so the
// self-test (`node --test markouts.test.mjs`) runs without `npm install`.
//
// Markout: what the LP made on a fill, judged by the option's fair value a
// little later. For a fill where the LP SOLD (a buy by the taker):
//
//   markout(h) = LP premium per unit - fair value per unit at (fill time + h)
//
// and for a fill where the LP BOUGHT BACK (a close), the sign flips:
//
//   markout(h) = fair value per unit at (fill time + h) - payout per unit
//
// A fill at a fair price plus a spread starts positive (the spread) and
// drifts with the market. Fills that keep turning negative soon after are
// takers trading against a stale oracle: pick-offs.

export const YEAR_SECONDS = 365 * 24 * 3600; // BlackScholes.sol: T = seconds / 365 days
export const ALPHA = 2; // SmileMath ALPHA: ranges opened before calibration (each range now snapshots its own α)
export const DEFAULT_SIGMA = 0.8; // AquaCollateralVault / SmilePremiumLib DEFAULT_SIGMA
export const MIN_QUOTE_SIGMA = 0.2; // SmilePremiumLib floor (sibling vaults only)
export const FEE_DENOM = 1_000_000_000n; // swap-vm Fee.sol BPS: 1e9 = 100%

/** Horizons in seconds. "atFill" is the edge the LP started with. */
export const HORIZONS = [
  { key: "atFill", sec: 0 },
  { key: "1m", sec: 60 },
  { key: "5m", sec: 300 },
  { key: "30m", sec: 1800 },
];
/** The horizons whose mean decides the pick-off verdict. */
export const SIGNAL_HORIZONS = ["1m", "5m", "30m"];

// ── Black-Scholes, ported from frontend/lib/options.ts (protocolPremium) ─────

/**
 * Standard normal CDF, Abramowitz & Stegun 26.2.17 (max abs error 7.5e-8),
 * the approximation BlackScholes.normCdf uses on-chain: N(0) = 0.5 exactly,
 * |x| clamped at 40. Copied from frontend/lib/options.ts normCdf.
 */
export function normCdf(x) {
  if (x === 0) return 0.5;
  if (x >= 40) return 1;
  if (x <= -40) return 0;
  const b = [0.31938153, -0.356563782, 1.781477937, -1.821255978, 1.330274429];
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (b[0] + t * (b[1] + t * (b[2] + t * (b[3] + t * b[4]))));
  const nd = (1 / Math.sqrt(2 * Math.PI)) * Math.exp((-x * x) / 2) * poly;
  return x >= 0 ? 1 - nd : nd;
}

/** σ_strike = σ_tenor · max(0.1, 1 + α·ln(K/S)² + β·ln(K/S)) (SmileMath.smileVol). */
export function smileSigma(spot, strike, sigmaTenor, beta = 0, alpha = ALPHA) {
  const lnKS = Math.log(strike / spot);
  return sigmaTenor * Math.max(0.1, 1 + alpha * lnKS * lnKS + beta * lnKS);
}

/**
 * Black-Scholes value of one option unit in USD, r = 0, T in years.
 * Same branches as BlackScholes.price and frontend protocolPremium: below
 * σ·√T = 1e-12 the option is worth intrinsic, σ·√T is capped at 100, the
 * call is floored at intrinsic and the put is call - S + K (exact parity).
 */
export function bsPrice(spot, strike, tYears, sigma, isCall) {
  const callIntrinsic = Math.max(spot - strike, 0);
  const putIntrinsic = Math.max(strike - spot, 0);
  const v = Math.min(sigma * Math.sqrt(Math.max(tYears, 0)), 100);
  if (!(v >= 1e-12) || !(spot > 0) || !(strike > 0)) return isCall ? callIntrinsic : putIntrinsic;
  const d1 = (Math.log(spot / strike) + (v * v) / 2) / v;
  const call = Math.max(spot * normCdf(d1) - strike * normCdf(d1 - v), callIntrinsic);
  return isCall ? call : call - spot + strike;
}

/**
 * Fair value per unit at time `at` (unix seconds): Black-Scholes at the
 * oracle spot, the remaining time to expiry, and the smile σ for the strike

 * (tenor σ from the hook, the range's β and α snapshot; α = 2 for ranges
 * that predate calibration). At or after expiry it is
 * the payoff at that spot.
 */
export function fairValue({ spot, strike, expiry, at, sigmaTenor, beta = 0, alpha = ALPHA, isCall }) {
  const tYears = Math.max(expiry - at, 0) / YEAR_SECONDS;
  return bsPrice(spot, strike, tYears, smileSigma(spot, strike, sigmaTenor, beta, alpha), isCall);
}

// ── Fee and event bookkeeping ────────────────────────────────────────────────

/**
 * What the LP received out of a fee-inclusive premium. Both vaults gross the
 * fee up as fee = ceil(lp · f / (1e9 - f)), so lp = premium · (1e9 - f) / 1e9
 * to within 1 wei. bigint in, bigint out.
 */
export function lpNetFromGross(premiumPaid, feeBps) {
  const f = BigInt(feeBps);
  if (f === 0n) return premiumPaid;
  return (premiumPaid * (FEE_DENOM - f)) / FEE_DENOM;
}

/**
 * Pair each RfqVault OptionBought log with the QuoteFilled emitted just
 * before it in the same transaction (RfqVault.fill emits QuoteFilled, then
 * OptionBought). Returns Map(OptionBought key → QuoteFilled log); the key is
 * `${transactionHash}:${logIndex}`.
 */
export function pairRfqLogs(boughtLogs, quoteLogs) {
  const byTx = new Map();
  for (const q of quoteLogs) {
    const k = q.transactionHash.toLowerCase();
    if (!byTx.has(k)) byTx.set(k, []);
    byTx.get(k).push(q);
  }
  const used = new Set();
  const out = new Map();
  for (const b of boughtLogs) {
    const candidates = (byTx.get(b.transactionHash.toLowerCase()) ?? [])
      .filter((q) => !used.has(q) && Number(q.logIndex) < Number(b.logIndex)
        && q.args.authId === b.args.authId && q.args.amount === b.args.amount
        && q.args.buyer.toLowerCase() === b.args.buyer.toLowerCase())
      .sort((x, y) => Number(y.logIndex) - Number(x.logIndex));
    if (candidates.length) {
      used.add(candidates[0]);
      out.set(`${b.transactionHash}:${b.logIndex}`, candidates[0]);
    }
  }
  return out;
}

// ── Oracle history ───────────────────────────────────────────────────────────

/** True when `x` is a positive safe integer (MAX_ROUNDS and friends). */
export const isPositiveInt = (x) => Number.isSafeInteger(x) && x > 0;

/**
 * Whether an error thrown by a contract read is the CONTRACT reverting (or
 * returning no data), as opposed to the RPC failing (HTTP 429, a timeout, a
 * dropped connection). Walks the `cause` chain: viem wraps a revert as
 * ContractFunctionRevertedError (or ContractFunctionZeroDataError for an
 * empty answer), and some nodes only say "execution reverted" in the
 * message. Anything else is treated as an RPC error.
 */
export function isRevertError(err) {
  for (let e = err, depth = 0; e && depth < 10; e = e.cause, depth++) {
    if (e.name === "ContractFunctionRevertedError" || e.name === "ContractFunctionZeroDataError") return true;
    const text = [e.details, e.shortMessage, e.message].filter((s) => typeof s === "string").join(" ");
    if (/execution reverted|\breverted\b/i.test(text)) return true;
  }
  return false;
}

const firstLine = (e) => String(e?.shortMessage ?? e?.message ?? e).split("\n")[0];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Walk a Chainlink-style feed back from latestRoundData until a round at or
 * before `notBefore` (unix seconds) is loaded, so every target time from
 * `notBefore` on can be priced. `readLatest()` and `readRound(id)` return
 * { roundId: bigint, answer: bigint, updatedAt: bigint }; readRound may throw.
 *
 * Only the CONTRACT ends the walk: a getRoundData revert (the Chainlink proxy
 * reverts on a missing round; `isRevert` decides, isRevertError by default),
 * round 0, an empty round (updatedAt = 0) or a non-positive answer. Any other
 * error (HTTP 429, a timeout, a dropped connection) is retried `retries`
 * times with exponential backoff from `retryDelayMs`; if it persists the
 * walk stops with stopReason "RPC error at round N: …", which is not the end
 * of the feed's history. It also stops at `maxRounds`, and when a step would
 * read no round ids at all (a non-positive or non-integer maxRounds or
 * batch), so it can never spin. `complete` says whether `notBefore` was
 * reached. Chainlink proxy round ids carry the phase in their high bits, so
 * a walk also stops at a phase boundary.
 *
 * Returns { rounds: [{ roundId, spot, updatedAt }] ascending by updatedAt,
 * complete, stopReason }. `spot` is answer / 10^decimals.
 */
export async function loadRoundHistory({
  readLatest, readRound, decimals, notBefore, maxRounds = 5000, batch = 16,
  isRevert = isRevertError, retries = 3, retryDelayMs = 250,
}) {
  const scale = 10 ** Number(decimals);
  const toRow = (r) => ({ roundId: BigInt(r.roundId), spot: Number(r.answer) / scale, updatedAt: Number(r.updatedAt) });
  const latest = await readLatest();
  if (!(BigInt(latest.answer) > 0n) || !(BigInt(latest.updatedAt) > 0n)) {
    return { rounds: [], complete: false, stopReason: "latest round is empty" };
  }
  const readOne = async (rid) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return { round: await readRound(rid) };
      } catch (e) {
        if (isRevert(e)) return { reverted: true };
        if (attempt >= retries) return { error: e };
        if (retryDelayMs > 0) await sleep(retryDelayMs * 2 ** attempt);
      }
    }
  };
  const desc = [toRow(latest)];
  let stopReason = null;
  let id = BigInt(latest.roundId) - 1n;
  const perStep = isPositiveInt(batch) ? BigInt(batch) : 0n;
  while (desc[desc.length - 1].updatedAt > notBefore) {
    if (id <= 0n) { stopReason = "reached round 0"; break; }
    if (desc.length >= maxRounds) { stopReason = `stopped at MAX_ROUNDS = ${maxRounds}`; break; }
    const ids = [];
    for (let i = 0n; i < perStep && id - i > 0n && desc.length + ids.length < maxRounds; i++) ids.push(id - i);
    if (!ids.length) { stopReason = `no round ids to read (maxRounds = ${maxRounds}, batch = ${batch})`; break; }
    const got = await Promise.all(ids.map(readOne));
    for (let i = 0; i < got.length; i++) {
      const g = got[i];
      if (g.reverted) { stopReason = `getRoundData(${ids[i]}) reverted`; break; }
      if (g.error) { stopReason = `RPC error at round ${ids[i]}: ${firstLine(g.error)}`; break; }
      const r = g.round;
      if (!(BigInt(r.updatedAt) > 0n)) { stopReason = `round ${ids[i]} is empty`; break; }
      if (!(BigInt(r.answer) > 0n)) { stopReason = `round ${ids[i]} has a non-positive answer`; break; }
      desc.push(toRow(r));
      if (Number(r.updatedAt) <= notBefore) break;
    }
    if (stopReason) break;
    id -= BigInt(ids.length);
  }
  const rounds = desc.reverse();
  const complete = rounds[0].updatedAt <= notBefore;
  return { rounds, complete, stopReason: complete ? null : stopReason };
}

/**
 * The round in effect at time t: the latest round with updatedAt <= t.
 * null when t is before the oldest loaded round (history missing).
 */
export function roundAt(rounds, t) {
  let lo = 0;
  let hi = rounds.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rounds[mid].updatedAt <= t) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return best < 0 ? null : rounds[best];
}

/**
 * The round a fill at time t was priced from, for the atFill horizon only.
 * A block has one timestamp, so a round with updatedAt === t landed in the
 * fill's own block, before or after the fill; nothing in the logs read here
 * says which. It is assumed to have landed AFTER the fill, and the round in
 * effect just before is used (spotAt(t - 1)). When it in fact landed before,
 * the atFill edge is measured from the previous round, at most one
 * deviation-threshold move off. The later horizons use spotAt(t + h) as is.
 */
export function roundBeforeFill(spotAt, t) {
  const r = spotAt(t);
  return r && r.updatedAt === t ? spotAt(t - 1) : r;
}

// ── Markouts ─────────────────────────────────────────────────────────────────

/**
 * Markouts for one normalized fill.
 *
 * fill: { kind: "buy" | "close", timestamp, expiry, strike, isCall, units,
 *         lpPremium (USD the LP received on a buy, or paid on a close),
 *         sigmaTenor, beta }
 * spotAt(t) → { spot, roundId, updatedAt } | null
 * now: latest block time; horizons that end after it are "pending".
 *
 * Returns { spotAtFill, markouts: { [key]: row } } where a row is
 * { at, spot, round, fair, perUnit, usd, bps } or { pending: true } or
 * { missing: reason }. `bps` is perUnit as basis points of the spot at fill.
 * The 0-second horizon (atFill) and spotAtFill use roundBeforeFill: a round
 * updated in the fill's own block is taken to have landed after the fill.
 */
export function markoutsForFill(fill, spotAt, now, horizons = HORIZONS) {
  const sign = fill.kind === "close" ? -1 : 1;
  const lpPerUnit = fill.units > 0 ? fill.lpPremium / fill.units : NaN;
  const atFill = roundBeforeFill(spotAt, fill.timestamp);
  const spotAtFill = atFill ? atFill.spot : null;
  const markouts = {};
  for (const { key, sec } of horizons) {
    // Past expiry the option is worth its payoff, so the horizon stops there.
    const target = Math.min(fill.timestamp + sec, fill.expiry);
    if (target > now) { markouts[key] = { pending: true }; continue; }
    const r = sec === 0 ? atFill : spotAt(target);
    if (!r) { markouts[key] = { missing: "no oracle round at or before this time" }; continue; }
    const fair = fairValue({
      spot: r.spot, strike: fill.strike, expiry: fill.expiry, at: target,
      sigmaTenor: fill.sigmaTenor, beta: fill.beta, alpha: fill.alpha ?? ALPHA, isCall: fill.isCall,
    });
    const perUnit = sign * (lpPerUnit - fair);
    markouts[key] = {
      at: target,
      spot: r.spot,
      round: r.roundId === undefined ? null : r.roundId.toString(),
      fair,
      perUnit,
      usd: perUnit * fill.units,
      bps: spotAtFill ? (perUnit / spotAtFill) * 1e4 : null,
    };
  }
  return { spotAtFill, lpPremiumPerUnit: lpPerUnit, markouts };
}

export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/**
 * Summary over fill rows (each with a `markouts` map from markoutsForFill):
 * per horizon the count priced, mean and median markout per unit (USD),
 * share negative, total USD (size-weighted), mean in bps of spot, and how
 * many were pending or missing history. `pickOffSignal` is true when the
 * mean per-unit markout is negative at any of 1m / 5m / 30m.
 */
export function summarize(rows, horizons = HORIZONS) {
  const out = { count: rows.length, horizons: {} };
  for (const { key, sec } of horizons) {
    const priced = rows.map((r) => r.markouts[key]).filter((m) => m && typeof m.perUnit === "number" && Number.isFinite(m.perUnit));
    const per = priced.map((m) => m.perUnit);
    const bps = priced.map((m) => m.bps).filter((b) => typeof b === "number");
    out.horizons[key] = {
      seconds: sec,
      n: priced.length,
      meanPerUnit: mean(per),
      medianPerUnit: median(per),
      shareNegative: per.length ? per.filter((x) => x < 0).length / per.length : null,
      totalUsd: priced.reduce((a, m) => a + m.usd, 0),
      meanBps: mean(bps),
      pending: rows.filter((r) => r.markouts[key]?.pending).length,
      missing: rows.filter((r) => r.markouts[key]?.missing).length,
    };
  }
  const negative = SIGNAL_HORIZONS.filter((k) => out.horizons[k] && out.horizons[k].n > 0 && out.horizons[k].meanPerUnit < 0);
  const measured = SIGNAL_HORIZONS.filter((k) => out.horizons[k] && out.horizons[k].n > 0);
  out.pickOffSignal = negative.length > 0;
  out.negativeHorizons = negative;
  out.verdict = !rows.length
    ? "No fills found."
    : !measured.length
      ? "No markouts could be measured yet (horizons pending or oracle history missing)."
      : negative.length
        ? `PICK-OFF SIGNAL: the LP's mean markout is negative at ${negative.join(", ")}. Negative LP markouts on average mean takers are trading against stale prices; widen the spread or tighten the allowed price age.`
        : `No pick-off signal: the LP's mean markout is non-negative at ${measured.join(", ")}. Negative LP markouts on average would be the pick-off signal.`;
  return out;
}

// ── Confidence-band buckets (F2f's k) ────────────────────────────────────────

/**
 * Bands of the quoting oracle's confidence band at fill time, in bps of the
 * price (PythSpotAdapter.confidenceBps(), an integer rounded up). A fill
 * whose oracle has no such view (Chainlink, mocks) has confBps null.
 *   "no band"  confBps null
 *   "0-5"      0 <= confBps <= 5
 *   "5-20"     5 <  confBps <= 20
 *   ">20"      confBps > 20
 */
export const CONF_BANDS = ["no band", "0-5", "5-20", ">20"];

export function confBand(confBps) {
  if (confBps === null || confBps === undefined || !Number.isFinite(confBps)) return "no band";
  if (confBps <= 5) return "0-5";
  if (confBps <= 20) return "5-20";
  return ">20";
}

/**
 * summarize() per confidence band: { [band]: { count, horizons, pickOffSignal,
 * negativeHorizons } } for every band in CONF_BANDS (count 0 when empty).
 * This is how k (confMulBps) is set (AquaCollateralVault.setOracleSpreadDefaults):
 * raise it until the wide-band buckets' mean 1m and 5m LP markouts are no
 * longer negative; lower it if they stay well positive while volume suffers.
 */
export function summarizeByBand(rows, horizons = HORIZONS) {
  const out = {};
  for (const band of CONF_BANDS) {
    const s = summarize(rows.filter((r) => confBand(r.confBps) === band), horizons);
    out[band] = { count: s.count, horizons: s.horizons, pickOffSignal: s.pickOffSignal, negativeHorizons: s.negativeHorizons };
  }
  return out;
}

const fmtUsd = (x) => (x === null || x === undefined ? "n/a" : `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`);
const fmtPct = (x) => (x === null || x === undefined ? "n/a" : `${Math.round(x * 100)}%`);

/**
 * One line for humans: fills, mean markout per unit and share negative per
 * horizon, verdict; plus, when summary.byConfidenceBand has fills with a
 * band, the 5m mean per band.
 */
export function humanSummary(summary) {
  const parts = HORIZONS.map(({ key }) => {
    const h = summary.horizons[key];
    if (!h || !h.n) return `${key} n/a`;
    return `${key} ${fmtUsd(h.meanPerUnit)} (median ${fmtUsd(h.medianPerUnit)}, ${fmtPct(h.shareNegative)} neg, n=${h.n})`;
  });
  let line = `markouts: ${summary.count} fill(s); mean LP markout per unit ${parts.join(" | ")}. ${summary.verdict}`;
  const bands = summary.byConfidenceBand;
  if (bands && CONF_BANDS.some((b) => b !== "no band" && bands[b]?.count)) {
    const bandParts = CONF_BANDS.filter((b) => bands[b]?.count).map((b) => {
      const h = bands[b].horizons["5m"];
      return `${b === "no band" ? b : `${b} bps`} ${h && h.n ? fmtUsd(h.meanPerUnit) : "n/a"} (fills=${bands[b].count})`;
    });
    line += ` By confidence band, 5m mean: ${bandParts.join(" | ")}.`;
  }
  return line;
}

// ── Spread keeper (2b): the formula tier's base spread follows its markouts ──

/**
 * The next default half-spread (bps) for NEW main-vault ranges, from a markout
 * summary. Widen by `step` while the mean 5m LP markout is negative over at
 * least `minFills` fills (takers are picking off the formula); narrow by
 * `step` back toward `floor` once it is non-negative; otherwise keep it. The
 * same rule the agents apply to their own quotes. Capped at `max`.
 * Returns { bps, reason }.
 */
export function nextBaseSpread(summary, current, { floor = 50, max = 300, step = 25, minFills = 5, horizon = "5m" } = {}) {
  const h = summary?.horizons?.[horizon];
  if (!h || h.n < minFills) return { bps: current, reason: `keep: ${h?.n ?? 0} fill(s) measured at ${horizon}, need ${minFills}` };
  if (h.meanPerUnit < 0) {
    const bps = Math.min(max, current + step);
    return { bps, reason: bps === current ? `keep: markouts negative but already at the ${max} bps cap` : `widen: mean ${horizon} markout ${h.meanPerUnit.toFixed(2)} USD per unit over ${h.n} fills` };
  }
  if (current > floor) return { bps: Math.max(floor, current - step), reason: `narrow: mean ${horizon} markout +${h.meanPerUnit.toFixed(2)} USD per unit over ${h.n} fills` };
  return { bps: current, reason: `keep: markouts non-negative at the ${floor} bps floor` };
}
