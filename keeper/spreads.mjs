#!/usr/bin/env node
// Spread keeper (2b): passive LPs on the formula tier get the flow the agents
// pass on, so the formula's spread should widen when that flow loses money.
// Every INTERVAL_SEC it runs the markout job (markouts.mjs) over the main
// vault's last LOOKBACK_BLOCKS of fills and moves the vault's default base
// half-spread one STEP_BPS: wider while the mean 5m LP markout is negative,
// back toward FLOOR_BPS once it is not (nextBaseSpread in markouts-lib.mjs).
// It sends setPricingDefaults from the vault owner. Ranges snapshot the
// spread when they open, so only NEW ranges are affected.
//
//   RPC_URL=... VAULT=0x... OWNER_KEY=0x... node spreads.mjs [--dry]
// Env: INTERVAL_SEC (0 = once), LOOKBACK_BLOCKS (default 50000; set it to about one
//      interval so each fill is judged once, or one bad hour widens every run),
//      FLOOR_BPS 50, MAX_BPS 300, STEP_BPS 25, MIN_FILLS 5.
// ponytail: main vault only; RfqVault's formula fills could be judged the same way.
import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createWalletClient, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { nextBaseSpread } from "./markouts-lib.mjs";

const env = process.env;
const RPC_URL = env.RPC_URL ?? "http://127.0.0.1:8545";
const VAULT = env.VAULT;
const dry = process.argv.includes("--dry");
if (!VAULT || (!dry && !env.OWNER_KEY)) { console.error("set VAULT and OWNER_KEY (or --dry)"); process.exit(1); }
const opts = { floor: Number(env.FLOOR_BPS ?? 50), max: Number(env.MAX_BPS ?? 300), step: Number(env.STEP_BPS ?? 25), minFills: Number(env.MIN_FILLS ?? 5) };
const ABI = parseAbi([
  "function defaultBaseSpreadBps() view returns (uint16)",
  "function defaultStalenessSpreadBpsPerHour() view returns (uint16)",
  "function defaultImpactPerUnit() view returns (uint64)",
  "function setPricingDefaults(uint16 baseSpreadBps, uint16 stalenessSpreadBpsPerHour, uint64 impactPerUnit)",
]);
const pub = createPublicClient({ transport: http(RPC_URL) });
const wallet = dry ? null : createWalletClient({ account: privateKeyToAccount(env.OWNER_KEY), transport: http(RPC_URL) });
const out = join(mkdtempSync(join(tmpdir(), "spreads-")), "markouts.json");

async function once() {
  const head = await pub.getBlockNumber();
  const from = head > BigInt(env.LOOKBACK_BLOCKS ?? 50000) ? head - BigInt(env.LOOKBACK_BLOCKS ?? 50000) : 0n;
  execFileSync(process.execPath, [new URL("./markouts.mjs", import.meta.url).pathname], {
    env: { ...env, VAULT, RFQ_VAULT: "", FROM_BLOCK: String(from), OUT: out }, stdio: ["ignore", "ignore", "inherit"],
  });
  const { summary } = JSON.parse(readFileSync(out, "utf8"));
  const read = (functionName) => pub.readContract({ address: VAULT, abi: ABI, functionName });
  const [base, staleness, impact] = await Promise.all([read("defaultBaseSpreadBps"), read("defaultStalenessSpreadBpsPerHour"), read("defaultImpactPerUnit")]);
  const next = nextBaseSpread(summary, Number(base), opts);
  console.log(`${new Date().toISOString()} base spread ${base} -> ${next.bps} bps (${next.reason})`);
  if (dry || next.bps === Number(base)) return;
  const hash = await wallet.writeContract({ chain: null, address: VAULT, abi: ABI, functionName: "setPricingDefaults", args: [next.bps, staleness, impact] });
  await pub.waitForTransactionReceipt({ hash });
  console.log(`setPricingDefaults: ${hash}`);
}

const interval = Number(env.INTERVAL_SEC ?? 0);
await once();
while (interval > 0) {
  await new Promise((r) => setTimeout(r, interval * 1000));
  try { await once(); } catch (e) { console.error(`spread keeper failed, retrying next interval: ${e.shortMessage ?? e.message}`); }
}
