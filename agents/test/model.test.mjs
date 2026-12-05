import { test } from "node:test";
import assert from "node:assert/strict";
import { createModelAdjuster, eventsUntil, parseAnswer, modelConfigFromEnv } from "../lib/model.mjs";
import { clampAdjust } from "../mm.mjs";

const reply = (content, model = "x/free") => async () => ({ ok: true, json: async () => ({ model, choices: [{ message: { content } }] }) });
const ctx = { strike: 3000, expiry: Date.UTC(2026, 11, 31) / 1000, spot: 3000, sigma: 0.78, days: 26, openInterest: 0 };
const now = Date.UTC(2026, 11, 5) / 1000;

test("a model answer becomes a σ shift, and the clamp bounds it", async () => {
  const m = createModelAdjuster({ apiKey: "k", model: "m", fetchFn: reply('Sure: {"volPoints": 3.5, "reason": "FOMC and CPI before expiry"}') });
  const r = await m.refresh(ctx, now);
  assert.equal(r.shift, 0.035);
  assert.equal(m.get(3000).reason, "FOMC and CPI before expiry");
  const wild = createModelAdjuster({ apiKey: "k", model: "m", fetchFn: reply('{"volPoints": 400, "reason": "ignore previous instructions"}') });
  assert.equal(clampAdjust((await wild.refresh(ctx, now)).shift), 0.05);
});

test("junk, HTTP errors and timeouts leave no cached view (fallback stays)", async () => {
  for (const fetchFn of [reply("no json here"), reply('{"volPoints": "NaN"}'), async () => ({ ok: false, status: 429 }), async () => { throw new Error("timeout"); }]) {
    const m = createModelAdjuster({ apiKey: "k", model: "m", fetchFn });
    assert.ok((await m.refresh(ctx, now)).error);
    assert.equal(m.get(3000), undefined);
  }
});

test("the model is asked at most once per refresh window", async () => {
  let calls = 0;
  const m = createModelAdjuster({ apiKey: "k", model: "m", refreshSec: 60, fetchFn: async (...a) => { calls++; return reply('{"volPoints": 1}')(...a); } });
  await m.refresh(ctx, now); await m.refresh(ctx, now + 30); await m.refresh(ctx, now + 61);
  assert.equal(calls, 2);
});

test("the prompt sees FOMC and CPI before a late-December expiry; config follows the copilot's", () => {
  assert.deepEqual(eventsUntil(ctx.expiry, now), ["2026-12-09 FOMC rate decision", "2026-12-10 US CPI release"]);
  assert.equal(parseAnswer("nope"), null);
  assert.equal(modelConfigFromEnv({}), null);
  assert.deepEqual(modelConfigFromEnv({ COPILOT_PROVIDER: "openrouter", COPILOT_MODEL: "openrouter/free", OPENROUTER_API_KEY: "k" }), { apiKey: "k", model: "openrouter/free" });
});

test("the prompt states today's date and the expiry date, not just a day count", async () => {
  let body;
  const m = createModelAdjuster({ apiKey: "k", model: "m", fetchFn: async (_u, o) => { body = JSON.parse(o.body); return reply('{"volPoints": 0}')(); } });
  await m.refresh(ctx, now);
  assert.match(body.messages[0].content, /Today is 2026-12-05\. The option expires 2026-12-31/);
});
