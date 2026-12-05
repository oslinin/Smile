// A5a against the REAL Bloxchain contracts, on an Anvil mainnet fork.
//
// The LP mints a BasicAccount from Bloxchain's official BasicFactory (owner =
// LP, plus a broadcaster), lets the account make exactly four calls (WETH
// approve, RfqVault openRange / setSignerPolicy, Aqua ship), creates a
// QUOTE_SIGNER role and adds agent A's wallet. Then:
//   1. the agent signs a quote, a taker fills it, and the collateral comes from the account;
//   2. an off-market quote is rejected on-chain (QuoteBelowFloor);
//   3. the owner revokes the agent's wallet, and its next quote is rejected (BadSigner).
//
// Env: FORK_URL (default: a public mainnet RPC), ANVIL, FORGE, FORK_PORT (8549).

import { spawn, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { BaseError, ContractFunctionRevertedError, encodeFunctionData, keccak256, maxUint256, parseAbi, toBytes, toFunctionSelector } from "viem";
import {
  BasicFactory, GuardController, RuntimeRBAC, MetaTransactionSigner, TxAction, GuardConfigActionType, RoleConfigActionType,
  GUARD_CONTROLLER_FUNCTION_SELECTORS as GC_SEL, GUARD_CONTROLLER_OPERATION_TYPES as GC_OP,
  RUNTIME_RBAC_FUNCTION_SELECTORS as RBAC_SEL, RUNTIME_RBAC_OPERATION_TYPES as RBAC_OP, GAS_ENVELOPE, EngineBlox,
  resolveOfficialNetwork, getOfficialAddress, basicFactorySendGasLimit, metaTxDeadlineFor, readInnerOutcomes,
  encodeRegisterFunction, encodeAddTargetToWhitelist, encodeCreateRole, encodeAddWallet, encodeRevokeWallet, encodeAddFunctionToRole,
  guardConfigBatchExecutionParams, roleConfigBatchExecutionParams,
} from "@bloxchain/sdk";

import { AQUA_ABI, ERC20_ABI, ORACLE_ABI, RFQ_ABI, makeClients, send } from "../lib/chain.mjs";
import { bsPrice } from "../lib/pricing.mjs";
import { priceAsk, rfqDomain, signQuote, strikeWad, usdToPremiumPerUnit, quoteToJson } from "../lib/quotes.mjs";
import { fillQuote } from "../taker.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const FORK_URL = process.env.FORK_URL ?? "https://ethereum-rpc.publicnode.com";
const PORT = Number(process.env.FORK_PORT ?? 8549);
const RPC = `http://127.0.0.1:${PORT}`;
const CHAIN_ID = 1;
const E6 = 10n ** 6n, E18 = 10n ** 18n;
const KEYS = { // Anvil's public dev keys (fork only)
  deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  owner: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", // the LP
  broadcaster: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  recovery: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  agent: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a", // agent A's quote-signing wallet
  taker: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
};
// Config batches here carry 8-10 actions; the SDK envelope is sized for one or two.
const GUARD_GAS = 8_000_000n, ROLE_GAS = 12_000_000n;
const ROLE_NAME = "SMILE_QUOTE_SIGNER";
const ROLE = keccak256(toBytes(ROLE_NAME));
// The four calls the account may make, and the operation name Bloxchain records for each.
const CALLS = [
  { sig: "approve(address,uint256)", op: "SMILE_APPROVE" },
  { sig: "openRange(uint256,uint256,uint256,uint256,bool)", op: "SMILE_OPEN_RANGE" },
  { sig: "setSignerPolicy(uint256,bytes32,uint16,uint32,uint128)", op: "SMILE_SIGNER_POLICY" },
  { sig: "ship(address,bytes,address[],uint256[])", op: "SMILE_SHIP" },
].map((c) => ({ ...c, selector: toFunctionSelector(c.sig) }));

const step = (n, s) => console.log(`\n── ${n}. ${s} ${"─".repeat(Math.max(0, 70 - s.length))}`);
const usd = (x) => `$${Number(x).toFixed(2)}`;

function revertName(err) {
  if (err instanceof BaseError) {
    const r = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (r?.data?.errorName) return `${r.data.errorName}(${(r.data.args ?? []).map(String).join(", ")})`;
    return err.shortMessage;
  }
  return String(err?.message ?? err);
}

async function waitForRpc(url, ms = 30000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms;) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      if (r.ok) return;
    } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`anvil did not start on ${url}`);
}

function deploySmile() {
  const args = ["script", "script/DeployAgents.s.sol:DeployAgents", "--rpc-url", RPC, "--broadcast", "--slow"];
  if (process.env.SOLC_USE) args.push("--use", process.env.SOLC_USE);
  const out = execFileSync(process.env.FORGE ?? "forge", args, { cwd: REPO, env: { ...process.env, PRIVATE_KEY: KEYS.deployer }, encoding: "utf8", maxBuffer: 64 << 20 });
  const a = {};
  for (const m of out.matchAll(/(NEXT_PUBLIC_[A-Z_]+)=(0x[0-9a-fA-F]{40})/g)) a[m[1]] = m[2];
  if (!a.NEXT_PUBLIC_RFQ_VAULT) throw new Error("deploy output had no NEXT_PUBLIC_RFQ_VAULT");
  return a;
}

/** Owner signs a meta-transaction for `account`; the caller submits it as the broadcaster. */
async function signMeta(c, { handlerSelector, operationType, executionSelector, executionParams, target, gasLimit }) {
  const base = new GuardController(c.publicClient, undefined, c.account, c.chain);
  const params = await base.createMetaTxParams(c.account, handlerSelector, TxAction.SIGN_META_REQUEST_AND_APPROVE, await metaTxDeadlineFor(c.publicClient, 3600), 0n, c.owner.account.address);
  const signer = new MetaTransactionSigner(c.publicClient, undefined, c.account, c.chain);
  const unsigned = await signer.createUnsignedMetaTransactionForNew(
    { requester: c.owner.account.address, target: target ?? c.account, value: 0n, gasLimit, operationType, executionSelector, executionParams }, params);
  return signer.signMetaTransaction(unsigned, c.owner.account.address, KEYS.owner);
}

/** Read the inner Bloxchain record(s) of a mined account transaction: COMPLETED or FAILED (with the target's revert). */
async function inner(c, result, what) {
  const receipt = await result.wait();
  const outcomes = readInnerOutcomes(receipt, { address: c.account, abi: RFQ_ABI });
  const failed = outcomes.find((o) => /FAIL/i.test(String(o.status ?? o.statusName ?? "")));
  if (receipt.status !== "success" || failed) throw new Error(`${what}: ${receipt.status} ${JSON.stringify(failed ?? outcomes, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  return { receipt, outcomes };
}

async function guardBatch(c, actions, what) {
  const signed = await signMeta(c, { handlerSelector: GC_SEL.GUARD_CONFIG_BATCH_META_SELECTOR, operationType: GC_OP.CONTROLLER_CONFIG_BATCH, executionSelector: GC_SEL.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR, executionParams: guardConfigBatchExecutionParams(c.publicClient, c.defs.guard, actions), gasLimit: GUARD_GAS });
  const gc = new GuardController(c.publicClient, c.broadcaster.walletClient, c.account, c.chain);
  return inner(c, await gc.guardConfigBatchRequestAndApprove(signed, { from: c.broadcaster.account.address, gas: GUARD_GAS, simulationMode: "warn-only" }), what);
}

async function roleBatch(c, actions, what) {
  const signed = await signMeta(c, { handlerSelector: RBAC_SEL.ROLE_CONFIG_BATCH_META_SELECTOR, operationType: RBAC_OP.ROLE_CONFIG_BATCH, executionSelector: RBAC_SEL.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR, executionParams: roleConfigBatchExecutionParams(c.publicClient, c.defs.rbac, actions), gasLimit: ROLE_GAS });
  const rbac = new RuntimeRBAC(c.publicClient, c.broadcaster.walletClient, c.account, c.chain);
  return inner(c, await rbac.roleConfigBatchRequestAndApprove(signed, { from: c.broadcaster.account.address, gas: ROLE_GAS, simulationMode: "warn-only" }), what);
}

/** The account calls `target.fn(args)`: owner-signed, broadcaster-submitted, no time lock (meta request-and-approve). */
async function accountCall(c, target, abi, functionName, args) {
  const data = encodeFunctionData({ abi, functionName, args });
  const call = CALLS.find((x) => x.selector === data.slice(0, 10));
  const signed = await signMeta(c, { handlerSelector: GC_SEL.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, operationType: keccak256(toBytes(call.op)), executionSelector: call.selector, executionParams: `0x${data.slice(10)}`, target, gasLimit: 1_500_000n });
  const gc = new GuardController(c.publicClient, c.broadcaster.walletClient, c.account, c.chain);
  return inner(c, await gc.requestAndApproveExecution(signed, { from: c.broadcaster.account.address, gas: 3_000_000n }), `${functionName} via the account`);
}

async function main() {
  step(1, `Fork mainnet (${new URL(FORK_URL).host}); deploy the agents' slice of Smile`);
  const anvil = spawn(process.env.ANVIL ?? "anvil", ["--fork-url", FORK_URL, "--port", String(PORT), "--chain-id", String(CHAIN_ID), "--gas-limit", "60000000", "--silent"], { stdio: "inherit" });
  process.on("exit", () => { try { anvil.kill("SIGTERM"); } catch { /* gone */ } });
  await waitForRpc(RPC);
  const a = deploySmile();
  const usdc = a.NEXT_PUBLIC_USDC_ADDRESS, weth = a.NEXT_PUBLIC_WETH_ADDRESS, rfq = a.NEXT_PUBLIC_RFQ_VAULT, aqua = a.NEXT_PUBLIC_AQUA, oracle = a.NEXT_PUBLIC_SPOT_ORACLE;
  const w = Object.fromEntries(Object.entries(KEYS).map(([k, key]) => [k, makeClients(RPC, CHAIN_ID, key)]));
  console.log(`RfqVault ${rfq}  (mock WETH/USDC and a settable oracle; Bloxchain is the real mainnet deployment)`);

  step(2, "The LP mints a BasicAccount from Bloxchain's official BasicFactory");
  const official = JSON.parse(readFileSync(join(HERE, "..", "fixtures", "bloxchain-official-addresses.json"), "utf8"));
  const net = resolveOfficialNetwork(official, CHAIN_ID);
  const factoryAddr = getOfficialAddress(net, "BasicFactory");
  const factory = new BasicFactory(w.owner.publicClient, w.owner.walletClient, factoryAddr, w.owner.chain, basicFactorySendGasLimit(net));
  const mint = await factory.cloneBlox({ initialOwner: w.owner.account.address, broadcaster: w.broadcaster.account.address, recovery: w.recovery.account.address, timeLockPeriodSec: 86_400n }, { from: w.owner.account.address });
  const account = factory.cloneAddressFromReceipt(await mint.wait());
  if (!account) throw new Error("no BloxCloned event in the mint receipt");
  const c = { publicClient: w.owner.publicClient, chain: w.owner.chain, account, owner: w.owner, broadcaster: w.broadcaster, defs: { guard: getOfficialAddress(net, "GuardControllerDefinitions"), rbac: getOfficialAddress(net, "RuntimeRBACDefinitions") } };
  console.log(`BasicAccount ${account} (factory ${factoryAddr}); owner = LP ${w.owner.account.address}, time lock 1 day`);

  step(3, "Guard batch: register and whitelist the four calls the account may make");
  const actions = [];
  for (const call of CALLS) actions.push({ actionType: GuardConfigActionType.REGISTER_FUNCTION, data: encodeRegisterFunction(c.publicClient, c.defs.guard, call.sig, call.op, [TxAction.SIGN_META_REQUEST_AND_APPROVE, TxAction.EXECUTE_META_REQUEST_AND_APPROVE]) });
  const targets = { approve: weth, openRange: rfq, setSignerPolicy: rfq, ship: aqua };
  for (const call of CALLS) actions.push({ actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST, data: encodeAddTargetToWhitelist(c.publicClient, c.defs.guard, call.selector, targets[call.sig.split("(")[0]]) });
  await guardBatch(c, actions, "guard batch");
  console.log(`  ${CALLS.map((x) => `${x.sig.split("(")[0]}→${x.op}`).join(", ")}`);

  step(4, `Role batch: owner signs / broadcaster executes those calls; ${ROLE_NAME} gets agent A's wallet`);
  const grants = [];
  for (const call of CALLS) {
    grants.push({ actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE, data: encodeAddFunctionToRole(c.publicClient, c.defs.rbac, EngineBlox.OWNER_ROLE, { functionSelector: call.selector, grantedActionsBitmap: 1 << TxAction.SIGN_META_REQUEST_AND_APPROVE, handlerForSelectors: [call.selector] }) });
    grants.push({ actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE, data: encodeAddFunctionToRole(c.publicClient, c.defs.rbac, EngineBlox.BROADCASTER_ROLE, { functionSelector: call.selector, grantedActionsBitmap: 1 << TxAction.EXECUTE_META_REQUEST_AND_APPROVE, handlerForSelectors: [call.selector] }) });
  }
  grants.push({ actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(c.publicClient, c.defs.rbac, ROLE_NAME, 3n) });
  grants.push({ actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(c.publicClient, c.defs.rbac, ROLE, w.agent.account.address) });
  await roleBatch(c, grants, "role batch");
  const hasRole = () => c.publicClient.readContract({ address: account, abi: parseAbi(["function hasRole(bytes32,address) view returns (bool)"]), functionName: "hasRole", args: [ROLE, w.agent.account.address] });
  console.log(`  hasRole(${ROLE_NAME}, agent ${w.agent.account.address}) = ${await hasRole()}`);

  step(5, "The account opens and ships an RfqVault range and sets its limits (90% floor)");
  await send(w.deployer, { address: weth, abi: ERC20_ABI, functionName: "mint", args: [account, 2n * E18] });
  await send(w.deployer, { address: oracle, abi: ORACLE_ABI, functionName: "setAnswer", args: [3000n * 10n ** 8n] });
  const expiry = BigInt(Math.floor(Date.now() / 1000) + 30 * 86400);
  await accountCall(c, weth, ERC20_ABI, "approve", [aqua, maxUint256]);
  await accountCall(c, rfq, RFQ_ABI, "openRange", [strikeWad(2500), strikeWad(3500), expiry, 2n * E18, true]);
  const authId = (await c.publicClient.readContract({ address: rfq, abi: RFQ_ABI, functionName: "nextAuthId" })) - 1n;
  const [app, strategy, tokens, amounts] = await c.publicClient.readContract({ address: rfq, abi: RFQ_ABI, functionName: "getShipParams", args: [authId] });
  await accountCall(c, aqua, AQUA_ABI, "ship", [app, strategy, tokens, amounts]);
  await accountCall(c, rfq, RFQ_ABI, "setSignerPolicy", [authId, ROLE, 9000, 120, 5n * E18]);
  console.log(`  range #${authId} belongs to the account; signer role ${ROLE_NAME}, floor 90% of formulaQuote, max quote life 120 s, daily cap 5`);

  // The taker
  await send(w.deployer, { address: usdc, abi: ERC20_ABI, functionName: "mint", args: [w.taker.account.address, 10_000n * E6] });
  const T = 30 / 365;
  const quoteAt = async (sigma, nonce) => {
    const px = priceAsk({ fair: bsPrice(3000, 3000, T, sigma, true), spot: 3000, halfSpread: 0.006 });
    const q = { authId, strike: strikeWad(3000), maxAmount: E18, premiumPerUnit: usdToPremiumPerUnit(px.ask), ttl: BigInt(Math.floor(Date.now() / 1000) + 60), nonce };
    return { ask: px.ask, quote: quoteToJson(q), signature: await signQuote(w.agent.account, rfqDomain(CHAIN_ID, rfq), q) };
  };
  const tryFill = async (q) => { try { return { ok: true, ...(await fillQuote({ clients: w.taker, rfq, usdc, quote: q.quote, signature: q.signature, units: 1 })) }; } catch (e) { return { ok: false, why: revertName(e) }; } };

  step(6, "Agent A (role holder, not the LP) signs a quote; a taker fills it from the account's WETH");
  const wethBefore = await c.publicClient.readContract({ address: weth, abi: ERC20_ABI, functionName: "balanceOf", args: [account] });
  const good = await tryFill(await quoteAt(0.78, 1n));
  if (!good.ok) throw new Error(`delegated quote did not fill: ${good.why}`);
  const wethAfter = await c.publicClient.readContract({ address: weth, abi: ERC20_ABI, functionName: "balanceOf", args: [account] });
  const usdcAcct = await c.publicClient.readContract({ address: usdc, abi: ERC20_ABI, functionName: "balanceOf", args: [account] });
  console.log(`  filled: taker paid ${usd(good.total)}; the account's WETH ${Number(wethBefore) / 1e18} -> ${Number(wethAfter) / 1e18}, its USDC ${usd(Number(usdcAcct) / 1e6)}`);

  step(7, "Guardrail: an off-market quote (stale 68% vol) is rejected on-chain");
  const bad = await tryFill(await quoteAt(0.68, 2n));
  console.log(`  quote ${usd((await quoteAt(0.68, 99n)).ask)} -> ${bad.ok ? "UNEXPECTED: filled" : `rejected: ${bad.why}`}`);
  if (bad.ok) process.exitCode = 1;

  step(8, "The owner revokes the agent's wallet; its next quote is rejected");
  await roleBatch(c, [{ actionType: RoleConfigActionType.REVOKE_WALLET, data: encodeRevokeWallet(c.publicClient, c.defs.rbac, ROLE, w.agent.account.address) }], "revoke");
  const after = await tryFill(await quoteAt(0.78, 3n));
  console.log(`  hasRole = ${await hasRole()}; next quote -> ${after.ok ? "UNEXPECTED: filled" : `rejected: ${after.why}`}`);
  if (after.ok) process.exitCode = 1;
  console.log("\nBloxchain fork demo done.");
}

main().then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(e); process.exit(1); });
