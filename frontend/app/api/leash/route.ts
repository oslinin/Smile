// The Leash panel's buttons: runs agents/demo/leash.mjs with this machine's demo keys
// (.env.sepolia, ~/.config/smile/hedera-testnet.env). Local only: a deployed app holds no keys.

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const AGENTS = join(process.cwd(), "..", "agents");
const CMDS = new Set(["status", "fill", "tighten", "loosen", "cancel", "approve", "revoke", "grant"]);

function envFile(path: string): Record<string, string> {
  try {
    return Object.fromEntries(readFileSync(path, "utf8").split("\n").filter((l) => /^\w+=/.test(l)).map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i), l.slice(i + 1).trim().replace(/^["']|["']$/g, "")];
    }));
  } catch { return {}; }
}

export async function POST(req: Request) {
  if (process.env.VERCEL) return Response.json({ ok: false, error: "The Leash buttons sign with the demo's keys, so they run only on a local app (npm run dev)." }, { status: 403 });
  const { cmd, arg } = (await req.json()) as { cmd?: string; arg?: number };
  if (!cmd || !CMDS.has(cmd) || (arg !== undefined && !Number.isFinite(arg))) return Response.json({ ok: false, error: "bad command" }, { status: 400 });
  const key = envFile(join(AGENTS, "..", ".env.sepolia")).PRIVATE_KEY;
  if (!key) return Response.json({ ok: false, error: "no PRIVATE_KEY in .env.sepolia" }, { status: 500 });
  const hedera = envFile(join(homedir(), ".config", "smile", "hedera-testnet.env")).DEMO_KEY;
  const env = { ...process.env, DEMO_KEY: key, ...(hedera ? { HEDERA_KEY: hedera, HCS_TOPIC: process.env.NEXT_PUBLIC_HCS_TOPIC ?? "0.0.11746620" } : {}) };
  const args = ["demo/leash.mjs", cmd, ...(arg !== undefined ? [String(arg)] : [])];
  return new Promise<Response>((resolve) => {
    execFile("node", args, { cwd: AGENTS, env, timeout: 300_000, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      const last = stdout.trim().split("\n").pop() ?? "";
      try { resolve(Response.json(JSON.parse(last))); }
      catch { resolve(Response.json({ ok: false, error: (stderr || err?.message || "no output").slice(-300) }, { status: 500 })); }
    });
  });
}
