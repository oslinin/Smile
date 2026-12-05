import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { createLog, readLog, redact } from "../lib/log.mjs";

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

test("readLog returns the records written so far, skips a torn last line, and reads a missing file as empty", () => {
  const p = join(tmpdir(), `smile-agent-readlog-${process.pid}.jsonl`);
  rmSync(p, { force: true });
  assert.deepEqual(readLog(p), []);
  const log = createLog(p, { agent: "t" });
  log.write("hedge_state", { held: 0.25, debt: 0, quiet: true });
  writeFileSync(p, readFileSync(p, "utf8") + '{"type":"hedge_st');
  const recs = readLog(p);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].type, "hedge_state");
  assert.equal(recs[0].held, 0.25);
  assert.equal("quiet" in recs[0], false, "the quiet flag is not written");
  rmSync(p, { force: true });
});
