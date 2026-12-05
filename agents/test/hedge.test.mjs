import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_LIMITS, decideHedge, planLegs, minOut, collateralForShort } from "../lib/hedge.mjs";
import { bookRisk, applyFill } from "../lib/risk.mjs";
import { clampAdjust, fallbackAdjust } from "../mm.mjs";

const L = { ...DEFAULT_LIMITS, band: 0.1, maxHedgeEth: 2, dailyCostBudgetUsd: 100, estCostBps: 40 };

test("no trade inside the band; trade back to zero outside, with the right sign", () => {
  assert.equal(decideHedge({ netDelta: 0.09, spot: 3000, limits: L }).action, "none");
  const short = decideHedge({ netDelta: -0.545, spot: 3000, limits: L });
  assert.equal(short.action, "buy"); assert.ok(Math.abs(short.eth - 0.545) < 1e-12);
  const long = decideHedge({ netDelta: 0.6, spot: 3000, limits: L });
  assert.equal(long.action, "sell");
});

test("max size and daily cost budget", () => {
  assert.equal(decideHedge({ netDelta: -5, spot: 3000, limits: L }).eth, 2);
  const tight = decideHedge({ netDelta: -1, spot: 3000, spentTodayUsd: 95, limits: L }); // $5 left at $12/ETH
  assert.ok(Math.abs(tight.eth - 5 / 12) < 1e-9);
  assert.equal(decideHedge({ netDelta: -1, spot: 3000, spentTodayUsd: 100, limits: L }).action, "none");
  assert.equal(decideHedge({ netDelta: NaN, spot: 3000, limits: L }).action, "none");
});

test("legs: unwind before adding the opposite position", () => {
  assert.deepEqual(planLegs({ action: "sell", eth: 1 }, { held: 0.4, debt: 0 }), [{ kind: "sell", eth: 0.4 }, { kind: "borrowAndSell", eth: 0.6 }]);
  assert.deepEqual(planLegs({ action: "buy", eth: 1 }, { held: 0, debt: 0.25 }), [{ kind: "buyAndRepay", eth: 0.25 }, { kind: "buy", eth: 0.75 }]);
});

test("minOut at the oracle price less slippage; Aave collateral keeps the health factor", () => {
  assert.equal(minOut({ amountIn: 10n ** 18n, spot: 3000, wethToUsdc: true, slippageBps: 50 }), 2985_000_000n);
  assert.equal(minOut({ amountIn: 3000_000_000n, spot: 3000, wethToUsdc: false, slippageBps: 50 }), 995_000_000_000_000_000n);
  const c = Number(collateralForShort({ eth: 1, spot: 3000, minHealthFactor: 1.5 })) / 1e6;
  assert.ok((c * 0.85) / 3000 >= 1.5 * 1.1 - 1e-9, "HF at least 1.65 right after borrowing");
});

test("book risk: one short ATM call is about -0.545 ETH; the hedge offsets it", () => {
  const now = 1_800_000_000, expiry = now + 30 * 86400;
  const pos = applyFill([], { strike: 3000, expiry, isCall: true, units: 1 });
  const r = bookRisk({ positions: pos, spot: 3000, now, sigmaFor: () => 0.78 });
  assert.ok(Math.abs(r.delta + 0.5445) < 1e-3);
  assert.ok(Math.abs(bookRisk({ positions: pos, hedgeEth: 0.5445, spot: 3000, now, sigmaFor: () => 0.78 }).delta) < 1e-3);
});

test("persona B: the model's adjustment cannot escape its clamp", () => {
  for (const x of [1e9, -1e9, NaN, Infinity]) assert.ok(Math.abs(clampAdjust(x)) <= 0.05);
  assert.equal(clampAdjust(NaN), 0);
  assert.ok(Math.abs(clampAdjust(fallbackAdjust({ openInterest: 0 })) - 0.04) < 1e-12, "default view: +4 vol points (78% -> 82%)");
});

test("a purchase makes the agent long: delta flips sign, so the hedge is a short", async () => {
  const { applyPurchase } = await import("../lib/risk.mjs");
  const now = 1_800_000_000, expiry = now + 30 * 86400;
  const pos = applyPurchase([], { strike: 3000, expiry, isCall: true, units: 1 });
  const r = bookRisk({ positions: pos, spot: 3000, now, sigmaFor: () => 0.82 });
  assert.ok(Math.abs(r.delta - 0.5468) < 1e-3);
  assert.equal(decideHedge({ netDelta: r.delta, spot: 3000, limits: L }).action, "sell");
});
