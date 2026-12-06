// The Leash: an LP's RfqVault range belongs to a Bloxchain BasicAccount (the official
// contracts) and agent A signs quotes for it through a role. The frontend's Leash panel
// drives this script through /api/leash; it also runs from a terminal:
//
//   node demo/leash.mjs setup        mint the account, open + ship a range, set limits, lock loosening
//   node demo/leash.mjs status       role, limits, today's fills, the pending time-locked change (JSON)
//   node demo/leash.mjs fill [sigma]  agent A signs a quote at σ (default 0.78); a taker tries to fill it
//   node demo/leash.mjs tighten <floorBps>   instant
//   node demo/leash.mjs loosen <floorBps>    instant path refused; filed through the 1-day time lock
//   node demo/leash.mjs cancel | approve     settle the pending change
//   node demo/leash.mjs revoke | grant       remove / restore agent A's signer role
//
// Env: RPC_URL, CHAIN_ID (default Sepolia), DEMO_KEY (funded; the LP account's owner),
// ADDRESSES (the deployment's env file), HEDERA_KEY + HCS_TOPIC (mirror agent A's records to HCS).
// Every command prints one JSON line last. State (addresses only) is frontend/lib/leash.json.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { concat, keccak256, maxUint256, numberToHex, parseEther } from "viem";

import { ROLE, accountCall, accountContext, grantSigner, hasSignerRole, lockLoosening, provisionAccount, requestPolicyChange, revokeSigner, settlePolicyChange } from "../lib/blox.mjs";
import { AQUA_ABI, ERC20_ABI, ORACLE_ABI, RFQ_ABI, makeClients, readSpot, send } from "../lib/chain.mjs";
import { createLog } from "../lib/log.mjs";
import { bsPrice } from "../lib/pricing.mjs";
import { priceAsk, rfqDomain, signQuote, strikeWad, usdToPremiumPerUnit, quoteToJson } from "../lib/quotes.mjs";
import { fillQuote } from "../taker.mjs";
import { revertName } from "./blox-fork.mjs";

const env = process.env;
env.BLOX_GAS_SCALE ??= "8";
env.SEND_RETRIES ??= "5"; // the relay can trail a just-mined approve // Sepolia's storage repricing: see lib/blox.mjs
const STATE = new URL("../../frontend/lib/leash.json", import.meta.url);
const RPC = env.RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const CHAIN_ID = Number(env.CHAIN_ID ?? 11155111);
const E6 = 10n ** 6n, E18 = 10n ** 18n;
if (!env.DEMO_KEY) throw new Error("DEMO_KEY is required");
// Same derivation as demo/local-demo.mjs: index 1 is agent A's quote-signing wallet, 3 the taker, 7 the account's broadcaster, 8 recovery.
const key = (i) => (i === 0 ? env.DEMO_KEY : keccak256(concat([env.DEMO_KEY, numberToHex(i, { size: 32 })])));
const w = { owner: makeClients(RPC, CHAIN_ID, key(0)), agent: makeClients(RPC, CHAIN_ID, key(1)), taker: makeClients(RPC, CHAIN_ID, key(3)), broadcaster: makeClients(RPC, CHAIN_ID, key(7)), recovery: makeClients(RPC, CHAIN_ID, key(Number(env.LEASH_RECOVERY ?? 8))) };
const pc = w.owner.publicClient;
const out = (o) => console.log(JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 2) + "\n");
const ctx = () => accountContext({ owner: w.owner, broadcaster: w.broadcaster, ownerKey: key(0), account: state.account, chainId: CHAIN_ID });
const policy = async () => {
  const p = await pc.readContract({ address: state.rfq, abi: RFQ_ABI, functionName: "signerPolicy", args: [BigInt(state.authId)] });
  return { role: p[0], floorBps: Number(p[1]), maxQuoteLife: Number(p[2]), dailyCap: Number(p[3] / E18), day: Number(p[4]), filledToday: Number(p[5]) / 1e18 };
};
const tx = (r) => r?.receipt?.transactionHash ?? r?.hash;

let log, hcs;
async function openLog() {
  let sink;
  if (env.HEDERA_KEY && env.HCS_TOPIC) {
    const { hcsSink, hederaClient, topicSubmitter } = await import("../lib/hcs.mjs");
    const h = await hederaClient({ privateKey: env.HEDERA_KEY });
    hcs = { h, sink: hcsSink(topicSubmitter(h, env.HCS_TOPIC)) };
    sink = hcs.sink;
  }
  log = createLog(new URL("../logs/leash-agent-A.jsonl", import.meta.url).pathname, { agent: "agent-A", sink, chainId: CHAIN_ID });
}

// Reads on a load-balanced RPC can trail the last write: retry a few times.
async function again(fn) {
  for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i >= 10) throw e; await new Promise((r) => setTimeout(r, 2000)); } }
}

// Resumable: state.stage records the last step that landed, so a rerun picks up after a relay hiccup.
async function setup() {
  if (!state.stage) {
    const a = Object.fromEntries(readFileSync(env.ADDRESSES, "utf8").split("\n").filter((l) => l.includes("=")).map((l) => l.trim().split("=")));
    Object.assign(state, { chainId: CHAIN_ID, rfq: a.NEXT_PUBLIC_RFQ_VAULT, usdc: a.NEXT_PUBLIC_USDC_ADDRESS, weth: a.NEXT_PUBLIC_WETH_ADDRESS, aqua: a.NEXT_PUBLIC_AQUA, oracle: a.NEXT_PUBLIC_SPOT_ORACLE });
    for (const k of ["broadcaster", "taker"]) {
      const bal = await pc.getBalance({ address: w[k].account.address });
      if (bal < parseEther("0.002")) await w.owner.walletClient.sendTransaction({ to: w[k].account.address, value: parseEther("0.004") }).then((hash) => pc.waitForTransactionReceipt({ hash }));
    }
    const c = await provisionAccount({ owner: w.owner, broadcaster: w.broadcaster, recovery: w.recovery.account.address, ownerKey: key(0), signers: [w.agent.account.address], chainId: CHAIN_ID, targets: { weth: state.weth, rfq: state.rfq, aqua: state.aqua } });
    Object.assign(state, { account: c.account, factory: c.factory, owner: w.owner.account.address, broadcaster: w.broadcaster.account.address, agent: w.agent.account.address, pending: null, stage: "account" });
    save();
  }
  const c = ctx();
  if (state.stage === "account") {
    await send(w.owner, { address: state.weth, abi: ERC20_ABI, functionName: "mint", args: [c.account, 10n * E18] });
    await send(w.owner, { address: state.usdc, abi: ERC20_ABI, functionName: "mint", args: [w.taker.account.address, 100_000n * E6] });
    const expiry = BigInt(Math.floor(Date.now() / 1000) + 30 * 86400);
    await accountCall(c, state.weth, ERC20_ABI, "approve", [state.aqua, maxUint256]);
    await accountCall(c, state.rfq, RFQ_ABI, "openRange", [strikeWad(2500), strikeWad(3500), expiry, 10n * E18, true]);
    state.authId = Number((await again(async () => { const n = await pc.readContract({ address: state.rfq, abi: RFQ_ABI, functionName: "nextAuthId" }); if (n === 0n) throw new Error("lag"); return n; })) - 1n);
    Object.assign(state, { expiry: Number(expiry), stage: "range" });
    save();
  }
  if (state.stage === "range") {
    const [app, strategy, tokens, amounts] = await again(() => pc.readContract({ address: state.rfq, abi: RFQ_ABI, functionName: "getShipParams", args: [BigInt(state.authId)] }));
    await accountCall(c, state.aqua, AQUA_ABI, "ship", [app, strategy, tokens, amounts]);
    state.stage = "shipped"; save();
  }
  if (state.stage === "shipped") {
    await accountCall(c, state.rfq, RFQ_ABI, "setSignerPolicy", [BigInt(state.authId), ROLE, 9000, 120, 5n * E18]);
    await lockLoosening(c);
    state.stage = "done"; save();
  }
  return { ok: true, ...state };
}

async function status() {
  const c = ctx();
  let pending = null;
  if (state.pending) {
    const { GuardController } = await import("@bloxchain/sdk");
    const r = await new GuardController(pc, w.owner.walletClient, state.account, w.owner.chain).getTransaction(BigInt(state.pending.txId), w.owner.account.address);
    pending = { ...state.pending, status: Number(r.status), releaseTime: Number(r.releaseTime) };
  }
  return { ok: true, ...state, hasRole: await hasSignerRole(c, state.agent), policy: await policy(), pending, spot: (await readSpot(pc, state.oracle)).spot };
}

async function fill(sigma = 0.78) {
  await openLog();
  // The formula floor needs a fresh price: re-post the oracle's current answer (the mock's staleness window is short).
  const { spot, updatedAt } = await readSpot(pc, state.oracle);
  if (Date.now() / 1000 - updatedAt > 600) await send(w.owner, { address: state.oracle, abi: ORACLE_ABI, functionName: "setAnswer", args: [BigInt(Math.round(spot * 1e8))] });
  const T = (state.expiry - Date.now() / 1000) / (365 * 86400);
  const fair = bsPrice(spot, 3000, T, sigma, true);
  const px = { fair, ...priceAsk({ fair, spot, halfSpread: 0.006 }) };
  const q = { authId: BigInt(state.authId), strike: strikeWad(3000), maxAmount: E18, premiumPerUnit: usdToPremiumPerUnit(px.ask), ttl: BigInt(Math.floor(Date.now() / 1000) + 60), nonce: BigInt(Date.now()) };
  const signature = await signQuote(w.agent.account, rfqDomain(CHAIN_ID, state.rfq), q);
  log.write("quote", { strike: 3000, sigma, fair: +px.fair.toFixed(2), ask: +px.ask.toFixed(2), reason: `signed for the LP's Bloxchain account ${state.account}` });
  try {
    const r = await fillQuote({ clients: w.taker, rfq: state.rfq, usdc: state.usdc, quote: quoteToJson(q), signature, units: 1 });
    log.write("fill", { strike: 3000, units: 1, premium: r.total, tx: r.hash, reason: `filled from the Bloxchain account's range #${state.authId}: ${r.lpPremium.toFixed(2)} vs formula ${r.formula?.toFixed(2)} (${r.formula ? ((r.lpPremium / r.formula) * 100).toFixed(1) : "?"}%)` });
    return { ok: true, result: "filled", ask: px.ask, ...r };
  } catch (e) {
    const why = revertName(e);
    log.write("rejected", { ask: +px.ask.toFixed(2), sigma, reason: `quote rejected on-chain: ${why}` });
    return { ok: true, result: "rejected", ask: px.ask, why };
  } finally {
    if (hcs) { await hcs.sink.flush(); hcs.h.client.close(); }
  }
}

async function tighten(floorBps) {
  const p = await policy();
  const r = await accountCall(ctx(), state.rfq, RFQ_ABI, "tightenSignerPolicy", [BigInt(state.authId), false, floorBps, p.maxQuoteLife, BigInt(p.dailyCap) * E18]);
  return { ok: true, tx: tx(r), policy: await policy() };
}

async function loosen(floorBps) {
  const p = await policy(), c = ctx();
  const args = [BigInt(state.authId), ROLE, floorBps, p.maxQuoteLife, BigInt(p.dailyCap) * E18];
  let instant;
  try { await accountCall(c, state.rfq, RFQ_ABI, "setSignerPolicy", args); instant = "UNEXPECTED: went through"; }
  catch (e) { instant = `refused: ${revertName(e).split("\n")[0].slice(0, 120)}`; }
  const { txId, releaseTime } = await requestPolicyChange(c, state.rfq, args);
  state.pending = { txId: txId.toString(), floorBps, requested: Math.floor(Date.now() / 1000) };
  save();
  return { ok: true, instant, txId, releaseTime: Number(releaseTime) };
}

async function settle(approve) {
  if (!state.pending) return { ok: false, error: "nothing pending" };
  try {
    const r = await settlePolicyChange(ctx(), BigInt(state.pending.txId), approve);
    state.pending = null; save();
    return { ok: true, tx: tx(r), policy: await policy() };
  } catch (e) { return { ok: false, error: revertName(e).split("\n")[0].slice(0, 160) }; }
}

// After a role change, read until the relay shows it (up to ~20 s).
async function roleSettles(want) {
  let v;
  for (let i = 0; i < 10 && (v = await hasSignerRole(ctx(), state.agent)) !== want; i++) await new Promise((r) => setTimeout(r, 2000));
  return v;
}

const [cmd, arg] = process.argv.slice(2);
const run = {
  setup, status, fill: () => fill(arg ? Number(arg) : undefined),
  tighten: () => tighten(Number(arg)), loosen: () => loosen(Number(arg)),
  cancel: () => settle(false), approve: () => settle(true),
  revoke: async () => ({ ok: true, tx: tx(await revokeSigner(ctx(), state.agent)), hasRole: await roleSettles(false) }),
  grant: async () => ({ ok: true, tx: tx(await grantSigner(ctx(), state.agent)), hasRole: await roleSettles(true) }),
}[cmd];
if (!run) { out({ ok: false, error: `unknown command ${cmd}` }); process.exit(2); }
run().then((r) => { out(r); process.exit(0); }, (e) => { if (env.DEBUG) console.error(e); out({ ok: false, error: revertName(e).split("\n")[0].slice(0, 200) }); process.exit(1); });
