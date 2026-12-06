"use client";

import { useState, useEffect } from "react";
import { createPublicClient, http } from "viem";
import { sepolia, hardhat } from "viem/chains";

const WETH_MAINNET = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const USDC_MAINNET = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

// The feed the vault on each chain actually prices from. On Arc testnet it
// is the deployed MockV3Aggregator (no Chainlink feed exists there), so the
// UI must show the same spot the contracts use, not mainnet's.
const CHAINLINK_FEEDS: Record<number, `0x${string}`> = {
  11155111: "0x5A5273348Bc5ff7D4909332468CFd496eF21629f", // Sepolia v3 — mock (deployments/sepolia-11155111-v3.env)
  5042002:  "0xd525D62124874B690942cfEef78fdC44AD08Eaf4", // Arc testnet — mock (docs/arc-testnet-deployment.md)
  1301:     "0xad1cE2065f1588caFB6BA6176D1b87cf4Ec7B8D6", // Unichain Sepolia — mock (deployments/unichain-sepolia-1301.env)
  296:      "0x2Fc22C62CA6c2d3f1C7380697C3b9C7f43Ab158B", // Hedera testnet — mock (deployments/hedera-testnet-296.env)
};
const MOCK_FEED_CHAINS = new Set([5042002, 31337, 1337, 296, 1301, 11155111]);
// Chains whose vaults price from a settable mock feed (Agentic Markets deploys, MOCKS=true).
const CHAIN_RPC: Record<number, string> = { 5042002: "https://rpc.testnet.arc.network", 296: "https://testnet.hashio.io/api", 1301: "https://sepolia.unichain.org", 11155111: "https://ethereum-sepolia-rpc.publicnode.com" };
const ARC_RPC = "https://rpc.testnet.arc.network";

const CHAINLINK_ABI = [
  {
    name: "latestRoundData",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId",         type: "uint80"  },
      { name: "answer",          type: "int256"  },
      { name: "startedAt",       type: "uint256" },
      { name: "updatedAt",       type: "uint256" },
      { name: "answeredInRound", type: "uint80"  },
    ],
  },
] as const;

export type PriceSource = "uniswap-api" | "chainlink" | "mock" | "static";

export type SpotState =
  | { status: "loading" }
  | { status: "ok";       price: number; source: PriceSource }
  | { status: "fallback"; price: number; source: "static" };

const DEFAULT_CHAIN_ID = parseInt(process.env.NEXT_PUBLIC_CHAIN_ID ?? "11155111");

async function fetchUniswap(apiKey: string): Promise<number> {
  const res = await globalThis.fetch(
    "https://trade-api.gateway.uniswap.org/v1/quote",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify({
        type: "EXACT_INPUT",
        tokenInChainId: 1,
        tokenOutChainId: 1,
        tokenIn: WETH_MAINNET,
        tokenOut: USDC_MAINNET,
        amount: "1000000000000000000",
        swapper: "0x0000000000000000000000000000000000000000",
      }),
    }
  );
  if (!res.ok) throw new Error(`Uniswap API ${res.status}`);
  const data = await res.json();
  // Trading API v1: output amount is under data.quote.output.amount; older API: data.quote (string)
  const rawAmount = data.quote?.output?.amount ?? data.quote;
  const price = Number(rawAmount) / 1e6;
  if (!price || price < 100) throw new Error("bad quote");
  return Math.round(price);
}

async function fetchChainlink(chainId: number): Promise<number> {
  const feed = CHAINLINK_FEEDS[chainId];
  if (!feed) throw new Error("no feed for this chain");

  const local = chainId === 31337 || chainId === 1337;
  const chain = local ? hardhat : sepolia; // only the transport matters for a raw read
  const transport = local ? http("http://localhost:8545") : CHAIN_RPC[chainId] ? http(CHAIN_RPC[chainId]) : http();

  const client = createPublicClient({ chain, transport });
  const [, answer] = await client.readContract({
    address: feed,
    abi: CHAINLINK_ABI,
    functionName: "latestRoundData",
  });
  const price = Number(answer) / 1e8;
  if (!price || price < 100) throw new Error("bad price");
  return Math.round(price);
}

export function useUniswapSpot(connectedChainId?: number): SpotState {
  const [state, setState] = useState<SpotState>({ status: "loading" });
  const chainId = connectedChainId ?? DEFAULT_CHAIN_ID;

  useEffect(() => {
    const apiKey = process.env.NEXT_PUBLIC_UNISWAP_API_KEY;
    const mockChain = MOCK_FEED_CHAINS.has(chainId);

    async function refresh() {
      // 0. A chain with a mock/settable feed: the contracts price off it, so
      //    the UI must too — a mainnet quote would mislabel every strike.
      if (mockChain) {
        try {
          const price = await fetchChainlink(chainId);
          setState({ status: "ok", price, source: "mock" });
          return;
        } catch {}
      }
      // 1. Try Uniswap Trading API
      if (apiKey && !mockChain) {
        try {
          const price = await fetchUniswap(apiKey);
          setState({ status: "ok", price, source: "uniswap-api" });
          return;
        } catch {}
      }

      // 2. Try Chainlink on-chain price feed
      try {
        const price = await fetchChainlink(chainId);
        setState({ status: "ok", price, source: "chainlink" });
        return;
      } catch {}

      // 3. Static fallback
      setState({ status: "fallback", price: 3420, source: "static" });
    }

    refresh();
    const id = setInterval(refresh, 60_000);
    return () => clearInterval(id);
  }, [chainId]);

  return state;
}
