"use client";

// Fix 4 and Fix 5 in one tab: a vault-held book account. The writer deposits
// USDC and WETH into the book, sells options from it with signed quotes, and
// the vault locks only what the whole book can lose:
//   Fix 4 (BookVault): the worst case over every settlement price, so a short
//     call covered by WETH or a long call qualifies, with no margin.
//   Fix 5 (StressBookVault, opt-in per book): a stress test over spot x0.7-1.3
//     and sigma +/- a vol shift plus a buffer, so a partial delta hedge counts.
// Single-browser demo, like the RFQ tab: sign a quote as the writer, switch
// accounts, fill it as the taker.

import { useChainNow } from "@/hooks/useChainNow";
import { useMemo, useState } from "react";
import { useAccount, useChainId, usePublicClient, useReadContract, useReadContracts, useSignTypedData, useWriteContract } from "wagmi";
import { CONTRACTS } from "@/config/wagmi";
import { protocolAsk } from "@/lib/options";

const ZERO = "0x0000000000000000000000000000000000000000" as `0x${string}`;
const WAD = BigInt(10) ** BigInt(18);
const STATUS = ["not a stress book", "healthy", "margin call", "liquidatable"];

const QUOTE_COMPONENTS = [
  { name: "writer", type: "address" }, { name: "expiry", type: "uint256" }, { name: "strike", type: "uint256" },
  { name: "isCall", type: "bool" }, { name: "maxAmount", type: "uint256" }, { name: "premiumPerUnit", type: "uint256" },
  { name: "ttl", type: "uint256" }, { name: "nonce", type: "uint256" },
] as const;

const BOOK_ABI = [
  { name: "bookOf", type: "function", stateMutability: "view", inputs: [{ name: "writer", type: "address" }, { name: "expiry", type: "uint256" }],
    outputs: [{ name: "", type: "tuple", components: [{ name: "usdc", type: "uint256" }, { name: "weth", type: "uint256" }, { name: "settled", type: "bool" }, { name: "settlementPrice", type: "uint256" }] }] },
  { name: "legsOf", type: "function", stateMutability: "view", inputs: [{ name: "writer", type: "address" }, { name: "expiry", type: "uint256" }],
    outputs: [{ name: "", type: "tuple[]", components: [{ name: "strike", type: "uint256" }, { name: "shortCalls", type: "uint256" }, { name: "shortPuts", type: "uint256" }, { name: "longCalls", type: "uint256" }, { name: "longPuts", type: "uint256" }] }] },
  { name: "worstCase", type: "function", stateMutability: "view", inputs: [{ name: "writer", type: "address" }, { name: "expiry", type: "uint256" }],
    outputs: [{ name: "minValueWad", type: "int256" }, { name: "slopeUnits", type: "int256" }, { name: "ok", type: "bool" }] },
  { name: "freeUsdc", type: "function", stateMutability: "view", inputs: [{ name: "writer", type: "address" }, { name: "expiry", type: "uint256" }], outputs: [{ name: "", type: "uint256" }] },
  { name: "freeWeth", type: "function", stateMutability: "view", inputs: [{ name: "writer", type: "address" }, { name: "expiry", type: "uint256" }], outputs: [{ name: "", type: "uint256" }] },
  { name: "stressOf", type: "function", stateMutability: "view", inputs: [{ name: "writer", type: "address" }, { name: "expiry", type: "uint256" }],
    outputs: [{ name: "minEquityWad", type: "int256" }, { name: "bufferWad", type: "int256" }, { name: "status", type: "uint8" }] },
  { name: "deposit", type: "function", stateMutability: "nonpayable", inputs: [{ name: "expiry", type: "uint256" }, { name: "usdcAmount", type: "uint256" }, { name: "wethAmount", type: "uint256" }], outputs: [] },
  { name: "withdraw", type: "function", stateMutability: "nonpayable", inputs: [{ name: "expiry", type: "uint256" }, { name: "usdcAmount", type: "uint256" }, { name: "wethAmount", type: "uint256" }], outputs: [] },
  { name: "enableStress", type: "function", stateMutability: "nonpayable", inputs: [{ name: "expiry", type: "uint256" }], outputs: [] },
  { name: "fillCost", type: "function", stateMutability: "view", inputs: [{ name: "q", type: "tuple", components: QUOTE_COMPONENTS }, { name: "amount", type: "uint256" }],
    outputs: [{ name: "lpPremium", type: "uint256" }, { name: "fee", type: "uint256" }] },
  { name: "fill", type: "function", stateMutability: "nonpayable",
    inputs: [{ name: "q", type: "tuple", components: QUOTE_COMPONENTS }, { name: "signature", type: "bytes" }, { name: "amount", type: "uint256" }, { name: "maxPremium", type: "uint256" }],
    outputs: [{ name: "token", type: "address" }, { name: "premiumPaid", type: "uint256" }] },
] as const;
const ERC20_ABI = [
  { name: "approve", type: "function", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ name: "", type: "bool" }] },
] as const;

type Quote = { writer: `0x${string}`; expiry: bigint; strike: bigint; isCall: boolean; maxAmount: bigint; premiumPerUnit: bigint; ttl: bigint; nonce: bigint };

/** The next 08:00 UTC at least `days` from now: a stable expiry, so the same book is found again. */
function expiryIn(days: number): bigint {
  const t = new Date(Date.now() + days * 86_400_000);
  t.setUTCHours(8, 0, 0, 0);
  return BigInt(Math.floor(t.getTime() / 1000));
}
const usd = (wad: bigint | undefined) => (wad === undefined ? "…" : `$${(Number(wad) / 1e18).toLocaleString(undefined, { maximumFractionDigits: 2 })}`);
const usdc6 = (v: bigint | undefined) => (v === undefined ? "…" : `$${(Number(v) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 2 })}`);
const eth = (v: bigint | undefined) => (v === undefined ? "…" : `${(Number(v) / 1e18).toLocaleString(undefined, { maximumFractionDigits: 4 })} WETH`);

export function BookDesk({ spot }: { spot: number }) {
  const chainNow = useChainNow();
  const { address } = useAccount();
  const chainId = useChainId();
  const client = usePublicClient({ chainId });
  const book = (CONTRACTS.bookVault || ZERO) as `0x${string}`;
  const enabled = !!CONTRACTS.bookVault;
  const [days, setDays] = useState(30);
  const expiry = useMemo(() => expiryIn(days), [days]);
  const [writerInput, setWriterInput] = useState("");
  const writer = (/^0x[0-9a-fA-F]{40}$/.test(writerInput) ? writerInput : address ?? ZERO) as `0x${string}`;
  const isMine = !!address && writer.toLowerCase() === address.toLowerCase();

  const args = [writer, expiry] as const;
  const { data, refetch } = useReadContracts({
    allowFailure: true,
    contracts: (["bookOf", "legsOf", "worstCase", "freeUsdc", "freeWeth", "stressOf"] as const).map((fn) => ({ address: book, abi: BOOK_ABI, functionName: fn, args })),
    query: { enabled: enabled && writer !== ZERO, refetchInterval: 8_000 },
  });
  const r = <T,>(i: number) => (data?.[i]?.status === "success" ? (data[i].result as T) : undefined);
  const b = r<{ usdc: bigint; weth: bigint; settled: boolean }>(0);
  const legs = r<readonly { strike: bigint; shortCalls: bigint; shortPuts: bigint; longCalls: bigint; longPuts: bigint }[]>(1) ?? [];
  const worst = r<readonly [bigint, bigint, boolean]>(2);
  const stress = r<readonly [bigint, bigint, number]>(5); // undefined on a plain BookVault
  const stressOn = !!stress && stress[2] !== 0;
  // freeUsdc/freeWeth apply Fix 4's rule. A stress book may withdraw USDC down to its stress
  // limit instead: USDC lowers equity 1:1 at every stressed point, so the spare is min equity - buffer.
  const stressSpare = stressOn && b ? (stress[0] > stress[1] ? (stress[0] - stress[1]) / BigInt(1e12) : BigInt(0)) : undefined;
  const freeU = stressSpare !== undefined && b ? (stressSpare > BigInt(100) ? (stressSpare - BigInt(100) < b.usdc ? stressSpare - BigInt(100) : b.usdc) : BigInt(0)) : r<bigint>(3);
  const freeW = stressOn ? BigInt(0) : r<bigint>(4);
  const stressStatus = stress ? STATUS[stress[2]] : undefined;

  // Full collateral, as a vault without Fix 4 would lock it: 1 WETH per short call, the strike per short put.
  const fullCalls = legs.reduce((s, l) => s + l.shortCalls, BigInt(0));
  const fullPutsWad = legs.reduce((s, l) => s + (l.shortPuts * l.strike) / WAD, BigInt(0));
  const spotWad = BigInt(Math.round(spot * 1e6)) * BigInt(1e12);
  const fullWad = (fullCalls * spotWad) / WAD + fullPutsWad;
  const heldWad = b ? b.usdc * BigInt(1e12) + (b.weth * spotWad) / WAD : undefined;
  const freeWad = freeU !== undefined && freeW !== undefined ? freeU * BigInt(1e12) + (freeW * spotWad) / WAD : undefined;
  const lockedWad = heldWad !== undefined && freeWad !== undefined ? heldWad - freeWad : undefined;

  // ── Transactions ───────────────────────────────────────────────────────
  const { writeContractAsync } = useWriteContract();
  const { signTypedDataAsync } = useSignTypedData();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  async function run(label: string, steps: (() => Promise<`0x${string}`>)[]) {
    setBusy(label); setErr(null);
    try {
      for (const s of steps) { const hash = await s(); await client?.waitForTransactionReceipt({ hash }); }
      await refetch();
    } catch (e) { setErr((e as Error).message.split("\n")[0]); }
    setBusy(null);
  }

  const [depUsdc, setDepUsdc] = useState("2000");
  const [depWeth, setDepWeth] = useState("0");
  const u6 = BigInt(Math.round((Number(depUsdc) || 0) * 1e6));
  const w18 = BigInt(Math.round((Number(depWeth) || 0) * 1e6)) * BigInt(1e12);
  const deposit = () => run("deposit", [
    ...(u6 > BigInt(0) ? [() => writeContractAsync({ address: CONTRACTS.usdc, abi: ERC20_ABI, functionName: "approve", args: [book, u6] })] : []),
    ...(w18 > BigInt(0) ? [() => writeContractAsync({ address: CONTRACTS.weth, abi: ERC20_ABI, functionName: "approve", args: [book, w18] })] : []),
    () => writeContractAsync({ address: book, abi: BOOK_ABI, functionName: "deposit", args: [expiry, u6, w18] }),
  ]);

  // ── Sell a call from the book ──────────────────────────────────────────
  const [strike, setStrike] = useState(String(Math.round((spot * 1.0) / 50) * 50));
  const [size, setSize] = useState("1");
  const [openedAt] = useState(() => Date.now() / 1000);
  const tYears = Math.max(0, (Number(expiry) - openedAt) / (365 * 86400));
  const suggested = protocolAsk(spot, Number(strike) || spot, true, tYears);
  const [perUnitInput, setPerUnit] = useState("");
  const perUnit = perUnitInput || suggested.toFixed(2); // the Black-Scholes Ask until edited
  const [signed, setSigned] = useState<{ quote: Quote; signature: `0x${string}` } | null>(null);
  const sizeWad = BigInt(Math.round((Number(size) || 0) * 1e6)) * BigInt(1e12);

  async function signQuote() {
    if (!address) return;
    setErr(null);
    const quote: Quote = {
      writer: address, expiry, strike: BigInt(Math.round(Number(strike))) * WAD, isCall: true, maxAmount: sizeWad,
      premiumPerUnit: BigInt(Math.round((Number(perUnit) || 0) * 1e6)), ttl: BigInt(chainNow() + 600), nonce: BigInt(Date.now()),
    };
    try {
      const signature = await signTypedDataAsync({
        domain: { name: "Smile Book", version: "1", chainId, verifyingContract: book },
        types: { Quote: QUOTE_COMPONENTS.map((c) => ({ ...c })) },
        primaryType: "Quote",
        message: quote,
      });
      setSigned({ quote, signature });
    } catch (e) { setErr((e as Error).message.split("\n")[0]); }
  }
  const { data: cost } = useReadContract({
    address: book, abi: BOOK_ABI, functionName: "fillCost", args: signed ? [signed.quote, signed.quote.maxAmount] : undefined,
    query: { enabled: !!signed },
  });
  const total = cost ? cost[0] + cost[1] : undefined;
  const fill = () => signed && total !== undefined && run("fill", [
    () => writeContractAsync({ address: CONTRACTS.usdc, abi: ERC20_ABI, functionName: "approve", args: [book, total] }),
    () => writeContractAsync({ address: book, abi: BOOK_ABI, functionName: "fill", args: [signed.quote, signed.signature, signed.quote.maxAmount, total] }),
  ]);

  if (!enabled) {
    return (
      <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-4 text-xs text-gray-400">
        No book vault on this chain. Run <code>./local.sh</code> (it deploys StressBookVault on Anvil) to use this tab. Fix 4 and Fix 5 are
        in <code>src/periphery/BookVault.sol</code> and <code>StressBookVault.sol</code>.
      </div>
    );
  }

  const box = "rounded-xl border border-gray-800 bg-gray-900/40 p-4 space-y-3";
  const input = "w-full bg-gray-950 border border-gray-700 rounded px-2 py-1 font-mono";
  const btn = "py-2 px-3 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-500 disabled:bg-gray-800 disabled:text-gray-500 transition-colors";

  return (
    <div className="space-y-4">
      <div className={box}>
        <h3 className="text-sm font-semibold text-white">Book account: lock what the whole book can lose (Fix 4, Fix 5)</h3>
        <p className="text-xs text-gray-500">
          A writer&apos;s USDC, WETH and options for one expiry sit in a book the vault controls, so a hedge cannot be pulled out from under a short.
          {" "}<span className="text-gray-300">Fix 4</span>{" "}locks the book&apos;s worst case over every settlement price: a call covered by WETH or a long
          call qualifies, with no margin call ever. <span className="text-gray-300">Fix 5</span>{" "}(opt-in, per book) locks a stress test instead, so a
          partial delta hedge counts; the price is margin calls and liquidation.
        </p>
        <div className="grid grid-cols-3 gap-3 text-xs">
          <label className="space-y-1"><span className="text-gray-400">Expiry</span>
            <select value={days} onChange={(e) => setDays(Number(e.target.value))} className={input}>
              {[7, 30, 90].map((d) => <option key={d} value={d}>{d} days · {new Date(Number(expiryIn(d)) * 1000).toISOString().slice(0, 10)}</option>)}
            </select>
          </label>
          <label className="space-y-1 col-span-2"><span className="text-gray-400">Writer (blank = you)</span>
            <input value={writerInput} onChange={(e) => setWriterInput(e.target.value)} placeholder={address ?? "0x…"} className={input} />
          </label>
        </div>
        <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs font-mono">
          <span className="text-gray-400">In the book</span><span>{usdc6(b?.usdc)} + {eth(b?.weth)}</span>
          <span className="text-gray-400">Short / long legs</span>
          <span>{legs.length === 0 ? "none" : legs.map((l) => `${Number(l.strike / WAD)}: ${l.shortCalls > BigInt(0) ? `-${Number(l.shortCalls) / 1e18}C ` : ""}${l.shortPuts > BigInt(0) ? `-${Number(l.shortPuts) / 1e18}P ` : ""}${l.longCalls > BigInt(0) ? `+${Number(l.longCalls) / 1e18}C ` : ""}${l.longPuts > BigInt(0) ? `+${Number(l.longPuts) / 1e18}P` : ""}`).join(" · ")}</span>
          <span className="text-gray-400">Full collateral (no book)</span><span>{legs.length ? usd(fullWad) : "—"}</span>
          <span className="text-gray-400">Locked by the {stressOn ? "stress test (Fix 5)" : "worst case (Fix 4)"}</span><span className="text-emerald-400">{usd(lockedWad)}</span>
          <span className="text-gray-400">Free to withdraw</span><span>{usdc6(freeU)}{stressOn ? "" : ` + ${eth(freeW)}`}</span>
          <span className="text-gray-400">Fix 4 worst case</span>
          <span>{worst ? `min value ${usd(worst[0])} · slope above top strike ${Number(worst[1]) / 1e18} · ${worst[2] ? "passes" : "fails"}` : "…"}</span>
          <span className="text-gray-400">Fix 5 stress test</span>
          <span>{stress === undefined ? "plain BookVault (no stress tier)" : stress[2] === 0 ? "off for this book" : `lowest equity ${usd(stress[0])} vs buffer ${usd(stress[1])} · `}
            {stress && stress[2] !== 0 && <span className={stress[2] === 1 ? "text-emerald-400" : "text-red-400"}>{stressStatus}</span>}</span>
        </div>
      </div>

      {isMine && (
        <div className={box}>
          <h3 className="text-sm font-semibold text-white">Fund your book</h3>
          <div className="grid grid-cols-2 gap-3 text-xs">
            <label className="space-y-1"><span className="text-gray-400">USDC</span><input value={depUsdc} onChange={(e) => setDepUsdc(e.target.value)} className={input} /></label>
            <label className="space-y-1"><span className="text-gray-400">WETH</span><input value={depWeth} onChange={(e) => setDepWeth(e.target.value)} className={input} /></label>
          </div>
          <div className="flex flex-wrap gap-2">
            <button disabled={!!busy} onClick={deposit} className={btn}>{busy === "deposit" ? "Depositing…" : "Approve and deposit"}</button>
            {stress !== undefined && stress[2] === 0 && legs.length === 0 && (
              <button disabled={!!busy} onClick={() => run("stress", [() => writeContractAsync({ address: book, abi: BOOK_ABI, functionName: "enableStress", args: [expiry] })])} className={btn}>
                {busy === "stress" ? "Enabling…" : "Opt this book into stress margin (Fix 5)"}
              </button>
            )}
            {freeU !== undefined && freeU >= BigInt(1e6) && (
              <button disabled={!!busy} onClick={() => run("withdraw", [() => writeContractAsync({ address: book, abi: BOOK_ABI, functionName: "withdraw", args: [expiry, freeU, BigInt(0)] })])} className={btn}>
                {busy === "withdraw" ? "Withdrawing…" : `Withdraw free ${usdc6(freeU)}`}
              </button>
            )}
          </div>
          <p className="text-[11px] text-gray-500">Stress margin must be chosen before the book holds any option. Agents named on the book can also swap ETH inside it to hedge (agents/README.md, book mode).</p>
        </div>
      )}

      <div className={box}>
        <h3 className="text-sm font-semibold text-white">Sell a call from the book</h3>
        <p className="text-xs text-gray-500">The writer signs a quote (no gas); a taker fills it. The fill reverts if the book would no longer pass its rule.</p>
        <div className="grid grid-cols-3 gap-3 text-xs">
          <label className="space-y-1"><span className="text-gray-400">Strike</span><input value={strike} onChange={(e) => { setStrike(e.target.value); setPerUnit(""); }} className={input} /></label>
          <label className="space-y-1"><span className="text-gray-400">Units</span><input value={size} onChange={(e) => setSize(e.target.value)} className={input} /></label>
          <label className="space-y-1"><span className="text-gray-400">USDC per unit</span><input value={perUnit} onChange={(e) => setPerUnit(e.target.value)} className={input} /></label>
        </div>
        <div className="flex flex-wrap gap-2 items-center">
          <button disabled={!isMine || !!busy} onClick={signQuote} className={btn}>Sign quote as writer</button>
          <button disabled={!signed || !!busy || total === undefined} onClick={fill} className={btn}>
            {busy === "fill" ? "Filling…" : `Fill as taker${total !== undefined ? ` · ${usdc6(total)}` : ""}`}
          </button>
          {signed && <span className="text-[11px] text-gray-500">Signed by {signed.quote.writer.slice(0, 8)}…; switch to another account to fill.</span>}
        </div>
      </div>
      {err && <p className="text-xs text-red-400 break-all">{err}</p>}
    </div>
  );
}
