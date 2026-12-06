// Recorded testnet deployments and demo transactions, per chain — the
// receipts the Story and Proof tabs link to. Sources of truth:
// docs/sepolia-deployment.md, docs/arc-testnet-deployment.md, deployments/.

export type DemoTx = { label: string; hash: string; note?: string };
export type Deployment = {
  chainId: number;
  name: string;
  explorer: string;
  contracts: { label: string; address: string }[];
  demo: DemoTx[];
  subgraph?: string;
  realMoney: string;
};

export const DEPLOYMENTS: Record<number, Deployment> = {
  // Agentic Markets (2026-12-06): this tree's contracts (Black-Scholes, calibrated hook, Fixes 1-5, A5a/A6a)
  // on mock tokens and a settable oracle, so the agent demo can move spot. No subgraph: positions come from logs.
  1301: {
    chainId: 1301,
    name: "Unichain Sepolia (v3)",
    explorer: "https://sepolia.uniscan.xyz",
    realMoney: "mock WETH/USDC · real Uniswap V3 (our pool on the official factory) · agents hedge through SwapRouter02",
    contracts: [
      { label: "AquaCollateralVault (main)", address: "0xAc00d1ed7243AF556a37BfC013e51Af6831fDF61" },
      { label: "RfqVault", address: "0x43C1F326f8D32856CdbddD904C31eC4088e7AF0d" },
      { label: "StressBookVault (Book tab)", address: "0x4f843F2D674523ed9A8f6A60f68704ddE6949523" },
      { label: "SpreadVault", address: "0x669789D27850FC7790E4336475feB7A49dB86471" },
      { label: "MarginVault", address: "0x834Ccb334B37E499234a418d4b5e778C66F11760" },
      { label: "MarginBackstop", address: "0x641970C7D4534d983Aa7BB9E2c7700ea3007bb7d" },
      { label: "OptionPricingHook (calibrated)", address: "0x932779dC674cf2A271eE4508755A7158c5250E06" },
      { label: "Aqua", address: "0x17aAAf612cB5b7b3749Cf22b0b2e0CB1AdA77ca1" },
      { label: "SmileSwapVMRouter", address: "0x51ed71F2A427b013A115cAAd5de78A00F81410d7" },
      { label: "Spot oracle (settable mock)", address: "0xad1cE2065f1588caFB6BA6176D1b87cf4Ec7B8D6" },
      { label: "WETH (mock)", address: "0x681Bd7583B6612FFf1539781e8d5d7Db565994B3" },
      { label: "USDC (mock)", address: "0x44E2213838913aeC52410ec815b07D15Fcf0a72c" },
      { label: "Uniswap V3 pool WETH/USDC 0.05% (ours)", address: "0x59Da6655a09c974395a326fefebB9a011633AD18" },
      { label: "Uniswap V3 SwapRouter02 (official)", address: "0xd1AAE39293221B77B0C71fBD6dCb7Ea29Bb5B166" },
    ],
    demo: [
      { label: "agent A opens and ships its RfqVault range", hash: "0xed753bd286958861456624b6b8138ea568fd85fbf2c21d69cf6d9f1df9fa2548" },
      { label: "taker fills A's signed quote · 1 × 3000 call", hash: "0x81bf4af6ba7ebc0b4fcd9465e2ed3fd87fa0f3dba5f114e2edae161a51cb5a93", note: "$271.28 incl. the 1% fee" },
      { label: "A hedges on Uniswap V3 · buys 0.5445 WETH", hash: "0x37be3e4024fcf488718e14ef11ef8f947df829b58fbbbdfd8b7ccbcf855333ef", note: "official SwapRouter02, our 0.05% pool" },
      { label: "taker sells into B's signed bid (A6a)", hash: "0x765e55480f99174a4269f598408d51fcde0a60c55e9abea35ba8e1e9fb28bc0f", note: "$278.91, fee-free: $7.64 between two models" },
      { label: "B shorts 0.5468 ETH (Aave stand-in, Uniswap sell)", hash: "0x367e4eb1114d2bc880a13a20f3bba126c781c3a9e56fc64d8fd27f7e2520a6c8" },
      { label: "agent C sells from a stress-margin book (Fix 5)", hash: "0xfc6a61807444b8caa38ece79b40c21b995a300be0dfdcb0de7090ec43a9b7b11" },
      { label: "C hedges inside the book on Uniswap V3", hash: "0xc51450bbcba7f9a89103420bdec03b2738c2d4d8b715d5d9e18479125efd7e44" },
    ],
  },
  296: {
    chainId: 296,
    name: "Hedera Testnet (v3)",
    explorer: "https://hashscan.io/testnet",
    realMoney: "mock WETH/USDC · SaucerSwap quoted before each hedge (no ETH pool on testnet) · decision log on HCS topic 0.0.11746620",
    contracts: [
      { label: "AquaCollateralVault (main)", address: "0x894AFF409D67D0215b70781FA4EA598c393d6ED0" },
      { label: "RfqVault", address: "0xc24894C5ACBBfeF87DC43F85fdCB2E9ca2ED98e2" },
      { label: "StressBookVault (Book tab)", address: "0x27aA4C3553c328cc7fe9e41B86b899860228a038" },
      { label: "SpreadVault", address: "0x8885D70f704e1CC98E6A43D6b6c4D1bbEE300D0D" },
      { label: "MarginVault", address: "0x3f8bbbb0a3Ad2dEDeaa33AC52beE8D23797C1dFB" },
      { label: "MarginBackstop", address: "0xcA256B6a2fDfE33A2dE521CB30D63AC7d905D864" },
      { label: "OptionPricingHook (calibrated)", address: "0x9E941B440A61C9410b1d065806B0CA57625403FA" },
      { label: "Aqua", address: "0xe3F4f4A330b33ccde01427E9bB4Fa63fb67899E3" },
      { label: "SmileSwapVMRouter", address: "0x2179984c99806867d2Ce14Ac14c00552787979AC" },
      { label: "Spot oracle (settable mock)", address: "0x2Fc22C62CA6c2d3f1C7380697C3b9C7f43Ab158B" },
      { label: "WETH (mock)", address: "0x75be68C815ef06543DbA37014E7303707Bd197C0" },
      { label: "USDC (mock)", address: "0xDb8F5c0938b7047C5c6D1735130C748505C90D6e" },
      { label: "SaucerSwap V2 SwapRouter (0.0.1414040)", address: "0x0000000000000000000000000000000000159398" },
      { label: "SaucerSwap V2 QuoterV2 (0.0.1390002)", address: "0x00000000000000000000000000000000001535b2" },
    ],
    demo: [], // HEDERA_DEMO
  },
  11155111: {
    chainId: 11155111,
    name: "Sepolia",
    explorer: "https://sepolia.etherscan.io",
    realMoney: "Circle USDC · canonical WETH · Chainlink ETH/USD",
    subgraph: "https://api.studio.thegraph.com/query/44448/smile-sepolia/v0.0.4",
    contracts: [
      { label: "Aqua (official registry)", address: "0x915Bc53936Ecb14A18dB8270A4a648E8dE248749" },
      { label: "AquaCollateralVault", address: "0x82AcBBFE5E03510d5407d8C50435B08e6d2d0a4D" },
      { label: "SpreadVault", address: "0x94eE3E1747e96fd643f464ae42db5899Ce878391" },
      { label: "MarginVault", address: "0x23F9a08F44fBBCABe9Fdf0d458f226ABb3A84742" },
      { label: "MarginBackstop", address: "0x6eEE1ec5F1AFA7Fb8353016a50fBA9C50791FdA2" },
      { label: "SmileSwapVMRouter", address: "0x44E2213838913aeC52410ec815b07D15Fcf0a72c" },
      { label: "OptionPricingHook", address: "0xCa84Df6F9317FABDE1fD21f4bee25Cb2a8ba1676" },
      { label: "AquaOptionSettlement", address: "0x17aAAf612cB5b7b3749Cf22b0b2e0CB1AdA77ca1" },
    ],
    demo: [
      { label: "authorizeRange · calls $2,300–$2,800", hash: "0x98e4e922e57d7fad0902089767c7b108e6485c03527c4c00f90f8e68a59d03e7" },
      { label: "Aqua.ship", hash: "0x878d8bb535045acb4c20da3ae491e681c1e7c8993ac4479476168eec2a2227c1", note: "collateral stays in the LP wallet" },
      { label: "buy 0.01 × $2,500 call", hash: "0x505285ff96be5a576a4c1895a163cc462d777517a8c421989b504cb3701c7bca", note: "0.01 WETH pulled JIT through Aqua · indexed by The Graph one block later · a self-fill by the deployer (L15)" },
    ],
  },
  5042002: {
    chainId: 5042002,
    name: "Arc Testnet",
    explorer: "https://testnet.arcscan.app",
    realMoney: "Circle's native USDC — premium, collateral, spreads, margin, backstop, and gas; ETH is the reference price only",
    subgraph: "https://api.studio.thegraph.com/query/44448/smile-arc-testnet/v0.0.1",
    contracts: [
      { label: "Aqua (official registry)", address: "0x641970C7D4534d983Aa7BB9E2c7700ea3007bb7d" },
      { label: "AquaCollateralVault", address: "0xE37ED711F7D1dc5aC045206b4A6367C55229C789" },
      { label: "SpreadVault (cash-settled)", address: "0xAb362d74d339C416D457705792D877201D0e0D0f" },
      { label: "MarginVault", address: "0x98AE8EA40e1DB38360a7DE4e547F1Ccb516415Ce" },
      { label: "MarginBackstop", address: "0x65e3aeDD095b5735C5eeF046AFe107B3552f19a6" },
      { label: "RfqVault", address: "0x269E7008951A01C38FF46e38f2f51009AC4e1879" },
      { label: "USDC (native)", address: "0x3600000000000000000000000000000000000000" },
    ],
    demo: [
      { label: "buy 0.01 × $3,000 call (main vault)", hash: "0x3563dc099723ccd01d7953160a598e8a5a82fdd3cbbae6840593f2caf245989a", note: "real-USDC premium · a self-fill by the deployer (L15)" },
      { label: "SpreadVault.buy · 2600/2800 call credit, cash-settled", hash: "0x0f23f6a1042733952f44fb54c2640085d0d816ce848a807fe1304551fc9a237b", note: "2.00 USDC escrow pulled (K₂−K₁ per unit) — no WETH on Arc; a naked call would need 1 ETH per unit · a self-fill (L15)" },
      { label: "MarginVault.buy · 0.001 × $3,000 put", hash: "0x0938c5be639e8daf30b88d15b82d5ec80dd5d3a68096e5b796051f00791a4d02", note: "1.50 USDC of initial margin, not the 3.00 USDC strike" },
      { label: "RfqVault.fill · LP-signed quote", hash: "0x257a8fd1c638dc8590dac048abc12ef85ce78249a3f3df7a6a36d725b89bad29", note: "0.688860 vs a 0.695819 formula Ask · 0.001 WETH pulled JIT" },
      // Circle App Kits (2026-09-12): the treasury funds the margin tier with no private key in the repo.
      { label: "Treasury · Wallets kit → MarginBackstop.deposit 1 USDC", hash: "0xbfd2db0a0b5f3be1bd8b0bd240859fe95608ee5656420ff5b1312a35706a4d95", note: "Circle-custodied wallet 0x61bd…3368 signs through Circle's API · pool 30.00 → 31.00 USDC" },
      { label: "Treasury · Gateway → GatewayMinter.gatewayMint 2.997 USDC", hash: "0xa5baa3e5880b59b68c4561298cbf8f107d40591ee8cf9b3d0ec71aadf35fc057", note: "Sepolia USDC → signed BurnIntent → Circle attestation → native USDC on Arc" },
      { label: "Treasury · Gateway → MarginVault.fundInsurance 2.997 USDC", hash: "0xc5493a8e121b52b7e9c6c52ef894ce96cc5a1b3d42e343bfd687b872ec6ac61b", note: "insurance fund 4.00 → 7.00 USDC" },
    ],
  },
};
