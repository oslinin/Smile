// Fork smoke test of the agent's real hedge legs: Uniswap V3 SwapRouter02 on
// a mainnet fork, priced off the live Chainlink ETH/USD feed.
//   1. the agent is short 2 ATM calls -> delta below the band -> buy WETH on Uniswap
//   2. the calls are gone -> the hedge alone is long -> sell the WETH on Uniswap
//   3. reports Aave V3's USDC LTV: it is 0 on mainnet (Dec 2026), so the
//      agent's Aave short leg (supply USDC, borrow WETH) cannot run there
// Env: FORK_URL (required), ANVIL (default on PATH), FORK_PORT (8548).
// Asserts: each leg moves the WETH balance the right way through the real router.

import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { pad, parseAbi, toHex, keccak256, encodeAbiParameters } from "viem";

import { createAgent } from "../mm.mjs";
import { ERC20_ABI, MAINNET, readSpot } from "../lib/chain.mjs";
import { loadSurface } from "../lib/surface.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FORK_URL = process.env.FORK_URL;
if (!FORK_URL) { console.error("set FORK_URL to a mainnet RPC"); process.exit(1); }
const PORT = Number(process.env.FORK_PORT ?? 8548);
const RPC = `http://127.0.0.1:${PORT}`;
const CHAINLINK_ETH_USD = "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419";
// Anvil dev key (public test key; never use it on a real network).
const KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";

const rpc = async (method, params) => {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
};

const anvil = spawn(process.env.ANVIL ?? "anvil", ["--fork-url", FORK_URL, "--port", String(PORT), "--chain-id", "1", "--silent"], { stdio: "inherit" });
try {
  for (let i = 0; ; i++) {
    try { await rpc("eth_chainId", []); break; } catch { if (i > 150) throw new Error("anvil fork did not start"); await new Promise((r) => setTimeout(r, 200)); }
  }

  const agent = createAgent({
    name: "fork-hedge", rpcUrl: RPC, chainId: 1, lpKey: KEY, echo: true,
    logPath: join(HERE, "..", "logs", "fork-hedge.jsonl"),
    addresses: { usdc: MAINNET.USDC, weth: MAINNET.WETH, oracle: CHAINLINK_ETH_USD, router: MAINNET.SWAP_ROUTER_02, aavePool: MAINNET.AAVE_V3_POOL },
    // Chainlink's 0.5% deviation band can leave the feed that far from the pool.
    limits: { slippageBps: 100 },
  });
  const me = agent.hedger.account.address;
  agent.state.surface = await loadSurface({ fixturePath: join(HERE, "..", "fixtures", "deribit-eth-synthetic.json"), live: false });

  // Fund: 100,000 USDC (FiatTokenV2 balances at slot 9) and gas ETH.
  await rpc("anvil_setStorageAt", [MAINNET.USDC, keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [me, 9n])), pad(toHex(100_000n * 10n ** 6n))]);
  await rpc("anvil_setBalance", [me, toHex(10n ** 19n)]);

  const { spot } = await readSpot(agent.hedger.publicClient, CHAINLINK_ETH_USD);
  const now = Math.floor(Date.now() / 1000);
  const strike = Math.round(spot / 100) * 100;
  console.log(`fork block ${BigInt(await rpc("eth_blockNumber", []))}, Chainlink ETH/USD $${spot.toFixed(2)}, ATM strike ${strike}`);

  const weth = () => agent.hedger.publicClient.readContract({ address: MAINNET.WETH, abi: ERC20_ABI, functionName: "balanceOf", args: [me] });

  // 1. Short 2 ATM calls (delta ~ -1) -> buy WETH on Uniswap.
  agent.recordPurchase({ strike, expiry: now + 30 * 86400, isCall: true, units: -2, premium: 0 });
  const h1 = await agent.hedgeIfNeeded(now);
  assert.equal(h1.decision.action, "buy", "short calls should be hedged by buying ETH");
  const w1 = await weth();
  assert.ok(w1 > 0n, "WETH bought");
  console.log(`buy: ${(Number(w1) / 1e18).toFixed(4)} WETH for the short calls, tx ${h1.txs.join(" ")}`);

  // 2. Calls gone -> the hedge alone is long -> sell the WETH back on Uniswap.
  agent.state.positions.length = 0;
  const h2 = await agent.hedgeIfNeeded(now);
  assert.equal(h2.decision.action, "sell", "a bare long hedge should be sold");
  const w2 = await weth();
  assert.ok(w2 < w1 / 10n, `WETH should be (nearly) sold, left ${Number(w2) / 1e18}`);
  console.log(`sell: WETH left ${(Number(w2) / 1e18).toFixed(6)}, tx ${h2.txs.join(" ")}`);

  // 3. Real Aave V3 no longer accepts USDC as collateral (LTV 0), so the
  //    agent's short leg (supply USDC, borrow WETH) must revert there.
  const cfg = await agent.hedger.publicClient.readContract({ address: MAINNET.AAVE_V3_POOL, abi: parseAbi(["function getConfiguration(address) view returns (uint256)"]), functionName: "getConfiguration", args: [MAINNET.USDC] });
  console.log(`Aave V3 USDC LTV: ${Number(cfg & 0xffffn) / 100}% (0 = cannot back a WETH borrow; the short leg needs another venue)`);
  console.log("\nfork hedge smoke: PASS (real Uniswap V3 SwapRouter02, live Chainlink price)");
} finally {
  anvil.kill();
}
