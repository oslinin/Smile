"use client";

import { VERSIONS, type Version } from "@/lib/versions";
import { PortfolioByVersion, Section } from "@/components/PortfolioByVersion";
import { useAccount, useConnect, useDisconnect, useChainId, useChains, useBalance, useReadContract, useSwitchChain } from "wagmi";
import { OptionMatrix } from "@/components/OptionMatrix";
import { CONTRACTS, setActiveChainId, arcMainnet } from "@/config/wagmi";

const VAULT_ABI_MINI = [
  { name: "nextAuthId", type: "function", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  {
    name: "authorizations", type: "function", stateMutability: "view",
    inputs: [{ name: "authId", type: "uint256" }],
    outputs: [
      { name: "lp", type: "address" }, { name: "strikeMin", type: "uint256" },
      { name: "strikeMax", type: "uint256" }, { name: "expiry", type: "uint256" },
      { name: "maxCollateral", type: "uint256" }, { name: "usedCollateral", type: "uint256" },
      { name: "collateralToken", type: "address" }, { name: "isCall", type: "bool" },
      { name: "active", type: "bool" },
    ],
  },
] as const;
import { LPDashboard } from "@/components/LPDashboard";
import { AuthorizeRange, type ActiveAuth } from "@/components/AuthorizeRange";
import { SpreadDesk } from "@/components/SpreadDesk";
import { MarginDesk } from "@/components/MarginDesk";
import { RfqDesk } from "@/components/RfqDesk";
import { RfqNetting } from "@/components/RfqNetting";
import { BookDesk } from "@/components/BookDesk";
import { AgentDesk } from "@/components/AgentDesk";
import { HEDGE_VENUE } from "@/lib/venues";
import { Story } from "@/components/Story";
import { RiskMonitor } from "@/components/RiskMonitor";
import { IncomeOneClick } from "@/components/IncomeOneClick";
import { TxProof } from "@/components/TxProof";
import { PayoffBuilder, type Leg } from "@/components/PayoffBuilder";
import { PriceChart } from "@/components/PriceChart";
import { CopilotPanel } from "@/components/copilot/CopilotPanel";
import { VolSurface, type SurfaceTrade } from "@/components/VolSurface";
import { useUniswapSpot } from "@/hooks/useUniswapSpot";
import { useState, useEffect, useRef } from "react";

type Eth = { request: (a: unknown) => Promise<unknown> };
function getEth() {
  return (window as unknown as { ethereum?: Eth }).ethereum ?? null;
}

// wallet_addEthereumChain payloads for networks a wallet won't have yet.
const ADDABLE_CHAINS: Record<number, unknown> = {
  31337: {
    chainId: "0x7a69",
    chainName: "Anvil",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: ["http://127.0.0.1:8545"],
  },
  296: {
    chainId: "0x128",
    chainName: "Hedera Testnet",
    nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
    rpcUrls: ["https://testnet.hashio.io/api"],
    blockExplorerUrls: ["https://hashscan.io/testnet"],
  },
  1301: {
    chainId: "0x515",
    chainName: "Unichain Sepolia",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: ["https://sepolia.unichain.org"],
    blockExplorerUrls: ["https://sepolia.uniscan.xyz"],
  },
  5042002: {
    chainId: "0x4cef52",
    chainName: "Arc Testnet",
    nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
    rpcUrls: ["https://rpc.testnet.arc.network"],
    blockExplorerUrls: ["https://testnet.arcscan.app"],
  },
};

async function switchToNetwork(chainId: number) {
  const eth = getEth();
  if (!eth) return;
  const hex = "0x" + chainId.toString(16);
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch (err: unknown) {
    const addable = ADDABLE_CHAINS[chainId];
    if ((err as { code?: number }).code === 4902 && addable) {
      await eth.request({ method: "wallet_addEthereumChain", params: [addable] });
    }
  }
}

const NETWORKS = [
  { id: 1301,     name: "Unichain Sepolia" },
  { id: 296,      name: "Hedera Testnet" },
  { id: 11155111, name: "Sepolia (v2)" },
  { id: 5042002,  name: "Arc Testnet" },
  ...(arcMainnet ? [{ id: arcMainnet.id, name: "Arc" }] : []),
  { id: 31337,    name: "Anvil" },
];
if (arcMainnet) {
  ADDABLE_CHAINS[arcMainnet.id] = {
    chainId: "0x" + arcMainnet.id.toString(16),
    chainName: "Arc",
    nativeCurrency: arcMainnet.nativeCurrency,
    rpcUrls: [arcMainnet.rpcUrls.default.http[0]],
    ...(arcMainnet.blockExplorers ? { blockExplorerUrls: [arcMainnet.blockExplorers.default.url] } : {}),
  };
}

export default function Home() {
  const { address, isConnected, chainId: walletChainId } = useAccount();
  const { connect, connectors, isPending, error } = useConnect();
  const { disconnect } = useDisconnect();
  const chainId = useChainId();
  const chains = useChains();
  const { data: balance } = useBalance({ address });
  const { switchChain, isPending: switching } = useSwitchChain();
  const currentChain = chains.find((c) => c.id === chainId);
  const netName = (id?: number) => (id === undefined ? "—" : NETWORKS.find((n) => n.id === id)?.name ?? chains.find((c) => c.id === id)?.name ?? `chain ${id}`);
  // Wrong-network guard: the wallet is on a different chain than the app targets,
  // so writes go to the wallet's chain while reads hit the app's — they hang/fail.
  const walletMismatch = isConnected && walletChainId !== undefined && walletChainId !== chainId;
  // One build, every chain: point CONTRACTS at the connected chain's
  // deployment before any child reads an address (Anvil falls back to env).
  setActiveChainId(chainId);
  const [mounted, setMounted] = useState(false);
  const [networkOpen, setNetworkOpen] = useState(false);
  const [walletOpen, setWalletOpen] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const networkRef = useRef<HTMLDivElement>(null);
  const walletRef = useRef<HTMLDivElement>(null);

  // EIP-6963 surfaces each installed wallet as its own connector. Dedupe by
  // name and drop the generic "Injected" fallback when named wallets exist, so
  // the picker lets you choose (e.g. MetaMask on Sepolia vs a local Hardhat wallet).
  const seenWallets = new Set<string>();
  const walletConnectors = connectors.filter((c) => {
    if (c.name === "Injected" && connectors.length > 1) return false;
    if (seenWallets.has(c.name)) return false;
    seenWallets.add(c.name);
    return true;
  });

  // Switch through the *connected* wagmi connector (not the ambiguous
  // window.ethereum, which can point at a different installed wallet). Falls
  // back to a raw EIP-3326 request when no wallet is connected yet.
  const handleSwitch = (id: number) => {
    setNetworkOpen(false);
    setSwitchError(null);
    // With no wallet, wagmi switches the app's own chain (read-only browsing); with one, the wallet too.
    switchChain(
      { chainId: id as never }, // one of the configured chains (NETWORKS ⊂ config.chains)
      { onError: (e) => setSwitchError(e.message.split("\n")[0]) },
    );
  };
  const [activeAuth, setActiveAuth] = useState<ActiveAuth | null>(null);
  const [swapTx, setSwapTx] = useState<string | undefined>();
  const [confirmedLegs, setConfirmedLegs] = useState<Omit<Leg, "id">[]>([]);
  const [proposal, setProposal] = useState<{ legs: Omit<Leg, "id">[]; key: number } | null>(null);
  const [builderLegs, setBuilderLegs] = useState<Leg[]>([]);
  const [surfaceTrade, setSurfaceTrade] = useState<SurfaceTrade | null>(null);
  const [activeTab, setActiveTab] = useState<"story" | "income" | "lp-auth" | "spreads" | "margin" | "risk" | "rfq" | "book" | "agents" | "chain" | "surface" | "lp-position" | "proof">("story");
  // The builder's "Sell spread" button prefills the Spreads form and jumps to it.
  const [spreadPrefill, setSpreadPrefill] = useState<{ isCall: boolean; k1: number; k2: number; units: number; key: number } | null>(null);
  // The copilot's prepare_* cards switch to the form they prefill.
  useEffect(() => {
    const onGoto = (ev: Event) => setActiveTab((ev as CustomEvent<typeof activeTab>).detail);
    const onSellSpread = (ev: Event) => {
      setSpreadPrefill((ev as CustomEvent<{ isCall: boolean; k1: number; k2: number; units: number; key: number }>).detail);
      setActiveTab("spreads");
    };
    window.addEventListener("smile:goto", onGoto);
    window.addEventListener("smile:sell-spread", onSellSpread);
    return () => {
      window.removeEventListener("smile:goto", onGoto);
      window.removeEventListener("smile:sell-spread", onSellSpread);
    };
  }, []);
  const spot = useUniswapSpot(chainId);
  const spotPrice = spot.status === "loading" ? null : spot.price;

  // Notify the Python vol-surface renderer of each confirmed trade so it bumps
  // the traded tenor bucket. DTE comes from the active LP authorization's expiry.
  const notifySurface = (direction: "buy" | "sell") => {
    const dte = activeAuth
      ? Math.max(0, Math.round((activeAuth.expiry - Date.now() / 1000) / 86400))
      : 30;
    setSurfaceTrade((prev) => ({ dte, direction, nonce: (prev?.nonce ?? 0) + 1 }));
  };

  useEffect(() => { setMounted(true); }, []);

  // Auto-fetch the latest active auth from the chain
  const { data: nextAuthId } = useReadContract({
    address: CONTRACTS.aquaVault as `0x${string}`,
    abi: VAULT_ABI_MINI,
    functionName: "nextAuthId",
    query: { enabled: !!CONTRACTS.aquaVault, refetchInterval: 10_000 },
  });
  const latestAuthId = nextAuthId !== undefined && nextAuthId > BigInt(0) ? nextAuthId - BigInt(1) : undefined;
  const { data: latestAuth } = useReadContract({
    address: CONTRACTS.aquaVault as `0x${string}`,
    abi: VAULT_ABI_MINI,
    functionName: "authorizations",
    args: [latestAuthId ?? BigInt(0)],
    query: { enabled: latestAuthId !== undefined, refetchInterval: 10_000 },
  });

  useEffect(() => {
    if (!latestAuth || !latestAuthId) return;
    const [lp, strikeMinWAD, strikeMaxWAD, expiry, , , collateralToken, isCall, active] = latestAuth;
    if (!active) {
      // The latest range was revoked/closed. If the chain is still showing it
      // as the active range, drop it so its strikes stop looking buyable.
      setActiveAuth(prev => (prev && prev.authId === latestAuthId ? null : prev));
      return;
    }
    setActiveAuth(prev => {
      // Only overwrite if caller hasn't manually set a newer auth
      if (prev && prev.authId >= latestAuthId) return prev;
      return {
        authId: latestAuthId,
        strikeMin: Number(strikeMinWAD) / 1e18,
        strikeMax: Number(strikeMaxWAD) / 1e18,
        expiry: Number(expiry),
        isCall,
        lp,
        collateralToken,
      };
    });
  }, [latestAuth, latestAuthId?.toString()]);

  useEffect(() => {
    if (!networkOpen) return;
    // Close on a click outside the dropdown's wrapper. Bubble phase with a
    // contains() check: a capture listener closed the menu before the item's
    // own onClick ran (mobile taps did nothing), and a plain bubble listener
    // fires for the very click that opened it (React flushes the effect
    // during the same dispatch), so the wrapper check is what makes it work.
    const close = (e: MouseEvent) => {
      if (!networkRef.current?.contains(e.target as Node)) setNetworkOpen(false);
    };
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [networkOpen]);

  useEffect(() => {
    if (!walletOpen) return;
    const close = (e: MouseEvent) => {
      if (!walletRef.current?.contains(e.target as Node)) setWalletOpen(false);
    };
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [walletOpen]);

  const TABS = [
    { id: "story",        label: "Overview", v: 2 },
    { id: "chain",        label: "Trade", v: 1 },
    { id: "income",       label: "Earn · One-Click", v: 1 },
    { id: "lp-auth",      label: "Earn · Write a Range", v: 1 },
    { id: "spreads",      label: "Spreads", v: 2 },
    { id: "margin",       label: "Margin", v: 2 },
    { id: "risk",         label: "Risk Monitor", v: 2 },
    { id: "rfq",          label: "RFQ", v: 2 },
    { id: "book",         label: "Book", v: 3 },
    { id: "agents",       label: "Agents", v: 3 },
    { id: "lp-position",  label: "My Positions", v: 1 },
    { id: "surface",      label: "Vol Surface", v: 1 },
    { id: "proof",        label: "Receipts", v: 1 },
  ] as const;

  return (
    <main className="min-h-screen bg-gray-950 text-white">
      <header className="sticky top-0 z-30 bg-gray-950/95 backdrop-blur border-b border-gray-800 pl-3 pr-6 py-4 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex flex-col items-start gap-0.5 min-w-0">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/smile-icon.svg`} alt="Smile" height={28} className="block" style={{ height: 28 }} />
          <p className="text-gray-500 text-xs">
            Non-custodial · 1inch Aqua JIT · Uniswap v4 Hooks · Chainlink CRE
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <a
            // Lands on the Screens page section for the tab in view.
            href={`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/help.html#screens/tab-${activeTab}`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs font-semibold text-gray-400 hover:text-white transition-colors"
          >
            Help ↗
          </a>
          {!mounted ? null : (
          <div className="flex items-center gap-3">
            {/* Network dropdown — always visible so you can switch before connecting */}
            <div className="relative" ref={networkRef}>
              <button
                onClick={() => setNetworkOpen((o) => !o)}
                className="flex items-center gap-1.5 text-xs font-semibold px-2 py-1 rounded border transition-colors bg-gray-800 text-gray-300 border-gray-700 hover:bg-gray-700"
              >
                {switching ? "Switching…" : (NETWORKS.find((n) => n.id === chainId)?.name ?? currentChain?.name ?? `Chain ${chainId}`)}
                <svg className="w-3 h-3 opacity-60" viewBox="0 0 12 12" fill="currentColor">
                  <path d="M6 8L1 3h10z"/>
                </svg>
              </button>
              {networkOpen && (
                <div className="absolute right-0 mt-1 w-40 bg-gray-900 border border-gray-700 rounded-lg shadow-xl z-50 overflow-hidden">
                  {NETWORKS.map((n) => (
                    <button
                      key={n.id}
                      onClick={() => handleSwitch(n.id)}
                      className={`w-full text-left px-3 py-2.5 text-xs transition-colors flex items-center justify-between ${
                        chainId === n.id
                          ? "text-white bg-blue-900/40"
                          : "text-gray-400 hover:text-white hover:bg-gray-800"
                      }`}
                    >
                      <span>{n.name}</span>
                      {chainId === n.id && <span className="text-blue-400 text-[10px]">✓ active</span>}
                    </button>
                  ))}
                </div>
              )}
              {switchError && (
                <div className="absolute right-0 mt-1 w-56 text-[11px] text-red-400 bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 z-50">
                  {switchError}
                </div>
              )}
            </div>

            {isConnected ? (
              <>
                {balance && (
                  <span className="text-gray-400 text-sm font-mono">
                    {(Number(balance.value) / 10 ** balance.decimals).toFixed(4)} {balance.symbol}
                  </span>
                )}
                <span className="text-gray-500 text-sm font-mono">
                  {address?.slice(0, 6)}…{address?.slice(-4)}
                </span>
                <button
                  onClick={() => disconnect()}
                  className="text-xs text-gray-500 hover:text-white border border-gray-700 px-3 py-1 rounded-lg"
                >
                  Disconnect
                </button>
              </>
            ) : (
              <div className="relative" ref={walletRef}>
                <button
                  onClick={() => {
                    // Single wallet → connect directly; multiple → show picker
                    if (walletConnectors.length === 1) {
                      connect({ connector: walletConnectors[0] });
                    } else {
                      setWalletOpen((o) => !o);
                    }
                  }}
                  disabled={isPending || walletConnectors.length === 0}
                  className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm font-semibold px-4 py-2 rounded-lg transition-colors"
                >
                  {isPending ? "Connecting…" : "Connect Wallet"}
                </button>
                {/* No injected wallet (a phone browser): a universal link that
                    opens this page inside MetaMask's own browser, where MetaMask
                    is injected — no WalletConnect relay or custom-scheme deep
                    link involved (Firefox on Android blocks the latter). */}
                {mounted && !walletConnectors.some((c) => c.name !== "WalletConnect") && typeof window !== "undefined" && (
                  <a
                    href={`https://metamask.app.link/dapp/${window.location.host}${window.location.pathname}`}
                    className="ml-2 text-xs text-gray-400 hover:text-white underline whitespace-nowrap"
                  >
                    Open in MetaMask
                  </a>
                )}
                {walletOpen && walletConnectors.length > 1 && (
                  <div className="absolute right-0 mt-1 w-52 bg-gray-900 border border-gray-700 rounded-lg shadow-xl z-50 overflow-hidden">
                    {walletConnectors.map((c) => (
                      <button
                        key={c.uid}
                        onClick={() => { setWalletOpen(false); connect({ connector: c }); }}
                        className="w-full text-left px-3 py-2.5 text-xs text-gray-300 hover:text-white hover:bg-gray-800 transition-colors flex items-center gap-2"
                      >
                        {c.icon && (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={c.icon} alt="" className="w-4 h-4 rounded" />
                        )}
                        <span>{c.name}</span>
                      </button>
                    ))}
                  </div>
                )}
                {error && (
                  <div className="absolute right-0 mt-1 text-xs text-red-400 bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 z-10 max-w-60">
                    {error.message}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
        </div>
      </header>
      {walletMismatch && (
        <div className="sticky top-0 z-20 bg-amber-950/90 backdrop-blur border-b border-amber-800 text-amber-200 text-xs sm:text-sm px-4 py-2 flex flex-wrap items-center justify-between gap-2">
          <span>
            ⚠ Your wallet is on <b>{netName(walletChainId)}</b>, but the app is on <b>{netName(chainId)}</b>. Transactions will hang or fail until they match — reads show the app&apos;s chain, writes go to your wallet&apos;s.
          </span>
          <button
            onClick={() => handleSwitch(chainId)}
            disabled={switching}
            className="shrink-0 text-xs font-semibold px-3 py-1 rounded bg-amber-700 hover:bg-amber-600 text-white disabled:opacity-50"
          >
            {switching ? "Switching…" : `Switch wallet to ${netName(chainId)}`}
          </button>
        </div>
      )}

      <div className="max-w-5xl mx-auto px-6 py-8 space-y-6">
        {/* Spot price bar */}
        <div className="flex items-center gap-4">
          <div className="text-3xl font-mono font-bold">
            {spotPrice == null ? (
              <span className="text-gray-600 animate-pulse">$—</span>
            ) : (
              <>${spotPrice.toLocaleString()}</>
            )}
          </div>
          <div className="text-gray-500 text-sm">ETH/USD · 30d expiry</div>
          {spot.status !== "loading" && (
            <span className={`text-xs font-mono ${
              spot.source === "uniswap-api" ? "text-pink-400" :
              spot.source === "chainlink"   ? "text-blue-400" :
              spot.source === "mock"        ? "text-amber-400" :
                                              "text-gray-500"
            }`}>
              ●{" "}
              {spot.source === "uniswap-api" ? "Uniswap API" :
               spot.source === "chainlink"   ? "Chainlink"   :
               spot.source === "mock"        ? "mock feed (the oracle this chain's vaults price from)" :
                                               "static"}
            </span>
          )}
          {HEDGE_VENUE[chainId] && (
            <span className="text-xs text-gray-400" title={HEDGE_VENUE[chainId].status}>
              · agents hedge on <span className="text-fuchsia-300 font-semibold">{HEDGE_VENUE[chainId].name}</span>
              {HEDGE_VENUE[chainId].links.map((l) => (
                <a key={l.href} href={l.href} target="_blank" rel="noopener noreferrer" className="ml-1.5 text-blue-400 hover:underline">{l.label} ↗</a>
              ))}
            </span>
          )}
        </div>

        {/* Tab bar — wraps on narrow screens instead of overflowing */}
        <div className="flex flex-wrap gap-1 border-b border-gray-800">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`px-4 py-2 text-xs font-semibold tracking-wide transition-colors whitespace-nowrap border-b-2 -mb-px ${
                activeTab === tab.id
                  ? "border-blue-500 text-white"
                  : "border-transparent text-gray-500 hover:text-gray-300 hover:border-gray-700"
              }`}
            >
              <span className={`inline-block w-1.5 h-1.5 rounded-full mr-1.5 align-middle ${VERSIONS[tab.v as Version].dot}`} />
              {tab.label}
            </button>
          ))}
          <div className="ml-auto self-center flex gap-3 text-[10px] text-gray-500 pr-1">
            {([1, 2, 3] as Version[]).map((v) => (
              <span key={v}><span className={`inline-block w-1.5 h-1.5 rounded-full mr-1 align-middle ${VERSIONS[v].dot}`} />{VERSIONS[v].label}</span>
            ))}
          </div>
        </div>

        {/* Tab panels */}
        {activeTab === "story" && (
          <section>
            <Story spot={spotPrice ?? 3420} onGo={setActiveTab} />
          </section>
        )}

        {activeTab === "income" && (
          <section>
            <IncomeOneClick spot={spotPrice ?? 3420} onAuthorized={setActiveAuth} />
          </section>
        )}

        {activeTab === "lp-auth" && (
          <section>
            <AuthorizeRange spot={spotPrice ?? 3420} onAuthorized={setActiveAuth} />
          </section>
        )}

        {activeTab === "risk" && (
          <section>
            <RiskMonitor />
          </section>
        )}

        {activeTab === "rfq" && (
          <div className="space-y-4">
            <RfqDesk spot={spotPrice ?? 3420} />
            <RfqNetting spot={spotPrice ?? 3420} />
          </div>
        )}

        {activeTab === "agents" && <AgentDesk />}

        {activeTab === "book" && (
          <div className="space-y-4">
            <BookDesk spot={spotPrice ?? 3420} />
          </div>
        )}

        {activeTab === "margin" && (
          <div className="space-y-4">
            <MarginDesk spot={spotPrice ?? 3420} />
          </div>
        )}

        {activeTab === "spreads" && (
          <section>
            <SpreadDesk spot={spotPrice ?? 3420} prefill={spreadPrefill} />
          </section>
        )}

        {activeTab === "chain" && (
          <div className="space-y-8">
            <section>
              <PriceChart spot={spotPrice ?? 3420} legs={builderLegs} />
            </section>
            <section>
              <h2 className="text-gray-400 text-xs uppercase tracking-widest mb-3">
                Option Chain
              </h2>
              <OptionMatrix
                spot={spotPrice ?? 3420}
                activeAuth={activeAuth}
                onSwapTx={setSwapTx}
                onBuyConfirmed={(leg) => { setConfirmedLegs(prev => [...prev, leg]); notifySurface("buy"); }}
                onSellConfirmed={(leg) => { setConfirmedLegs(prev => [...prev, leg]); notifySurface("sell"); }}
              />
            </section>
            <section>
              <h2 className="text-gray-400 text-xs uppercase tracking-widest mb-3">
                Strategy Payoff Builder
              </h2>
              <PayoffBuilder spot={spotPrice ?? 3420} confirmedLegs={confirmedLegs} proposal={proposal} onLegsChange={setBuilderLegs} />
            </section>
          </div>
        )}

        {activeTab === "surface" && (
          <section>
            <h2 className="text-gray-400 text-xs uppercase tracking-widest mb-3">
              Volatility Surface
            </h2>
            <VolSurface spot={spotPrice ?? 3420} trade={surfaceTrade} />
          </section>
        )}

        {activeTab === "lp-position" && (
          <section>
            <div className="space-y-4">
              <Section v={1} title="Main vault range (formula)"><LPDashboard /></Section>
              <PortfolioByVersion />
            </div>
          </section>
        )}

        {activeTab === "proof" && (
          <section>
            <TxProof recentSwapTx={swapTx} />
          </section>
        )}
      </div>

      <CopilotPanel
        spot={spotPrice ?? 3420}
        chainId={chainId}
        address={address}
        tab={activeTab}
        onProposeLegs={(legs) => {
          setProposal((p) => ({ legs, key: (p?.key ?? 0) + 1 }));
          setActiveTab("chain");
        }}
      />
    </main>
  );
}
