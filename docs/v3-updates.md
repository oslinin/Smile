# Smile v3: what changed, where it runs

Version 3 of Smile, built at ETHGlobal Agentic Markets (December 4–6, 2026). Version 1 was the on-chain formula and the main vault; version 2 (EthOnline 2026) added SpreadVault, MarginVault, RfqVault and the subgraph. The app colours every tab by version: v1 blue, v2 amber, v3 pink.

Full outcome, numbers and limitations (AM1 onwards): [submission-agentic-markets.md](submission-agentic-markets.md). Video script: [video-script-agentic-markets.md](video-script-agentic-markets.md).

## What v3 changed

**Protocol: fair prices and safe capital**

| Change | What it does |
|---|---|
| Fix 1: Black-Scholes | Every pricing path uses one `BlackScholes` library (r = 0), mirrored in the frontend. The old formula charged about 2.5× at the money. |
| Calibrated surface | `OptionPricingHook.calibrate(σ per expiry, β, α)`, fitted to Deribit; every vault copies β and α into each new range. All eleven fixture strikes within 0.27 vol points. |
| Fix 2: oracle defences | Max price age in every vault, a Pyth path, a spread floor sized to what a lagging feed can hide, widening by Pyth's confidence. A markout job and a spread keeper widen the formula's spread after pick-offs. |
| Fix 3: netting | Identical RfqVault options net against each other. |
| Fix 4 and 5: books | `BookVault` locks a book's worst case over all prices; `StressBookVault` (opt-in) stress-tests it so a partial hedge counts. Two 3,400 calls lock $1,435.62 instead of $6,840. |
| A5a: agent limits | An LP's Bloxchain account delegates signing to an agent wallet; the vault enforces a floor against the fair price, a max quote life and a daily cap. Loosening waits a 1-day time lock. |
| A6a: bids | LPs sign bids too; a holder sells into them fee-free. |

**Agents: market makers you can watch**

- Agent A prices from the fitted surface and trades off its **delta**: it hedges back inside a ±0.1 ETH band.
- Agent B reads the **FOMC/CPI calendar, headlines and open interest from The Graph** (or RfqVault events) and shifts σ, by rules or an LLM clamped to ±5 vol points. It also bids.
- Agent C sells from a stress book and hedges inside it.
- Every decision is a JSONL record, mirrored to the Hedera Consensus Service topic [0.0.11746620](https://hashscan.io/testnet/topic/0.0.11746620).

**Frontend**

- **Agents tab:** one card per agent, laid out by what it looks at (A: delta gauge, Greeks, hedges and venue; B: calendar, headlines, open interest, σ shift), plus quotes, trades, markouts and a decision feed. Live from local logs or from the Hedera topic.
- **Network picker drives the app**, with or without a wallet: addresses, spot oracle, receipts and the hedge venue (Uniswap V3 on Unichain, SaucerSwap V2 on Hedera) follow the chain.
- Book tab, RFQ range terms and Net a short, the calibrated Vol Surface, My Positions split by version.

## Where v3 runs

Both chains run this tree's contracts on mock WETH/USDC and a settable oracle (`MOCKS=true` in `script/Deploy.s.sol`), so the demo can move spot. Neither has a subgraph: the app reads positions from event logs from the deployment block.

### Unichain Sepolia (1301): agents hedge on real Uniswap V3

Explorer: [sepolia.uniscan.xyz](https://sepolia.uniscan.xyz). Env file: [deployments/unichain-sepolia-1301.env](../deployments/unichain-sepolia-1301.env).

| Contract | Address |
|---|---|
| AquaCollateralVault (main) | [0xAc00d1ed7243AF556a37BfC013e51Af6831fDF61](https://sepolia.uniscan.xyz/address/0xAc00d1ed7243AF556a37BfC013e51Af6831fDF61) |
| RfqVault | [0x43C1F326f8D32856CdbddD904C31eC4088e7AF0d](https://sepolia.uniscan.xyz/address/0x43C1F326f8D32856CdbddD904C31eC4088e7AF0d) |
| StressBookVault | [0x4f843F2D674523ed9A8f6A60f68704ddE6949523](https://sepolia.uniscan.xyz/address/0x4f843F2D674523ed9A8f6A60f68704ddE6949523) |
| SpreadVault | [0x669789D27850FC7790E4336475feB7A49dB86471](https://sepolia.uniscan.xyz/address/0x669789D27850FC7790E4336475feB7A49dB86471) |
| MarginVault | [0x834Ccb334B37E499234a418d4b5e778C66F11760](https://sepolia.uniscan.xyz/address/0x834Ccb334B37E499234a418d4b5e778C66F11760) |
| OptionPricingHook (calibrated, α 1.170) | [0x932779dC674cf2A271eE4508755A7158c5250E06](https://sepolia.uniscan.xyz/address/0x932779dC674cf2A271eE4508755A7158c5250E06) |
| Aqua | [0x17aAAf612cB5b7b3749Cf22b0b2e0CB1AdA77ca1](https://sepolia.uniscan.xyz/address/0x17aAAf612cB5b7b3749Cf22b0b2e0CB1AdA77ca1) |
| Spot oracle (settable mock) | [0xad1cE2065f1588caFB6BA6176D1b87cf4Ec7B8D6](https://sepolia.uniscan.xyz/address/0xad1cE2065f1588caFB6BA6176D1b87cf4Ec7B8D6) |
| WETH / USDC (mock) | [0x681Bd758…94B3](https://sepolia.uniscan.xyz/address/0x681Bd7583B6612FFf1539781e8d5d7Db565994B3) / [0x44E22138…a72c](https://sepolia.uniscan.xyz/address/0x44E2213838913aeC52410ec815b07D15Fcf0a72c) |
| **Uniswap V3 pool**, WETH/USDC 0.05%, 3M USDC + 1,000 WETH at $3,000 (ours, on the official factory) | [0x59Da6655a09c974395a326fefebB9a011633AD18](https://sepolia.uniscan.xyz/address/0x59Da6655a09c974395a326fefebB9a011633AD18) |
| Uniswap V3 SwapRouter02 (official) | [0xd1AAE39293221B77B0C71fBD6dCb7Ea29Bb5B166](https://sepolia.uniscan.xyz/address/0xd1AAE39293221B77B0C71fBD6dCb7Ea29Bb5B166) |

The two-agent demo on this deployment (`DEMO_ADDRESSES=../deployments/unichain-sepolia-1301.env UNISWAP_ROUTER=0xd1AA…B166`), decision log on HCS:

| Step | Transaction |
|---|---|
| Taker fills A's signed quote, 1 × 3,000 call, $271.28 with the fee | [0x81bf4af6…5a93](https://sepolia.uniscan.xyz/tx/0x81bf4af6ba7ebc0b4fcd9465e2ed3fd87fa0f3dba5f114e2edae161a51cb5a93) |
| **A hedges on Uniswap V3**: buys 0.5445 WETH through SwapRouter02 | [0x37be3e40…333ef](https://sepolia.uniscan.xyz/tx/0x37be3e4024fcf488718e14ef11ef8f947df829b58fbbbdfd8b7ccbcf855333ef) |
| Taker sells into B's signed bid, $278.91, fee-free | [0x765e5548…bc0f](https://sepolia.uniscan.xyz/tx/0x765e55480f99174a4269f598408d51fcde0a60c55e9abea35ba8e1e9fb28bc0f) |
| B shorts 0.5468 ETH (Aave stand-in borrow, Uniswap sell) | [0x367e4eb1…a6c8](https://sepolia.uniscan.xyz/tx/0x367e4eb1114d2bc880a13a20f3bba126c781c3a9e56fc64d8fd27f7e2520a6c8) |
| Off-market quote at 68% σ | reverted on-chain: `QuoteBelowFloor` |
| Agent C sells from a stress book | [0xfc6a6180…7b11](https://sepolia.uniscan.xyz/tx/0xfc6a61807444b8caa38ece79b40c21b995a300be0dfdcb0de7090ec43a9b7b11) |
| **C hedges inside the book on Uniswap V3** | [0xc51450bb…7e44](https://sepolia.uniscan.xyz/tx/0xc51450bbcba7f9a89103420bdec03b2738c2d4d8b715d5d9e18479125efd7e44) |
| Markouts five minutes on, spot +2% | A −$32.90 (spread 0.60% → 0.70%), B +$37.98 |

Why not Sepolia: Sepolia now charges about 1,600 gas per byte of deployed code (200 before) and caps a transaction at 16.7M gas, so RfqVault (27.6M) and the main vault (~39M) cannot deploy there. They take 3.9M on Unichain Sepolia. Sepolia keeps running the v2 contracts.

### Hedera testnet (296): SaucerSwap is the venue, HCS the record

Explorer: [hashscan.io/testnet](https://hashscan.io/testnet). Env file: [deployments/hedera-testnet-296.env](../deployments/hedera-testnet-296.env). Full deploy: 56 HBAR.

| Contract | Address |
|---|---|
| AquaCollateralVault (main) | [0x894AFF409D67D0215b70781FA4EA598c393d6ED0](https://hashscan.io/testnet/contract/0x894AFF409D67D0215b70781FA4EA598c393d6ED0) |
| RfqVault | [0xc24894C5ACBBfeF87DC43F85fdCB2E9ca2ED98e2](https://hashscan.io/testnet/contract/0xc24894C5ACBBfeF87DC43F85fdCB2E9ca2ED98e2) |
| StressBookVault | [0x27aA4C3553c328cc7fe9e41B86b899860228a038](https://hashscan.io/testnet/contract/0x27aA4C3553c328cc7fe9e41B86b899860228a038) |
| SpreadVault | [0x8885D70f704e1CC98E6A43D6b6c4D1bbEE300D0D](https://hashscan.io/testnet/contract/0x8885D70f704e1CC98E6A43D6b6c4D1bbEE300D0D) |
| MarginVault | [0x3f8bbbb0a3Ad2dEDeaa33AC52beE8D23797C1dFB](https://hashscan.io/testnet/contract/0x3f8bbbb0a3Ad2dEDeaa33AC52beE8D23797C1dFB) |
| OptionPricingHook (calibrated, α 1.170) | [0x9E941B440A61C9410b1d065806B0CA57625403FA](https://hashscan.io/testnet/contract/0x9E941B440A61C9410b1d065806B0CA57625403FA) |
| Aqua | [0xe3F4f4A330b33ccde01427E9bB4Fa63fb67899E3](https://hashscan.io/testnet/contract/0xe3F4f4A330b33ccde01427E9bB4Fa63fb67899E3) |
| Spot oracle (settable mock) | [0x2Fc22C62CA6c2d3f1C7380697C3b9C7f43Ab158B](https://hashscan.io/testnet/contract/0x2Fc22C62CA6c2d3f1C7380697C3b9C7f43Ab158B) |
| WETH / USDC (mock) | [0x75be68C8…97C0](https://hashscan.io/testnet/contract/0x75be68C815ef06543DbA37014E7303707Bd197C0) / [0xDb8F5c09…0D6e](https://hashscan.io/testnet/contract/0xDb8F5c0938b7047C5c6D1735130C748505C90D6e) |
| SaucerSwap V2 SwapRouter / QuoterV2 (official) | [0.0.1414040](https://hashscan.io/testnet/contract/0.0.1414040) / [0.0.1390002](https://hashscan.io/testnet/contract/0.0.1390002) |
| Decision log (HCS topic) | [0.0.11746620](https://hashscan.io/testnet/topic/0.0.11746620) |

**SaucerSwap, honestly.** The agents quote SaucerSwap V2 before every hedge (`agents/lib/venues.mjs`) and route there when the quote clears the oracle-based minimum. On testnet that never happens: SaucerSwap has no ETH pool, and its factory accepts only native Hedera (HTS) tokens, so a pool of our mock WETH/USDC is refused (`INVALID_TOKEN_ID`). Each check is logged, to HCS too ("SaucerSwap has no pool for this pair"), and the hedge runs on the stand-in router. The live quote path works: 10 USDC → 6.94 HBAR on SaucerSwap's USDC/HBAR pool.

HEDERA_DEMO_TABLE

## Run it yourself

```sh
./local.sh                                   # Anvil, every vault, calibrated, 100 seeded trades, app on :3000
cd agents && sh link-viem.sh
DEMO_PAUSE=5 npm run demo                    # two agents; watch them on the Agents tab
# on Unichain Sepolia (funded key), real Uniswap V3:
DEMO_RPC=https://unichain-sepolia-rpc.publicnode.com DEMO_CHAIN_ID=1301 DEMO_KEY=0x… \
  DEMO_ADDRESSES=../deployments/unichain-sepolia-1301.env UNISWAP_ROUTER=0xd1AAE39293221B77B0C71fBD6dCb7Ea29Bb5B166 npm run demo
# on Hedera testnet (SaucerSwap probed automatically), mirrored to HCS:
DEMO_RPC=https://testnet.hashio.io/api DEMO_CHAIN_ID=296 DEMO_KEY=0x… \
  DEMO_ADDRESSES=../deployments/hedera-testnet-296.env HCS_TOPIC=0.0.11746620 npm run demo
```

Deploy a chain: `MOCKS=true forge script script/Deploy.s.sol:Deploy --broadcast --slow`, then `CHAIN_ID=… node agents/scripts/calibrate.mjs` and `STRESS=true forge script script/DeployBook.s.sol:DeployBook`.
