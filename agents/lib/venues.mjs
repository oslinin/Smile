// SaucerSwap V2 (Hedera's Uniswap V3 fork) as a hedge venue. The router is the V3
// SwapRouter (deadline inside the params), not SwapRouter02. Pools take only HTS
// tokens, so a swap needs the recipient associated with the output token.

import { parseAbi } from "viem";

/** docs.saucerswap.finance/developers/contracts, Hedera testnet (long-zero EVM addresses). */
export const SAUCERSWAP_TESTNET = {
  factory: "0x00000000000000000000000000000000001243ee", // 0.0.1197038
  router: "0x0000000000000000000000000000000000159398", // 0.0.1414040
  quoter: "0x00000000000000000000000000000000001535b2", // 0.0.1390002
  usdc: "0x0000000000000000000000000000000000001549", // 0.0.5449
  whbar: "0x0000000000000000000000000000000000003ad2", // 0.0.15058
  fee: 3000,
};

export const SAUCER_ABI = parseAbi([
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)",
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
]);

const ZERO = "0x0000000000000000000000000000000000000000";

/** Quote a swap on SaucerSwap. Never throws: { ok, amountOut?, pool?, reason }. */
export async function saucerQuote(publicClient, ss, { tokenIn, tokenOut, amountIn, fee = ss.fee ?? 3000 }) {
  try {
    const pool = await publicClient.readContract({ address: ss.factory, abi: SAUCER_ABI, functionName: "getPool", args: [tokenIn, tokenOut, fee] });
    if (!pool || pool === ZERO) return { ok: false, reason: `SaucerSwap has no pool for this pair at fee ${fee}` };
    const { result } = await publicClient.simulateContract({ address: ss.quoter, abi: SAUCER_ABI, functionName: "quoteExactInputSingle", args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }] });
    const amountOut = result[0];
    if (!(amountOut > 0n)) return { ok: false, pool, reason: "SaucerSwap pool has no liquidity in range" };
    return { ok: true, pool, amountOut, reason: `SaucerSwap quotes ${amountOut} out (pool ${pool})` };
  } catch (e) {
    return { ok: false, reason: `SaucerSwap quote failed: ${e.shortMessage ?? e.message}` };
  }
}
