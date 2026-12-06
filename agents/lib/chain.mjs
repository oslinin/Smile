// Chain access: clients and the ABI fragments the agents use.

import { createPublicClient, createWalletClient, defineChain, http, parseAbi } from "viem";
import { nonceManager, privateKeyToAccount } from "viem/accounts";

export const RFQ_ABI = parseAbi([
  "function openRange(uint256 strikeMin, uint256 strikeMax, uint256 expiry, uint256 maxCollateral, bool isCall) returns (uint256)",
  "function nextAuthId() view returns (uint256)",
  "function getShipParams(uint256 authId) view returns (address, bytes, address[], uint256[])",
  "function quoteHash((uint256 authId, uint256 strike, uint256 maxAmount, uint256 premiumPerUnit, uint256 ttl, uint256 nonce) q) view returns (bytes32)",
  "function formulaQuote(uint256 authId, uint256 strike, uint256 amount) view returns (uint256 lpPremium, uint256 fee)",
  "function fillCost((uint256 authId, uint256 strike, uint256 maxAmount, uint256 premiumPerUnit, uint256 ttl, uint256 nonce) q, uint256 amount) view returns (uint256 lpPremium, uint256 fee)",
  "function fill((uint256 authId, uint256 strike, uint256 maxAmount, uint256 premiumPerUnit, uint256 ttl, uint256 nonce) q, bytes signature, uint256 amount, uint256 maxPremium) returns (address token, uint256 premiumPaid)",
  "function setSignerPolicy(uint256 authId, bytes32 role, uint16 floorBps, uint32 maxQuoteLife, uint128 dailyCap)",
  "function cancelQuote(uint256 nonce)",
  "function tightenSignerPolicy(uint256 authId, bool clearRole, uint16 floorBps, uint32 maxQuoteLife, uint128 dailyCap)",
  "function signerPolicy(uint256 authId) view returns (bytes32 role, uint16 floorBps, uint32 maxQuoteLife, uint128 dailyCap, uint64 day, uint128 filledToday)",
  "function revokeRange(uint256 authId)",
  "function reclaim(uint256 authId, uint256 strike) returns (uint256 amount)",
  "function nonceUsed(address lp, uint256 nonce) view returns (bool)",
  "event QuoteFilled(bytes32 indexed quoteHash, uint256 indexed authId, address indexed buyer, uint256 amount, uint256 premium, uint256 formulaPremium)",
  "function bidHash((uint256 authId, uint256 strike, uint256 maxAmount, uint256 pricePerUnit, uint256 ttl, uint256 nonce) b) view returns (bytes32)",
  "function fillBid((uint256 authId, uint256 strike, uint256 maxAmount, uint256 pricePerUnit, uint256 ttl, uint256 nonce) b, bytes signature, uint256 amount, uint256 minProceeds) returns (uint256 proceeds)",
  "function termsSeriesId(uint256 expiry, uint256 strike, bool isCall) pure returns (bytes32)",
  "function tokenOfSeries(bytes32) view returns (address)",
  "event BidFilled(bytes32 indexed bidHash, uint256 indexed authId, address indexed seller, address optionToken, uint256 amount, uint256 paid)",
  "event OptionBought(uint256 indexed authId, address indexed optionToken, address indexed buyer, uint256 strike, uint256 amount, uint256 premium)",
  "error QuoteBelowFloor(uint256 lpPremium, uint256 formulaLpPremium)",
  "error QuoteLifeTooLong()",
  "error DailyCapExceeded()",
  "error BadSigner(address recovered, address lp)",
  "error QuoteExpired()",
  "error QuoteUsed()",
]);

// BookVault / StressBookVault (Fix 4 / Fix 5): the vault-held book an agent can quote and hedge from.
const BOOK_QUOTE = "(address writer, uint256 expiry, uint256 strike, bool isCall, uint256 maxAmount, uint256 premiumPerUnit, uint256 ttl, uint256 nonce)";
export const BOOK_ABI = parseAbi([
  `function fill(${BOOK_QUOTE} q, bytes signature, uint256 amount, uint256 maxPremium) returns (address token, uint256 premiumPaid)`,
  `function fillCost(${BOOK_QUOTE} q, uint256 amount) view returns (uint256 lpPremium, uint256 fee)`,
  "function swap(address writer, uint256 expiry, bool wethToUsdc, uint256 amountIn, uint256 minOut) returns (uint256 amountOut)",
  "function bookOf(address writer, uint256 expiry) view returns ((uint256 usdc, uint256 weth, bool settled, uint256 settlementPrice))",
  "function deposit(uint256 expiry, uint256 usdcAmount, uint256 wethAmount)",
  "function withdraw(uint256 expiry, uint256 usdcAmount, uint256 wethAmount)",
  "function setLimits(address agent, uint16 maxSlippageBps, uint256 dailyBuyCap)",
  "function setSellCap(uint256 dailySellCap)",
  "function enableStress(uint256 expiry)",
  "function stressOf(address writer, uint256 expiry) view returns (int256 minEquityWad, int256 bufferWad, uint8 status)",
  "function worstCase(address writer, uint256 expiry) view returns (int256 minValueWad, int256 slopeUnits, bool ok)",
  "function equityAt(address writer, uint256 expiry, uint256 spotWad, uint256 sigmaWad) view returns (int256)",
  "function stressParamsOf(address writer, uint256 expiry) view returns (uint256 sigma, uint256 volShift, uint256 bufferBps)",
  "event OptionSold(address indexed writer, uint256 indexed expiry, address indexed token, address buyer, uint256 strike, bool isCall, uint256 amount, uint256 lpPremium, uint256 fee)",
  "error StressMarginShort(int256 minEquityWad, int256 bufferWad)",
  "error BookUndercollateralized(int256 worstValueWad, int256 slopeUnits)",
  "error MinOutBelowLimit()",
  "error SellCapExceeded()",
]);

export const AQUA_ABI = parseAbi([
  "function ship(address app, bytes strategy, address[] tokens, uint256[] amounts) returns (bytes32)",
  "function dock(address app, bytes32 strategyHash, address[] tokens)",
]);

export const ERC20_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function mint(address to, uint256 amount)",
]);

export const ORACLE_ABI = parseAbi([
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
  "function decimals() view returns (uint8)",
  "function setAnswer(int256 newAnswer)",
]);

export const ROUTER_ABI = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
]);

export const AAVE_ABI = parseAbi([
  "function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)",
  "function withdraw(address asset, uint256 amount, address to) returns (uint256)",
  "function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)",
  "function repay(address asset, uint256 amount, uint256 interestRateMode, address onBehalfOf) returns (uint256)",
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
]);

/** Canonical mainnet addresses for fork mode (verify on the fork). */
export const MAINNET = {
  WETH: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  SWAP_ROUTER_02: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
  AAVE_V3_POOL: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
};

export function makeChain(rpcUrl, chainId) {
  return defineChain({ id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
}

export function makeClients(rpcUrl, chainId, privateKey) {
  const chain = makeChain(rpcUrl, chainId);
  const transport = http(rpcUrl);
  const publicClient = createPublicClient({ chain, transport, pollingInterval: 250 });
  // READ_RETRIES: a load-balanced public RPC can answer from a node a block or two behind, so a
  // read of state the last tx created reverts. Retry reverted reads a few times (remote runs only).
  const readRetries = Number(process.env.READ_RETRIES ?? 0);
  if (readRetries > 0) {
    // getLogs too: a toBlock past the answering node's head is "invalid parameters".
    for (const fn of ["readContract", "getLogs"]) {
      const orig = publicClient[fn].bind(publicClient);
      publicClient[fn] = async (args) => {
        for (let i = 0; ; i++) {
          try { return await orig(args); } catch (e) { if (i >= readRetries) throw e; await new Promise((r) => setTimeout(r, 2000)); }
        }
      };
    }
  }
  // nonceManager: count nonces locally (shared per address), so a lagging RPC node cannot hand back a stale one.
  const account = privateKey ? privateKeyToAccount(privateKey, { nonceManager }) : undefined;
  const walletClient = account ? createWalletClient({ chain, transport, account }) : undefined;
  return { chain, publicClient, walletClient, account };
}

/** Send a contract write and wait for it; throws on revert. */
// SEND_RETRIES: on relays whose eth_call trails consensus (Hedera's Hashio
// reads a mirror node), re-simulate a few times so a just-mined approve is seen.
/**
 * A load-balanced public RPC can hand out a stale pending nonce (a node behind the last tx), so a
 * send collides with the previous one: "replacement transaction underpriced" / "nonce too low".
 * Wait for the node to catch up and resubmit (the tx was never accepted, so nothing is doubled).
 */
export async function retryNonce(fn, tries = 6) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (i >= tries || !/underpriced|nonce too low|already known/i.test(String(e?.details ?? e?.message))) throw e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

export async function send(clients, args, retries = Number(process.env.SEND_RETRIES ?? 0)) {
  let request;
  for (let i = 0; ; i++) {
    try { const { _resent, ...call } = args; ({ request } = await clients.publicClient.simulateContract({ account: clients.account, ...call })); break; }
    catch (e) { if (i >= retries) throw e; await new Promise((r) => setTimeout(r, 2000)); }
  }
  const hash = await retryNonce(() => clients.walletClient.writeContract(request));
  const receipt = await clients.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    // A lagging node can estimate gas against state the tx needs but it has not seen (an empty
    // contract): the tx runs out of gas. On remote runs, re-simulate and resend once.
    if (retries > 0 && !args._resent) { await new Promise((r) => setTimeout(r, 4000)); return send(clients, { ...args, _resent: true }, retries); }
    throw new Error(`tx reverted: ${hash}`);
  }
  return { hash, receipt };
}

export async function readSpot(publicClient, oracle) {
  const [, answer, , updatedAt] = await publicClient.readContract({ address: oracle, abi: ORACLE_ABI, functionName: "latestRoundData" });
  const dec = await publicClient.readContract({ address: oracle, abi: ORACLE_ABI, functionName: "decimals" });
  return { spot: Number(answer) / 10 ** Number(dec), updatedAt: Number(updatedAt) };
}
