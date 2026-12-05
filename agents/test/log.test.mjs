import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLog, redact } from "../lib/log.mjs";

test("decision-log records are JSONL with bigints as strings", () => {
  const p = join(tmpdir(), `smile-agent-log-${process.pid}.jsonl`);
  rmSync(p, { force: true });
  const log = createLog(p, { agent: "t" });
  log.write("quote", { nonce: 5n, reason: "r" });
  const rec = JSON.parse(readFileSync(p, "utf8").trim());
  assert.equal(rec.agent, "t"); assert.equal(rec.type, "quote"); assert.equal(rec.nonce, "5"); assert.ok(rec.ts);
  rmSync(p, { force: true });
});

test("redact drops key-like fields", () => {
  assert.deepEqual(redact({ lpKey: "x", privateKey: "y", rpcUrl: "z" }), { rpcUrl: "z" });
});
