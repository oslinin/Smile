// Black-Scholes and Greeks for the agents. The price itself is the keeper's
// port (A&S 26.2.17 normal CDF, r = 0, T = seconds / 365 days), the same
// math as the on-chain BlackScholes library and frontend/lib/options.ts, so
// an agent's fair value and Smile's formula agree to the cent at equal σ.

import { bsPrice, normCdf, smileSigma, YEAR_SECONDS, ALPHA } from "../../keeper/markouts-lib.mjs";

export { bsPrice, normCdf, smileSigma, YEAR_SECONDS, ALPHA };

const SQRT_2PI = Math.sqrt(2 * Math.PI);
const npdf = (x) => Math.exp((-x * x) / 2) / SQRT_2PI;

/**
 * Price and Greeks of one option unit, in USD.
 * delta: per $1 of spot; gamma: per $1; vega: per vol point (0.01 of σ);
 * theta: per day. At or after expiry (or σ·√T ~ 0) only intrinsic and the
 * step delta remain.
 */
export function greeks(spot, strike, tYears, sigma, isCall) {
  const price = bsPrice(spot, strike, tYears, sigma, isCall);
  const v = sigma * Math.sqrt(Math.max(tYears, 0));
  if (!(v >= 1e-12) || !(spot > 0) || !(strike > 0)) {
    const itm = isCall ? spot > strike : spot < strike;
    return { price, delta: itm ? (isCall ? 1 : -1) : 0, gamma: 0, vega: 0, theta: 0 };
  }
  const d1 = (Math.log(spot / strike) + (v * v) / 2) / v;
  const nd1 = npdf(d1);
  const delta = isCall ? normCdf(d1) : normCdf(d1) - 1;
  const gamma = nd1 / (spot * v);
  const vega = (spot * nd1 * Math.sqrt(tYears)) / 100;
  const theta = -(spot * nd1 * sigma) / (2 * Math.sqrt(tYears)) / 365;
  return { price, delta, gamma, vega, theta };
}

export const yearsUntil = (expiry, now) => Math.max(expiry - now, 0) / YEAR_SECONDS;
