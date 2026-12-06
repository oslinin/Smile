// Append-only JSONL decision log: one record per decision (quote, skip,
// fill seen, hedge, stop, error) with its inputs and any transaction hashes.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

const replacer = (_k, v) => (typeof v === "bigint" ? v.toString() : v);

export function createLog(path, { agent, echo = false, sink, chainId } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  return {
    path,
    /** `quiet: true` keeps a record out of the console echo (it is still logged). */
    write(type, { quiet = false, ...fields } = {}) {
      const rec = { ts: new Date().toISOString(), agent, ...(chainId ? { chainId } : {}), type, ...fields }; // chainId: one HCS topic serves every chain
      const line = JSON.stringify(rec, replacer);
      appendFileSync(path, line + "\n");
      sink?.(rec, line); // e.g. H1's HCS mirror; queued, never throws
      if (echo && !quiet) console.log(`[${agent}] ${type}${fields.reason ? ": " + fields.reason : ""}`);
      return rec;
    },
  };
}

/** Read a JSONL log back (restart recovery). A missing file has no records; a torn line is skipped. */
export function readLog(path) {
  if (!existsSync(path)) return [];
  const out = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* torn last line after a crash */ }
  }
  return out;
}

/** Never let a key-like field into the log. */
export function redact(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([k]) => !/key|secret|mnemonic|private/i.test(k)));
}
