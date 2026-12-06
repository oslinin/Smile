"use client";

// Buy · best price (v3). A taker should not have to care which vault writes the option:
// every Smile option token pays the same at expiry. This screen asks every source for
// the same strike and size and fills the cheapest:
//
//   1. Main vault (formula tier): SmileQuoteLens.bestQuote scans every LP range on-chain
//      and returns the cheapest executable Ask; buyBest fills it. Collateral is pulled
//      just-in-time from the LP's wallet through Aqua.
//   2. RFQ (agent-quoted): an agent's signed quote for an LP's RfqVault range, read from
//      the agent's quote board; RfqVault.fill checks the signature (and, for a Bloxchain
//      account, the role and the leash) and pulls collateral JIT through Aqua.
//   3. Book (agent-quoted, portfolio-margined): a writer's signed quote for a BookVault
//      book, read from the agent's board; BookVault.fill mints from the book's collateral.
//
// Quotes for different expiries are different options, so each expiry is ranked on its
// own. Prices shown are what the taker pays: premium plus any protocol fee.

import { useEffect, useState } from "react";
import { useAccount, useChainId, usePublicClient, useWriteContract } from "wagmi";
import { parseAbi } from "viem";
import { CONTRACTS } from "@/config/wagmi";
import { explorerTxUrl } from "@/lib/explorer";

// The lens is not in CONTRACTS (only this screen uses it): deployments/*.env, or env on Anvil.
const QUOTE_LENS: Record<number, string> = {
  11155111: "0x18f00dFe19197B029E74C9326DFbe3f85e6bff64",
  1301: "0x94eE3E1747e96fd643f464ae42db5899Ce878391",
  296: "0x94022d6633F4Ff020c3e74B20989799795544fc5",
};
const lensFor = (chainId: number) => QUOTE_LENS[chainId] ?? process.env.NEXT_PUBLIC_QUOTE_LENS ?? "";

const LENS_ABI = parseAbi([
  "function bestQuote(uint256 strike, uint256 expiry, bool isCall, uint256 amount) returns (uint256 bestAuthId, uint256 bestPremium)",
  "function buyBest(uint256 strike, uint256 expiry, bool isCall, uint256 amount, uint256 maxPremium) returns (address optionToken, uint256 premiumPaid)",
]);
const VAULT_ABI = parseAbi([
  "function nextAuthId() view returns (uint256)",
  "function authorizations(uint256) view returns (address lp, uint256 strikeMin, uint256 strikeMax, uint256 expiry, uint256 maxCollateral, uint256 usedCollateral, address collateralToken, bool isCall, bool active)",
]);
const RFQ_ABI = parseAbi([
  "struct Quote { uint256 authId; uint256 strike; uint256 maxAmount; uint256 premiumPerUnit; uint256 ttl; uint256 nonce; }",
  "function fillCost(Quote q, uint256 amount) view returns (uint256 lpPremium, uint256 fee)",
  "function fill(Quote q, bytes signature, uint256 amount, uint256 maxPremium) returns (address token, uint256 premiumPaid)",
]);
const BOOK_ABI = parseAbi([
  "struct Quote { address writer; uint256 expiry; uint256 strike; bool isCall; uint256 maxAmount; uint256 premiumPerUnit; uint256 ttl; uint256 nonce; }",
  "function fillCost(Quote q, uint256 amount) view returns (uint256 lpPremium, uint256 fee)",
  "function fill(Quote q, bytes signature, uint256 amount, uint256 maxPremium) returns (address token, uint256 premiumPaid)",
]);
const ERC20_ABI = parseAbi(["function approve(address spender, uint256 amount) returns (bool)"]);
const NO_QUOTE = (BigInt(1) << BigInt(256)) - BigInt(1);
const E18 = BigInt(10) ** BigInt(18);

type BoardQuote = { strike: number; isCall: boolean; expiry: number; ask: number; quote: Record<string, string | boolean>; signature: `0x${string}` };
type Board = { url: string; agent: string; chainId: number; rfq?: string; venue?: string; book?: string; quotes: BoardQuote[] };
// One way to buy: who sells, what the taker pays (USDC, 6 dec), and how to execute it.
type Offer = {
  expiry: number; source: "Main vault" | "RFQ" | "Book"; who: string; why: string; total: bigint;
  exec: () => Promise<`0x${string}`>;
};

const usd = (x: bigint) => `$${(Number(x) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

export function BestPrice({ spot }: { spot: number }) {
  const chainId = useChainId();
  const pc = usePublicClient();
  const { address } = useAccount();
  const { writeContractAsync } = useWriteContract();
  const [strike, setStrike] = useState(3000);
  const [units, setUnits] = useState(1);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [busy, setBusy] = useState<string>();
  const [done, setDone] = useState<{ text: string; tx?: string }>();

  useEffect(() => {
    if (!pc) return;
    const client = pc; // narrowed for the closures below
    let alive = true;
    const amount = BigInt(Math.round(units * 1e6)) * BigInt(10) ** BigInt(12); // option units, 1e18 = one option
    const strikeWad = BigInt(strike) * E18;
    const pay = (token: string, spender: string, max: bigint) => writeContractAsync({ address: token as `0x${string}`, abi: ERC20_ABI, functionName: "approve", args: [spender as `0x${string}`, max] });
    const wait = async (h: `0x${string}`) => { await client.waitForTransactionReceipt({ hash: h }); return h; };
    const slip = (x: bigint) => x + x / BigInt(50); // 2% headroom for maxPremium

    async function load() {
      const found: Offer[] = [], why: string[] = [];
      // Sources 2 and 3: the agents' boards (only boards on this chain, only this strike, only live quotes).
      let boards: Board[] = [];
      try { boards = ((await (await fetch("/api/boards/")).json()).boards as Board[]).filter((b) => b.chainId === chainId); } catch { /* no boards */ }
      if (boards.length === 0) why.push("No agent quote boards reachable (they run beside the agents: `cd agents && npm run demo` or `npm run mm`). Only the main vault is compared.");
      const now = Date.now() / 1000;
      for (const b of boards) {
        for (const q of b.quotes.filter((x) => x.strike === strike && x.isCall && Number(x.quote.ttl) > now)) {
          if (b.venue === "book" && b.book) {
            const bq = { writer: q.quote.writer as `0x${string}`, expiry: BigInt(q.quote.expiry as string), strike: BigInt(q.quote.strike as string), isCall: q.quote.isCall === true || q.quote.isCall === "true", maxAmount: BigInt(q.quote.maxAmount as string), premiumPerUnit: BigInt(q.quote.premiumPerUnit as string), ttl: BigInt(q.quote.ttl as string), nonce: BigInt(q.quote.nonce as string) };
            if (amount > bq.maxAmount) continue;
            const [lp, fee] = await client.readContract({ address: b.book as `0x${string}`, abi: BOOK_ABI, functionName: "fillCost", args: [bq, amount] });
            found.push({ expiry: q.expiry, source: "Book", who: b.agent, why: "a writer's book (locks only its worst case, or a stress test); collateral already in the vault", total: lp + fee,
              exec: async () => { await wait(await pay(CONTRACTS.usdc, b.book!, slip(lp + fee))); return wait(await writeContractAsync({ address: b.book as `0x${string}`, abi: BOOK_ABI, functionName: "fill", args: [bq, q.signature, amount, slip(lp + fee)] })); } });
          } else if (b.rfq) {
            const rq = { authId: BigInt(q.quote.authId as string), strike: BigInt(q.quote.strike as string), maxAmount: BigInt(q.quote.maxAmount as string), premiumPerUnit: BigInt(q.quote.premiumPerUnit as string), ttl: BigInt(q.quote.ttl as string), nonce: BigInt(q.quote.nonce as string) };
            if (amount > rq.maxAmount) continue;
            const [lp, fee] = await client.readContract({ address: b.rfq as `0x${string}`, abi: RFQ_ABI, functionName: "fillCost", args: [rq, amount] });
            found.push({ expiry: q.expiry, source: "RFQ", who: b.agent, why: "an agent's signed quote on an LP's range; collateral pulled JIT from the LP's wallet", total: lp + fee,
              exec: async () => { await wait(await pay(CONTRACTS.usdc, b.rfq!, slip(lp + fee))); return wait(await writeContractAsync({ address: b.rfq as `0x${string}`, abi: RFQ_ABI, functionName: "fill", args: [rq, q.signature, amount, slip(lp + fee)] })); } });
          }
        }
      }
      // Source 1: the main vault, at every expiry an agent quotes and every expiry an LP range covers.
      const lens = lensFor(chainId);
      const expiries = new Set(found.map((o) => o.expiry));
      if (CONTRACTS.aquaVault) {
        try {
          const n = Number(await client.readContract({ address: CONTRACTS.aquaVault as `0x${string}`, abi: VAULT_ABI, functionName: "nextAuthId" }));
          for (let i = Math.max(0, n - 40); i < n; i++) { // ponytail: last 40 ranges only; an indexer query when there are more
            const a = await client.readContract({ address: CONTRACTS.aquaVault as `0x${string}`, abi: VAULT_ABI, functionName: "authorizations", args: [BigInt(i)] });
            if (a[8] && a[7] && Number(a[3]) > now && strikeWad >= a[1] && strikeWad <= a[2]) expiries.add(Number(a[3]));
          }
        } catch { /* no main vault on this chain */ }
      }
      if (!lens) why.push("No SmileQuoteLens address for this chain: the main vault is not compared.");
      else for (const expiry of expiries) {
        try {
          const { result: [, premium] } = await client.simulateContract({ address: lens as `0x${string}`, abi: LENS_ABI, functionName: "bestQuote", args: [strikeWad, BigInt(expiry), true, amount] });
          if (premium === NO_QUOTE) continue;
          found.push({ expiry, source: "Main vault", who: "best LP range (formula price)", why: "the formula price from the calibrated surface; collateral pulled JIT from the LP's wallet", total: premium,
            exec: async () => { await wait(await pay(CONTRACTS.usdc, lens, slip(premium))); return wait(await writeContractAsync({ address: lens as `0x${string}`, abi: LENS_ABI, functionName: "buyBest", args: [strikeWad, BigInt(expiry), true, amount, slip(premium)] })); } });
        } catch { /* nothing executable at this expiry */ }
      }
      if (alive) { setOffers(found); setNotes(why); }
    }
    load();
    const t = setInterval(load, 10_000);
    return () => { alive = false; clearInterval(t); };
  }, [pc, chainId, strike, units, writeContractAsync]);

  const byExpiry = [...new Set(offers.map((o) => o.expiry))].sort().map((e) => ({ expiry: e, rows: offers.filter((o) => o.expiry === e).sort((a, b) => (a.total < b.total ? -1 : 1)) }));

  const buy = async (o: Offer) => {
    setBusy(o.source + o.who + o.expiry);
    try { const tx = await o.exec(); setDone({ text: `Bought ${units} × ${strike} call from ${o.source} (${o.who}) for ${usd(o.total)}`, tx }); }
    catch (e) { setDone({ text: `Failed: ${String((e as Error).message).split("\n")[0]}` }); }
    finally { setBusy(undefined); }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-4 space-y-2">
        <h2 className="text-white font-semibold">Buy a call at the best price</h2>
        <p className="text-xs text-gray-400">
          You don&apos;t need to pick a vault. Every Smile option token pays the same at expiry, so this screen asks all three sources for the same
          strike and size and shows what you would pay: the <b>main vault</b> (the formula price, from any LP&apos;s range), <b>RFQ</b> (an agent&apos;s signed
          quote for an LP&apos;s range) and <b>Book</b> (an agent&apos;s signed quote from a portfolio-margined book). The cheapest per expiry is marked; prices
          include fees. Spot ${spot.toLocaleString()}.
        </p>
        <div className="flex gap-3 text-xs items-center">
          <label className="text-gray-400">Strike <input type="number" step={100} value={strike} onChange={(e) => setStrike(Number(e.target.value))} className="ml-1 w-24 rounded bg-gray-800 px-2 py-1 text-white" /></label>
          <label className="text-gray-400">Options <input type="number" step={0.1} min={0.1} value={units} onChange={(e) => setUnits(Number(e.target.value))} className="ml-1 w-20 rounded bg-gray-800 px-2 py-1 text-white" /></label>
          {!address && <span className="text-amber-300">Connect a wallet to buy.</span>}
        </div>
        {notes.map((n) => <p key={n} className="text-xs text-gray-500">{n}</p>)}
      </div>
      {byExpiry.length === 0 && <p className="text-xs text-gray-500">No source quotes a {strike} call right now.</p>}
      {byExpiry.map(({ expiry, rows }) => (
        <div key={expiry} className="rounded-xl border border-gray-800 p-4">
          <div className="text-xs text-gray-400 mb-2">Expiry {day(expiry)} · {rows.length} source{rows.length > 1 ? "s" : ""}</div>
          <table className="w-full text-xs">
            <tbody>
              {rows.map((o, i) => (
                <tr key={o.source + o.who} className={i === 0 ? "text-white" : "text-gray-400"}>
                  <td className="py-1 w-24">{i === 0 && <span className="rounded bg-emerald-900/60 text-emerald-300 px-1.5 py-0.5 mr-1">best</span>}</td>
                  <td className="py-1 font-semibold">{o.source}</td>
                  <td className="py-1">{o.who}<div className="text-[10px] text-gray-500">{o.why}</div></td>
                  <td className="py-1 font-mono text-right">{usd(o.total)}{i > 0 && <div className="text-[10px] text-gray-500">+{usd(o.total - rows[0].total)}</div>}</td>
                  <td className="py-1 text-right w-28">
                    <button disabled={!address || !!busy} onClick={() => buy(o)} className={`rounded border px-3 py-1 disabled:opacity-40 ${i === 0 ? "border-emerald-600 text-emerald-300" : "border-gray-700"}`}>
                      {busy === o.source + o.who + o.expiry ? "…" : "Buy"}
                    </button>
                  </td>
                </tr>))}
            </tbody>
          </table>
        </div>))}
      {done && <p className="text-xs text-gray-300">{done.text}{done.tx && <a className="ml-2 text-blue-400 hover:underline" href={explorerTxUrl(chainId, done.tx) ?? "#"} target="_blank" rel="noopener noreferrer">tx ↗</a>}</p>}
    </div>
  );
}
