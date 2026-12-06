import { createConfig, http } from "wagmi";
import { mainnet, sepolia, hardhat, hederaTestnet, unichainSepolia } from "wagmi/chains";
import { defineChain, type Chain } from "viem";
import { walletConnect, injected } from "wagmi/connectors";
import { setActivePricingModel, type PricingModel } from "@/lib/options";

// MetaMask's built-in "Localhost 8545" hardcodes chainId 1337 rather than
// auto-detecting from the RPC — add it so wagmi doesn't throw ChainNotConfiguredError
// when the user connects before switching to Anvil (31337).
const localhost1337 = defineChain({
  id: 1337,
  name: "Localhost",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
});

// Circle's Arc testnet — EVM, gas paid in USDC (18-dec native view; the
// ERC-20 view is 6-dec). docs/plans/2026-09-10-arc-bounty.md. Mainnet
// launches 2026-09-16; add it here once its chain id / RPC are published.
export const arcTestnet = defineChain({
  id: 5042002,
  name: "Arc Testnet",
  nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.testnet.arc.network"] } },
  blockExplorers: { default: { name: "Arcscan", url: "https://testnet.arcscan.app" } },
  testnet: true,
});

// Arc mainnet: defined only once its chain id and RPC are set in env
// (public launch 2026-09-16; docs/arc-mainnet-checklist.md). Addresses for it
// come from the NEXT_PUBLIC_* env map below until docs/arc-mainnet-deployment.md
// records them in DEPLOYED_ADDRESSES.
const arcMainnetId = Number(process.env.NEXT_PUBLIC_ARC_MAINNET_CHAIN_ID ?? 0);
const arcMainnetRpc = process.env.NEXT_PUBLIC_ARC_MAINNET_RPC ?? "";
export const arcMainnet = arcMainnetId && arcMainnetRpc
  ? defineChain({
      id: arcMainnetId,
      name: "Arc",
      nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
      rpcUrls: { default: { http: [arcMainnetRpc] } },
      ...(process.env.NEXT_PUBLIC_ARC_MAINNET_EXPLORER
        ? { blockExplorers: { default: { name: "Arcscan", url: process.env.NEXT_PUBLIC_ARC_MAINNET_EXPLORER } } }
        : {}),
    })
  : undefined;

const projectId = process.env.NEXT_PUBLIC_WC_PROJECT_ID ?? "";

// The chain the app opens on, before any wallet connects (wagmi uses the first chain):
// NEXT_PUBLIC_CHAIN_ID (local.sh writes 31337), else Unichain Sepolia, the v3 deployment.
const DEFAULT_CHAIN = Number(process.env.NEXT_PUBLIC_CHAIN_ID ?? 1301);
const allChains = [mainnet, sepolia, hederaTestnet, unichainSepolia, arcTestnet, ...(arcMainnet ? [arcMainnet] : []), hardhat, localhost1337];
const chainList = [...allChains.filter((c) => c.id === DEFAULT_CHAIN), ...allChains.filter((c) => c.id !== DEFAULT_CHAIN)] as unknown as readonly [Chain, ...Chain[]];

export const config = createConfig({
  chains: chainList,
  connectors: [
    injected(),
    ...(projectId ? [walletConnect({ projectId })] : []),
  ],
  transports: {
    [mainnet.id]:        http(),
    [sepolia.id]:        http(),
    [hederaTestnet.id]:  http(),
    [unichainSepolia.id]: http(),
    [arcTestnet.id]:     http(),
    ...(arcMainnet ? { [arcMainnet.id]: http() } : {}),
    [hardhat.id]:        http("http://127.0.0.1:8545"),
    [localhost1337.id]:  http("http://127.0.0.1:8545"),
  },
});

type Addr = `0x${string}`;
export type ContractKey =
  | "pricingEngine" | "aquaVault" | "settlement" | "aqua" | "swapvmRouter"
  | "spreadVault" | "marginVault" | "marginBackstop" | "marginSettlement" | "rfqVault"
  | "bookVault" | "usdc" | "weth";
type ContractMap = Record<ContractKey, string>;

// Addresses from the environment — what ./local.sh writes for Anvil, or a
// copied .env.*.example. The fallback for any chain not in DEPLOYED_ADDRESSES.
const ENV_CONTRACTS: ContractMap = {
  pricingEngine:    process.env.NEXT_PUBLIC_PRICING_ENGINE    ?? "",
  aquaVault:        process.env.NEXT_PUBLIC_AQUA_VAULT        ?? "",
  settlement:       process.env.NEXT_PUBLIC_SETTLEMENT        ?? "",
  // Official 1inch Aqua registry + custom SwapVM router (the Aqua app)
  aqua:             process.env.NEXT_PUBLIC_AQUA              ?? "",
  swapvmRouter:     process.env.NEXT_PUBLIC_SWAPVM_ROUTER     ?? "",
  // S12 defined-risk netting sibling vault (docs/plans/2026-07-12-s12-defined-risk-netting.md)
  spreadVault:      process.env.NEXT_PUBLIC_SPREAD_VAULT      ?? "",
  // S13 opt-in margin tier (Part B of docs/plans/2026-09-05-aqua.md)
  marginVault:      process.env.NEXT_PUBLIC_MARGIN_VAULT      ?? "",
  marginBackstop:   process.env.NEXT_PUBLIC_MARGIN_BACKSTOP   ?? "",
  marginSettlement: process.env.NEXT_PUBLIC_MARGIN_SETTLEMENT ?? "",
  // R6 hybrid RFQ tier: LP-signed EIP-712 quotes over the formula floor
  rfqVault:         process.env.NEXT_PUBLIC_RFQ_VAULT         ?? "",
  // Fix 4 / Fix 5: vault-held book account (StressBookVault on Anvil, see local.sh)
  bookVault:        process.env.NEXT_PUBLIC_BOOK_VAULT        ?? "",
  usdc:             process.env.NEXT_PUBLIC_USDC_ADDRESS      ?? "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
  weth:             process.env.NEXT_PUBLIC_WETH_ADDRESS      ?? "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14",
};

// The recorded public-testnet deployments (docs/sepolia-deployment.md,
// docs/arc-testnet-deployment.md, deployments/). One build serves every
// chain: the connected chain picks its own addresses; Anvil comes from env.
const DEPLOYED_ADDRESSES: Record<number, ContractMap> = {
  // Sepolia v3 (2026-12-06): this tree's contracts, MOCKS=true. The v2 stack (September) is in docs/sepolia-deployment.md.
  11155111: {
    pricingEngine:    "0x43200C7F8d8dE462E6DA34dD7CE91E3F2f9f79f7",
    aquaVault:        "0xd8dCB1641ACB6238f3f53D4371C1403F34e5AD06",
    settlement:       "0x8dD97e7b05c0e22a5DDC3994881638b58dE7FcB0",
    aqua:             "0xa66c4201222843fB5BAC1ca4e15F8a087c97d408",
    swapvmRouter:     "0x4f843F2D674523ed9A8f6A60f68704ddE6949523",
    spreadVault:      "0x65e3aeDD095b5735C5eeF046AFe107B3552f19a6",
    marginVault:      "0x5a9bA09D24cE39B97B036e5526340a2A66209Ba9",
    marginBackstop:   "0x383f0340e9A25b9A63AFAE63B5A33d952Bc09Ba6",
    marginSettlement: "0x3f80073029F2d1d694036C2b7C9754C69B0D426D",
    rfqVault:         "0xB58977871DF0c71170016e1442449C1c2bF35EAd",
    bookVault:        "0xA340C0aB4613eE692d8fFea9eCBfda1B9bC1e15a",
    usdc:             "0x43C1F326f8D32856CdbddD904C31eC4088e7AF0d",
    weth:             "0xe03f1c8B4606cD79F7F43A8CaAcFae7F55885A74",
  },
  // Agentic Markets (2026-12-06): this tree's contracts, MOCKS=true (mock WETH/USDC, settable oracle).
  1301: {
    pricingEngine:    "0x17d57BC2486504E7A904d893cffB4366c453a929",
    aquaVault:        "0xAc00d1ed7243AF556a37BfC013e51Af6831fDF61",
    settlement:       "0xD4398883d17FdE31FA4a31081E4F7ad82Fb93Cb5",
    aqua:             "0x17aAAf612cB5b7b3749Cf22b0b2e0CB1AdA77ca1",
    swapvmRouter:     "0x51ed71F2A427b013A115cAAd5de78A00F81410d7",
    spreadVault:      "0x669789D27850FC7790E4336475feB7A49dB86471",
    marginVault:      "0x834Ccb334B37E499234a418d4b5e778C66F11760",
    marginBackstop:   "0x641970C7D4534d983Aa7BB9E2c7700ea3007bb7d",
    marginSettlement: "0x9A963e6D53b70C2a6F0F90C0E98877a97B9e0abe",
    rfqVault:         "0x43C1F326f8D32856CdbddD904C31eC4088e7AF0d",
    bookVault:        "0x4f843F2D674523ed9A8f6A60f68704ddE6949523",
    usdc:             "0x44E2213838913aeC52410ec815b07D15Fcf0a72c",
    weth:             "0x681Bd7583B6612FFf1539781e8d5d7Db565994B3",
  },
  296: {
    pricingEngine:    "0x6cA85d93D10Ef2f9e02B35BD7A5DA26A6c2Ce43A",
    aquaVault:        "0x894AFF409D67D0215b70781FA4EA598c393d6ED0",
    settlement:       "0x4B127910cc62Bbb039021e3C5daA54C06ED2AA8F",
    aqua:             "0xe3F4f4A330b33ccde01427E9bB4Fa63fb67899E3",
    swapvmRouter:     "0x2179984c99806867d2Ce14Ac14c00552787979AC",
    spreadVault:      "0x8885D70f704e1CC98E6A43D6b6c4D1bbEE300D0D",
    marginVault:      "0x3f8bbbb0a3Ad2dEDeaa33AC52beE8D23797C1dFB",
    marginBackstop:   "0xcA256B6a2fDfE33A2dE521CB30D63AC7d905D864",
    marginSettlement: "0x89346065e98A1614b105Df7F0E70301F09B8df2E",
    rfqVault:         "0xc24894C5ACBBfeF87DC43F85fdCB2E9ca2ED98e2",
    bookVault:        "0x27aA4C3553c328cc7fe9e41B86b899860228a038",
    usdc:             "0xDb8F5c0938b7047C5c6D1735130C748505C90D6e",
    weth:             "0x75be68C815ef06543DbA37014E7303707Bd197C0",
  },
  5042002: {
    pricingEngine:    "0x9BaA6F9EED3C1Cb0BB50222a2Ba65edfC15eBe1C",
    aquaVault:        "0xE37ED711F7D1dc5aC045206b4A6367C55229C789",
    settlement:       "0xA52Dc13F4E05807bB316Bc39604cC099Cc7B29af",
    aqua:             "0x641970C7D4534d983Aa7BB9E2c7700ea3007bb7d",
    swapvmRouter:     "0x8B295cfB8276b5044A95b4b8BA9eFa28b8F17cA5",
    spreadVault:      "0xAb362d74d339C416D457705792D877201D0e0D0f",   // cash-settled (no WETH), 2026-09-13
    marginVault:      "0x98AE8EA40e1DB38360a7DE4e547F1Ccb516415Ce",
    marginBackstop:   "0x65e3aeDD095b5735C5eeF046AFe107B3552f19a6",
    marginSettlement: "0x92e66758Fdd79A592aF2443e7A9Ce299743419aD",
    rfqVault:         "0x269E7008951A01C38FF46e38f2f51009AC4e1879",
    bookVault:        "",   // not deployed to Arc
    usdc:             "0x3600000000000000000000000000000000000000",
    weth:             "0x9A963e6D53b70C2a6F0F90C0E98877a97B9e0abe",
  },
};

// The formula each recorded deployment's contracts charge (lib/options.ts
// PricingModel). Sepolia and Arc were deployed before Fix 1 (Black-Scholes,
// docs/plans/2026-12-04-agentic-markets.md) and still run the intrinsic +
// damped time-value formula, which charges about 2.5x the Black-Scholes
// quote at the money and 29x on a 7-day 3,600 call at S = 3,000. Quoting them with
// Black-Scholes would show the wrong price and make the buy panel's 2x
// maxPremium revert with PremiumAboveMax. A redeploy updates the addresses
// above and drops its chain from this map. Any chain not listed (Anvil via
// ./local.sh) runs this tree's contracts: Black-Scholes.
const DEPLOYED_PRICING: Record<number, PricingModel> = {
  5042002: "legacy",
};

export function pricingModelFor(chainId?: number): PricingModel {
  return (chainId !== undefined ? DEPLOYED_PRICING[chainId] : undefined) ?? "black-scholes";
}

let activeChainId = 0;
/// Called by the page on every render with the connected chain, so every
/// `CONTRACTS.x` read below resolves against that chain's deployment, and
/// the client-side pricing (lib/options.ts) uses the formula it charges.
export function setActiveChainId(id: number) {
  activeChainId = id;
  setActivePricingModel(pricingModelFor(id));
}
export function contractsFor(chainId: number): ContractMap { return DEPLOYED_ADDRESSES[chainId] ?? ENV_CONTRACTS; }

/// Chain-aware address map. Reads like a plain object (`CONTRACTS.aquaVault`)
/// but resolves against the connected chain; `usdc` / `weth` are typed as
/// addresses because every caller passes them straight to wagmi.
export const CONTRACTS = new Proxy(ENV_CONTRACTS, {
  get(target, key: string) {
    const table = DEPLOYED_ADDRESSES[activeChainId];
    return (table ?? target)[key as ContractKey];
  },
}) as Omit<ContractMap, "usdc" | "weth"> & { usdc: Addr; weth: Addr };

// Minimal ABI of the official 1inch Aqua registry (ship/dock). LPs call it
// directly: the collateral allowance lives on the official protocol, and the
// tokens stay in the LP wallet until a swap pulls them just-in-time.
export const AQUA_ABI = [
  {
    name: "ship",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "app", type: "address" },
      { name: "strategy", type: "bytes" },
      { name: "tokens", type: "address[]" },
      { name: "amounts", type: "uint256[]" },
    ],
    outputs: [{ name: "strategyHash", type: "bytes32" }],
  },
  {
    name: "dock",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "app", type: "address" },
      { name: "strategyHash", type: "bytes32" },
      { name: "tokens", type: "address[]" },
    ],
    outputs: [],
  },
] as const;

// Vault helper returning the exact official Aqua.ship() calldata for a range.
export const SHIP_PARAMS_ABI = [
  {
    name: "getShipParams",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "authId", type: "uint256" }],
    outputs: [
      { name: "app", type: "address" },
      { name: "strategy", type: "bytes" },
      { name: "tokens", type: "address[]" },
      { name: "amounts", type: "uint256[]" },
    ],
  },
] as const;

// Default to Anvil/Hardhat for local dev; override with NEXT_PUBLIC_CHAIN_ID=11155111 for Sepolia.
export const TARGET_CHAIN_ID = parseInt(
  process.env.NEXT_PUBLIC_CHAIN_ID ?? String(hardhat.id)
);
