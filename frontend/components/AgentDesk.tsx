"use client";

// Agents tab (v3): watch market makers A and B (and C, the book agent) think.
// Everything here is read from each agent's decision log, the same records the
// agent writes before and after every action: the vol surface and model view
// that set σ, the quotes, the book's Greeks, the hedge and its venue, fills,
// markouts. Source: this machine's agents/logs (live while `npm run demo` or
// `npm run mm` runs) or the Hedera Consensus Service topic the logs mirror to.

import { useEffect, useState } from "react";
import { useChainId } from "wagmi";
import { VersionBadge } from "@/lib/versions";
import { HEDGE_VENUE } from "@/lib/venues";
import { CONTRACTS } from "@/config/wagmi";
import { explorerAddressUrl, explorerTxUrl } from "@/lib/explorer";
import { LeashPanel } from "./LeashPanel";

type Rec = { ts: string; agent: string; type: string; reason?: string; [k: string]: unknown };
type Source = "local" | "hedera";

const TOPIC = process.env.NEXT_PUBLIC_HCS_TOPIC ?? "0.0.11746620";
const NETWORK = process.env.NEXT_PUBLIC_HEDERA_NETWORK ?? "testnet";
const MIRROR = `https://${NETWORK === "mainnet" ? "mainnet-public" : "testnet"}.mirrornode.hedera.com`;
const HIDE = new Set(["hedge_state", "board", "stop"]);
const TONE: Record<string, string> = {
  quote: "text-sky-300", bid: "text-sky-300", fill: "text-emerald-300", bought: "text-emerald-300", hedge: "text-amber-300",
  venue: "text-amber-200", view: "text-fuchsia-300", oi: "text-fuchsia-200", risk: "text-gray-300", model: "text-fuchsia-300", markout: "text-rose-300", skip: "text-gray-500", error: "text-rose-400",
};

async function fromLocal(): Promise<Rec[]> {
  const r = await fetch("/api/agents/", { cache: "no-store" });
  const { files } = (await r.json()) as { files: { records: Rec[] }[] };
  return files.flatMap((f) => f.records);
}

async function fromHedera(): Promise<Rec[]> {
  // The topic carries every chain's runs: read the newest 400 records (4 pages), then filter by chain.
  type Page = { messages?: { message: string; chunk_info?: { total?: number } }[]; links?: { next?: string | null } };
  const messages: NonNullable<Page["messages"]> = [];
  let next: string | null | undefined = `/api/v1/topics/${TOPIC}/messages?order=desc&limit=100`;
  for (let i = 0; i < 4 && next; i++) {
    const page = (await (await fetch(`${MIRROR}${next}`)).json()) as Page;
    messages.push(...(page.messages ?? []));
    next = page.links?.next;
  }
  // ponytail: chunked (>1 KB) messages are skipped; reassemble by initial_transaction_id if long records matter
  return messages.flatMap((m) => {
    if ((m.chunk_info?.total ?? 1) > 1) return [];
    try { return [JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(m.message), (c) => c.charCodeAt(0)))) as Rec]; } catch { return []; }
  });
}

const last = (rs: Rec[], type: string) => rs.findLast((r) => r.type === type);
const n = (v: unknown, d = 2) => (typeof v === "number" ? v.toFixed(d) : String(v ?? "–"));
const time = (ts: string) => ts?.slice(11, 19);

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg bg-gray-950/60 border border-gray-800 px-3 py-2" title={hint}>
      <div className="text-[10px] uppercase tracking-wide text-gray-500">{label}</div>
      <div className="font-mono text-sm text-white">{value}</div>
    </div>
  );
}

/** Net delta on a -1..+1 ETH scale with the ±0.1 no-trade band shaded. */
function DeltaBand({ delta, band = 0.1 }: { delta?: number; band?: number }) {
  const pct = (x: number) => `${Math.max(0, Math.min(100, ((x + 1) / 2) * 100))}%`;
  const out = typeof delta === "number" && Math.abs(delta) > band;
  return (
    <div className="relative h-5 rounded bg-gray-950 border border-gray-800">
      <div className="absolute inset-y-0 bg-emerald-900/50" style={{ left: pct(-band), width: `${band * 100}%` }} />
      <div className="absolute inset-y-0 w-px bg-gray-600" style={{ left: "50%" }} />
      {typeof delta === "number" && <div className={`absolute -top-0.5 h-6 w-1.5 rounded ${out ? "bg-amber-400" : "bg-emerald-400"}`} style={{ left: pct(delta) }} />}
      <span className="absolute right-1 top-0.5 text-[10px] text-gray-500">−1 · band ±{band} · +1 ETH</span>
    </div>
  );
}

// The hedge as a position: long WETH held, or short ETH (WETH borrowed on the Aave stand-in, then sold).
function HedgePosition({ held, debt, recs }: { held?: number; debt?: number; recs: Rec[] }) {
  const pickerChain = useChainId();
  if (held === undefined && debt === undefined) return null;
  const h = held ?? 0, d = debt ?? 0, net = h - d;
  const lastSell = [...recs].reverse().find((r) => r.type === "hedge" && r.action === "sell" && Array.isArray(r.txs));
  // The record says which chain the swap ran on; the picker may be elsewhere (local logs mix chains).
  const chainId = typeof lastSell?.chainId === "number" ? lastSell.chainId : pickerChain;
  const sellVenue = chainId === 1301 || chainId === 11155111 ? "Uniswap V3" : "the stand-in router";
  const sellTx = lastSell ? (lastSell.txs as string[]).at(-1) : undefined;
  const url = sellTx ? explorerTxUrl(chainId, sellTx) : null;
  const peak = Math.max(0, ...recs.filter((r) => r.type === "hedge" && typeof r.debt === "number").map((r) => (r.debt as number) - ((r.held as number) ?? 0)));
  const scale = Math.max(h, d, 0.6);
  return (
    <div className="rounded border border-gray-800 p-2 text-xs space-y-1">
      <div className="flex justify-between">
        <span className="text-gray-500">Hedge position</span>
        <span className={`font-mono font-semibold ${net < 0 ? "text-rose-300" : net > 0 ? "text-emerald-300" : "text-gray-400"}`}>
          {net < 0 ? `short ${(-net).toFixed(4)} ETH` : net > 0 ? `long ${net.toFixed(4)} ETH` : "flat"}
        </span>
      </div>
      <div className="flex h-2 rounded bg-gray-800 overflow-hidden">
        <div className="w-1/2 flex justify-end"><div className="bg-rose-500/70" style={{ width: `${(d / scale) * 100}%` }} /></div>
        <div className="w-1/2"><div className="h-full bg-emerald-500/70" style={{ width: `${(h / scale) * 100}%` }} /></div>
      </div>
      <div className="flex justify-between text-gray-500"><span>borrowed {d.toFixed(4)}</span><span>held {h.toFixed(4)} WETH</span></div>
      {d > 0 && (
        <p className="text-gray-300">
          Short leg: WETH borrowed on Aave (stand-in), sold on {sellVenue}
          {peak > d + 1e-6 && <> · largest short this run {peak.toFixed(4)} ETH</>}
          {url && <a className="ml-1.5 text-blue-400 hover:underline" href={url} target="_blank" rel="noopener noreferrer">sell tx ↗</a>}
        </p>)}
    </div>
  );
}

// Agent C's book, margined by the stress test: the hedge sits inside the book, so it lowers the
// stress loss the vault asks the writer to cover, and the writer can withdraw the difference.
function BookMargin({ m }: { m: Rec }) {
  const before = Number(m.stressBefore), after = Number(m.stressAfter), full = Number(m.fullCover);
  const bar = (v: number, c: string) => <div className={`h-2 rounded ${c}`} style={{ width: `${Math.max(2, (v / full) * 100)}%` }} />;
  return (
    <div className="rounded border border-fuchsia-900/60 p-2 text-xs space-y-1">
      <div className="flex justify-between"><span className="text-gray-400">Book margin (stress test: spot ±30%, σ ±10 pts)</span><span className="text-emerald-400">{String(m.status)}</span></div>
      <div className="grid grid-cols-[130px_1fr_70px] gap-2 items-center">
        <span className="text-gray-500">full cover, 1 WETH</span>{bar(full, "bg-gray-600")}<span className="font-mono text-right">${full.toLocaleString()}</span>
        <span className="text-gray-500">stress loss, unhedged</span>{bar(before, "bg-amber-600")}<span className="font-mono text-right">${before.toFixed(0)}</span>
        <span className="text-gray-500">after the in-book hedge</span>{bar(after, "bg-fuchsia-500")}<span className="font-mono text-right">${after.toFixed(0)}</span>
      </div>
      <div className="text-gray-400">The hedge is held inside the book, so the vault counts it. The writer withdrew all <span className="text-white">${Number(m.withdrew).toFixed(0)}</span> of the book&apos;s free cash{m.room !== undefined && <> (the margin rule allowed ~${Number(m.room).toFixed(0)}; the rest of the book is the WETH hedge, which stays)</>}; the short call is now backed by {Number(m.backedWeth).toFixed(4)} WETH + ${Number(m.backedUsdc).toFixed(0)} USDC.</div>
    </div>
  );
}

function AgentCard({ name, recs }: { name: string; recs: Rec[] }) {
  const surface = last(recs, "surface"), model = last(recs, "model"), oi = last(recs, "oi");
  const risk = last(recs, "risk"), held = last(recs, "hedge_state"), hedge = last(recs, "hedge"), venue = last(recs, "venue");
  const views = [...new Map(recs.filter((r) => r.type === "view").map((r) => [r.strike, r])).values()];
  const quotes = [...new Map(recs.filter((r) => r.type === "quote").map((r) => [r.strike, r])).values()];
  const trades = recs.filter((r) => r.type === "fill" || r.type === "bought");
  const markouts = recs.filter((r) => r.type === "markout");
  const feed = recs.filter((r) => !HIDE.has(r.type)).slice(-30).reverse();
  // B reads news and The Graph; A (and C, the book agent) trade off delta alone.
  const reader = views.length > 0 || !!model || !!oi;
  const inBook = recs.some((r) => String(r.reason ?? "").startsWith("book "));
  const hedges = recs.filter((r) => r.type === "hedge");
  const margin = last(recs, "margin"); // agent C: the book's stress loss before / after its in-book hedge

  const greeks = (
    <div className="space-y-2">
      <div className="text-gray-400 font-semibold text-xs">{reader ? "Book Greeks and hedge" : "Delta: what this agent watches"}</div>
      <DeltaBand delta={risk?.delta as number | undefined} />
      <div className="grid grid-cols-3 gap-2">
        <Stat label="net Δ (ETH)" value={n(risk?.delta, 3)} hint="options delta plus the hedge" />
        <Stat label="options Δ" value={n(risk?.optionDelta, 3)} />
        <Stat label="hedge ETH" value={n(risk?.hedgeEth, 3)} />
        <Stat label="Γ" value={typeof risk?.gamma === "number" ? risk.gamma.toExponential(2) : "–"} />
        <Stat label="vega ($/vol pt)" value={n(risk?.vega)} />
        <Stat label="held / borrowed" value={`${n(held?.held, 4)} / ${n(held?.debt, 4)}`} hint="WETH held by the hedge account / borrowed on Aave" />
      </div>
      <HedgePosition held={held?.held as number | undefined} debt={held?.debt as number | undefined} recs={recs} />
      {margin && <BookMargin m={margin} />}
      {risk && <p className="text-xs text-gray-300">Decision: <span className="text-amber-200">{risk.reason}</span></p>}
      {!reader && hedges.map((h, i) => <p key={i} className="text-xs text-gray-400">Hedge: {h.reason}{Array.isArray(h.txs) && h.txs.length ? ` · ${h.txs.length} tx` : ""}</p>)}
      {reader && hedge && <p className="text-xs text-gray-400">Last hedge: {hedge.reason}</p>}
      {venue && <p className="text-xs text-amber-100">Venue: {venue.reason}</p>}
    </div>
  );

  const view = (
    <div className="space-y-2 text-xs">
      <div className="text-gray-400 font-semibold">News, calendar and The Graph: what moves this agent&apos;s σ</div>
      {views.map((v) => (
        <div key={String(v.strike)} className="rounded-lg bg-gray-950/60 border border-gray-800 p-2 space-y-1">
          <div className="flex justify-between"><span className="text-white font-mono">K {String(v.strike)}</span>
            <span className="text-fuchsia-300 font-mono">σ {Number(v.volPoints) >= 0 ? "+" : ""}{n(v.volPoints, 1)} vol pts · {v.source === "llm" ? "LLM" : "rules"}</span></div>
          <div className="text-gray-300">Calendar: {(v.events as string[])?.length ? (v.events as string[]).join(" · ") : "nothing scheduled before expiry"}</div>
          <div className="text-gray-300">Headlines: {(v.news as string[])?.length ? (v.news as string[]).join(" · ") : <span className="text-gray-500">none configured (AGENT_NEWS)</span>}</div>
          <div className="text-gray-300">Open interest: <span className="font-mono">{String(v.marketOI)}</span> calls market-wide, {Number(v.ownShort) < 0 ? `long ${-Number(v.ownShort)}` : `short ${String(v.ownShort)}`} for this agent ·{" "}
            <span className="text-gray-400">{v.oiSource === "subgraph" ? "from The Graph (Smile subgraph)" : v.oiSource === "rfq-events" ? "from RfqVault events (no subgraph on this chain)" : String(v.oiSource)}</span></div>
        </div>))}
      {model ? <p className="text-fuchsia-200">LLM: {model.reason}</p> : <p className="text-gray-500">No LLM answer: σ shift from the rules (set OPENROUTER_API_KEY for the LLM view, clamped to ±5 vol points).</p>}
    </div>
  );

  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-4 space-y-3" style={{ borderLeft: "4px solid #e879f9" }}>
      <div className="flex items-baseline justify-between">
        <h3 className="text-white font-semibold">{name} <span className="text-xs font-normal text-gray-400">{reader ? "· reads news, the calendar and The Graph" : inBook ? "· trades off delta, hedging inside its book" : "· trades off delta"}</span></h3>
        <span className="text-[11px] text-gray-500">{recs.length} records · last {time(recs.at(-1)?.ts ?? "")}</span>
      </div>
      <p className="text-[11px] text-gray-500">Surface: {String(surface?.source ?? "–").slice(0, 90)}</p>

      {reader ? view : greeks}

      <div className="space-y-1">
        <div className="text-gray-400 font-semibold text-xs">Quotes (signed, on the board)</div>
        {quotes.length === 0 ? <p className="text-xs text-gray-500">None yet.</p> : (
          <table className="w-full text-xs font-mono">
            <thead className="text-gray-500"><tr><th className="text-left">K</th><th className="text-right">σ</th><th className="text-right">fair</th><th className="text-right">bid</th><th className="text-right">ask</th><th className="text-right">Δ</th></tr></thead>
            <tbody>{quotes.map((q) => (
              <tr key={String(q.strike)} className="text-gray-200">
                <td>{String(q.strike)}</td>
                <td className="text-right">{typeof q.sigma === "number" ? `${(q.sigma * 100).toFixed(1)}%` : "–"}</td>
                <td className="text-right">${n(q.fair)}</td>
                <td className="text-right text-emerald-200">{q.bid != null ? `$${n(q.bid)}` : "–"}</td>
                <td className="text-right text-white">${n(q.ask)}</td>
                <td className="text-right">{n(q.delta, 3)}</td>
              </tr>))}
            </tbody>
          </table>)}
      </div>

      {reader && greeks}

      {(trades.length > 0 || markouts.length > 0) && (
        <div className="space-y-1 text-xs">
          <div className="text-gray-400 font-semibold">Trades and what they taught it</div>
          {trades.map((t, i) => <p key={`t${i}`} className="text-emerald-200">{t.reason}</p>)}
          {markouts.map((m, i) => <p key={`m${i}`} className="text-rose-200">{m.reason}</p>)}
        </div>
      )}

      <details open className="text-xs">
        <summary className="text-gray-400 font-semibold cursor-pointer">Decision feed (newest first)</summary>
        <div className="mt-1 max-h-64 overflow-y-auto space-y-0.5 font-mono">
          {feed.map((r, i) => (
            <div key={i} className="flex gap-2">
              <span className="text-gray-600 shrink-0">{time(r.ts)}</span>
              <span className={`shrink-0 w-14 ${TONE[r.type] ?? "text-gray-400"}`}>{r.type}</span>
              <span className="text-gray-300 break-words">{r.reason ?? ""}</span>
            </div>))}
        </div>
      </details>
    </div>
  );
}

export function AgentDesk() {
  const chainId = useChainId();
  const venue = HEDGE_VENUE[chainId];
  const rfqUrl = CONTRACTS.rfqVault ? explorerAddressUrl(chainId, CONTRACTS.rfqVault) : null;
  // Local chains read this machine's logs; deployed chains read the Hedera topic every run mirrors to.
  const [source, setSource] = useState<Source>(chainId === 31337 || chainId === 1337 ? "local" : "hedera");
  const [recs, setRecs] = useState<Rec[]>([]);
  const [err, setErr] = useState<string>();

  useEffect(() => {
    let alive = true;
    const load = () => (source === "local" ? fromLocal() : fromHedera())
      .then((r) => { if (alive) { setRecs(r); setErr(undefined); } })
      .catch((e) => alive && setErr(String(e?.message ?? e)));
    load();
    const t = setInterval(load, source === "local" ? 2000 : 10_000);
    return () => { alive = false; clearInterval(t); };
  }, [source]);

  const byAgent = new Map<string, Rec[]>();
  for (const r of [...recs].sort((a, b) => a.ts.localeCompare(b.ts))) {
    if (!r.agent) continue;
    if (source === "hedera" && r.chainId !== chainId) continue; // the topic carries every chain's runs
    byAgent.set(r.agent, [...(byAgent.get(r.agent) ?? []), r]);
  }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-4 space-y-2">
        <h2 className="text-white font-semibold">Agent market makers<VersionBadge v={3} /></h2>
        <p className="text-xs text-gray-400">
          Each agent prices from a fitted vol surface, signs quotes, watches its fills, computes its book&apos;s Greeks and hedges delta
          outside a ±0.1 ETH band. B adds a view from an LLM, clamped to ±5 vol points; everything else is deterministic code.
          Every line below is a record from the agent&apos;s decision log, written as it acts.
        </p>
        <p className="text-xs text-gray-300">
          On this chain the agents quote on RfqVault{" "}
          {rfqUrl ? <a className="font-mono text-blue-400 hover:underline" href={rfqUrl} target="_blank" rel="noopener noreferrer">{CONTRACTS.rfqVault}</a> : <span className="font-mono">{CONTRACTS.rfqVault || "(none)"}</span>}
          {venue && <> and hedge on <span className="text-fuchsia-300 font-semibold">{venue.name}</span>: {venue.status}
            {venue.links.map((l) => <a key={l.href} href={l.href} target="_blank" rel="noopener noreferrer" className="ml-1.5 text-blue-400 hover:underline">{l.label} ↗</a>)}</>}
        </p>
        <div className="flex gap-2 text-xs">
          {(["local", "hedera"] as const).map((s) => (
            <button key={s} onClick={() => setSource(s)}
              className={`rounded px-3 py-1 border ${source === s ? "border-fuchsia-400 text-fuchsia-300" : "border-gray-700 text-gray-400"}`}>
              {s === "local" ? "Live: this machine's agent logs" : `Hedera topic ${TOPIC}`}
            </button>))}
          {source === "hedera" && <a className="text-gray-500 underline self-center" href={`https://hashscan.io/${NETWORK}/topic/${TOPIC}`} target="_blank" rel="noreferrer">hashscan</a>}
        </div>
        {err && <p className="text-xs text-rose-400">{err}</p>}
        {byAgent.size === 0 && !err && (
          <p className="text-xs text-gray-500">
            {source === "local" ? "No agent logs on this machine yet. Run `cd agents && npm run demo` (or `npm run mm`); records appear here as the agents act." : "No records on this topic yet."}
          </p>)}
      </div>
      <LeashPanel />
      <div className="grid gap-4 lg:grid-cols-2">
        {[...byAgent.entries()].map(([name, rs]) => <AgentCard key={name} name={name} recs={rs} />)}
      </div>
    </div>
  );
}
