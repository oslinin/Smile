// End-to-end local demo on Anvil (no network needed):
//   1. start anvil, deploy Smile (script/Deploy.s.sol) and the demo Uniswap/Aave mocks
//   2. Agent A opens and ships an RfqVault call range, sets an on-chain price floor
//   3. Agent A prices from its fitted surface, signs a quote, serves it on its board
//   4. a taker fills the best Ask on-chain
//   5. Agent A sees the fill, its net delta leaves the band, it buys ETH on "Uniswap"
//   6. an off-market quote (stale 68% vol) is rejected on-chain by the floor
//   7. summary + the decision log
// Env: FORGE (default "forge"), ANVIL (default "anvil"), SOLC_USE (passed as --use),
//      DEMO_PORT (default 8547), BOARD_PORT (default 8601).

import { spawn, execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { BaseError, ContractFunctionRevertedError, maxUint256 } from "viem";

import { createAgent } from "../mm.mjs";
import { bestAsk, fetchBoard, fillQuote } from "../taker.mjs";
import { ERC20_ABI, ORACLE_ABI, makeClients, send } from "../lib/chain.mjs";
import { bsPrice } from "../lib/pricing.mjs";
import { priceAsk, rfqDomain, signQuote, strikeWad, usdToPremiumPerUnit, quoteToJson } from "../lib/quotes.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const PORT = Number(process.env.DEMO_PORT ?? 8547);
const RPC = `http://127.0.0.1:${PORT}`;
const BOARD_PORT = Number(process.env.BOARD_PORT ?? 8601);
const CHAIN_ID = 31337;
// Anvil's default dev keys (public test keys; never use them on a real network).
const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];

const step = (n, s) => console.log(`\n── ${n}. ${s} ${"─".repeat(Math.max(0, 66 - s.length))}`);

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
  const args = ["script", "script/Deploy.s.sol:Deploy", "--rpc-url", RPC, "--broadcast", "--slow"];
  if (process.env.SOLC_USE) args.push("--use", process.env.SOLC_USE);
  const out = execFileSync(process.env.FORGE ?? "forge", args, { cwd: REPO, env: { ...process.env, PRIVATE_KEY: KEYS[0] }, encoding: "utf8", maxBuffer: 64 << 20 });
  const addr = {};
  for (const m of out.matchAll(/(NEXT_PUBLIC_[A-Z_]+)=(0x[0-9a-fA-F]{40})/g)) addr[m[1]] = m[2];
  if (!addr.NEXT_PUBLIC_RFQ_VAULT) throw new Error("deploy output had no NEXT_PUBLIC_RFQ_VAULT");
  return addr;
}

async function deployArtifact(clients, file, name, args) {
  const art = JSON.parse(readFileSync(join(REPO, "out", file, `${name}.json`), "utf8"));
  const hash = await clients.walletClient.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args });
  const rc = await clients.publicClient.waitForTransactionReceipt({ hash });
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
  const logPath = join(HERE, "..", "logs", "demo-agent-A.jsonl");
  rmSync(logPath, { force: true });

  step(1, "Start anvil and deploy Smile + demo Uniswap/Aave mocks");
  const anvil = spawn(process.env.ANVIL ?? "anvil", ["--port", String(PORT), "--silent"], { stdio: "ignore" });
  const cleanup = () => { try { anvil.kill("SIGTERM"); } catch { /* gone */ } };
  process.on("exit", cleanup);
  try {
    await waitForRpc(RPC);
    const a = deploySmile();
    const deployer = makeClients(RPC, CHAIN_ID, KEYS[0]);
    const usdc = a.NEXT_PUBLIC_USDC_ADDRESS, weth = a.NEXT_PUBLIC_WETH_ADDRESS, oracle = a.NEXT_PUBLIC_SPOT_ORACLE;
    const router = await deployArtifact(deployer, "DemoSwapRouter.sol", "DemoSwapRouter", [oracle, weth, usdc]);
    const aavePool = await deployArtifact(deployer, "DemoAavePool.sol", "DemoAavePool", [oracle, usdc, weth]);
    const lpA = makeClients(RPC, CHAIN_ID, KEYS[1]).account.address;
    const hedgeA = makeClients(RPC, CHAIN_ID, KEYS[2]).account.address;
    const taker = makeClients(RPC, CHAIN_ID, KEYS[3]);
    const mint = (token, to, amt) => send(deployer, { address: token, abi: ERC20_ABI, functionName: "mint", args: [to, amt] });
    await mint(usdc, router, 5_000_000n * 10n ** 6n);
    await mint(weth, router, 1_000n * 10n ** 18n);
    await mint(weth, aavePool, 500n * 10n ** 18n);
    await mint(weth, lpA, 5n * 10n ** 18n);
    await mint(usdc, hedgeA, 50_000n * 10n ** 6n);
    await mint(usdc, taker.account.address, 100_000n * 10n ** 6n);
    // The mock oracle's last update is the deploy; refresh it so quotes are fresh.
    await send(deployer, { address: oracle, abi: ORACLE_ABI, functionName: "setAnswer", args: [3000n * 10n ** 8n] });
    console.log(`RfqVault ${a.NEXT_PUBLIC_RFQ_VAULT}\nrouter   ${router} (DemoSwapRouter)\nAave     ${aavePool} (DemoAavePool)\nspot     $3,000`);

    step(2, "Agent A opens and ships its RfqVault range; sets a 90% floor on-chain");
    const now = Math.floor(Date.now() / 1000);
    const agent = createAgent({
      name: "agent-A", persona: "A", rpcUrl: RPC, chainId: CHAIN_ID, lpKey: KEYS[1], hedgeKey: KEYS[2],
      addresses: { rfq: a.NEXT_PUBLIC_RFQ_VAULT, aqua: a.NEXT_PUBLIC_AQUA, usdc, weth, oracle, router, aavePool },
      expiry: now + 30 * 86400, range: { strikeMin: 2500, strikeMax: 3500, capacityWeth: 2 },
      strikes: [3000], halfSpread: 0.006, ttlSec: 45, boardPort: BOARD_PORT, floorBps: 9000,
      fixturePath: join(HERE, "..", "fixtures", "deribit-eth-synthetic.json"), liveData: false,
      logPath, limits: { band: 0.1, maxHedgeEth: 2, slippageBps: 50, minHealthFactor: 1.5, dailyCostBudgetUsd: 100 },
    });
    await agent.start();

    step(3, "Agent A prices from its fitted surface and signs a quote");
    await agent.tick();
    const board = await fetchBoard(`http://127.0.0.1:${BOARD_PORT}/quotes`);
    const q = board.quotes[0];
    console.log(`board: ${board.agent} K=${q.strike} σ ${(q.sigma * 100).toFixed(1)}%  fair $${q.fair.toFixed(2)}  Ask $${q.ask.toFixed(2)}  delta ${q.delta.toFixed(3)}  ttl ${q.quote.ttl}`);

    step(4, "A taker fills the best Ask on-chain");
    const best = bestAsk([board], 3000, 1);
    const f = await fillQuote({ clients: taker, rfq: best.rfq, usdc, quote: best.quote, signature: best.signature, units: 1 });
    console.log(`filled 1 x 3000 call: $${f.lpPremium.toFixed(2)} + 1% fee $${f.fee.toFixed(2)} = $${f.total.toFixed(2)}  (formula Ask $${f.formula?.toFixed(2) ?? "n/a"})  tx ${f.hash.slice(0, 10)}…`);

    step(5, "Agent A sees the fill; net delta leaves the band; it hedges on Uniswap");
    const t = await agent.tick();
    const h = t.hedge;
    console.log(`net delta before hedge ${h.risk.delta.toFixed(3)} ETH -> ${h.decision.action} ${h.decision.eth.toFixed(4)} ETH; held now ${agent.state.hedge.held.toFixed(4)} WETH`);

    step(6, "An off-market quote (stale 68% vol) is rejected on-chain by the floor");
    const domain = rfqDomain(CHAIN_ID, a.NEXT_PUBLIC_RFQ_VAULT);
    const T = 30 / 365;
    const bad = priceAsk({ fair: bsPrice(3000, 3000, T, 0.68, true), spot: 3000, halfSpread: 0.006 });
    const badQuote = { authId: agent.state.authId, strike: strikeWad(3000), maxAmount: 10n ** 18n, premiumPerUnit: usdToPremiumPerUnit(bad.ask), ttl: BigInt(Math.floor(Date.now() / 1000) + 45), nonce: 777n };
    const badSig = await signQuote(agent.lp.account, domain, badQuote);
    try {
      await fillQuote({ clients: taker, rfq: a.NEXT_PUBLIC_RFQ_VAULT, usdc, quote: quoteToJson(badQuote), signature: badSig, units: 1 });
      console.log("UNEXPECTED: the off-market quote filled");
      process.exitCode = 1;
    } catch (err) {
      const why = revertName(err);
      agent.log.write("rejected", { ask: +bad.ask.toFixed(2), sigma: 0.68, reason: `off-market quote $${bad.ask.toFixed(2)} rejected on-chain: ${why}` });
      console.log(`rejected on-chain: ${why}  (quote $${bad.ask.toFixed(2)})`);
    }

    step(7, "Summary");
    const lines = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const by = (t) => lines.filter((l) => l.type === t).length;
    console.log(`decision log ${logPath}\n  ${lines.length} records: ${by("quote")} quotes, ${by("fill")} fill, ${by("risk")} risk checks, ${by("hedge")} hedge, ${by("rejected")} rejected`);
    console.log(`  positions: ${JSON.stringify(agent.state.positions.map((p) => ({ K: p.strike, call: p.isCall, units: p.units })))}`);
    console.log(`  hedge account: ${agent.state.hedge.held.toFixed(4)} WETH held, ${agent.state.hedge.debt.toFixed(4)} WETH borrowed`);
    await agent.stop();
  } finally {
    cleanup();
  }
}

main().then(() => process.exit(process.exitCode ?? 0), (err) => { console.error(err); process.exit(1); });
