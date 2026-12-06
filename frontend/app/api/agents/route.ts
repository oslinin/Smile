// The agents' JSONL decision logs on this machine (agents/logs), for the Agents
// tab. Local only: a deployed app has no log files and reads the Hedera topic.

import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DIR = process.env.AGENT_LOG_DIR ?? join(process.cwd(), "..", "agents", "logs");
const TAIL = 400;

export async function GET() {
  try {
    const names = (await readdir(DIR)).filter((f) => f.endsWith(".jsonl") && !f.startsWith("fork-"));
    const files = await Promise.all(names.map(async (file) => {
      const path = join(DIR, file);
      const lines = (await readFile(path, "utf8")).trim().split("\n").slice(-TAIL);
      const records = lines.flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
      return { file, mtime: (await stat(path)).mtimeMs, records };
    }));
    return Response.json({ files: files.sort((a, b) => a.file.localeCompare(b.file)) });
  } catch {
    return Response.json({ files: [] });
  }
}
