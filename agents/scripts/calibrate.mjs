// Fit OptionPricingHook's surface (σ per tenor bucket, skew β, curvature α) to Deribit
// (or the fixture when Deribit is unreachable) and send calibrate() from the hook's admin.
//   RPC_URL=... CHAIN_ID=... HOOK=0x... ADMIN_KEY=0x... node scripts/calibrate.mjs [--dry]
// Vaults snapshot β and α into each NEW range; σ is read live.
import { parseAbi } from "viem";
import { loadSurface, hookCalibration } from "../lib/surface.mjs";
import { makeClients, send } from "../lib/chain.mjs";

const HOOK_ABI = parseAbi(["function calibrate(uint256[4] sigmas, int256 beta, uint256 alpha)"]);
const wad = (x) => BigInt(Math.round(x * 1e6)) * 10n ** 12n;

const env = process.env;
const surface = await loadSurface({ fixturePath: new URL("../fixtures/deribit-eth-synthetic.json", import.meta.url), live: env.LIVE !== "0" });
const c = hookCalibration(surface);
console.log(`source ${surface.source}: sigmas ${c.sigmas.map((s) => s.toFixed(4)).join(" ")}, beta ${c.beta.toFixed(4)}, alpha ${c.alpha.toFixed(4)}`);
if (process.argv.includes("--dry")) process.exit(0);
const clients = makeClients(env.RPC_URL ?? "http://127.0.0.1:8545", Number(env.CHAIN_ID ?? 31337), env.ADMIN_KEY);
const r = await send(clients, { address: env.HOOK, abi: HOOK_ABI, functionName: "calibrate", args: [c.sigmas.map(wad), wad(c.beta), wad(c.alpha)] });
console.log(`calibrated: ${r.transactionHash ?? r}`);
