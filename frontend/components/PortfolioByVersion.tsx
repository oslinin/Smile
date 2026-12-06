"use client";

// My Positions, v2 and v3 sections: what the connected wallet has written in
// the EthOnline vaults (Spread, Margin, RFQ ranges) and in Fix 4/5 books.
// The v1 section (main vault) is LPDashboard. Colours: lib/versions.tsx.

import { useEffect, useState, type ReactNode } from "react";
import { useAccount, useChainId, usePublicClient, useReadContract, useReadContracts } from "wagmi";
import { logFromBlock } from "@/lib/subgraph";
import { parseAbiItem, type Address } from "viem";
import { CONTRACTS } from "@/config/wagmi";
import { VERSIONS, VersionBadge, type Version } from "@/lib/versions";

const SCAN = 50; // ponytail: last 50 ranges per vault; an indexer query when a wallet has more
const NEXT = [{ name: "nextAuthId", type: "function", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] }] as const;
const SPREAD = [{ name: "structures", type: "function", stateMutability: "view", inputs: [{ name: "", type: "uint256" }], outputs: [
  { name: "lp", type: "address" }, { name: "kind", type: "uint8" }, { name: "expiry", type: "uint256" }, { name: "maxCollateral", type: "uint256" }, { name: "active", type: "bool" }] }] as const;
const RANGE = [{ name: "ranges", type: "function", stateMutability: "view", inputs: [{ name: "", type: "uint256" }], outputs: [
  { name: "lp", type: "address" }, { name: "strikeMin", type: "uint256" }, { name: "strikeMax", type: "uint256" }, { name: "expiry", type: "uint256" }] }] as const;
const BOOK = [
  { name: "bookOf", type: "function", stateMutability: "view", inputs: [{ name: "writer", type: "address" }, { name: "expiry", type: "uint256" }], outputs: [{ name: "", type: "tuple", components: [
    { name: "usdc", type: "uint256" }, { name: "weth", type: "uint256" }, { name: "settled", type: "bool" }, { name: "settlementPrice", type: "uint256" }] }] },
] as const;
const DEPOSITED = parseAbiItem("event Deposited(address indexed writer, uint256 indexed expiry, uint256 usdcAmount, uint256 wethAmount)");
const KIND = ["call credit spread", "put credit spread", "iron condor"];

const date = (t: bigint) => new Date(Number(t) * 1000).toISOString().slice(0, 10);
const usd = (wad: bigint) => `$${(Number(wad) / 1e18).toLocaleString()}`;

function useMine<T extends readonly unknown[]>(vault: string, abi: typeof SPREAD | typeof RANGE, fn: "structures" | "ranges", me?: Address) {
  const address = vault as Address;
  const { data: next } = useReadContract({ address, abi: NEXT, functionName: "nextAuthId", query: { enabled: !!vault && !!me, refetchInterval: 15_000 } });
  const n = Number(next ?? 0);
  const ids = Array.from({ length: Math.min(n, SCAN) }, (_, i) => BigInt(n - 1 - i));
  const { data } = useReadContracts({ allowFailure: true, contracts: ids.map((id) => ({ address, abi, functionName: fn, args: [id] })), query: { enabled: ids.length > 0 } });
  return ids.flatMap((id, i) => {
    const r = data?.[i]?.result as unknown as T | undefined;
    return r && String(r[0]).toLowerCase() === me?.toLowerCase() ? [{ id, r }] : [];
  });
}

export function Section({ v, title, children }: { v: Version; title: string; children: ReactNode }) {
  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-4 space-y-2" style={{ borderLeft: `4px solid ${VERSIONS[v].hex}` }}>
      <h3 className="text-white font-semibold text-sm">{title}<VersionBadge v={v} /></h3>
      {children}
    </div>
  );
}

const Row = ({ left, right }: { left: string; right: string }) => (
  <div className="flex justify-between text-xs font-mono"><span className="text-gray-300">{left}</span><span className="text-gray-500">{right}</span></div>
);

export function PortfolioByVersion() {
  const { address: me } = useAccount();
  const client = usePublicClient();
  const chainId = useChainId();
  const spreads = useMine<readonly [Address, number, bigint, bigint, boolean]>(CONTRACTS.spreadVault, SPREAD, "structures", me);
  const margin = useMine<readonly [Address, bigint, bigint, bigint]>(CONTRACTS.marginVault, RANGE, "ranges", me);
  const rfq = useMine<readonly [Address, bigint, bigint, bigint]>(CONTRACTS.rfqVault, RANGE, "ranges", me);

  const [expiries, setExpiries] = useState<bigint[]>([]);
  useEffect(() => {
    if (!client || !me || !CONTRACTS.bookVault) return;
    client.getLogs({ address: CONTRACTS.bookVault as Address, event: DEPOSITED, args: { writer: me }, fromBlock: logFromBlock(chainId), toBlock: "latest" })
      .then((logs) => setExpiries([...new Set(logs.map((l) => l.args.expiry as bigint))]))
      .catch(() => setExpiries([]));
  }, [client, me, chainId]);
  const { data: books } = useReadContracts({
    allowFailure: true,
    contracts: expiries.map((e) => ({ address: CONTRACTS.bookVault as Address, abi: BOOK, functionName: "bookOf", args: [me!, e] })),
    query: { enabled: expiries.length > 0 && !!me, refetchInterval: 15_000 },
  });

  if (!me) return null;
  const none = <p className="text-xs text-gray-500">Nothing written from this wallet.</p>;
  return (
    <>
      <Section v={2} title="Spreads, margin and RFQ ranges (EthOnline vaults)">
        {spreads.length + margin.length + rfq.length === 0 && none}
        {spreads.map(({ id, r }) => <Row key={`s${id}`} left={`Spread #${id} · ${KIND[r[1]] ?? "structure"}`} right={`exp ${date(r[2])} · ${r[4] ? "active" : "closed"}`} />)}
        {margin.map(({ id, r }) => <Row key={`m${id}`} left={`Margin range #${id} · ${usd(r[1])}–${usd(r[2])}`} right={`exp ${date(r[3])}`} />)}
        {rfq.map(({ id, r }) => <Row key={`r${id}`} left={`RFQ range #${id} · ${usd(r[1])}–${usd(r[2])}`} right={`exp ${date(r[3])}`} />)}
      </Section>
      <Section v={3} title="Books (Fix 4/5) and netting">
        {!CONTRACTS.bookVault ? <p className="text-xs text-gray-500">No book vault on this chain.</p> : expiries.length === 0 && none}
        {expiries.map((e, i) => {
          const b = books?.[i]?.result as { usdc: bigint; weth: bigint; settled: boolean } | undefined;
          return <Row key={`b${e}`} left={`Book exp ${date(e)} · ${b ? `${(Number(b.usdc) / 1e6).toLocaleString()} USDC · ${(Number(b.weth) / 1e18).toFixed(4)} WETH` : "…"}`} right={b?.settled ? "settled" : "open: see the Book tab"} />;
        })}
        <p className="text-[11px] text-gray-500">RFQ shorts you can net against tokens you hold are on the RFQ tab (Net a short).</p>
      </Section>
    </>
  );
}
