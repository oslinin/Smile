import { test } from "node:test";
import assert from "node:assert/strict";
import { openInterestSource, subgraphOpenInterest } from "../lib/oi.mjs";
import { clampAdjust, fallbackAdjust } from "../mm.mjs";

const gql = (instruments) => async (_url, opts) => ({ ok: true, json: async () => ({ data: { instruments }, query: JSON.parse(opts.body).query }) });
const E18 = 10n ** 18n;

test("subgraph open interest: instruments of one strike (several ranges) are summed", async () => {
  let query;
  const m = await subgraphOpenInterest("http://sg", 1799072589, async (u, o) => { query = JSON.parse(o.body).query; return gql([
    { strike: String(3000n * E18), openInterest: String(15n * E18 / 10n) },
    { strike: String(3000n * E18), openInterest: String(E18) },
    { strike: String(3200n * E18), openInterest: String(E18 / 2n) },
  ])(u, o); });
  assert.deepEqual([...m], [[3000, 2.5], [3200, 0.5]]);
  assert.match(query, /expiry: "1799072589", isCall: true/);
});

test("a subgraph outage falls back to RfqVault's events; GraphQL errors count as outages", async () => {
  const errors = async () => ({ ok: true, json: async () => ({ errors: [{ message: "indexing error" }] }) });
  const fakeClient = { getLogs: async () => [] };
  const src = openInterestSource({ subgraphUrl: "http://sg", publicClient: fakeClient, rfq: "0x0000000000000000000000000000000000000001", fetchFn: errors });
  const r = await src(1);
  assert.equal(r.source, "rfq-events");
  assert.equal(r.byStrike.size, 0);
  const ok = await openInterestSource({ subgraphUrl: "http://sg", publicClient: fakeClient, fetchFn: gql([]) })(1);
  assert.equal(ok.source, "subgraph");
});

test("B's deterministic view rises 0.5 vol point per option of market open interest, capped", () => {
  assert.ok(Math.abs(fallbackAdjust({ openInterest: 0 }) - 0.04) < 1e-12);
  assert.ok(Math.abs(fallbackAdjust({ openInterest: 2 }) - 0.05) < 1e-12);
  assert.ok(Math.abs(fallbackAdjust({ openInterest: 100 }) - 0.06) < 1e-12, "capped at +2 points of OI");
  assert.equal(clampAdjust(fallbackAdjust({ openInterest: 100 })), 0.05, "and the ±5 clamp still binds");
  assert.ok(Math.abs(fallbackAdjust({ openInterest: -3 }) - 0.04) < 1e-12);
});
