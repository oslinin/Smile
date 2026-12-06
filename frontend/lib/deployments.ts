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
      { label: "taker fills A's signed quote \u00b7 1 \u00d7 3000 call", hash: "0x310a35bd415513809e8406795952c5cd0c324c26ad51306f4a466d5dffd17016", note: "$271.28" },
      { label: "A hedges: buys 0.5445 ETH", hash: "0xc65270e2ebdcb62d1b41ff5b6edb0fbd3b7969390055b867f3356ebda34c634e", note: "Uniswap V3" },
      { label: "taker sells into B's signed bid (A6a)", hash: "0x9213f125089c1ab7913faed39b92dc5e1bb4233cc3b5665876f77d760addd221", note: "$278.91, fee-free" },
      { label: "B hedges: sells 0.5468 ETH", hash: "0x937c6077628a698d238830daba10c2789aecf8d71e6f367d44e0ff779850117d", note: "borrowed on the Aave stand-in, sold on Uniswap V3" },
      { label: "agent C sells from a stress-margin book \u00b7 1 \u00d7 3000 call", hash: "0x2f7261dd57e55370c810db49c8b7c270e368d15cd1993a126aecd698567cc75e", note: "$268.56" },
      { label: "C hedges inside the book: buys 0.5445 ETH", hash: "0xe47b06d3158b383316b650bb82f0398db7188486759ad80702783d3f9274b1f6", note: "Uniswap V3" },
      { label: "taker fills B's signed quote \u00b7 1 \u00d7 3200 call", hash: "0x934a9f9d54b4f503bbd40c7ddbec3835ff4b8d79be0c822a4a0fdd1778c7bd1a", note: "$203.11" },
      { label: "B hedges: buys 0.4380 ETH", hash: "0x89027403d4613c17937309da7254e3b1dc64a5004f5f0f5f92eeb701cfdf7b95", note: "Uniswap V3" },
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
    demo: [
      { label: "taker fills A's signed quote \u00b7 1 \u00d7 3000 call", hash: "0xf0e6edbfb9ac5f7a1dc5bbde2a513e6d50e24572b7e2cc7ad7cba3ff1f9fe24a", note: "$271.27" },
      { label: "A hedges: buys 0.5445 ETH", hash: "0x267c4f58ecc714e85298dcbe44b46f907ed1d08ea51e9159769dcde56066c52f", note: "stand-in router, after SaucerSwap quoted no ETH pool" },
      { label: "taker sells into B's signed bid (A6a)", hash: "0x01f9dce9695a204955bf357fddde47d5b9ff27ae65577bf5da8907e287041067", note: "$278.91, fee-free" },
      { label: "B hedges: sells 0.5468 ETH", hash: "0x0b430c0d547acc7cd57612e04f9bf87ec343befd50abc9cf246c29dbd80528bd", note: "borrowed on the Aave stand-in, sold on stand-in router, after SaucerSwap quoted no ETH pool" },
      { label: "agent C sells from a stress-margin book \u00b7 1 \u00d7 3000 call", hash: "0x3579d65e9383023c529f795ae0b0d2debeb07c8733afb05fb3cf23c596ae7c7f", note: "$268.55" },
      { label: "C hedges inside the book: buys 0.5445 ETH", hash: "0x4670331a9e360c9a51e1e430274ae1f569bd56c7da7439ca79edfbd3d8b94461", note: "BookVault.swap on the stand-in router" },
      { label: "taker fills B's signed quote \u00b7 1 \u00d7 3200 call", hash: "0x5de40f771b1e6c2d1a269d4de943605d621f21933f2795b0625db613229d867e", note: "$203.10" },
      { label: "B hedges: buys 0.4380 ETH", hash: "0x0506c81d716957d6d5edd2d262ad9a555afae7c032e31220142666e8bd5c63c5", note: "stand-in router, after SaucerSwap quoted no ETH pool" },
    ], // HEDERA_DEMO
  },
  11155111: {
    chainId: 11155111,
    name: "Sepolia (v3)",
    explorer: "https://sepolia.etherscan.io",
    realMoney: "v3: mock WETH/USDC and a settable oracle; hedges on a real Uniswap V3 pool; Bloxchain's official contracts. (v2, below: Circle USDC, canonical WETH, Chainlink ETH/USD)",
    contracts: [
      { label: "RfqVault (agents quote here)", address: "0xB58977871DF0c71170016e1442449C1c2bF35EAd" },
      { label: "BookVault", address: "0xA340C0aB4613eE692d8fFea9eCBfda1B9bC1e15a" },
      { label: "AquaCollateralVault", address: "0xd8dCB1641ACB6238f3f53D4371C1403F34e5AD06" },
      { label: "OptionPricingHook", address: "0xA716fd07c4035B8EE991A7cd441C8F28528dC6A8" },
      { label: "SpreadVault", address: "0x65e3aeDD095b5735C5eeF046AFe107B3552f19a6" },
      { label: "MarginVault", address: "0x5a9bA09D24cE39B97B036e5526340a2A66209Ba9" },
      { label: "MarginBackstop", address: "0x383f0340e9A25b9A63AFAE63B5A33d952Bc09Ba6" },
      { label: "Aqua", address: "0xa66c4201222843fB5BAC1ca4e15F8a087c97d408" },
      { label: "SmileSwapVMRouter", address: "0x4f843F2D674523ed9A8f6A60f68704ddE6949523" },
      { label: "Spot oracle (mock)", address: "0x5A5273348Bc5ff7D4909332468CFd496eF21629f" },
      { label: "USDC (mock)", address: "0x43C1F326f8D32856CdbddD904C31eC4088e7AF0d" },
      { label: "WETH (mock)", address: "0xe03f1c8B4606cD79F7F43A8CaAcFae7F55885A74" },
      { label: "Uniswap V3 pool (ours, official factory)", address: "0x0989e2815afD8fc1edAd7B2FEE53f1f9df747b3a" },
      { label: "Uniswap SwapRouter02 (official)", address: "0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E" },
      { label: "Bloxchain BasicAccount (the LP; agent A holds its signer role)", address: "0x6Cc41440566861E8B43142cf673f156348f55078" },
      { label: "Bloxchain BasicFactory (official)", address: "0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8" },
      { label: "v2 \u00b7 Aqua (official registry)", address: "0x915Bc53936Ecb14A18dB8270A4a648E8dE248749" },
      { label: "v2 \u00b7 AquaCollateralVault", address: "0x82AcBBFE5E03510d5407d8C50435B08e6d2d0a4D" },
      { label: "v2 \u00b7 SpreadVault", address: "0x94eE3E1747e96fd643f464ae42db5899Ce878391" },
      { label: "v2 \u00b7 MarginVault", address: "0x23F9a08F44fBBCABe9Fdf0d458f226ABb3A84742" },
      { label: "v2 \u00b7 MarginBackstop", address: "0x6eEE1ec5F1AFA7Fb8353016a50fBA9C50791FdA2" },
      { label: "v2 \u00b7 SmileSwapVMRouter", address: "0x44E2213838913aeC52410ec815b07D15Fcf0a72c" },
      { label: "v2 \u00b7 OptionPricingHook", address: "0xCa84Df6F9317FABDE1fD21f4bee25Cb2a8ba1676" },
      { label: "v2 \u00b7 AquaOptionSettlement", address: "0x17aAAf612cB5b7b3749Cf22b0b2e0CB1AdA77ca1" },
    ],
    demo: [
      { label: "taker fills A's signed quote \u00b7 1 \u00d7 3000 call", hash: "0x7229a8ea18e6990b5b5c3bd63bb6199d5f1dc6ca97995f979de33f1187da32c0", note: "$271.27" },
      { label: "A hedges: buys 0.5445 ETH", hash: "0xcb9b4bae6d0c3e224660e07f14e74d6fee01c32deec73b157d9f91cea26d4b6d", note: "Uniswap V3" },
      { label: "taker sells into B's signed bid (A6a)", hash: "0x57c563d7413c8b6d86e2b45f6b3cb0b9b8289166550f933be9f07fb7a4ab1307", note: "$278.91, fee-free" },
      { label: "B hedges: sells 0.5468 ETH", hash: "0x6f83b88d0459008f196465dff5f350b8d5ba2a4ea577cd29c659aaf66f467aac", note: "borrowed on the Aave stand-in, sold on Uniswap V3" },
      { label: "A hedges again (relay lag: it had not seen its first hedge): buys 0.5445 ETH", hash: "0x2f87d1c11ad78872fa8a31f8ee2ec4de3982a28acb61b7c024c7d49989e9e23a", note: "Uniswap V3" },
      // v2 (September)
      { label: "v2 · authorizeRange · calls $2,300–$2,800", hash: "0x98e4e922e57d7fad0902089767c7b108e6485c03527c4c00f90f8e68a59d03e7" },
      { label: "v2 · Aqua.ship", hash: "0x878d8bb535045acb4c20da3ae491e681c1e7c8993ac4479476168eec2a2227c1", note: "collateral stays in the LP wallet" },
      { label: "v2 · buy 0.01 × $2,500 call", hash: "0x505285ff96be5a576a4c1895a163cc462d777517a8c421989b504cb3701c7bca", note: "0.01 WETH pulled JIT through Aqua · indexed by The Graph one block later · a self-fill by the deployer (L15)" },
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
