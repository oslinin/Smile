// Delta hedging within a band, with every guardrail enforced in code before
// a transaction is sent. Long ETH: buy WETH with USDC on Uniswap. Short ETH:
// supply USDC to Aave, borrow WETH, sell it on Uniswap. Unwinds go in
// reverse (sell held WETH before shorting; buy back and repay before going
// long). The hedge account is separate from the LP's Smile collateral.

export const DEFAULT_LIMITS = {
  band: 0.1,            // ETH: no trade while |net delta| <= band
  maxHedgeEth: 2,       // largest single hedge trade
  slippageBps: 50,      // minOut tolerance against the oracle price
  minHealthFactor: 1.5, // Aave: deleverage below this
  collateralRatio: 1.6, // USDC supplied per $1 of WETH borrowed (HF ~ 0.85 x 1.6 = 1.36 -> raise to stay above min)
  dailyCostBudgetUsd: 100,
  estCostBps: 40,       // assumed all-in cost (fee + slippage) per trade, for the budget
};

/**
 * Decide the next hedge trade. Pure: no chain access.
 * @returns { action: "none" | "buy" | "sell", eth, reason }
 *   buy  = increase ETH exposure by `eth` (buy WETH, or repay a short)
 *   sell = decrease ETH exposure by `eth` (sell held WETH, or short on Aave)
 */
export function decideHedge({ netDelta, spot, spentTodayUsd = 0, limits = DEFAULT_LIMITS }) {
  if (!Number.isFinite(netDelta) || !(spot > 0)) return { action: "none", eth: 0, reason: "bad inputs" };
  if (Math.abs(netDelta) <= limits.band) return { action: "none", eth: 0, reason: `|delta| ${netDelta.toFixed(3)} inside band ${limits.band}` };
  let eth = Math.min(Math.abs(netDelta), limits.maxHedgeEth);
  const budgetLeft = limits.dailyCostBudgetUsd - spentTodayUsd;
  const costPerEth = (spot * limits.estCostBps) / 1e4;
  if (costPerEth > 0 && eth * costPerEth > budgetLeft) {
    eth = Math.max(0, budgetLeft / costPerEth);
    if (eth < limits.band / 2) return { action: "none", eth: 0, reason: `daily cost budget exhausted ($${spentTodayUsd.toFixed(2)} of $${limits.dailyCostBudgetUsd})` };
  }
  const capped = eth < Math.abs(netDelta) ? ` (capped from ${Math.abs(netDelta).toFixed(3)})` : "";
  return netDelta < 0
    ? { action: "buy", eth, reason: `net delta ${netDelta.toFixed(3)} below -${limits.band}: buy ${eth.toFixed(4)} ETH${capped}` }
    : { action: "sell", eth, reason: `net delta ${netDelta.toFixed(3)} above ${limits.band}: sell ${eth.toFixed(4)} ETH${capped}` };
}

/** minOut for a swap at the oracle price less the slippage tolerance (bigints in token units). */
export function minOut({ amountIn, spot, wethToUsdc, slippageBps }) {
  const keep = 10_000n - BigInt(slippageBps);
  const spotE6 = BigInt(Math.round(spot * 1e6)); // USD with 6 decimals
  if (wethToUsdc) return (amountIn * spotE6 * keep) / (10n ** 18n * 10_000n); // WETH(18) -> USDC(6)
  return (amountIn * 10n ** 18n * keep) / (spotE6 * 10_000n); // USDC(6) -> WETH(18)
}

/**
 * Split a decision into executable legs given the current hedge holdings.
 * held: WETH held (ETH), debt: WETH borrowed on Aave (ETH).
 */
export function planLegs(decision, { held, debt }) {
  const legs = [];
  let rest = decision.eth;
  if (decision.action === "buy") {
    const repay = Math.min(rest, debt); // close the short first
    if (repay > 0) { legs.push({ kind: "buyAndRepay", eth: repay }); rest -= repay; }
    if (rest > 1e-12) legs.push({ kind: "buy", eth: rest });
  } else if (decision.action === "sell") {
    const sell = Math.min(rest, held); // sell long hedge first
    if (sell > 0) { legs.push({ kind: "sell", eth: sell }); rest -= sell; }
    if (rest > 1e-12) legs.push({ kind: "borrowAndSell", eth: rest });
  }
  return legs;
}

/** USDC (6 dec) to supply so that borrowing `eth` keeps HF >= minHealthFactor with a 10% cushion. */
export function collateralForShort({ eth, spot, liqThreshold = 0.85, minHealthFactor }) {
  const usd = (eth * spot * minHealthFactor * 1.1) / liqThreshold;
  return BigInt(Math.ceil(usd * 1e6));
}
