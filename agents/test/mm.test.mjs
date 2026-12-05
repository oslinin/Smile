// Market-maker agent control flow, with a fake chain behind the agent's clients.
// Every read and write the agent makes goes through the fake, so each path the
// review found (health check, expiry, hedge bookkeeping, restart, CLI config)
// runs without a node.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { encodeAbiParameters, encodeEventTopics } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import * as mm from "../mm.mjs";
import { RFQ_ABI } from "../lib/chain.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WAD = 10n ** 18n;
const DAY = 86400;
const NOW = 1_800_000_000;
const EXPIRY = NOW + 30 * DAY;
const LP_KEY = `0x${"11".repeat(32)}`;
const HEDGE_KEY = `0x${"22".repeat(32)}`;
const addr = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const ADDR = { rfq: addr(0xf001), aqua: addr(0xf002), usdc: addr(0xf003), weth: addr(0xf004), oracle: addr(0xf005), router: addr(0xf006), aavePool: addr(0xf007) };
const FIXTURE = join(HERE, "..", "fixtures", "deribit-eth-synthetic.json");

/** A chain stand-in: spot and Aave health factor are set by the test, writes are recorded. */
function fakeChain({ spot = 3000, updatedAt = NOW, hf = 2, logs = [], fail = [] } = {}) {
  const chain = { spot, updatedAt, hf, logs, fail: new Set(fail), balances: new Map(), writes: [], block: 1000n };
  const publicClient = {
    async getBlockNumber() { return chain.block; },
    async getLogs() { return chain.logs; },
    async readContract({ address, functionName }) {
      switch (functionName) {
        case "latestRoundData": return [1n, BigInt(Math.round(chain.spot * 1e8)), 0n, BigInt(chain.updatedAt), 1n];
        case "decimals": return 8;
        case "getUserAccountData": return [0n, 0n, 0n, 0n, 0n, BigInt(Math.round(chain.hf * 1e18))];
        case "balanceOf": return chain.balances.get(address.toLowerCase()) ?? 0n;
        case "bookOf": return { usdc: 0n, weth: chain.bookWeth ?? 0n, settled: false, settlementPrice: 0n };
        default: throw new Error(`fake chain: unexpected read ${functionName}`);
      }
    },
    async simulateContract(args) { return { request: args }; },
    async waitForTransactionReceipt() { return { status: "success", blockNumber: chain.block }; },
  };
  const walletClient = {
    async writeContract(req) {
      if (chain.fail.has(req.functionName)) throw new Error(`reverted: ${req.functionName}`);
      if (req.functionName === "exactInputSingle") {
        const p = req.args[0];
        const k = p.tokenOut.toLowerCase();
        chain.balances.set(k, (chain.balances.get(k) ?? 0n) + p.amountOutMinimum);
      }
      if (req.functionName === "swap" && req.args[2] === false) chain.bookWeth = (chain.bookWeth ?? 0n) + req.args[4]; // book: USDC -> WETH
      chain.writes.push(req.functionName);
      return `0x${chain.writes.length.toString(16).padStart(64, "0")}`;
    },
  };
  const makeClients = (_rpc, _chainId, key) => ({ publicClient, walletClient, account: privateKeyToAccount(key) });
  return { chain, makeClients };
}

function makeAgent(fake, over = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mm-test-"));
  return mm.createAgent({
    name: "test-A",
    persona: "A",
    rpcUrl: "http://unused.invalid",
    chainId: 31337,
    lpKey: LP_KEY,
    hedgeKey: HEDGE_KEY,
    makeClients: fake.makeClients,
    addresses: { rfq: ADDR.rfq, aqua: ADDR.aqua, usdc: ADDR.usdc, weth: ADDR.weth, oracle: ADDR.oracle, router: ADDR.router, aavePool: ADDR.aavePool },
    authId: 1,
    expiry: EXPIRY,
    range: { strikeMin: 2500, strikeMax: 3500, capacityWeth: 2 },
    strikes: [3000],
    halfSpread: 0.006,
    fixturePath: FIXTURE,
    liveData: false,
    logPath: join(dir, "agent.jsonl"),
    echo: false,
    ...over,
  });
}

test("the Aave health floor is checked on a tick that makes no trade", async () => {
  const fake = fakeChain({ hf: 1.2 });
  const agent = makeAgent(fake);
  await agent.start();
  // Held and borrowed WETH net to zero: inside the band, so the delta logic does nothing.
  agent.state.hedge = { held: 0.5, debt: 0.5 };
  const r = await agent.tick(NOW);
  assert.equal(r.hedge.decision.action, "none");
  assert.ok(fake.chain.writes.includes("repay"), `deleverage ran, writes: ${fake.chain.writes}`);
  assert.ok(agent.state.hedge.debt < 0.5, "debt was reduced");
});

test("after expiry the agent trades nothing on the settled options' delta, and withdraws its quotes", async () => {
  const fake = fakeChain({ spot: 3200 });
  const agent = makeAgent(fake);
  await agent.start();
  const before = await agent.tick(NOW);
  assert.ok(before.quotes.length > 0, "quotes while the options are live");
  agent.state.positions.push({ strike: 3000, expiry: EXPIRY, isCall: true, units: -2 });
  const r = await agent.tick(EXPIRY + 3600);
  assert.equal(r.hedge.decision.action, "none", "no hedge trade on settled options");
  assert.equal(fake.chain.writes.filter((w) => w === "exactInputSingle").length, 0, "no swap after expiry");
  assert.deepEqual(agent.state.quotes, []);
});

test("after expiry the agent flattens the hedge's own ETH, and nothing on the settled option delta", async () => {
  const fake = fakeChain({ spot: 3200 });
  const agent = makeAgent(fake);
  await agent.start();
  agent.state.positions.push({ strike: 3000, expiry: EXPIRY, isCall: true, units: -2 });
  agent.state.hedge = { held: 1, debt: 0 }; // 1 ETH bought while the options were live
  fake.chain.balances.set(ADDR.weth.toLowerCase(), 10n ** 18n); // ...and in the wallet: a sale is capped at the balance
  const r = await agent.tick(EXPIRY + 3600);
  assert.equal(r.hedge.decision.action, "sell", "only the hedge's 1 ETH is netted, not the -2 option delta");
  assert.equal(fake.chain.writes.filter((w) => w === "exactInputSingle").length, 1, "one sale of the hedge's ETH");
  assert.ok(Math.abs(agent.state.hedge.held) < 1e-9, `hedge flat (${agent.state.hedge.held})`);
});

test("a borrow whose sale reverts leaves the recorded hedge matching the wallet and Aave", async () => {
  const fake = fakeChain({ spot: 3000, fail: ["exactInputSingle"] });
  const agent = makeAgent(fake);
  await agent.start();
  // A long call: net delta about +0.5 ETH, so the agent sells ETH by borrowing on Aave.
  agent.state.positions.push({ strike: 3000, expiry: EXPIRY, isCall: true, units: 1 });
  const r = await agent.tick(NOW);
  assert.ok(r.error, "the sale reverted and the tick reported it");
  assert.ok(agent.state.hedge.debt > 0, "the Aave borrow happened");
  assert.equal(agent.state.hedge.held - agent.state.hedge.debt, 0, "borrowed WETH in the wallet offsets the debt");
});

test("WETH bought to repay a short stays recorded when the repayment reverts", async () => {
  const fake = fakeChain({ spot: 3000, fail: ["repay"] });
  const agent = makeAgent(fake);
  await agent.start();
  agent.state.hedge = { held: 0, debt: 1 }; // short 1 ETH on Aave, no options: the delta says buy
  const r = await agent.tick(NOW);
  assert.ok(r.error, "the repayment reverted");
  assert.equal(agent.state.hedge.debt, 1, "debt not reduced by a repayment that reverted");
  assert.ok(agent.state.hedge.held > 0, `the WETH bought is recorded as held (${agent.state.hedge.held})`);
});

test("a restart rebuilds the short book from chain events and the hedge from the log", async () => {
  const buyer = addr(0xb0b);
  const topics = encodeEventTopics({ abi: RFQ_ABI, eventName: "OptionBought", args: { authId: 1n, optionToken: addr(0x7001), buyer } });
  const data = encodeAbiParameters(
    [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
    [3000n * WAD, 2n * WAD, 5_000_000n],
  );
  const fake = fakeChain({ spot: 3000, logs: [{ address: ADDR.rfq, topics, data, transactionHash: `0x${"ab".repeat(32)}` }] });
  const agent0 = makeAgent(fake);
  // A previous run left a hedge: 0.3 WETH held, 0.1 borrowed.
  mkdirSync(dirname(agent0.log.path), { recursive: true });
  writeFileSync(agent0.log.path, `${JSON.stringify({ type: "hedge_state", held: 0.3, debt: 0.1 })}\n`);
  await agent0.start();
  assert.deepEqual(agent0.state.positions.map((p) => [p.strike, p.units]), [[3000, -2]], "the fill during downtime is counted");
  assert.equal(agent0.state.hedge.held, 0.3);
  assert.equal(agent0.state.hedge.debt, 0.1);
});

test("the CLI config turns the stale-spot stop and the on-chain floor on by default", () => {
  const base = {
    LP_KEY, RFQ_VAULT: ADDR.rfq, AQUA: ADDR.aqua, USDC: ADDR.usdc, WETH: ADDR.weth, ORACLE: ADDR.oracle, SWAP_ROUTER: ADDR.router,
  };
  const cfg = mm.configFromEnv(base);
  assert.equal(cfg.maxSpotAgeSec, 3600, "one hour, as the RfqVault staleness default");
  assert.equal(cfg.floorBps, 9000, "90% of formulaQuote");
  const off = mm.configFromEnv({ ...base, MAX_SPOT_AGE_SEC: "0", FLOOR_BPS: "0" });
  assert.equal(off.maxSpotAgeSec, undefined, "0 turns the stop off");
  assert.equal(off.floorBps, undefined, "0 turns the floor off");
  assert.equal(mm.configFromEnv({ ...base, MAX_SPOT_AGE_SEC: "600" }).maxSpotAgeSec, 600);
  assert.throws(() => mm.configFromEnv({ ...base, LP_KEY: "" }), /missing LP_KEY/);
});

test("with a maximum spot age, a stale oracle withdraws the quotes", async () => {
  const fake = fakeChain({ spot: 3000, updatedAt: NOW - 7200 });
  const agent = makeAgent(fake, { maxSpotAgeSec: 3600 });
  await agent.start();
  const r = await agent.tick(NOW);
  assert.deepEqual(r.quotes, []);
});

test("a fresh oracle quotes the configured strike", async () => {
  const fake = fakeChain({ spot: 3000 });
  const agent = makeAgent(fake);
  await agent.start();
  const r = await agent.tick(NOW);
  assert.equal(r.quotes.length, 1);
  assert.equal(r.quotes[0].strike, 3000);
});

test("markout feedback: a fill picked off by a spot jump widens that strike's spread after the horizon", async () => {
  const fake = fakeChain({ spot: 3000 });
  const agent = makeAgent(fake);
  await agent.start();
  await agent.tick(NOW);
  const askBefore = agent.state.quotes[0].ask;
  agent.state.marks.push({ strike: 3000, side: "sold", perUnit: askBefore, at: NOW });
  fake.chain.spot = 3060;
  fake.chain.updatedAt = NOW + 100;
  await agent.tick(NOW + 100);
  assert.equal(agent.state.halfSpread[3000], undefined, "not marked before the 5-minute horizon");
  fake.chain.updatedAt = NOW + 301;
  await agent.tick(NOW + 301);
  assert.ok(Math.abs(agent.state.halfSpread[3000] - 0.007) < 1e-12, "picked off: 0.6% -> 0.7%");
  assert.equal(agent.state.marks.length, 0);
  const q = agent.state.quotes[0];
  assert.ok(Math.abs(q.ask / q.mid - 1.007) < 1e-9, "the new quote uses the wider spread");
});

test("book mode: the agent hedges by swapping inside the book, never through its own wallet or Aave", async () => {
  const fake = fakeChain({ spot: 3000 });
  const agent = makeAgent(fake, { book: { address: ADDR.aqua, writer: ADDR.usdc } });
  await agent.start();
  agent.state.positions.push({ strike: 3000, expiry: EXPIRY, isCall: true, units: -1 });
  const r = await agent.tick(NOW);
  assert.equal(r.hedge.decision.action, "buy");
  assert.deepEqual(fake.chain.writes.filter((w) => w !== "approve"), ["swap"], "one swap inside the book");
  assert.ok(agent.state.hedge.held > 0.5, `hedge read back from the book (${agent.state.hedge.held})`);
  assert.equal(agent.state.quotes[0].quote.writer, ADDR.usdc, "quotes are BookVault quotes for the writer");
  // Long calls want a short-ETH hedge: not available inside a book, so nothing is sent.
  agent.state.positions = [{ strike: 3000, expiry: EXPIRY, isCall: true, units: 1 }];
  agent.state.hedge.held = 0;
  const before = fake.chain.writes.length;
  await agent.tick(NOW + 1);
  assert.equal(fake.chain.writes.length, before, "no Aave or router call in book mode");
});
