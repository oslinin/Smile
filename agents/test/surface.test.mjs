import { test } from "node:test";
import assert from "node:assert/strict";
import { fitSmile, fitOnchainSmile, hookCalibration, sigmaFromFit, parseInstrument, surfaceFromDeribit, surfaceFromFixture, fitFor, SIGMA_MIN } from "../lib/surface.mjs";
import { readFileSync } from "node:fs";

test("fitSmile recovers known parameters", () => {
  const pts = [-0.4, -0.2, 0, 0.15, 0.3, 0.45].map((k) => ({ k, iv: 0.78 - 0.1 * k + 0.9 * k * k }));
  const f = fitSmile(pts);
  assert.ok(Math.abs(f.a - 0.78) < 1e-9 && Math.abs(f.b + 0.1) < 1e-9 && Math.abs(f.c - 0.9) < 1e-9);
  assert.ok(f.rmse < 1e-12);
});

test("sigmaFromFit clamps and is NaN-safe", () => {
  assert.equal(sigmaFromFit({ a: -1, b: 0, c: 0 }, 3000, 3000), SIGMA_MIN);
  assert.ok(Number.isNaN(sigmaFromFit({ a: NaN, b: 0, c: 0 }, 3000, 3000)));
});

test("parseInstrument and Deribit grouping (OTM only)", () => {
  assert.deepEqual(parseInstrument("ETH-27DEC26-3000-C"), { expiry: Date.UTC(2026, 11, 27, 8) / 1000, strike: 3000, isCall: true });
  assert.equal(parseInstrument("BTC-27DEC26-3000-C"), null);
  const rows = [2600, 2800, 3000, 3200, 3400].flatMap((K) => [
    { instrument_name: `ETH-27DEC26-${K}-C`, mark_iv: 80 + (K - 3000) / 100, underlying_price: 3000 },
    { instrument_name: `ETH-27DEC26-${K}-P`, mark_iv: 80 + (3000 - K) / 50, underlying_price: 3000 },
  ]);
  const s = surfaceFromDeribit(rows, Date.UTC(2026, 11, 1) / 1000);
  assert.equal(s.expiries.length, 1);
  assert.equal(s.expiries[0].fit.n, 5, "3 OTM calls (K >= S) + 2 OTM puts");
});

test("fixture surface: ATM 30-day sigma about 78%", () => {
  const fx = JSON.parse(readFileSync(new URL("../fixtures/deribit-eth-synthetic.json", import.meta.url)));
  assert.match(fx.source, /synthetic/);
  const now = 1_800_000_000;
  const s = surfaceFromFixture(fx, now);
  const sig = sigmaFromFit(fitFor(s, now + 30 * 86400), 3000, 3000);
  assert.ok(Math.abs(sig - 0.78) < 0.005, `got ${sig}`);
});

test("fitOnchainSmile: exact when the market has alpha = 2; fixture miss recorded", () => {
  const pts = [-0.4, -0.2, 0, 0.15, 0.3].map((k) => ({ k, iv: 0.75 * (1 + 2 * k * k - 0.12 * k) }));
  const f = fitOnchainSmile(pts);
  assert.ok(Math.abs(f.sigma - 0.75) < 1e-9 && Math.abs(f.beta + 0.12) < 1e-9 && f.maxErr < 1e-12);
  // The 30-day fixture: the values test/SurfaceCalibration.t.sol hard-codes.
  const fx = JSON.parse(readFileSync(new URL("../fixtures/deribit-eth-synthetic.json", import.meta.url)));
  const e = fx.expiries.find((x) => x.days === 30);
  const g = fitOnchainSmile(e.marks.map((m) => ({ k: Math.log(m.strike / fx.spot), iv: m.iv })));
  assert.ok(Math.abs(g.sigma - 0.73887) < 5e-6 && Math.abs(g.beta + 0.14696) < 5e-6, JSON.stringify(g));
  assert.ok(g.maxErr > 0.05 && g.maxErr < 0.06, "alpha = 2 misses by ~5.7 vol points");
});

test("hookCalibration: sigma per bucket, beta and alpha from the 30-day fit", () => {
  const fx = JSON.parse(readFileSync(new URL("../fixtures/deribit-eth-synthetic.json", import.meta.url)));
  const c = hookCalibration(surfaceFromFixture(fx, 1_800_000_000));
  // The values test/SurfaceCalibration.t.sol calibrates the hook with.
  assert.deepEqual(c.sigmas.map((x) => +x.toFixed(5)), [0.82017, 0.82017, 0.77966, 0.75152]);
  assert.equal(+c.beta.toFixed(4), -0.1273);
  assert.equal(+c.alpha.toFixed(5), 1.16981);
});
