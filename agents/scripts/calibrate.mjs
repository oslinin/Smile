// Fit OptionPricingHook's surface (σ per tenor bucket, skew β, curvature α) to Deribit
// (or the fixture when Deribit is unreachable) and send calibrate() from the hook's admin.
//   RPC_URL=... CHAIN_ID=... HOOK=0x... ADMIN_KEY=0x... node scripts/calibrate.mjs [--dry]
// INTERVAL_SEC=3600 keeps it running as a keeper, recalibrating every interval, so the
// formula tier follows the market even when RFQ and agent fills (which never move the
// hook) take most of the flow. Each run resets σ to the market, overriding the per-trade
// bumps since the last run. Vaults snapshot β and α into each NEW range; σ is read live.
import { parseAbi } from "viem";
import { loadSurface, hookCalibration } from "../lib/surface.mjs";
import { makeClients, send } from "../lib/chain.mjs";

const HOOK_ABI = parseAbi(["function calibrate(uint256[4] sigmas, int256 beta, uint256 alpha)"]);
const wad = (x) => BigInt(Math.round(x * 1e6)) * 10n ** 12n;
const env = process.env;
const interval = Number(env.INTERVAL_SEC ?? 0);
const dry = process.argv.includes("--dry");
const clients = dry ? null : makeClients(env.RPC_URL ?? "http://127.0.0.1:8545", Number(env.CHAIN_ID ?? 31337), env.ADMIN_KEY);

async function once() {
  const surface = await loadSurface({ fixturePath: new URL("../fixtures/deribit-eth-synthetic.json", import.meta.url), live: env.LIVE !== "0" });
  const c = hookCalibration(surface);
  console.log(`${new Date().toISOString()} source ${surface.source}: sigmas ${c.sigmas.map((s) => s.toFixed(4)).join(" ")}, beta ${c.beta.toFixed(4)}, alpha ${c.alpha.toFixed(4)}`);
  if (dry) return;
  const r = await send(clients, { address: env.HOOK, abi: HOOK_ABI, functionName: "calibrate", args: [c.sigmas.map(wad), wad(c.beta), wad(c.alpha)] });
  console.log(`calibrated: ${r.hash}`);
}

await once();
while (interval > 0) {
  await new Promise((r) => setTimeout(r, interval * 1000));
  try { await once(); } catch (err) { console.error(`calibration failed, retrying next interval: ${err.message}`); }
}
