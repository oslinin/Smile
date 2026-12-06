// End-to-end local demo on Anvil (no network needed). The A6 walkthrough:
//   1. deploy Smile (script/Deploy.s.sol), the demo Uniswap/Aave mocks and BookVault (Fix 4)
//   2. Agents A (fitted surface) and B (surface + model view) open and ship RfqVault ranges
//   3. both quote; the boards show A's lower Ask
//   4. Flow 1: a taker fills A; A's net delta leaves its band and A buys ETH on "Uniswap"
//   5. Flow 2 (A6a): the taker sells the call into B's signed Bid, fee-free; B hedges by shorting ETH on "Aave"
//   6. convergence: both agents re-quote toward each other (inventory skew)
//   7. guardrail: an off-market quote is rejected on-chain by A5a's floor
//   8. capital relief (Fix 4): a short call covered by 1 WETH, then a long 3200 call releases the WETH
//   9. summary + decision logs
// Env: FORGE, ANVIL (default on PATH), SOLC_USE (passed to forge as --use), DEMO_PORT (8547).
// Remote mode (e.g. Hedera testnet): DEMO_RPC, DEMO_CHAIN_ID, DEMO_KEY (a funded key). The other
// six keys are derived from DEMO_KEY and funded with DEMO_GAS_EACH native coins (default 15).
// DEPLOY_SCRIPT=script/DeployAgents.s.sol:DeployAgents deploys only the agents' slice of Smile;
// DEMO_ADDRESSES=<env file> reuses an existing deployment instead (e.g. deployments/hedera-testnet.env).
// OPENROUTER_API_KEY (+ COPILOT_MODEL) gives B a live LLM σ view, as the copilot uses (npm run demo:llm).
// HCS_TOPIC (or HCS_CREATE=1) mirrors both decision logs to a Hedera Consensus Service topic (H1).

import { spawn, execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { BaseError, ContractFunctionRevertedError, concat, keccak256, maxUint256, numberToHex, parseEther } from "viem";

import { createAgent } from "../mm.mjs";
import { createModelAdjuster, modelConfigFromEnv } from "../lib/model.mjs";
import { openInterestSource } from "../lib/oi.mjs";
import { bestAsk, bestBid, fetchBoard, fillQuote, sellIntoBid } from "../taker.mjs";
import { AAVE_ABI, AQUA_ABI, ERC20_ABI, ORACLE_ABI, RFQ_ABI, makeClients, retryNonce, send } from "../lib/chain.mjs";
import { SAUCERSWAP_TESTNET, saucerQuote } from "../lib/venues.mjs";
import { createTopic, hashscanTopic, hcsSink, hederaClient, topicSubmitter } from "../lib/hcs.mjs";
import { bsPrice } from "../lib/pricing.mjs";
import { ROLE, ROLE_NAME, accountCall, hasSignerRole, lockLoosening, provisionAccount, revokeSigner } from "../lib/blox.mjs";
import { bookDomain, priceAsk, quoteFromJson, quoteToJson, rfqDomain, signBookQuote, signQuote, strikeWad, usdToPremiumPerUnit } from "../lib/quotes.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const PORT = Number(process.env.DEMO_PORT ?? 8547);
const REMOTE = process.env.DEMO_RPC;
const RPC = REMOTE ?? `http://127.0.0.1:${PORT}`;
// BLOX=1: fork mainnet (FORK_URL, default a public RPC) and give agent A's range to a
// Bloxchain BasicAccount minted from the official factory; A's key only holds its signer role (A5a).
const BLOX = !REMOTE && Boolean(process.env.BLOX);
const FORK_URL = BLOX ? (process.env.FORK_URL ?? "https://ethereum-rpc.publicnode.com") : undefined;
const CHAIN_ID = Number(process.env.DEMO_CHAIN_ID ?? (BLOX ? 1 : 31337));
const E6 = 10n ** 6n, E18 = 10n ** 18n;
// Anvil's default dev keys (public test keys; never use them on a real network).
const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", // deployer
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", // agent A (LP)
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", // agent A (hedge)
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6", // taker
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a", // agent B (LP)
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba", // agent B (hedge)
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e", // book writer (Fix 4)
  "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356", // BLOX: A's account broadcaster
  "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97", // BLOX: A's account recovery
  "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6", // agent C (a stress book's named agent)
];
if (REMOTE) {
  if (!process.env.DEMO_KEY) throw new Error("remote mode needs DEMO_KEY");
  if (!process.env.SEND_RETRIES) process.env.SEND_RETRIES = "5"; // remote relays can trail consensus
  KEYS[0] = process.env.DEMO_KEY;
  for (let i = 1; i < KEYS.length; i++) KEYS[i] = keccak256(concat([KEYS[0], numberToHex(i, { size: 32 })]));
}

// DEMO_PAUSE=<seconds> waits before each step, so the Agents tab can be narrated as the agents act.
const step = async (n, s) => { if (Number(process.env.DEMO_PAUSE) > 0) await new Promise((r) => setTimeout(r, Number(process.env.DEMO_PAUSE) * 1000)); console.log(`\n── ${n}. ${s} ${"─".repeat(Math.max(0, 70 - s.length))}`); };
const usd = (x) => `$${Number(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function waitForRpc(url, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`anvil did not start on ${url}`);
}

function deploySmile() {
  // DEMO_ADDRESSES=<file with NEXT_PUBLIC_*=0x… lines>: trade on an existing deployment (the one the app shows).
  if (process.env.DEMO_ADDRESSES) {
    const addr = {};
    for (const m of readFileSync(process.env.DEMO_ADDRESSES, "utf8").matchAll(/(NEXT_PUBLIC_[A-Z_]+)=(0x[0-9a-fA-F]{40})/g)) addr[m[1]] = m[2];
    return addr;
  }
  const args = ["script", process.env.DEPLOY_SCRIPT ?? "script/Deploy.s.sol:Deploy", "--rpc-url", RPC, "--broadcast", "--slow"];
  if (process.env.SOLC_USE) args.push("--use", process.env.SOLC_USE);
  const out = execFileSync(process.env.FORGE ?? "forge", args, { cwd: REPO, env: { ...process.env, PRIVATE_KEY: KEYS[0] }, encoding: "utf8", maxBuffer: 64 << 20 });
  const addr = {};
  for (const m of out.matchAll(/(NEXT_PUBLIC_[A-Z_]+)=(0x[0-9a-fA-F]{40})/g)) addr[m[1]] = m[2];
  if (!addr.NEXT_PUBLIC_RFQ_VAULT) throw new Error("deploy output had no NEXT_PUBLIC_RFQ_VAULT");
  return addr;
}

const artifact = (file, name) => JSON.parse(readFileSync(join(REPO, "out", file, `${name}.json`), "utf8"));

/** Deploy a forge artifact; `libs` maps library names to deployed addresses for linking. */
async function deployArtifact(clients, file, name, args, libs = {}) {
  const art = artifact(file, name);
  let code = art.bytecode.object;
  for (const refs of Object.values(art.bytecode.linkReferences ?? {})) {
    for (const [lib, spots] of Object.entries(refs)) {
      if (!libs[lib]) throw new Error(`${name} needs library ${lib}`);
      for (const { start, length } of spots) code = code.slice(0, 2 + start * 2) + libs[lib].slice(2).toLowerCase() + code.slice(2 + (start + length) * 2);
    }
  }
  const hash = await retryNonce(() => clients.walletClient.deployContract({ abi: art.abi, bytecode: code, args }));
  const rc = await clients.publicClient.waitForTransactionReceipt({ hash });
  // Load-balanced RPCs can serve a node that has not seen the block yet; a call simulated there
  // against an empty address "succeeds" with too little gas. Wait until the code is visible.
  for (let i = 0; i < 30 && !(await clients.publicClient.getCode({ address: rc.contractAddress })); i++) await new Promise((r) => setTimeout(r, 1000));
  return rc.contractAddress;
}

function revertName(err) {
  if (err instanceof BaseError) {
    const r = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (r?.data?.errorName) return `${r.data.errorName}(${(r.data.args ?? []).map(String).join(", ")})`;
    return err.shortMessage;
  }
  return String(err);
}

async function main() {
  const logs = { A: join(HERE, "..", "logs", "demo-agent-A.jsonl"), B: join(HERE, "..", "logs", "demo-agent-B.jsonl"), C: join(HERE, "..", "logs", "demo-agent-C.jsonl") };
  for (const p of Object.values(logs)) rmSync(p, { force: true });

  await step(1, "Start anvil; deploy Smile, the Uniswap/Aave mocks and BookVault (Fix 4)");
  const anvil = REMOTE ? undefined : spawn(process.env.ANVIL ?? "anvil", ["--port", String(PORT), "--silent", ...(FORK_URL ? ["--fork-url", FORK_URL, "--chain-id", String(CHAIN_ID), "--gas-limit", "60000000"] : [])], { stdio: "ignore" });
  const cleanup = () => { try { anvil?.kill("SIGTERM"); } catch { /* gone */ } };
  process.on("exit", cleanup);
  const agents = [];
  let hcs;
  try {
    await waitForRpc(RPC, FORK_URL ? 60000 : 15000);
    if (FORK_URL) {
      // On mainnet, Anvil's public dev addresses carry EIP-7702 delegations (sweeper bots), so
      // ERC-1271-aware checks (BookVault's SignatureChecker) treat them as contracts. Clear them on the fork.
      for (const k of KEYS) {
        const address = makeClients(RPC, CHAIN_ID, k).account.address;
        await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_setCode", params: [address, "0x"] }) });
      }
    }
    const startBlock = await makeClients(RPC, CHAIN_ID).publicClient.getBlockNumber(); // log scans start here (a fork has history upstream)
    const a = deploySmile();
    const deployer = makeClients(RPC, CHAIN_ID, KEYS[0]);
    if (REMOTE) {
      // New addresses need native gas (on Hedera the first transfer also creates the account).
      const each = parseEther(process.env.DEMO_GAS_EACH ?? "15");
      for (let i = 1; i < KEYS.length; i++) {
        const to = makeClients(RPC, CHAIN_ID, KEYS[i]).account.address;
        if ((await deployer.publicClient.getBalance({ address: to })) >= each / 2n) continue;
        const hash = await retryNonce(() => deployer.walletClient.sendTransaction({ to, value: each }));
        await deployer.publicClient.waitForTransactionReceipt({ hash });
      }
    }
    const usdc = a.NEXT_PUBLIC_USDC_ADDRESS, weth = a.NEXT_PUBLIC_WETH_ADDRESS, oracle = a.NEXT_PUBLIC_SPOT_ORACLE, rfq = a.NEXT_PUBLIC_RFQ_VAULT;
    // UNISWAP_ROUTER=<SwapRouter02>: hedge on real Uniswap V3 (a WETH/USDC pool at fee 500 must exist), not the stand-in.
    const realRouter = process.env.UNISWAP_ROUTER;
    const router = realRouter ?? (await deployArtifact(deployer, "DemoSwapRouter.sol", "DemoSwapRouter", [oracle, weth, usdc]));
    const aavePool = await deployArtifact(deployer, "DemoAavePool.sol", "DemoAavePool", [oracle, usdc, weth]);
    const factory = await deployArtifact(deployer, "OptionTokenFactory.sol", "OptionTokenFactory", []);
    const BOOK_ABI = artifact("BookVault.sol", "BookVault").abi;
    const SBOOK_ABI = artifact("StressBookVault.sol", "StressBookVault").abi;
    const SETTLE_ABI = artifact("AquaOptionSettlement.sol", "AquaOptionSettlement").abi;
    const book = await deployArtifact(deployer, "BookVault.sol", "BookVault", [usdc, weth, oracle, rfq, router, 500, factory, deployer.account.address]);
    const bookSettlement = await deployArtifact(deployer, "AquaOptionSettlement.sol", "AquaOptionSettlement", [deployer.account.address, deployer.account.address, oracle]);
    await send(deployer, { address: bookSettlement, abi: SETTLE_ABI, functionName: "setRegistrar", args: [book] });
    await send(deployer, { address: book, abi: BOOK_ABI, functionName: "setSettlement", args: [bookSettlement] });
    await send(deployer, { address: book, abi: BOOK_ABI, functionName: "setProtocolFee", args: [10_000_000, deployer.account.address] });

    const addrOf = (i) => makeClients(RPC, CHAIN_ID, KEYS[i]).account.address;
    const taker = makeClients(RPC, CHAIN_ID, KEYS[3]);
    const writer = makeClients(RPC, CHAIN_ID, KEYS[6]);
    const mint = (token, to, amt) => send(deployer, { address: token, abi: ERC20_ABI, functionName: "mint", args: [to, amt] });
    if (!realRouter) {
      await mint(usdc, router, 5_000_000n * E6);
      await mint(weth, router, 1_000n * E18);
    }
    await mint(weth, aavePool, 500n * E18);
    for (const lp of [1, 4]) await mint(weth, addrOf(lp), 5n * E18);
    await mint(usdc, addrOf(4), 10_000n * E6); // B's LP wallet pays its bids (A6a)
    for (const h of [2, 5]) await mint(usdc, addrOf(h), 50_000n * E6);
    await mint(usdc, taker.account.address, 100_000n * E6);
    await mint(weth, writer.account.address, 1n * E18);
    await mint(usdc, writer.account.address, 1_000n * E6);
    await send(deployer, { address: oracle, abi: ORACLE_ABI, functionName: "setAnswer", args: [3000n * 10n ** 8n] }); // fresh price
    console.log(`RfqVault  ${rfq}\nBookVault ${book}\nrouter    ${router} (${realRouter ? "Uniswap V3 SwapRouter02" : "DemoSwapRouter, Uniswap-shaped"})\nAave      ${aavePool} (DemoAavePool, Aave V3-shaped)\nspot      $3,000`);

    // Hedera: SaucerSwap is the hedge venue (Uniswap's role on other chains). Its testnet has no
    // ETH pool and takes only HTS tokens, so the agents quote it before each hedge, log the result
    // (to HCS too) and fall back to the stand-in router. SAUCERSWAP=0 turns it off.
    const saucerswap = (CHAIN_ID === 296 && process.env.SAUCERSWAP !== "0") || process.env.SAUCERSWAP === "1" ? SAUCERSWAP_TESTNET : undefined;
    if (saucerswap) {
      const pc = deployer.publicClient;
      const live = await saucerQuote(pc, saucerswap, { tokenIn: saucerswap.usdc, tokenOut: saucerswap.whbar, amountIn: 10n * E6 });
      const eth = await saucerQuote(pc, saucerswap, { tokenIn: usdc, tokenOut: weth, amountIn: 1000n * E6 });
      console.log(`SaucerSwap V2 (router ${saucerswap.router}): 10 USDC -> ${live.ok ? (Number(live.amountOut) / 1e8).toFixed(4) + " HBAR" : live.reason}; WETH/USDC: ${eth.ok ? "pool found" : eth.reason}`);
    }

    if (process.env.HCS_TOPIC || process.env.HCS_CREATE) {
      const net = process.env.HEDERA_NETWORK ?? "testnet";
      const h = await hederaClient({ privateKey: process.env.HEDERA_KEY ?? KEYS[0], network: net }); // HEDERA_KEY: post from another chain's run
      const topic = process.env.HCS_TOPIC ?? (await createTopic(h, "Smile agents A and B: decision log (H1)"));
      hcs = { h, topic, sink: hcsSink(topicSubmitter(h, topic), { onError: (e) => console.log(`  HCS post failed, trading continues: ${e.message}`) }) };
      console.log(`decision log on HCS: topic ${topic}  ${hashscanTopic(net, topic)}`);
    }

    await step(2, "Agents A and B open and ship their own RfqVault ranges");
    const expiry = Math.floor(Date.now() / 1000) + 30 * 86400;
    const common = {
      rpcUrl: RPC, chainId: CHAIN_ID, addresses: { rfq, aqua: a.NEXT_PUBLIC_AQUA, usdc, weth, oracle, router, aavePool },
      expiry, range: { strikeMin: 2500, strikeMax: 3500, capacityWeth: 3 }, halfSpread: 0.006, ttlSec: REMOTE ? 300 : 45, // slow testnet blocks outlast a 45 s quote
      fixturePath: join(HERE, "..", "fixtures", "deribit-eth-synthetic.json"), liveData: false,
      limits: { band: 0.1, maxHedgeEth: 2, slippageBps: 50, minHealthFactor: 1.5, dailyCostBudgetUsd: 100 },
      logSink: hcs?.sink, saucerswap,
    };
    let blox, aRange = {};
    if (BLOX) {
      // A5a with the real Bloxchain contracts: the LP (KEYS[1]) owns a BasicAccount that owns A's
      // range; A's own key only holds the quote-signer role, so A signs but never touches the capital.
      const [owner, broadcaster] = [makeClients(RPC, CHAIN_ID, KEYS[1]), makeClients(RPC, CHAIN_ID, KEYS[7])];
      const signer = makeClients(RPC, CHAIN_ID, KEYS[8]).account.address;
      blox = await provisionAccount({ owner, broadcaster, recovery: addrOf(0), ownerKey: KEYS[1], signers: [signer], chainId: CHAIN_ID, targets: { weth, rfq, aqua: a.NEXT_PUBLIC_AQUA } });
      await mint(weth, blox.account, 3n * E18);
      await accountCall(blox, weth, ERC20_ABI, "approve", [a.NEXT_PUBLIC_AQUA, maxUint256]);
      await accountCall(blox, rfq, RFQ_ABI, "openRange", [strikeWad(2500), strikeWad(3500), BigInt(expiry), 3n * E18, true]);
      const authId = (await deployer.publicClient.readContract({ address: rfq, abi: RFQ_ABI, functionName: "nextAuthId" })) - 1n;
      const [app, strategy, tokens, amounts] = await deployer.publicClient.readContract({ address: rfq, abi: RFQ_ABI, functionName: "getShipParams", args: [authId] });
      await accountCall(blox, a.NEXT_PUBLIC_AQUA, AQUA_ABI, "ship", [app, strategy, tokens, amounts]);
      await accountCall(blox, rfq, RFQ_ABI, "setSignerPolicy", [authId, ROLE, 9000, 120, 0n]);
      await lockLoosening(blox); // from here, the limits loosen only through the account's 1-day time lock
      aRange = { authId, lpKey: KEYS[8], fromBlock: startBlock };
      console.log(`  A's LP is Bloxchain BasicAccount ${blox.account} (official factory ${blox.factory}), owner ${owner.account.address}`);
      console.log(`  range #${authId} owned by the account; A signs with ${signer} (${ROLE_NAME}: ${await hasSignerRole(blox, signer)}); floor 90%, max quote life 120 s`);
    }
    const A = createAgent({ ...common, name: "agent-A", persona: "A", lpKey: KEYS[1], hedgeKey: KEYS[2], strikes: [3000], boardPort: 8601, floorBps: 9000, logPath: logs.A, ...(BLOX ? { ...aRange, floorBps: undefined } : {}) });
    const B = createAgent({ ...common, name: "agent-B", persona: "B", lpKey: KEYS[4], hedgeKey: KEYS[5], strikes: [3000, 3200], boardPort: 8602, floorBps: 9000, logPath: logs.B, bids: true, openInterest: openInterestSource({ subgraphUrl: process.env.SUBGRAPH_URL, publicClient: deployer.publicClient, rfq, fromBlock: startBlock }), model: modelConfigFromEnv() ? createModelAdjuster({ ...modelConfigFromEnv(), refreshSec: 3600, timeoutMs: 30_000 }) /* free models answer in 2-15 s */ : undefined });
    console.log(modelConfigFromEnv() ? `B's σ view: LLM ${modelConfigFromEnv().model} (clamped to ±5 vol pts)` : "B's σ view: deterministic fallback (set OPENROUTER_API_KEY, or npm run demo:llm)");
    agents.push(A, B);
    await A.start();
    await B.start();

    await step(3, "Both price, sign and serve quotes");
    await A.tick();
    await B.tick();
    const boards = async () => Promise.all([8601, 8602].map((p) => fetchBoard(`http://127.0.0.1:${p}/quotes`)));
    let [bA, bB] = await boards();
    const atm = (b) => b.quotes.find((q) => q.strike === 3000);
    const show = (b) => { const q = atm(b); console.log(`  ${b.agent}: K=3000 σ ${(q.sigma * 100).toFixed(1)}%  fair ${usd(q.fair)}  Ask ${usd(q.ask)}  delta ${q.delta.toFixed(3)}`); };
    show(bA); show(bB);
    const bidOf = (b) => b.bids?.find((q) => q.strike === 3000);
    console.log(`  agent-B also bids ${usd(bidOf(bB).bidUsd)} for the 3000 call (A6a)`);
    const bidBefore = bidOf(bB).bidUsd;
    const askBefore = { A: atm(bA).ask, B: atm(bB).ask };

    await step(4, "Flow 1: a taker buys the call from the lower Ask (A); A hedges on Uniswap");
    const best = bestAsk([bA, bB], 3000, 1);
    const f1 = await fillQuote({ clients: taker, rfq, usdc, quote: best.quote, signature: best.signature, units: 1 });
    console.log(`  taker filled ${best.agent}: ${usd(f1.lpPremium)} + 1% fee ${usd(f1.fee)} = ${usd(f1.total)} (formula Ask ${usd(f1.formula)})`);
    const tA = await A.tick();
    console.log(`  A: net delta ${tA.hedge.risk.delta.toFixed(3)} ETH -> ${tA.hedge.decision.action} ${tA.hedge.decision.eth.toFixed(4)} ETH; hedge holds ${A.state.hedge.held.toFixed(4)} WETH`);

    await step(5, "Flow 2: the taker sells the call into B's Bid (A6a, fee-free); B shorts ETH on Aave");
    [bA, bB] = await boards();
    let bb = bestBid([bA, bB], 3000, 1);
    // Remote relays can trail the last fill, so B may skip a cycle's bids: re-tick until it bids again.
    for (let i = 0; !bb && i < 10; i++) { await new Promise((r) => setTimeout(r, 3000)); await B.tick(); [bA, bB] = await boards(); bb = bestBid([bA, bB], 3000, 1); }
    const f2 = await sellIntoBid({ clients: taker, rfq, bid: bb.bid, signature: bb.signature, units: 1, expiry });
    console.log(`  taker sold to ${bb.agent} at ${usd(f2.proceeds)}, no fee (bought from A for ${usd(f1.total)}: ${usd(f2.proceeds - f1.total)})`);
    const tB = await B.tick(); // B sees BidFilled: it is long 1 call
    const acct = await B.hedger.publicClient.readContract({ address: aavePool, abi: AAVE_ABI, functionName: "getUserAccountData", args: [B.hedger.account.address] });
    console.log(`  B: net delta ${tB.hedge.risk.delta.toFixed(3)} ETH -> ${tB.hedge.decision.action} ${tB.hedge.decision.eth.toFixed(4)} ETH; Aave debt ${B.state.hedge.debt.toFixed(4)} WETH, health factor ${(Number(acct[5]) / 1e18).toFixed(2)}`);

    await step(6, "Convergence: inventory skew moves A's Ask and B's Bid toward each other");
    await A.tick();
    await B.tick();
    [bA, bB] = await boards();
    const gap0 = bidBefore - askBefore.A, gap1 = bidOf(bB).bidUsd - atm(bA).ask;
    console.log(`  A's Ask ${usd(askBefore.A)} -> ${usd(atm(bA).ask)} (short 1 call)`);
    console.log(`  B's Bid ${usd(bidBefore)} -> ${usd(bidOf(bB).bidUsd)} (long 1 call)`);
    console.log(`  B's Bid minus A's Ask (with A's 1% fee): ${usd(gap0 - askBefore.A * 0.01)} -> ${usd(gap1 - atm(bA).ask * 0.01)}  (an arbitrage while positive)`);

    await step(7, "Guardrail: an off-market quote (stale 68% vol) is rejected on-chain");
    const T = 30 / 365;
    const bad = priceAsk({ fair: bsPrice(3000, 3000, T, 0.68, true), spot: 3000, halfSpread: 0.006 });
    const badQuote = { authId: A.state.authId, strike: strikeWad(3000), maxAmount: E18, premiumPerUnit: usdToPremiumPerUnit(bad.ask), ttl: BigInt(Math.floor(Date.now() / 1000) + 45), nonce: 777n };
    const badSig = await signQuote(A.lp.account, rfqDomain(CHAIN_ID, rfq), badQuote);
    try {
      await fillQuote({ clients: taker, rfq, usdc, quote: quoteToJson(badQuote), signature: badSig, units: 1 });
      console.log("  UNEXPECTED: the off-market quote filled");
      process.exitCode = 1;
    } catch (err) {
      const why = revertName(err);
      A.log.write("rejected", { ask: +bad.ask.toFixed(2), sigma: 0.68, reason: `off-market quote ${usd(bad.ask)} rejected on-chain: ${why}` });
      console.log(`  quote ${usd(bad.ask)} -> rejected on-chain: ${why}`);
    }

    if (BLOX) {
      await step("7b", "Bloxchain: the LP revokes A's signer role; A's next quote is rejected on-chain");
      await revokeSigner(blox, A.lp.account.address);
      await A.tick();
      [bA] = await boards();
      try {
        await fillQuote({ clients: taker, rfq, usdc, quote: atm(bA).quote, signature: atm(bA).signature, units: 1 });
        console.log("  UNEXPECTED: a revoked signer's quote filled");
        process.exitCode = 1;
      } catch (err) {
        const why = revertName(err);
        A.log.write("rejected", { reason: `signer revoked by the LP's Bloxchain account: ${why}` });
        console.log(`  hasRole = ${await hasSignerRole(blox, A.lp.account.address)}; A's fresh quote ${usd(atm(bA).ask)} -> rejected on-chain: ${why}`);
      }
    }

    await step(8, "Capital relief (Fix 4): the long 3200 call releases the covering WETH");
    for (const [token, spender, c] of [[weth, book, writer], [usdc, book, writer], [usdc, book, taker]]) await send(c, { address: token, abi: ERC20_ABI, functionName: "approve", args: [spender, maxUint256] });
    await send(writer, { address: book, abi: BOOK_ABI, functionName: "deposit", args: [BigInt(expiry), 0n, E18] });
    const sell = priceAsk({ fair: bsPrice(3000, 3000, T, 0.78, true), spot: 3000, halfSpread: 0.006 });
    const bq = { writer: writer.account.address, expiry: BigInt(expiry), strike: strikeWad(3000), isCall: true, maxAmount: E18, premiumPerUnit: usdToPremiumPerUnit(sell.ask), ttl: BigInt(Math.floor(Date.now() / 1000) + 60), nonce: 1n };
    const bsig = await signBookQuote(writer.account, bookDomain(CHAIN_ID, book), bq);
    await send(taker, { address: book, abi: BOOK_ABI, functionName: "fill", args: [bq, bsig, E18, maxUint256] });
    const view = async () => {
      const [minV, , ok] = await writer.publicClient.readContract({ address: book, abi: BOOK_ABI, functionName: "worstCase", args: [writer.account.address, BigInt(expiry)] });
      const freeW = await writer.publicClient.readContract({ address: book, abi: BOOK_ABI, functionName: "freeWeth", args: [writer.account.address, BigInt(expiry)] });
      const b = await writer.publicClient.readContract({ address: book, abi: BOOK_ABI, functionName: "bookOf", args: [writer.account.address, BigInt(expiry)] });
      return { minV: Number(minV) / 1e18, ok, freeWeth: Number(freeW) / 1e18, usdc: Number(b.usdc) / 1e6, weth: Number(b.weth) / 1e18 };
    };
    const before = await view();
    console.log(`  before: short 1 x 3000 call covered by ${before.weth} WETH (${usd(before.weth * 3000)} of ETH locked), ${usd(before.usdc)} premium in the book, free WETH ${before.freeWeth}`);
    [bA, bB] = await boards();
    const q3200 = bB.quotes.find((q) => q.strike === 3200);
    await send(writer, {
      address: book, abi: BOOK_ABI, functionName: "buyLong",
      args: [writer.account.address, BigInt(expiry), quoteFromJson(q3200.quote), q3200.signature, E18, BigInt(Math.ceil(q3200.ask * 1.05 * 1e6))],
    });
    const mid = await view();
    const topUp = Math.max(0, Math.ceil((200 - mid.usdc + 1) * 1e6));
    if (topUp > 0) await send(writer, { address: book, abi: BOOK_ABI, functionName: "deposit", args: [BigInt(expiry), BigInt(topUp), 0n] });
    const after = await view();
    console.log(`  bought B's 3200 call for about ${usd(q3200.ask)} from the book's USDC; topped up ${usd(topUp / 1e6)}`);
    console.log(`  after: worst case = the $200 width, held as ${usd(after.usdc)} USDC; free WETH ${after.freeWeth}`);
    await send(writer, { address: book, abi: BOOK_ABI, functionName: "withdraw", args: [BigInt(expiry), 0n, E18] });
    const done = await view();
    console.log(`  withdrew 1 WETH: book now ${done.weth} WETH, ${usd(done.usdc)} USDC, rule holds: ${done.ok}`);
    console.log(`  (a partial 0.55 ETH delta hedge would count only under Fix 5's stress-tested margin)`);

    await step("8b", "Hedging inside the book (Fix 5): agent C sells from a stress-margin book and hedges in it");
    const bsLib = await deployArtifact(deployer, "BlackScholes.sol", "BlackScholes", []);
    const sbook = await deployArtifact(deployer, "StressBookVault.sol", "StressBookVault", [usdc, weth, oracle, rfq, router, 500, factory, deployer.account.address], { BlackScholes: bsLib });
    const sSettle = await deployArtifact(deployer, "AquaOptionSettlement.sol", "AquaOptionSettlement", [deployer.account.address, deployer.account.address, oracle]);
    await send(deployer, { address: sSettle, abi: SETTLE_ABI, functionName: "setRegistrar", args: [sbook] });
    await send(deployer, { address: sbook, abi: BOOK_ABI, functionName: "setSettlement", args: [sSettle] });
    const agentC = makeClients(RPC, CHAIN_ID, KEYS[9]).account.address;
    await mint(usdc, writer.account.address, 2_000n * E6);
    await send(writer, { address: usdc, abi: ERC20_ABI, functionName: "approve", args: [sbook, maxUint256] });
    await send(writer, { address: sbook, abi: SBOOK_ABI, functionName: "enableStress", args: [BigInt(expiry)] });
    await send(writer, { address: sbook, abi: SBOOK_ABI, functionName: "deposit", args: [BigInt(expiry), 2_000n * E6, 0n] });
    await send(writer, { address: sbook, abi: SBOOK_ABI, functionName: "setLimits", args: [agentC, 100, 0n] }); // C may swap within 1% of the oracle, buy no options
    await send(writer, { address: sbook, abi: SBOOK_ABI, functionName: "setSellCap", args: [E18] });          // and sell at most 1 option a day
    console.log(`  the writer opts a book into stress margin (StressBookVault ${sbook}), deposits $2,000 USDC, names agent C ${agentC}`);
    const C = createAgent({ ...common, name: "agent-C", persona: "A", lpKey: KEYS[9], hedgeKey: KEYS[9], strikes: [3000], boardPort: 8603, logPath: logs.C, book: { address: sbook, writer: writer.account.address } });
    agents.push(C);
    await C.start();
    await C.tick();
    const cq = C.state.quotes[0];
    await send(taker, { address: usdc, abi: ERC20_ABI, functionName: "approve", args: [sbook, maxUint256] });
    await send(taker, { address: sbook, abi: SBOOK_ABI, functionName: "fill", args: [cq.quote, cq.signature, E18, BigInt(Math.ceil(cq.ask * 1.02 * 1e6))] });
    const stressView = async () => {
      const [minEq, buf, status] = await deployer.publicClient.readContract({ address: sbook, abi: SBOOK_ABI, functionName: "stressOf", args: [writer.account.address, BigInt(expiry)] });
      const [sig] = await deployer.publicClient.readContract({ address: sbook, abi: SBOOK_ABI, functionName: "stressParamsOf", args: [writer.account.address, BigInt(expiry)] });
      const now = await deployer.publicClient.readContract({ address: sbook, abi: SBOOK_ABI, functionName: "equityAt", args: [writer.account.address, BigInt(expiry), 3000n * E18, sig] });
      const b = await deployer.publicClient.readContract({ address: sbook, abi: SBOOK_ABI, functionName: "bookOf", args: [writer.account.address, BigInt(expiry)] });
      return { minEq: Number(minEq) / 1e18, buf: Number(buf) / 1e18, status: ["NONE", "HEALTHY", "MARGIN_CALL", "LIQUIDATABLE"][Number(status)], loss: Number(now - minEq) / 1e18, usdc: Number(b.usdc) / 1e6, weth: Number(b.weth) / 1e18 };
    };
    const s0 = await stressView();
    console.log(`  C (not the writer) signed the book quote; the taker paid ${usd(cq.ask)}. Unhedged: stress loss ${usd(s0.loss)} (spot ±30%, σ ±10 pts), ${s0.status}`);
    const tC = await C.tick();
    const s1 = await stressView();
    console.log(`  C: net delta ${tC.hedge.risk.delta.toFixed(3)} ETH -> bought ${s1.weth.toFixed(4)} WETH inside the book (BookVault.swap); stress loss ${usd(s0.loss)} -> ${usd(s1.loss)}, ${s1.status}`);
    const free = Math.floor(Math.min(s1.usdc, s1.minEq - s1.buf) * 1e6) - 1;
    await send(writer, { address: sbook, abi: SBOOK_ABI, functionName: "withdraw", args: [BigInt(expiry), BigInt(free), 0n] });
    const s2 = await stressView();
    // Logged so the app's agent-C card can show the margin story (and it is mirrored to HCS).
    C.log.write("margin", { stressBefore: +s0.loss.toFixed(2), stressAfter: +s1.loss.toFixed(2), withdrew: +(free / 1e6).toFixed(2), room: +(s1.minEq - s1.buf).toFixed(2), backedWeth: +s2.weth.toFixed(4), backedUsdc: +s2.usdc.toFixed(2), fullCover: 3000, status: s2.status,
      reason: `hedge inside the book cut the stress loss ${usd(s0.loss)} -> ${usd(s1.loss)}; the writer withdrew ${usd(free / 1e6)}` });
    console.log(`  the writer withdraws ${usd(free / 1e6)}: one short call now backed by ${s2.weth.toFixed(4)} WETH + ${usd(s2.usdc)} USDC (${usd(s2.weth * 3000 + s2.usdc)}), ${s2.status}; Fix 4's full cover would lock 1 WETH (${usd(3000)})`);

    await step("8c", "Learning: five minutes on, spot is up 2%; each agent marks its fills to market");
    await send(deployer, { address: oracle, abi: ORACLE_ABI, functionName: "setAnswer", args: [3060n * 10n ** 8n] });
    const later = Math.floor(Date.now() / 1000) + 301; // the agents' clock jumps past the 5-minute markout horizon
    const hs = (ag) => `${((ag.state.halfSpread[3000] ?? 0.006) * 100).toFixed(2)}%`;
    const marks = (ag) => readFileSync(ag.log.path, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.type === "markout" && r.strike === 3000);
    await A.tick(later);
    await B.tick(later);
    for (const [n, ag] of [["A", A], ["B", B]]) for (const r of marks(ag)) console.log(`  ${n}: ${r.reason}`);
    console.log(`  3000-strike half-spread: A ${hs(A)}, B ${hs(B)}  (a pick-off widens it; good fills ease it back to 0.60%)`);

    await step(9, "Summary");
    for (const [k, p] of Object.entries(logs)) {
      const lines = readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const by = (t) => lines.filter((l) => l.type === t).length;
      console.log(`  agent-${k}: ${p}\n    ${lines.length} records: ${by("quote")} quotes, ${by("fill")} fills, ${by("bought")} bought, ${by("hedge")} hedges, ${by("rejected")} rejected, ${by("markout")} markouts`);
    }
    console.log(`  A hedge: ${A.state.hedge.held.toFixed(4)} WETH held | B hedge: ${B.state.hedge.debt.toFixed(4)} WETH borrowed on Aave`);
    if (hcs) {
      await hcs.sink.flush();
      console.log(`  HCS topic ${hcs.topic}: ${hcs.sink.stats.posted} records posted, ${hcs.sink.stats.failed} failed`);
    }
  } finally {
    for (const ag of agents) await ag.stop().catch(() => {});
    if (hcs) { await hcs.sink.flush(); hcs.h.client.close(); }
    cleanup();
  }
}

main().then(() => process.exit(process.exitCode ?? 0), (err) => { console.error(err); process.exit(1); });
