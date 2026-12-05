// Append-only JSONL decision log: one record per decision (quote, skip,
// fill seen, hedge, stop, error) with its inputs and any transaction hashes.

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const replacer = (_k, v) => (typeof v === "bigint" ? v.toString() : v);

export function createLog(path, { agent, echo = false } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  return {
    path,
    write(type, fields = {}) {
      const rec = { ts: new Date().toISOString(), agent, type, ...fields };
      appendFileSync(path, JSON.stringify(rec, replacer) + "\n");
      if (echo) console.log(`[${agent}] ${type}${fields.reason ? ": " + fields.reason : ""}`);
      return rec;
    },
  };
}

/** Never let a key-like field into the log. */
export function redact(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([k]) => !/key|secret|mnemonic|private/i.test(k)));
}
