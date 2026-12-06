import { test } from "node:test";
import assert from "node:assert/strict";
import { bsPrice, greeks } from "../lib/pricing.mjs";

const T30 = 30 / 365;
// python3 (math.erf Black-Scholes, r = 0): the plan's illustrative numbers.
test("30-day ATM call matches python within the A&S CDF error", () => {
  assert.ok(Math.abs(bsPrice(3000, 3000, T30, 0.78, true) - 267.08) < 0.01);
  assert.ok(Math.abs(bsPrice(3000, 3000, T30, 0.8, true) - 273.9) < 0.01);
  assert.ok(Math.abs(bsPrice(3000, 3000, T30, 0.82, true) - 280.71) < 0.01);
});

test("put-call parity (r = 0)", () => {
  const c = bsPrice(3000, 2800, T30, 0.8, true), p = bsPrice(3000, 2800, T30, 0.8, false);
  assert.ok(Math.abs(c - p - (3000 - 2800)) < 1e-9);
});

test("Greeks agree with finite differences", () => {
  const S = 3000, K = 3100, s = 0.8, h = 0.5;
  for (const isCall of [true, false]) {
    const g = greeks(S, K, T30, s, isCall);
    const fd = (bsPrice(S + h, K, T30, s, isCall) - bsPrice(S - h, K, T30, s, isCall)) / (2 * h);
    assert.ok(Math.abs(g.delta - fd) < 1e-4, `delta ${g.delta} vs ${fd}`);
    const gm = (bsPrice(S + h, K, T30, s, isCall) - 2 * bsPrice(S, K, T30, s, isCall) + bsPrice(S - h, K, T30, s, isCall)) / (h * h);
    assert.ok(Math.abs(g.gamma - gm) < 1e-5);
    const vg = (bsPrice(S, K, T30, s + 0.005, isCall) - bsPrice(S, K, T30, s - 0.005, isCall));
    assert.ok(Math.abs(g.vega - vg) < 1e-3);
  }
  assert.ok(Math.abs(greeks(3000, 3000, T30, 0.78, true).delta - 0.5445) < 1e-3, "ATM delta about 0.545");
});

test("expired option: intrinsic and step delta", () => {
  assert.deepEqual(greeks(3100, 3000, 0, 0.8, true), { price: 100, delta: 1, gamma: 0, vega: 0, theta: 0 });
  assert.equal(greeks(2900, 3000, 0, 0.8, true).delta, 0);
});
