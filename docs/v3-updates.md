# Smile v3: what changed, where it runs

Version 3 of Smile, built at ETHGlobal Agentic Markets (December 4–6, 2026). Version 1 was the on-chain formula and the main vault; version 2 (EthOnline 2026) added SpreadVault, MarginVault, RfqVault and the subgraph. The app colours every tab by version: v1 blue, v2 amber, v3 pink.

Full outcome, numbers and limitations (AM1 onwards): [submission-agentic-markets.md](submission-agentic-markets.md). Video script: [video-script-agentic-markets.md](video-script-agentic-markets.md).

## What v3 changed

**Protocol: fair prices and safe capital**

| Change | What it does |
|---|---|
| Fix 1: Black-Scholes | Every pricing path uses one `BlackScholes` library (r = 0), mirrored in the frontend. The old formula charged about 2.5× at the money. |
| Calibrated surface | `OptionPricingHook.calibrate(σ per expiry, β, α)`, bootstrapped from Deribit; every vault copies β and α into each new range. All eleven fixture strikes within 0.27 vol points. |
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

All three chains run this tree's contracts on mock WETH/USDC and a settable oracle (`MOCKS=true` in `script/Deploy.s.sol`), so the demo can move spot. Neither has a subgraph: the app reads positions from event logs from the deployment block.

### Sepolia (11155111): real Uniswap V3 and Bloxchain's official contracts

Explorer: [sepolia.etherscan.io](https://sepolia.etherscan.io). Env file: [deployments/sepolia-11155111-v3.env](../deployments/sepolia-11155111-v3.env). Deployed December 6 from block 12279536; the v2 stack from September (below the v3 rows in the app's Receipts tab, and in [sepolia-deployment.md](sepolia-deployment.md)) is untouched.

| Contract | Address |
|---|---|
| AquaCollateralVault (main) | [0xd8dCB1641ACB6238f3f53D4371C1403F34e5AD06](https://sepolia.etherscan.io/address/0xd8dCB1641ACB6238f3f53D4371C1403F34e5AD06) |
| RfqVault | [0xB58977871DF0c71170016e1442449C1c2bF35EAd](https://sepolia.etherscan.io/address/0xB58977871DF0c71170016e1442449C1c2bF35EAd) |
| StressBookVault | [0xA340C0aB4613eE692d8fFea9eCBfda1B9bC1e15a](https://sepolia.etherscan.io/address/0xA340C0aB4613eE692d8fFea9eCBfda1B9bC1e15a) |
| SpreadVault | [0x65e3aeDD095b5735C5eeF046AFe107B3552f19a6](https://sepolia.etherscan.io/address/0x65e3aeDD095b5735C5eeF046AFe107B3552f19a6) |
| MarginVault | [0x5a9bA09D24cE39B97B036e5526340a2A66209Ba9](https://sepolia.etherscan.io/address/0x5a9bA09D24cE39B97B036e5526340a2A66209Ba9) |
| OptionPricingHook (calibrated) | [0xA716fd07c4035B8EE991A7cd441C8F28528dC6A8](https://sepolia.etherscan.io/address/0xA716fd07c4035B8EE991A7cd441C8F28528dC6A8) |
| Aqua | [0xa66c4201222843fB5BAC1ca4e15F8a087c97d408](https://sepolia.etherscan.io/address/0xa66c4201222843fB5BAC1ca4e15F8a087c97d408) |
| Spot oracle (settable mock) | [0x5A5273348Bc5ff7D4909332468CFd496eF21629f](https://sepolia.etherscan.io/address/0x5A5273348Bc5ff7D4909332468CFd496eF21629f) |
| WETH / USDC (mock) | [0xe03f1c8B…5A74](https://sepolia.etherscan.io/address/0xe03f1c8B4606cD79F7F43A8CaAcFae7F55885A74) / [0x43C1F326…AF0d](https://sepolia.etherscan.io/address/0x43C1F326f8D32856CdbddD904C31eC4088e7AF0d) |
| **Uniswap V3 pool**, WETH/USDC 0.05%, 3M USDC + 1,000 WETH at $3,000 (ours, on the official factory) | [0x0989e2815afD8fc1edAd7B2FEE53f1f9df747b3a](https://sepolia.etherscan.io/address/0x0989e2815afD8fc1edAd7B2FEE53f1f9df747b3a) |
| Uniswap V3 SwapRouter02 (official) | [0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E](https://sepolia.etherscan.io/address/0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E) |
| **Bloxchain BasicAccount** (the LP; owns RfqVault range #0) | [0x6Cc41440566861E8B43142cf673f156348f55078](https://sepolia.etherscan.io/address/0x6Cc41440566861E8B43142cf673f156348f55078) |
| Bloxchain BasicFactory (official) | [0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8](https://sepolia.etherscan.io/address/0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8) |

The two-agent demo on this deployment (`DEMO_ADDRESSES=../deployments/sepolia-11155111-v3.env UNISWAP_ROUTER=0x3bFA…e48E`), decision log on HCS:

<!-- SEP_RUN -->
| Step | Transaction |
|---|---|
| taker fills A's signed quote · 1 × 3000 call: $271.27 | [0x7229a8ea…32c0](https://sepolia.etherscan.io/tx/0x7229a8ea18e6990b5b5c3bd63bb6199d5f1dc6ca97995f979de33f1187da32c0) |
| A hedges: buys 0.5445 ETH: Uniswap V3 | [0xcb9b4bae…4b6d](https://sepolia.etherscan.io/tx/0xcb9b4bae6d0c3e224660e07f14e74d6fee01c32deec73b157d9f91cea26d4b6d) |
| taker sells into B's signed bid (A6a): $278.91, fee-free | [0x57c563d7…1307](https://sepolia.etherscan.io/tx/0x57c563d7413c8b6d86e2b45f6b3cb0b9b8289166550f933be9f07fb7a4ab1307) |
| B hedges: sells 0.5468 ETH: borrowed on the Aave stand-in, sold on Uniswap V3 | [0x6f83b88d…7aac](https://sepolia.etherscan.io/tx/0x6f83b88d0459008f196465dff5f350b8d5ba2a4ea577cd29c659aaf66f467aac) |
| A hedges again (the lag: it had not seen its first hedge): buys 0.5445 ETH: Uniswap V3 | [0x2f87d1c1…e23a](https://sepolia.etherscan.io/tx/0x2f87d1c11ad78872fa8a31f8ee2ec4de3982a28acb61b7c024c7d49989e9e23a) |
<!-- /SEP_RUN -->

Also in the run: the off-market quote reverted with `QuoteBelowFloor`. The run stopped at step 8 (the long-call capital-relief leg, `buyLong`), after six attempts that each hit the public RPC answering from a node behind the chain (reads, logs and gas estimates against state a tx had just created; `READ_RETRIES` / `SEND_RETRIES` cover most of it). The same lag made A hedge twice: its second read of its WETH balance still showed zero, so A bought another 0.5445 ETH and was over-hedged until the next tick (limitation AM13). The full run, markouts and agent C included, is on Unichain Sepolia and Hedera below.

#### The Leash: agent A trades for a Bloxchain account

The LP's RfqVault range #0 belongs to a BasicAccount minted from Bloxchain's official factory on Sepolia. Agent A's wallet [0xC42bD09e…35dB](https://sepolia.etherscan.io/address/0xC42bD09e7ecc3B5611835402Bd629eb4635735dB) holds the account's `SMILE_QUOTE_SIGNER` role and never the LP's keys; RfqVault checks the role, a price floor against the formula, a maximum quote life and a daily cap on every fill. Tightening a limit is instant; loosening one is refused on the instant path and waits out the account's 1-day time lock, in public, where the owner can cancel it. The Agents tab on Sepolia shows the account, the role, the limits and any pending change, with buttons (local app only: they sign with the demo's keys) that run `agents/demo/leash.mjs`. Tested on Sepolia:

| Action | Result |
|---|---|
| A quotes at market (σ 84%), taker fills | filled at 100.0% of the formula, [0x20d68379…0750](https://sepolia.etherscan.io/tx/0x20d68379c721d2f75a477d74db809b9498e4d0b1a99be80ea750e421ccb20750) |
| Tighten the floor 90% → 97% | instant, [0x2ab9e19d…71f8](https://sepolia.etherscan.io/tx/0x2ab9e19d12867b6825d05e60a92122e7eee1708b472bf56a7eacb95baffd71f8) |
| A quotes stale (σ 78%) | rejected on-chain: `QuoteBelowFloor(268.67, 289.13)`, 92.9% of the formula |
| Loosen back to 90% | instant path refused (`NoPermission`); filed through the time lock as Bloxchain tx #11, releasable a day later |
| Revoke agent A, then A quotes | rejected on-chain: `BadSigner(agent, account)`; revoke [0x08d013fb…320e](https://sepolia.etherscan.io/tx/0x08d013fbf3665a8f0c54ab1a8d6ea04cb95ab6b3006e3e4eb05f983a8949320e) |
| Re-grant agent A | role restored, [0xa2bebcfa…fc62](https://sepolia.etherscan.io/tx/0xa2bebcfa8181e75bab2e76b333af265baa0fd039ca86fcabe067c5f15a8efc62) |

Sepolia's late-2026 gas repricing (about 1,600 gas per byte of new code, and dearer storage) breaks the SDK's mainnet gas envelope: an account mint needs over 60M gas (the SDK sends 16.7M, which leaves `initialize` short and the account half-made), and the config batches need several times the mainnet figures. `lib/blox.mjs` takes `BLOX_GAS_SCALE` (8 on Sepolia) and mints with 100M; some of the public RPC's backends cap `eth_call` at 50M, so the mint's pre-flight simulation is advisory there.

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

<!-- UNI_RUN -->
| Step | Transaction |
|---|---|
| taker fills A's signed quote · 1 × 3000 call: $271.28 | [0x310a35bd…7016](https://sepolia.uniscan.xyz/tx/0x310a35bd415513809e8406795952c5cd0c324c26ad51306f4a466d5dffd17016) |
| A hedges: buys 0.5445 ETH: Uniswap V3 | [0xc65270e2…634e](https://sepolia.uniscan.xyz/tx/0xc65270e2ebdcb62d1b41ff5b6edb0fbd3b7969390055b867f3356ebda34c634e) |
| taker sells into B's signed bid (A6a): $278.91, fee-free | [0x9213f125…d221](https://sepolia.uniscan.xyz/tx/0x9213f125089c1ab7913faed39b92dc5e1bb4233cc3b5665876f77d760addd221) |
| B hedges: sells 0.5468 ETH: borrowed on the Aave stand-in, sold on Uniswap V3 | [0x937c6077…117d](https://sepolia.uniscan.xyz/tx/0x937c6077628a698d238830daba10c2789aecf8d71e6f367d44e0ff779850117d) |
| agent C sells from a stress-margin book · 1 × 3000 call: $268.56 | [0x2f7261dd…c75e](https://sepolia.uniscan.xyz/tx/0x2f7261dd57e55370c810db49c8b7c270e368d15cd1993a126aecd698567cc75e) |
| C hedges inside the book: buys 0.5445 ETH: Uniswap V3 | [0xe47b06d3…b1f6](https://sepolia.uniscan.xyz/tx/0xe47b06d3158b383316b650bb82f0398db7188486759ad80702783d3f9274b1f6) |
| taker fills B's signed quote · 1 × 3200 call: $203.11 | [0x934a9f9d…bd1a](https://sepolia.uniscan.xyz/tx/0x934a9f9d54b4f503bbd40c7ddbec3835ff4b8d79be0c822a4a0fdd1778c7bd1a) |
| B hedges: buys 0.4380 ETH: Uniswap V3 | [0x89027403…7b95](https://sepolia.uniscan.xyz/tx/0x89027403d4613c17937309da7254e3b1dc64a5004f5f0f5f92eeb701cfdf7b95) |
<!-- /UNI_RUN -->

Also in the run: an off-market quote at 68% σ reverted on-chain with `QuoteBelowFloor`; five minutes on, with spot up 2%, A marked its sale −$32.90 and widened its spread 0.60% → 0.70%, B marked its bid fill +$37.98. The agents' logs: [deployments/runs/](../deployments/runs/).

Unichain Sepolia came first because a first Sepolia attempt ran out of gas. The cause was Foundry estimating code deposits at the old 200 gas per byte, not a transaction cap (Sepolia accepts 45M-gas transactions); with `--gas-estimate-multiplier 1000` the full stack deployed on Sepolia too, above.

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

The two-agent demo on this deployment (`DEMO_ADDRESSES=../deployments/hedera-testnet-296.env`), every record on HCS:

<!-- HEDERA_RUN -->
| Step | Transaction |
|---|---|
| taker fills A's signed quote · 1 × 3000 call: $271.27 | [0xf0e6edbf…e24a](https://hashscan.io/testnet/transaction/0xf0e6edbfb9ac5f7a1dc5bbde2a513e6d50e24572b7e2cc7ad7cba3ff1f9fe24a) |
| A hedges: buys 0.5445 ETH: stand-in router, after SaucerSwap quoted no ETH pool | [0x267c4f58…c52f](https://hashscan.io/testnet/transaction/0x267c4f58ecc714e85298dcbe44b46f907ed1d08ea51e9159769dcde56066c52f) |
| taker sells into B's signed bid (A6a): $278.91, fee-free | [0x01f9dce9…1067](https://hashscan.io/testnet/transaction/0x01f9dce9695a204955bf357fddde47d5b9ff27ae65577bf5da8907e287041067) |
| B hedges: sells 0.5468 ETH: borrowed on the Aave stand-in, sold on stand-in router, after SaucerSwap quoted no ETH pool | [0x0b430c0d…28bd](https://hashscan.io/testnet/transaction/0x0b430c0d547acc7cd57612e04f9bf87ec343befd50abc9cf246c29dbd80528bd) |
| agent C sells from a stress-margin book · 1 × 3000 call: $268.55 | [0x3579d65e…7c7f](https://hashscan.io/testnet/transaction/0x3579d65e9383023c529f795ae0b0d2debeb07c8733afb05fb3cf23c596ae7c7f) |
| C hedges inside the book: buys 0.5445 ETH: BookVault.swap on the stand-in router | [0x4670331a…4461](https://hashscan.io/testnet/transaction/0x4670331a9e360c9a51e1e430274ae1f569bd56c7da7439ca79edfbd3d8b94461) |
| taker fills B's signed quote · 1 × 3200 call: $203.10 | [0x5de40f77…867e](https://hashscan.io/testnet/transaction/0x5de40f771b1e6c2d1a269d4de943605d621f21933f2795b0625db613229d867e) |
| B hedges: buys 0.4380 ETH: stand-in router, after SaucerSwap quoted no ETH pool | [0x0506c81d…63c5](https://hashscan.io/testnet/transaction/0x0506c81d716957d6d5edd2d262ad9a555afae7c032e31220142666e8bd5c63c5) |
<!-- /HEDERA_RUN -->

Also in the run: SaucerSwap was quoted before each hedge and logged "no pool for this pair" each time; the off-market quote reverted with `QuoteBelowFloor`; markouts A −$32.89, B +$37.98; agent C sold from a stress book and hedged inside it, cutting its stress loss from $696.93 to $241.67. (In an earlier run C missed its fill because Hashio's reads trail consensus: limitation AM13.)

## Run it yourself

```sh
./local.sh                                   # Anvil, every vault, calibrated, 100 seeded trades, app on :3000
cd agents && sh link-viem.sh
DEMO_PAUSE=5 npm run demo                    # two agents; watch them on the Agents tab
# on Sepolia (funded key), real Uniswap V3:
DEMO_RPC=https://ethereum-sepolia-rpc.publicnode.com DEMO_CHAIN_ID=11155111 DEMO_KEY=0x… \
  DEMO_ADDRESSES=../deployments/sepolia-11155111-v3.env UNISWAP_ROUTER=0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E npm run demo
# the Leash (Bloxchain account) on Sepolia: setup once, then status / fill [σ] / tighten <bps> / loosen <bps> / cancel / revoke / grant
DEMO_KEY=0x… ADDRESSES=../deployments/sepolia-11155111-v3.env node demo/leash.mjs setup
# on Unichain Sepolia (funded key), real Uniswap V3:
DEMO_RPC=https://unichain-sepolia-rpc.publicnode.com DEMO_CHAIN_ID=1301 DEMO_KEY=0x… \
  DEMO_ADDRESSES=../deployments/unichain-sepolia-1301.env UNISWAP_ROUTER=0xd1AAE39293221B77B0C71fBD6dCb7Ea29Bb5B166 npm run demo
# on Hedera testnet (SaucerSwap probed automatically), mirrored to HCS:
DEMO_RPC=https://testnet.hashio.io/api DEMO_CHAIN_ID=296 DEMO_KEY=0x… \
  DEMO_ADDRESSES=../deployments/hedera-testnet-296.env HCS_TOPIC=0.0.11746620 npm run demo
```

Deploy a chain: `MOCKS=true forge script script/Deploy.s.sol:Deploy --broadcast --slow` (on Sepolia add `--gas-estimate-multiplier 1000`), then `CHAIN_ID=… node agents/scripts/calibrate.mjs` and `STRESS=true forge script script/DeployBook.s.sol:DeployBook`.
