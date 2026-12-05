// Volatility surface: one quadratic smile per expiry in log-moneyness,
//   iv(k) = a + b k + c k^2,   k = ln(K / S),
// fitted by least squares to Deribit option marks (out-of-the-money calls
// and puts). Live data comes from Deribit's public API when reachable; else
// a recorded fixture (agents/fixtures/deribit-eth-synthetic.json, synthetic).

import { readFile } from "node:fs/promises";

const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
export const SIGMA_MIN = 0.05;
export const SIGMA_MAX = 5;

/** Least-squares fit of iv = a + b k + c k^2 to points [{ k, iv }]. */
export function fitSmile(points) {
  const pts = points.filter((p) => Number.isFinite(p.k) && Number.isFinite(p.iv) && p.iv > 0);
  if (pts.length === 0) throw new Error("fitSmile: no points");
  if (pts.length < 3) {
    const a = pts.reduce((s, p) => s + p.iv, 0) / pts.length;
    return { a, b: 0, c: 0, n: pts.length, rmse: 0 };
  }
  // Normal equations for [a b c].
  const S = [0, 0, 0, 0, 0];
  const T = [0, 0, 0];
  for (const { k, iv } of pts) {
    let kp = 1;
    for (let i = 0; i < 5; i++) { S[i] += kp; kp *= k; }
    T[0] += iv; T[1] += iv * k; T[2] += iv * k * k;
  }
  const M = [[S[0], S[1], S[2]], [S[1], S[2], S[3]], [S[2], S[3], S[4]]];
  const [a, b, c] = solve3(M, T);
  const rmse = Math.sqrt(pts.reduce((s, p) => s + (a + b * p.k + c * p.k * p.k - p.iv) ** 2, 0) / pts.length);
  return { a, b, c, n: pts.length, rmse };
}

/**
 * Fit the on-chain smile, iv = σ (1 + α k² + β k) with α fixed (SmilePremiumLib.ALPHA = 2),
 * to points [{ k, iv }]: least squares in u = σ and v = σβ over iv = u (1 + α k²) + v k.
 * Returns the hook's σ (sigmaBuckets) and β (setBeta), plus the worst per-point error.
 */
export function fitOnchainSmile(points, alpha = 2) {
  let suu = 0, suv = 0, svv = 0, sy1 = 0, sy2 = 0;
  for (const { k, iv } of points) {
    const x1 = 1 + alpha * k * k;
    suu += x1 * x1; suv += x1 * k; svv += k * k; sy1 += x1 * iv; sy2 += k * iv;
  }
  const d = suu * svv - suv * suv;
  if (Math.abs(d) < 1e-18) throw new Error("fitOnchainSmile: singular");
  const sigma = (sy1 * svv - suv * sy2) / d;
  const beta = (suu * sy2 - suv * sy1) / d / sigma;
  const maxErr = Math.max(...points.map(({ k, iv }) => Math.abs(sigma * (1 + alpha * k * k + beta * k) - iv)));
  return { sigma, beta, maxErr };
}

/**
 * Hook parameters from a fitted surface, for OptionPricingHook.calibrate: the on-chain smile
 * σ_tenor (1 + α k² + β k) is the agents' quadratic with σ = a, β = b / a, α = c / a.
 * σ per tenor bucket ([0,7d) [7d,30d) [30d,90d) [90d,∞)) is `a` of the listed expiry nearest the
 * bucket's start; β and α (global) come from the expiry nearest 30 days.
 */
export function hookCalibration(surface) {
  const days = (e) => (e.expiry - surface.asOf) / 86400;
  const near = (d) => surface.expiries.reduce((b, e) => (Math.abs(days(e) - d) < Math.abs(days(b) - d) ? e : b));
  const ref = near(30).fit;
  return { sigmas: [0, 7, 30, 90].map((d) => near(d).fit.a), beta: ref.b / ref.a, alpha: ref.c / ref.a };
}

function solve3(M, y) {
  const det = (m) =>
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
    m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
    m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const d = det(M);
  if (Math.abs(d) < 1e-18) throw new Error("fitSmile: singular");
  return [0, 1, 2].map((col) => det(M.map((row, i) => row.map((v, j) => (j === col ? y[i] : v)))) / d);
}

/** σ for strike K at spot S from a fit, clamped to [SIGMA_MIN, SIGMA_MAX]. */
export function sigmaFromFit(fit, spot, strike) {
  const k = Math.log(strike / spot);
  const s = fit.a + fit.b * k + fit.c * k * k;
  if (!Number.isFinite(s)) return NaN;
  return Math.min(SIGMA_MAX, Math.max(SIGMA_MIN, s));
}

/** Parse a Deribit instrument name like ETH-27DEC26-3000-C. */
export function parseInstrument(name) {
  const m = /^ETH-(\d{1,2})([A-Z]{3})(\d{2})-(\d+)-([CP])$/.exec(name);
  if (!m) return null;
  const expiry = Date.UTC(2000 + Number(m[3]), MONTHS[m[2]], Number(m[1]), 8) / 1000; // Deribit expires 08:00 UTC
  return { expiry, strike: Number(m[4]), isCall: m[5] === "C" };
}

/** Build a surface from Deribit book summaries (get_book_summary_by_currency). */
export function surfaceFromDeribit(rows, now) {
  const spot = rows.find((r) => r.underlying_price > 0)?.underlying_price;
  if (!(spot > 0)) throw new Error("deribit: no underlying price");
  const byExpiry = new Map();
  for (const r of rows) {
    const ins = parseInstrument(r.instrument_name);
    if (!ins || !(r.mark_iv > 0) || ins.expiry <= now) continue;
    const otm = ins.isCall ? ins.strike >= spot : ins.strike < spot;
    if (!otm) continue;
    if (!byExpiry.has(ins.expiry)) byExpiry.set(ins.expiry, []);
    byExpiry.get(ins.expiry).push({ k: Math.log(ins.strike / spot), iv: r.mark_iv / 100 });
  }
  const expiries = [...byExpiry.entries()]
    .filter(([, pts]) => pts.length >= 3)
    .map(([expiry, pts]) => ({ expiry, fit: fitSmile(pts) }))
    .sort((x, y) => x.expiry - y.expiry);
  if (expiries.length === 0) throw new Error("deribit: no usable expiries");
  return { source: "deribit", spot, asOf: now, expiries };
}

/** Build a surface from the fixture format: { spot, asOf, expiries: [{ days, marks: [{ strike, iv }] }] }. */
export function surfaceFromFixture(fx, now) {
  const expiries = fx.expiries.map((e) => ({
    expiry: now + Math.round(e.days * 86400),
    fit: fitSmile(e.marks.map((m) => ({ k: Math.log(m.strike / fx.spot), iv: m.iv }))),
  }));
  return { source: `fixture (${fx.source})`, spot: fx.spot, asOf: now, expiries };
}

/** The fit for `expiry`: the nearest listed expiry (no term interpolation). */
export function fitFor(surface, expiry) {
  let best = surface.expiries[0];
  for (const e of surface.expiries) if (Math.abs(e.expiry - expiry) < Math.abs(best.expiry - expiry)) best = e;
  return best.fit;
}

/** Live Deribit if reachable within timeoutMs, else the fixture. */
export async function loadSurface({ fixturePath, live = true, timeoutMs = 4000, now = Math.floor(Date.now() / 1000), fetchImpl = globalThis.fetch } = {}) {
  if (live && fetchImpl) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), timeoutMs);
      const res = await fetchImpl("https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=ETH&kind=option", { signal: ctl.signal });
      clearTimeout(t);
      if (res.ok) return surfaceFromDeribit((await res.json()).result, now);
    } catch {
      // fall through to the fixture
    }
  }
  const fx = JSON.parse(await readFile(fixturePath, "utf8"));
  return surfaceFromFixture(fx, now);
}
