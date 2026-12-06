"use client";

// The Leash (Bloxchain, A5a): agent A signs quotes for an LP whose RfqVault range belongs
// to a Bloxchain BasicAccount (the official contracts). The role and the limits are read
// from the chain; the buttons (local app only) drive agents/demo/leash.mjs via /api/leash.

import { useEffect, useState } from "react";
import { useChainId, useReadContract } from "wagmi";
import { keccak256, parseAbi, toBytes } from "viem";
import { explorerAddressUrl, explorerTxUrl } from "@/lib/explorer";
import leash from "@/lib/leash.json";

const L = leash as Partial<{ chainId: number; account: `0x${string}`; rfq: `0x${string}`; agent: `0x${string}`; owner: string; factory: string; authId: number }>;
const ROLE = keccak256(toBytes("SMILE_QUOTE_SIGNER"));
const ACCOUNT_ABI = parseAbi(["function hasRole(bytes32,address) view returns (bool)"]);
const RFQ_ABI = parseAbi(["function signerPolicy(uint256) view returns (bytes32 role, uint16 floorBps, uint32 maxQuoteLife, uint128 dailyCap, uint64 day, uint128 filledToday)"]);

type Result = { at: string; label: string; ok: boolean; text: string; tx?: string };
type Pending = { txId: string; floorBps: number; releaseTime?: number } | null;

export function LeashPanel() {
  const chainId = useChainId();
  const [busy, setBusy] = useState<string>();
  const [results, setResults] = useState<Result[]>([]);
  const [pending, setPending] = useState<Pending>(null);
  const [local, setLocal] = useState<boolean>();
  const live = L.chainId === chainId && !!L.account;
  const role = useReadContract({ address: L.account, abi: ACCOUNT_ABI, functionName: "hasRole", args: [ROLE, L.agent!], chainId, query: { enabled: live, refetchInterval: 5000 } });
  const pol = useReadContract({ address: L.rfq, abi: RFQ_ABI, functionName: "signerPolicy", args: [BigInt(L.authId ?? 0)], chainId, query: { enabled: live, refetchInterval: 5000 } });

  const call = async (cmd: string, arg?: number) => {
    const r = await fetch("/api/leash/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cmd, arg }) });
    return r.json() as Promise<Record<string, unknown> & { ok: boolean; error?: string }>;
  };
  useEffect(() => {
    if (!live) return;
    call("status").then((s) => { setLocal(s.ok); if (s.ok) setPending((s.pending as Pending) ?? null); }).catch(() => setLocal(false));
  }, [live]);

  if (!live) return null;
  const link = (a?: string) => (a ? <a className="font-mono text-blue-400 hover:underline" href={explorerAddressUrl(chainId, a) ?? "#"} target="_blank" rel="noopener noreferrer">{a.slice(0, 6)}…{a.slice(-4)}</a> : null);
  const p = pol.data;

  const fillSay = (r: Record<string, unknown>) => r.result === "filled"
    ? `filled: taker paid $${Number(r.total).toFixed(2)}; the quote was ${((Number(r.lpPremium) / Number(r.formula)) * 100).toFixed(1)}% of the formula`
    : `rejected on-chain: ${String(r.why).split("\n")[0]}`;
  const act = async (label: string, cmd: string, arg: number | undefined, say: (r: Record<string, unknown>) => string) => {
    setBusy(label);
    try {
      const r = await call(cmd, arg);
      if ("pending" in r || cmd === "loosen") setPending(cmd === "loosen" && r.ok ? { txId: String(r.txId), floorBps: arg!, releaseTime: Number(r.releaseTime) } : (r.pending as Pending) ?? null);
      if ((cmd === "cancel" || cmd === "approve") && r.ok) setPending(null);
      setResults((x) => [{ at: new Date().toLocaleTimeString(), label, ok: r.ok, text: r.ok ? say(r) : String(r.error), tx: (r.tx ?? r.hash) as string | undefined }, ...x].slice(0, 8));
      role.refetch(); pol.refetch();
    } finally { setBusy(undefined); }
  };
  const btn = (label: string, cmd: string, arg: number | undefined, say: (r: Record<string, unknown>) => string, tone = "border-gray-600 text-gray-200") => (
    <button disabled={!!busy || !local} onClick={() => act(label, cmd, arg, say)}
      className={`rounded border px-3 py-1.5 text-xs disabled:opacity-40 ${tone}`}>{busy === label ? "…" : label}</button>);

  return (
    <div className="rounded-xl border border-emerald-800/60 bg-gray-900/40 p-4 space-y-3">
      <div>
        <h3 className="text-white font-semibold">The Leash: agent A trades for a Bloxchain account</h3>
        <p className="text-xs text-gray-400 mt-1">
          The LP&apos;s range #{L.authId}{" "}belongs to a Bloxchain BasicAccount made with the official factory. Agent A never holds the LP&apos;s keys:
          it signs quotes because its wallet holds the account&apos;s <span className="font-mono">SMILE_QUOTE_SIGNER</span>{" "}role, and RfqVault checks
          that role and the limits below on every fill. Tightening is instant; loosening waits out the account&apos;s 1-day time lock and can be cancelled.
        </p>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
        <div className="rounded border border-gray-800 p-2"><div className="text-gray-500">Account</div>{link(L.account)}<div className="text-gray-500 mt-1">owner {link(L.owner)}</div></div>
        <div className="rounded border border-gray-800 p-2"><div className="text-gray-500">Agent A {link(L.agent)}</div>
          <div className={role.data ? "text-emerald-400 font-semibold" : "text-rose-400 font-semibold"}>{role.data === undefined ? "…" : role.data ? "holds the signer role" : "revoked"}</div></div>
        <div className="rounded border border-gray-800 p-2"><div className="text-gray-500">Price floor</div>
          <div className="text-white font-mono">{p ? `${Number(p[1]) / 100}% of the formula` : "…"}</div>
          <div className="text-gray-500">quotes live ≤ {p ? `${p[2]} s` : "…"}</div></div>
        <div className="rounded border border-gray-800 p-2"><div className="text-gray-500">Daily cap</div>
          <div className="text-white font-mono">{p ? `${Number(p[5]) / 1e18} / ${Number(p[3]) / 1e18} options` : "…"}</div></div>
      </div>
      {pending && (
        <p className="text-xs text-amber-300">
          Pending, time-locked: loosen the floor to {pending.floorBps / 100}% (Bloxchain tx #{pending.txId}
          {pending.releaseTime ? `, releasable ${new Date(pending.releaseTime * 1000).toLocaleString()}` : ""}). Anyone watching the account sees it; the owner can cancel it.
        </p>)}
      <div className="flex flex-wrap gap-2">
        {btn("A quotes at market (σ 84%)", "fill", 0.84, fillSay, "border-emerald-600 text-emerald-300")}
        {btn("A quotes stale (σ 78%)", "fill", 0.78, fillSay, "border-amber-600 text-amber-300")}
        {p && Number(p[1]) < 9900 && btn(`Tighten floor to ${Number(p[1]) / 100 + 1}%`, "tighten", Number(p[1]) + 100, (r) => `tightened instantly: floor ${Number((r.policy as { floorBps: number }).floorBps) / 100}%`)}
        {pending && btn("Cancel the loosening", "cancel", undefined, () => "cancelled")}
        {btn("Loosen back to 90% (time-locked)", "loosen", 9000, (r) => `instant path ${r.instant}; filed as tx #${r.txId}`)}
        {role.data ? btn("Revoke agent A", "revoke", undefined, () => "revoked: agent A's signatures no longer count", "border-rose-600 text-rose-300")
          : btn("Re-grant agent A", "grant", undefined, () => "agent A holds the role again")}
      </div>
      {local === false && <p className="text-xs text-gray-500">Read-only here: the buttons sign with the demo&apos;s keys, so they run on a local app (<span className="font-mono">npm run dev</span>).</p>}
      {results.length > 0 && (
        <ul className="text-xs font-mono space-y-1">
          {results.map((r, i) => (
            <li key={i} className={r.ok ? "text-gray-300" : "text-rose-400"}>
              <span className="text-gray-500">{r.at}</span> {r.label}: {r.text}
              {r.tx && <a className="ml-2 text-blue-400 hover:underline" href={explorerTxUrl(chainId, r.tx) ?? "#"} target="_blank" rel="noopener noreferrer">tx ↗</a>}
            </li>))}
        </ul>)}
    </div>
  );
}
