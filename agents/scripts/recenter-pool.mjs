// Re-centre a full-range WETH/USDC Uniswap V3 pool on a target price, between demo takes.
// Every demo run leaves the agents net long ~1 ETH bought from the pool, which lifts its
// price ~0.3%; after a few runs A's first hedge misses its 0.5% minOut against the $3,000
// oracle ("Too little received"). This swaps the difference back.
//
//   RPC_URL=https://unichain-sepolia-rpc.publicnode.com CHAIN_ID=1301 KEY=0x… \
//   ADDRESSES=../deployments/unichain-sepolia-1301.env POOL=0x59Da… ROUTER=0xd1AA… \
//   [TARGET=2990] node scripts/recenter-pool.mjs
import { readFileSync } from "node:fs";
import { parseAbi } from "viem";
import { makeClients, send } from "../lib/chain.mjs";

const env = process.env;
const addr = Object.fromEntries(readFileSync(env.ADDRESSES, "utf8").split("\n").filter((l) => l.includes("=")).map((l) => l.split("=").map((s) => s.trim())));
const USDC = addr.NEXT_PUBLIC_USDC_ADDRESS, WETH = addr.NEXT_PUBLIC_WETH_ADDRESS;
const c = makeClients(env.RPC_URL, Number(env.CHAIN_ID), env.KEY);
const POOL = parseAbi(["function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)", "function liquidity() view returns (uint128)", "function token0() view returns (address)", "function fee() view returns (uint24)"]);
const ROUTER = parseAbi(["function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) returns (uint256)"]);
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)"]);
const read = (functionName) => c.publicClient.readContract({ address: env.POOL, abi: POOL, functionName });

const [[sqrtX96], L, t0, fee] = await Promise.all([read("slot0"), read("liquidity"), read("token0"), read("fee")]);
const usdcIs0 = t0.toLowerCase() === USDC.toLowerCase();
// raw price = token1 per token0 in base units; USD per ETH from it.
const raw = (Number(sqrtX96) / 2 ** 96) ** 2;
const usdPerEth = usdcIs0 ? 1e12 / raw : raw * 1e12;
const target = Number(env.TARGET ?? 2990) // a touch under the $3,000 oracle: headroom for A's first buy;
const sNow = Math.sqrt(raw), sT = Math.sqrt(usdcIs0 ? 1e12 / target : target / 1e12);
// Full-range V3 math: Δtoken1 = L·Δ√P, Δtoken0 = L·Δ(1/√P). Positive = the pool must receive it.
const d1 = Number(L) * (sT - sNow), d0 = Number(L) * (1 / sT - 1 / sNow);
const [tokenIn, amt] = d1 > 0 ? [usdcIs0 ? WETH : USDC, d1] : [usdcIs0 ? USDC : WETH, d0];
const amountIn = BigInt(Math.round(amt / (1 - fee / 1e6)));
console.log(`pool at $${usdPerEth.toFixed(2)}, target $${target}: sell ${tokenIn === WETH ? Number(amountIn) / 1e18 + " WETH" : Number(amountIn) / 1e6 + " USDC"}`);
if (Math.abs(usdPerEth - target) / target < 0.0005) { console.log("within 0.05%, nothing to do"); process.exit(0); }
await send(c, { address: tokenIn, abi: ERC20, functionName: "approve", args: [env.ROUTER, amountIn] });
const h = await send(c, { address: env.ROUTER, abi: ROUTER, functionName: "exactInputSingle", args: [{ tokenIn, tokenOut: tokenIn === WETH ? USDC : WETH, fee, recipient: c.account.address, amountIn, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }] });
const [[s2]] = await Promise.all([read("slot0")]);
const r2 = (Number(s2) / 2 ** 96) ** 2;
console.log(`done: pool now $${(usdcIs0 ? 1e12 / r2 : r2 * 1e12).toFixed(2)} (tx ${h.hash})`);
