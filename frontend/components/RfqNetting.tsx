"use client";

// Fix 3 (netting) and Fix 1 (calibrated smile) on the RFQ tab. RfqVault keys
// option tokens by terms (expiry, strike, call/put), so every writer's options
// with the same terms are one token. A writer that holds tokens of a series it
// is short (bought back from another writer, or through its own bid) burns
// them with coverShort and gets that escrow back at once, not at expiry.

import { useEffect, useState } from "react";
import { useAccount, useBlock, useReadContract, useWriteContract, useWaitForTransactionReceipt } from "wagmi";
import { CONTRACTS } from "@/config/wagmi";
import { VersionBadge } from "@/lib/versions";

const ZERO = "0x0000000000000000000000000000000000000000" as `0x${string}`;
const WAD = BigInt(10) ** BigInt(18);

const ABI = [
  { name: "nextAuthId", type: "function", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  {
    name: "ranges", type: "function", stateMutability: "view", inputs: [{ name: "", type: "uint256" }],
    outputs: [
      { name: "lp", type: "address" }, { name: "strikeMin", type: "uint256" }, { name: "strikeMax", type: "uint256" },
      { name: "expiry", type: "uint256" }, { name: "maxCollateral", type: "uint256" }, { name: "collateralToken", type: "address" },
      { name: "premiumToken", type: "address" }, { name: "isCall", type: "bool" }, { name: "active", type: "bool" },
      { name: "strategyHash", type: "bytes32" }, { name: "feeBps", type: "uint32" }, { name: "feeRecipient", type: "address" },
    ],
  },
  {
    name: "pricingOf", type: "function", stateMutability: "view", inputs: [{ name: "", type: "uint256" }],
    outputs: [
      { name: "baseSpreadBps", type: "uint16" }, { name: "stalenessSpreadBpsPerHour", type: "uint16" }, { name: "impactPerUnit", type: "uint64" },
      { name: "spotStaleness", type: "uint16" }, { name: "beta", type: "int256" }, { name: "deviationBps", type: "uint16" },
      { name: "confMulBps", type: "uint16" }, { name: "alpha", type: "uint64" },
    ],
  },
  { name: "termsSeriesId", type: "function", stateMutability: "pure", inputs: [{ name: "expiry", type: "uint256" }, { name: "strike", type: "uint256" }, { name: "isCall", type: "bool" }], outputs: [{ name: "", type: "bytes32" }] },
  { name: "tokenOfSeries", type: "function", stateMutability: "view", inputs: [{ name: "", type: "bytes32" }], outputs: [{ name: "", type: "address" }] },
  {
    name: "positions", type: "function", stateMutability: "view", inputs: [{ name: "", type: "address" }, { name: "", type: "address" }],
    outputs: [{ name: "locked", type: "uint256" }, { name: "collateralToken", type: "address" }, { name: "units", type: "uint256" }],
  },
  { name: "coverShort", type: "function", stateMutability: "nonpayable", inputs: [{ name: "authId", type: "uint256" }, { name: "strike", type: "uint256" }, { name: "amount", type: "uint256" }], outputs: [{ name: "released", type: "uint256" }] },
] as const;
const ORACLE_ABI = [
  { name: "latestRoundData", type: "function", stateMutability: "view", inputs: [], outputs: [
    { name: "roundId", type: "uint80" }, { name: "answer", type: "int256" }, { name: "startedAt", type: "uint256" }, { name: "updatedAt", type: "uint256" }, { name: "answeredInRound", type: "uint80" }] },
] as const;
const RFQ_ORACLE_ABI = [{ name: "oracle", type: "function", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] }] as const;
const BAL_ABI = [{ name: "balanceOf", type: "function", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ name: "", type: "uint256" }] }] as const;

const units = (v: bigint | undefined) => (v === undefined ? "…" : (Number(v) / 1e18).toLocaleString(undefined, { maximumFractionDigits: 4 }));

export function RfqNetting({ spot }: { spot: number }) {
  const { address } = useAccount();
  const rfq = (CONTRACTS.rfqVault || ZERO) as `0x${string}`;
  const enabled = !!CONTRACTS.rfqVault;
  const [authIdInput, setAuthId] = useState<string | null>(null);
  const [strike, setStrike] = useState(String(Math.round(spot / 50) * 50));

  const { data: next } = useReadContract({ address: rfq, abi: ABI, functionName: "nextAuthId", query: { enabled, refetchInterval: 10_000 } });
  // Defaults to the latest range until the user types one.
  const authId = authIdInput ?? (next !== undefined && next > BigInt(0) ? String(next - BigInt(1)) : "");
  const id = /^\d+$/.test(authId) ? BigInt(authId) : undefined;
  const strikeWad = BigInt(Math.round(Number(strike) || 0)) * WAD;

  const { data: range } = useReadContract({ address: rfq, abi: ABI, functionName: "ranges", args: [id ?? BigInt(0)], query: { enabled: enabled && id !== undefined } });
  const { data: pricing } = useReadContract({ address: rfq, abi: ABI, functionName: "pricingOf", args: [id ?? BigInt(0)], query: { enabled: enabled && id !== undefined } });
  const lp = range?.[0];
  const { data: sid } = useReadContract({
    address: rfq, abi: ABI, functionName: "termsSeriesId", args: [range?.[3] ?? BigInt(0), strikeWad, range?.[7] ?? true],
    query: { enabled: enabled && !!range },
  });
  const { data: token } = useReadContract({ address: rfq, abi: ABI, functionName: "tokenOfSeries", args: [sid ?? ("0x" + "0".repeat(64)) as `0x${string}`], query: { enabled: !!sid, refetchInterval: 10_000 } });
  const hasToken = !!token && token !== ZERO;
  const { data: pos, refetch: refetchPos } = useReadContract({
    address: rfq, abi: ABI, functionName: "positions", args: [token ?? ZERO, lp ?? ZERO], query: { enabled: hasToken && !!lp, refetchInterval: 10_000 },
  });
  const { data: held, refetch: refetchHeld } = useReadContract({
    address: (token ?? ZERO) as `0x${string}`, abi: BAL_ABI, functionName: "balanceOf", args: [address ?? ZERO], query: { enabled: hasToken && !!address, refetchInterval: 10_000 },
  });

  const short = pos?.[2];
  const coverable = short !== undefined && held !== undefined ? (held < short ? held : short) : BigInt(0);
  const isMine = !!address && !!lp && address.toLowerCase() === lp.toLowerCase();
  const release = pos && short && short > BigInt(0) ? (pos[0] * coverable) / short : BigInt(0);
  const releaseLabel = range?.[7] ? `${units(release)} WETH` : `${(Number(release) / 1e6).toFixed(2)} USDC`;

  const { data: oracle } = useReadContract({ address: rfq, abi: RFQ_ORACLE_ABI, functionName: "oracle", query: { enabled } });
  const { data: round } = useReadContract({ address: (oracle ?? ZERO) as `0x${string}`, abi: ORACLE_ABI, functionName: "latestRoundData", query: { enabled: !!oracle, refetchInterval: 10_000 } });
  const { data: block } = useBlock({ watch: true });
  const age = round && block ? Math.max(0, Number(block.timestamp) - Number(round[3])) : undefined;

  const { writeContract, data: tx, isPending, error, reset } = useWriteContract();
  const { isSuccess } = useWaitForTransactionReceipt({ hash: tx });
  useEffect(() => { if (isSuccess) { refetchPos(); refetchHeld(); } }, [isSuccess, refetchPos, refetchHeld]);

  if (!enabled) return null;
  const alpha = pricing ? Number(pricing[7]) / 1e18 : undefined;
  const beta = pricing ? Number(pricing[4]) / 1e18 : undefined;

  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-4 space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-white">Net a short: cover it with tokens you hold (Fix 3)<VersionBadge v={3} /></h3>
        <p className="text-xs text-gray-500 mt-1">
          Options with the same expiry, strike and type are one token, whichever LP wrote them. If you are short a series and hold its tokens
          (bought from another LP&apos;s quote, or through your own bid), <code>coverShort</code> burns them and returns your escrow now, as a
          clearinghouse nets a long against a short. No waiting for expiry.
        </p>
      </div>
      <div className="grid grid-cols-2 gap-3 text-xs">
        <label className="space-y-1"><span className="text-gray-400">Your range #</span>
          <input value={authId} onChange={(e) => { setAuthId(e.target.value); reset(); }} className="w-full bg-gray-950 border border-gray-700 rounded px-2 py-1 font-mono" />
        </label>
        <label className="space-y-1"><span className="text-gray-400">Strike (USD)</span>
          <input value={strike} onChange={(e) => { setStrike(e.target.value); reset(); }} className="w-full bg-gray-950 border border-gray-700 rounded px-2 py-1 font-mono" />
        </label>
      </div>
      {range && (
        <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs font-mono">
          <span className="text-gray-400">Range</span>
          <span>{range[7] ? "calls" : "puts"} ${(Number(range[1]) / 1e18).toLocaleString()}–${(Number(range[2]) / 1e18).toLocaleString()} · {isMine ? "yours" : "not yours"}</span>
          <span className="text-gray-400">Series token</span>
          <span className="truncate">{hasToken ? token : "none minted at this strike"}</span>
          <span className="text-gray-400">You are short</span><span>{units(short)} units</span>
          <span className="text-gray-400">You hold</span><span>{units(held)} units</span>
          <span className="text-gray-400">Cover now releases</span><span className="text-emerald-400">{coverable > BigInt(0) ? releaseLabel : "—"}</span>
        </div>
      )}
      {pricing && (
        <div className="rounded-lg border border-gray-800 p-3 space-y-1">
          <div className="text-xs font-semibold text-gray-300">This range&apos;s pricing terms (snapshotted when it was opened)<VersionBadge v={3} /></div>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs font-mono">
            <span className="text-gray-400">Fix 1 · smile</span>
            <span>α {alpha?.toFixed(3)} · β {beta?.toFixed(3)} <span className="text-gray-500">(from the calibrated hook)</span></span>
            <span className="text-gray-400">Fix 2 · max oracle age</span>
            <span>{pricing[3]} s <span className="text-gray-500">(F2a; current price is {age === undefined ? "…" : `${age} s`} old)</span></span>
            <span className="text-gray-400">Fix 2 · half-spread</span>
            <span>{pricing[0] / 100}% + {pricing[1] / 100}% per hour of oracle age</span>
            <span className="text-gray-400">Fix 2 · lagging-oracle floor</span>
            <span>{pricing[5] === 0 ? "off (fresh Pyth price)" : `delta × ${pricing[5] / 100}% × spot`} <span className="text-gray-500">(F2c)</span></span>
            <span className="text-gray-400">Fix 2 · Pyth confidence</span>
            <span>{pricing[6] === 0 ? "off" : `${pricing[6] / 1e4}× the band added to the spread`} <span className="text-gray-500">(F2f; 0 on Chainlink)</span></span>
          </div>
          <p className="text-[11px] text-gray-500">Fair Black-Scholes prices remove the old formula&apos;s cushion, so a stale oracle price became worth picking off. These terms make a pick-off unprofitable: a bounded price age, a spread sized to what a lagging oracle can hide, and a wider spread when Pyth&apos;s sources disagree.</p>
        </div>
      )}
      <button
        disabled={!isMine || coverable === BigInt(0) || isPending || id === undefined}
        onClick={() => writeContract({ address: rfq, abi: ABI, functionName: "coverShort", args: [id!, strikeWad, coverable] })}
        className="w-full py-2 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 disabled:bg-gray-800 disabled:text-gray-500 transition-colors"
      >
        {isPending ? "Confirm in wallet…" : isSuccess ? "✓ Covered" : `Cover ${units(coverable)} units`}
      </button>
      {error && <p className="text-xs text-red-400 break-all">{error.message.split("\n")[0]}</p>}
    </div>
  );
}
