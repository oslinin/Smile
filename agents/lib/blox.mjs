// Bloxchain (official contracts, @bloxchain/sdk) for A5a: an LP's RfqVault
// ranges belong to a BasicAccount; agent wallets hold a quote-signer role.
// provisionAccount mints the account and makes it able to run exactly the
// Smile calls it needs; accountCall runs one of them (owner signs,
// broadcaster submits, no time lock); lockLoosening moves setSignerPolicy
// (the only call that can loosen the agent's limits) behind the account's
// time lock; revokeSigner removes a wallet from the role, which RfqVault
// reads on every fill.

import { readFileSync } from "node:fs";
import { encodeFunctionData, keccak256, parseAbi, toBytes, toFunctionSelector } from "viem";
import {
  BasicFactory, GuardController, RuntimeRBAC, MetaTransactionSigner, TxAction, GuardConfigActionType, RoleConfigActionType,
  GUARD_CONTROLLER_FUNCTION_SELECTORS as GC_SEL, GUARD_CONTROLLER_OPERATION_TYPES as GC_OP,
  RUNTIME_RBAC_FUNCTION_SELECTORS as RBAC_SEL, RUNTIME_RBAC_OPERATION_TYPES as RBAC_OP, EngineBlox,
  resolveOfficialNetwork, getOfficialAddress, basicFactorySendGasLimit, metaTxDeadlineFor, readInnerOutcomes, txIdFromReceipt,
  encodeRegisterFunction, encodeAddTargetToWhitelist, encodeCreateRole, encodeAddWallet, encodeRevokeWallet, encodeAddFunctionToRole, encodeRemoveFunctionFromRole,
  guardConfigBatchExecutionParams, roleConfigBatchExecutionParams,
} from "@bloxchain/sdk";

import { RFQ_ABI } from "./chain.mjs";

// Config batches carry several actions; the SDK envelope is sized for one or two. Batches
// are chunked to stay under mainnet's per-transaction gas cap (2^24, EIP-7825).
// BLOX_GAS_SCALE: chains with repriced storage (Sepolia since late 2026) need several times the mainnet envelope.
const scale = () => BigInt(process.env.BLOX_GAS_SCALE ?? 1); // read per call: callers may set it after import
const GUARD_CHUNK = 8, ROLE_CHUNK = 10;
export const ROLE_NAME = "SMILE_QUOTE_SIGNER";
export const ROLE = keccak256(toBytes(ROLE_NAME));
// The calls the account may make, which contract each may target, and the operation name
// Bloxchain records. Everything but setSignerPolicy only opens, ships, closes or returns
// collateral, or tightens limits, so it runs instantly. setSignerPolicy can loosen the
// agent's limits: after setup, lockLoosening leaves it only the time-locked path.
// (The agent cancels its own quotes directly with RfqVault.cancelQuoteFor.)
const TIME_LOCK = [TxAction.EXECUTE_TIME_DELAY_REQUEST, TxAction.EXECUTE_TIME_DELAY_APPROVE, TxAction.EXECUTE_TIME_DELAY_CANCEL];
const META = [TxAction.SIGN_META_REQUEST_AND_APPROVE, TxAction.EXECUTE_META_REQUEST_AND_APPROVE];
const CALLS = [
  { sig: "approve(address,uint256)", op: "SMILE_APPROVE", to: "weth" },
  { sig: "openRange(uint256,uint256,uint256,uint256,bool)", op: "SMILE_OPEN_RANGE", to: "rfq" },
  { sig: "setSignerPolicy(uint256,bytes32,uint16,uint32,uint128)", op: "SMILE_SIGNER_POLICY", to: "rfq", timeLock: true },
  { sig: "tightenSignerPolicy(uint256,bool,uint16,uint32,uint128)", op: "SMILE_TIGHTEN_POLICY", to: "rfq" },
  { sig: "revokeRange(uint256)", op: "SMILE_REVOKE_RANGE", to: "rfq" },
  { sig: "reclaim(uint256,uint256)", op: "SMILE_RECLAIM", to: "rfq" },
  { sig: "ship(address,bytes,address[],uint256[])", op: "SMILE_SHIP", to: "aqua" },
  { sig: "dock(address,bytes32,address[])", op: "SMILE_DOCK", to: "aqua" },
].map((c) => ({ ...c, selector: toFunctionSelector(c.sig) }));
const POLICY = CALLS.find((c) => c.timeLock);
const bits = (actions) => actions.reduce((b, a) => b | (1 << a), 0);
const chunks = (xs, n) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/** Owner signs a meta-transaction for `account`; the caller submits it as the broadcaster. */
async function signMeta(c, { handlerSelector, operationType, executionSelector, executionParams, target, gasLimit }) {
  const base = new GuardController(c.publicClient, undefined, c.account, c.chain);
  let params;
  for (let i = 0; ; i++) { // a load-balanced RPC node can trail the account's mint or last change: retry
    try { params = await base.createMetaTxParams(c.account, handlerSelector, TxAction.SIGN_META_REQUEST_AND_APPROVE, await metaTxDeadlineFor(c.publicClient, 3600), 0n, c.owner.account.address); break; }
    catch (e) { if (i >= 10) throw e; await new Promise((r) => setTimeout(r, 2000)); }
  }
  const signer = new MetaTransactionSigner(c.publicClient, undefined, c.account, c.chain);
  const unsigned = await signer.createUnsignedMetaTransactionForNew(
    { requester: c.owner.account.address, target: target ?? c.account, value: 0n, gasLimit, operationType, executionSelector, executionParams }, params);
  return signer.signMetaTransaction(unsigned, c.owner.account.address, c.ownerKey);
}

/** Read the inner Bloxchain record(s) of a mined account transaction: COMPLETED or FAILED (with the target's revert). */
async function inner(c, result, what) {
  const receipt = await result.wait();
  const outcomes = readInnerOutcomes(receipt, { address: c.account, abi: RFQ_ABI });
  const failed = outcomes.find((o) => /FAIL/i.test(String(o.status ?? o.statusName ?? "")));
  if (receipt.status !== "success" || failed) throw new Error(`${what}: ${receipt.status} (tx ${receipt.transactionHash}, gas ${receipt.gasUsed}) ${JSON.stringify(failed ?? outcomes, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  return { receipt, outcomes };
}

// Remote, load-balanced RPCs can sign a meta-tx against a node that trails the last change (a stale
// nonce), so the outer tx reverts and nothing is applied: re-sign with fresh params and resend.
async function retrying(fn) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) { if (i >= 3 || !/: reverted \(tx/.test(String(e.message))) throw e; await new Promise((r) => setTimeout(r, 6000)); }
  }
}

async function guardBatch(c, actions, what) {
  if (actions.length > GUARD_CHUNK) { for (const part of chunks(actions, GUARD_CHUNK)) await guardBatch(c, part, what); return; }
  const gas = 8_000_000n * scale();
  return retrying(async () => {
    const signed = await signMeta(c, { handlerSelector: GC_SEL.GUARD_CONFIG_BATCH_META_SELECTOR, operationType: GC_OP.CONTROLLER_CONFIG_BATCH, executionSelector: GC_SEL.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR, executionParams: guardConfigBatchExecutionParams(c.publicClient, c.defs.guard, actions), gasLimit: gas });
    const gc = new GuardController(c.publicClient, c.broadcaster.walletClient, c.account, c.chain);
    return inner(c, await gc.guardConfigBatchRequestAndApprove(signed, { from: c.broadcaster.account.address, gas, simulationMode: "warn-only" }), what);
  });
}

async function roleBatch(c, actions, what) {
  if (actions.length > ROLE_CHUNK) { for (const part of chunks(actions, ROLE_CHUNK)) await roleBatch(c, part, what); return; }
  const gas = 12_000_000n * scale();
  return retrying(async () => {
    const signed = await signMeta(c, { handlerSelector: RBAC_SEL.ROLE_CONFIG_BATCH_META_SELECTOR, operationType: RBAC_OP.ROLE_CONFIG_BATCH, executionSelector: RBAC_SEL.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR, executionParams: roleConfigBatchExecutionParams(c.publicClient, c.defs.rbac, actions), gasLimit: gas });
    const rbac = new RuntimeRBAC(c.publicClient, c.broadcaster.walletClient, c.account, c.chain);
    return inner(c, await rbac.roleConfigBatchRequestAndApprove(signed, { from: c.broadcaster.account.address, gas, simulationMode: "warn-only" }), what);
  });
}

/** The account calls `target.fn(args)`: owner-signed, broadcaster-submitted, no time lock (meta request-and-approve). */
export async function accountCall(c, target, abi, functionName, args) {
  const data = encodeFunctionData({ abi, functionName, args });
  const call = CALLS.find((x) => x.selector === data.slice(0, 10));
  return retrying(async () => {
    const signed = await signMeta(c, { handlerSelector: GC_SEL.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, operationType: keccak256(toBytes(call.op)), executionSelector: call.selector, executionParams: `0x${data.slice(10)}`, target, gasLimit: 1_500_000n * scale() });
    const gc = new GuardController(c.publicClient, c.broadcaster.walletClient, c.account, c.chain);
    return inner(c, await gc.requestAndApproveExecution(signed, { from: c.broadcaster.account.address, gas: 3_000_000n * scale() }), `${functionName} via the account`);
  });
}

const OFFICIAL = new URL("../fixtures/bloxchain-official-addresses.json", import.meta.url);

/** The context accountCall and the role calls need, for an account that already exists. */
export function accountContext({ owner, broadcaster, ownerKey, account, chainId }) {
  const net = resolveOfficialNetwork(JSON.parse(readFileSync(OFFICIAL, "utf8")), chainId);
  return { publicClient: owner.publicClient, chain: owner.chain, account, owner, ownerKey, broadcaster, factory: getOfficialAddress(net, "BasicFactory"), defs: { guard: getOfficialAddress(net, "GuardControllerDefinitions"), rbac: getOfficialAddress(net, "RuntimeRBACDefinitions") } };
}

/**
 * Mint a BasicAccount (owner = `owner`'s wallet, `broadcaster` submits), allow
 * the Smile calls on `targets` ({ weth, rfq, aqua }), create the quote-signer
 * role and add `signers`. Returns the context accountCall needs. setSignerPolicy
 * starts on the instant path for setup; call lockLoosening once it is set.
 */
export async function provisionAccount({ owner, broadcaster, recovery, ownerKey, signers, targets, chainId }) {
  const net = resolveOfficialNetwork(JSON.parse(readFileSync(OFFICIAL, "utf8")), chainId);
  const factoryAddr = getOfficialAddress(net, "BasicFactory");
  const factory = new BasicFactory(owner.publicClient, owner.walletClient, factoryAddr, owner.chain, basicFactorySendGasLimit(net));
  const mint = await factory.cloneBlox({ initialOwner: owner.account.address, broadcaster: broadcaster.account.address, recovery, timeLockPeriodSec: 86_400n }, { from: owner.account.address, ...(scale() > 1n ? { gas: 100_000_000n, simulationMode: "warn-only" } : {}) }); // repriced chains: the 16.7M envelope leaves initialize short (a half-made account)
  const account = factory.cloneAddressFromReceipt(await mint.wait());
  if (!account) throw new Error("no BloxCloned event in the mint receipt");
  // Load-balanced RPCs can answer from a node that has not seen the mint yet: wait until the clone's code is visible.
  for (let i = 0; i < 30 && !(await owner.publicClient.getCode({ address: account })); i++) await new Promise((r) => setTimeout(r, 1000));
  const c = accountContext({ owner, broadcaster, ownerKey, account, chainId });

  const guard = [];
  for (const call of CALLS) guard.push({ actionType: GuardConfigActionType.REGISTER_FUNCTION, data: encodeRegisterFunction(c.publicClient, c.defs.guard, call.sig, call.op, call.timeLock ? [...META, ...TIME_LOCK] : META) });
  for (const call of CALLS) guard.push({ actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST, data: encodeAddTargetToWhitelist(c.publicClient, c.defs.guard, call.selector, targets[call.to]) });
  await guardBatch(c, guard, "guard batch");

  const roles = [];
  for (const call of CALLS) {
    roles.push({ actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE, data: encodeAddFunctionToRole(c.publicClient, c.defs.rbac, EngineBlox.OWNER_ROLE, { functionSelector: call.selector, grantedActionsBitmap: bits([TxAction.SIGN_META_REQUEST_AND_APPROVE]), handlerForSelectors: [call.selector] }) });
    roles.push({ actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE, data: encodeAddFunctionToRole(c.publicClient, c.defs.rbac, EngineBlox.BROADCASTER_ROLE, { functionSelector: call.selector, grantedActionsBitmap: 1 << TxAction.EXECUTE_META_REQUEST_AND_APPROVE, handlerForSelectors: [call.selector] }) });
  }
  roles.push({ actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(c.publicClient, c.defs.rbac, ROLE_NAME, 3n) });
  for (const s of signers) roles.push({ actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(c.publicClient, c.defs.rbac, ROLE, s) });
  await roleBatch(c, roles, "role batch");
  return c;
}

/**
 * After setup: setSignerPolicy loses its instant (meta) grants and the owner gets only
 * the time-locked path (request, approve after the account's time lock, cancel). From
 * then on the limits tighten instantly (tightenSignerPolicy) and loosen only after a
 * public wait, unless owner and broadcaster together re-grant the instant path.
 */
export async function lockLoosening(c) {
  const add = (role, actions) => ({ actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE, data: encodeAddFunctionToRole(c.publicClient, c.defs.rbac, role, { functionSelector: POLICY.selector, grantedActionsBitmap: bits(actions), handlerForSelectors: [POLICY.selector] }) });
  const remove = (role) => ({ actionType: RoleConfigActionType.REMOVE_FUNCTION_FROM_ROLE, data: encodeRemoveFunctionFromRole(c.publicClient, c.defs.rbac, role, POLICY.selector) });
  return roleBatch(c, [remove(EngineBlox.OWNER_ROLE), remove(EngineBlox.BROADCASTER_ROLE), add(EngineBlox.OWNER_ROLE, TIME_LOCK)], "lock loosening");
}

/** The owner requests a policy change through the time lock; returns the Bloxchain txId and its release time. */
export async function requestPolicyChange(c, rfq, args) {
  const data = encodeFunctionData({ abi: RFQ_ABI, functionName: "setSignerPolicy", args });
  const gc = new GuardController(c.publicClient, c.owner.walletClient, c.account, c.chain);
  const { receipt } = await inner(c, await gc.executeWithTimeLock(rfq, 0n, POLICY.selector, `0x${data.slice(10)}`, 1_500_000n * scale(), keccak256(toBytes(POLICY.op)), { from: c.owner.account.address }), "request setSignerPolicy");
  const txId = txIdFromReceipt(receipt, { address: c.account });
  const rec = await gc.getTransaction(txId, c.owner.account.address);
  return { txId, releaseTime: rec.releaseTime };
}

/** Approve (after the time lock) or cancel a pending policy change, as the owner. */
export async function settlePolicyChange(c, txId, approve) {
  const gc = new GuardController(c.publicClient, c.owner.walletClient, c.account, c.chain);
  const r = approve ? await gc.approveTimeLockExecution(txId, { from: c.owner.account.address }) : await gc.cancelTimeLockExecution(txId, { from: c.owner.account.address });
  return inner(c, r, approve ? "approve setSignerPolicy" : "cancel setSignerPolicy");
}

export async function revokeSigner(c, wallet) {
  return roleBatch(c, [{ actionType: RoleConfigActionType.REVOKE_WALLET, data: encodeRevokeWallet(c.publicClient, c.defs.rbac, ROLE, wallet) }], "revoke");
}

export async function grantSigner(c, wallet) {
  return roleBatch(c, [{ actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(c.publicClient, c.defs.rbac, ROLE, wallet) }], "grant");
}

export const hasSignerRole = (c, wallet) => c.publicClient.readContract({ address: c.account, abi: parseAbi(["function hasRole(bytes32,address) view returns (bool)"]), functionName: "hasRole", args: [ROLE, wallet] });
