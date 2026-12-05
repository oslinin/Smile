// The taker only approves and fills against the RfqVault it was configured with,
// and approves exactly what the fill can cost.

import { test } from "node:test";
import assert from "node:assert/strict";

import { bestAsk, fillQuote } from "../taker.mjs";

const addr = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const GOOD = addr(0xa1);
const EVIL = addr(0xe7);
const USDC = addr(0xc0);

const board = (agent, rfq, ask) => ({
  agent,
  lp: addr(0x10),
  rfq,
  chainId: 31337,
  quotes: [{ strike: 3000, isCall: true, ask, sigma: 0.78, quote: { maxAmount: `${10n ** 18n}` }, signature: "0x" }],
});

test("bestAsk ignores a board that quotes for another RfqVault", () => {
  // The evil board's Ask is cheaper, and its rfq field points at a contract the board controls.
  const boards = [board("evil", EVIL, 100), board("good", GOOD, 200)];
  assert.equal(bestAsk(boards, 3000, 1, { rfq: GOOD }).agent, "good");
  assert.equal(bestAsk(boards, 3000, 1, { rfq: addr(0x9) }), null, "nothing for an unknown vault");
  // Matching is case-insensitive: an address may come back checksummed.
  assert.equal(bestAsk(boards, 3000, 1, { rfq: GOOD.toUpperCase().replace("0X", "0x") }).agent, "good");
});

test("fillQuote approves exactly the most the taker will pay, not an unlimited allowance", async () => {
  const writes = [];
  const lpPremium = 270_000_000n; // $270
  const fee = 2_700_000n;
  const clients = {
    account: undefined,
    publicClient: {
      async readContract({ functionName }) {
        if (functionName === "fillCost") return [lpPremium, fee];
        if (functionName === "formulaQuote") throw new Error("stale price: formula unavailable");
        throw new Error(`unexpected read ${functionName}`);
      },
      async simulateContract(args) { return { request: args }; },
      async waitForTransactionReceipt() { return { status: "success" }; },
    },
    walletClient: {
      async writeContract(req) {
        writes.push(req);
        return `0x${writes.length.toString(16).padStart(64, "0")}`;
      },
    },
  };
  const quote = { authId: "1", strike: `${3000n * 10n ** 18n}`, maxAmount: `${10n ** 18n}`, premiumPerUnit: "270000000", ttl: "1800000100", nonce: "7" };
  const r = await fillQuote({ clients, rfq: GOOD, usdc: USDC, quote, signature: "0x", units: 1 });

  const approve = writes.find((w) => w.functionName === "approve");
  assert.ok(approve, "an approval was sent");
  assert.equal(approve.address, USDC);
  assert.equal(approve.args[0], GOOD, "approved to the RfqVault only");
  const total = lpPremium + fee;
  const maxPremium = total + (total * 200n) / 10_000n; // the 2% slippage allowance on the fill
  assert.equal(approve.args[1], maxPremium, "allowance is the most the fill can cost");
  assert.equal(r.total, Number(total) / 1e6);
  assert.ok(writes.some((w) => w.functionName === "fill" && w.address === GOOD), "the fill went to the configured vault");
});
