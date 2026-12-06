import { test } from "node:test";
import assert from "node:assert/strict";
import { saucerQuote, SAUCERSWAP_TESTNET as ss } from "../lib/venues.mjs";

const T = { tokenIn: "0x0000000000000000000000000000000000000001", tokenOut: "0x0000000000000000000000000000000000000002", amountIn: 10n };
const client = (pool, out) => ({
  readContract: async () => pool,
  simulateContract: async () => { if (out instanceof Error) throw out; return { result: [out, 0n, 0, 0n] }; },
});

test("saucerQuote: no pool, no liquidity, a quote, and an RPC error that never throws", async () => {
  assert.match((await saucerQuote(client("0x0000000000000000000000000000000000000000"), ss, T)).reason, /no pool/);
  assert.equal((await saucerQuote(client("0x00000000000000000000000000000000000000aa", 0n), ss, T)).ok, false);
  const q = await saucerQuote(client("0x00000000000000000000000000000000000000aa", 7n), ss, T);
  assert.equal(q.ok, true); assert.equal(q.amountOut, 7n);
  const e = await saucerQuote(client("0x00000000000000000000000000000000000000aa", new Error("boom")), ss, T);
  assert.equal(e.ok, false); assert.match(e.reason, /boom/);
});
