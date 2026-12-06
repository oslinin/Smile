// Book risk: option positions (signed units; negative = the agent is short)
// plus the hedge account's ETH (WETH held minus WETH borrowed on Aave).

import { greeks, yearsUntil } from "./pricing.mjs";

/**
 * @param positions [{ strike, expiry, isCall, units }]  units in options (1 = one ETH of notional)
 * @param hedgeEth  net ETH in the hedge account (held - borrowed)
 * @param sigmaFor  (strike, expiry) => σ
 * @returns { delta, gamma, vega, theta, optionDelta, hedgeEth } (delta in ETH)
 */
export function bookRisk({ positions, hedgeEth = 0, spot, now, sigmaFor }) {
  let optionDelta = 0, gamma = 0, vega = 0, theta = 0;
  for (const p of positions) {
    if (!p.units) continue;
    const g = greeks(spot, p.strike, yearsUntil(p.expiry, now), sigmaFor(p.strike, p.expiry), p.isCall);
    optionDelta += p.units * g.delta;
    gamma += p.units * g.gamma;
    vega += p.units * g.vega;
    theta += p.units * g.theta;
  }
  return { delta: optionDelta + hedgeEth, optionDelta, hedgeEth, gamma, vega, theta };
}

/** Add a fill to the position list (the agent sold `units`, so it is short). */
export function applyFill(positions, { strike, expiry, isCall, units }) {
  const p = positions.find((x) => x.strike === strike && x.expiry === expiry && x.isCall === isCall);
  if (p) p.units -= units;
  else positions.push({ strike, expiry, isCall, units: -units });
  return positions;
}

/** Net short option units at a strike (for inventory skew); positive = short. */
export const shortUnitsAt = (positions, strike, isCall) =>
  -positions.filter((p) => p.strike === strike && p.isCall === isCall).reduce((s, p) => s + p.units, 0);

/** Add a purchase (the agent bought `units`, so it is long). */
export function applyPurchase(positions, { strike, expiry, isCall, units }) {
  const p = positions.find((x) => x.strike === strike && x.expiry === expiry && x.isCall === isCall);
  if (p) p.units += units;
  else positions.push({ strike, expiry, isCall, units });
  return positions;
}
