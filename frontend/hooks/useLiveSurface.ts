// The vol surface the vault actually prices from: the hook's per-tenor sigma
// for the selected expiry and its skew beta, read live. Falls back to the
// pre-event constants when there is no vault/hook on the connected chain
// (or before the first read lands), so callers always get numbers.
import { useReadContract } from "wagmi";
import { CONTRACTS } from "@/config/wagmi";
import { ALPHA, BETA, SIGMA_GLOBAL, type SmileParams } from "@/lib/options";

const VAULT_HOOK_ABI = [
  { name: "hook", type: "function", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { name: "pricingOf", type: "function", stateMutability: "view", inputs: [{ name: "", type: "uint256" }], outputs: [
    { name: "baseSpreadBps", type: "uint16" }, { name: "stalenessSpreadBpsPerHour", type: "uint16" }, { name: "impactPerUnit", type: "uint64" },
    { name: "sigmaMulBps", type: "uint16" }, { name: "maxBlockNotional", type: "uint128" }, { name: "blockNotional", type: "uint128" },
    { name: "lastTradeBlock", type: "uint64" }, { name: "deviationBps", type: "uint16" }, { name: "confMulBps", type: "uint16" },
    { name: "alpha", type: "uint64" }] },
] as const;
const HOOK_ABI = [
  { name: "sigmaFor", type: "function", stateMutability: "view", inputs: [{ name: "timeToExpiry", type: "uint256" }], outputs: [{ name: "", type: "uint256" }] },
  { name: "beta", type: "function", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "int256" }] },
  { name: "alpha", type: "function", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
] as const;
const ZERO = "0x0000000000000000000000000000000000000000";

/** `authId`: the main-vault range being priced; its snapshotted alpha wins over the hook's. */
export function useLiveSurface(expiry: number, authId?: bigint): SmileParams & { live: boolean } {
  const vault = (CONTRACTS.aquaVault || ZERO) as `0x${string}`;
  const { data: hook } = useReadContract({
    address: vault, abi: VAULT_HOOK_ABI, functionName: "hook",
    query: { enabled: vault !== ZERO },
  });
  const hookAddr = (hook && hook !== ZERO ? hook : ZERO) as `0x${string}`;
  const ttl = BigInt(Math.max(0, Math.floor(expiry - Date.now() / 1000)));
  const { data: sigma } = useReadContract({
    address: hookAddr, abi: HOOK_ABI, functionName: "sigmaFor", args: [ttl],
    query: { enabled: hookAddr !== ZERO && expiry > 0, refetchInterval: 15_000 },
  });
  const { data: beta } = useReadContract({
    address: hookAddr, abi: HOOK_ABI, functionName: "beta",
    query: { enabled: hookAddr !== ZERO, refetchInterval: 60_000 },
  });
  // alpha (curvature): calibrated on the hook (Fix 1) and snapshotted into each
  // range when it opens. Prefer the priced range's snapshot, then the hook's
  // current alpha; deployments that predate calibration have neither (ALPHA = 2).
  const { data: rangeAlpha } = useReadContract({
    address: vault, abi: VAULT_HOOK_ABI, functionName: "pricingOf", args: [authId ?? BigInt(0)],
    query: { enabled: vault !== ZERO && authId !== undefined, select: (r) => r[9] },
  });
  const { data: hookAlpha } = useReadContract({
    address: hookAddr, abi: HOOK_ABI, functionName: "alpha",
    query: { enabled: hookAddr !== ZERO, refetchInterval: 60_000 },
  });
  const alpha = rangeAlpha !== undefined ? Number(rangeAlpha) / 1e18 : hookAlpha !== undefined ? Number(hookAlpha) / 1e18 : ALPHA;
  return {
    sigma: sigma !== undefined ? Number(sigma) / 1e18 : SIGMA_GLOBAL,
    alpha,
    beta: beta !== undefined ? Number(beta) / 1e18 : BETA,
    live: sigma !== undefined,
  };
}
