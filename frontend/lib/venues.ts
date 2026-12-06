// Where the agents hedge on each chain: Uniswap V3 where we can pool our tokens,
// SaucerSwap V2 on Hedera (quoted before every hedge; its testnet has no ETH pool
// and takes only HTS tokens, so the agents fall back to the stand-in and log why).
// Mirrors agents/lib/venues.mjs and agents/demo/local-demo.mjs (UNISWAP_ROUTER, SAUCERSWAP).

export type Venue = { name: string; status: string; links: { label: string; href: string }[] };

export const HEDGE_VENUE: Record<number, Venue> = {
  1301: {
    name: "Uniswap V3",
    status: "live: our WETH/USDC pool on the official factory, swaps through SwapRouter02",
    links: [
      { label: "pool", href: "https://sepolia.uniscan.xyz/address/0x59Da6655a09c974395a326fefebB9a011633AD18" },
      { label: "router", href: "https://sepolia.uniscan.xyz/address/0xd1AAE39293221B77B0C71fBD6dCb7Ea29Bb5B166" },
    ],
  },
  11155111: {
    name: "Uniswap V3",
    status: "live: our WETH/USDC pool on the official factory, swaps through SwapRouter02",
    links: [
      { label: "pool", href: "https://sepolia.etherscan.io/address/0x0989e2815afD8fc1edAd7B2FEE53f1f9df747b3a" },
      { label: "router", href: "https://sepolia.etherscan.io/address/0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E" },
    ],
  },
  296: {
    name: "SaucerSwap V2",
    status: "quoted before every hedge; no ETH pool on testnet, so the hedge falls back to the stand-in (logged to HCS)",
    links: [
      { label: "router 0.0.1414040", href: "https://hashscan.io/testnet/contract/0.0.1414040" },
      { label: "quoter 0.0.1390002", href: "https://hashscan.io/testnet/contract/0.0.1390002" },
      { label: "decision log", href: "https://hashscan.io/testnet/topic/0.0.11746620" },
    ],
  },
  31337: { name: "DemoSwapRouter", status: "local stand-in with Uniswap's interface", links: [] },
};
