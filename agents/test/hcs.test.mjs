import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLog } from "../lib/log.mjs";
import { hcsSink } from "../lib/hcs.mjs";

const dir = () => mkdtempSync(join(tmpdir(), "hcs-"));

test("each decision-log line is posted to HCS exactly as written locally", async () => {
  const posted = [];
  const sink = hcsSink(async (msg) => { posted.push(msg); });
  const log = createLog(join(dir(), "a.jsonl"), { agent: "A", sink });
  log.write("quote", { strike: 3000, ask: 12345n });
  log.write("hedge", { action: "buy", txs: ["0xabc"] });
  await sink.flush();
  assert.deepEqual(posted, readFileSync(log.path, "utf8").trim().split("\n"));
});

test("a Hedera outage never blocks or throws: the local log keeps going", async () => {
  const errors = [];
  const sink = hcsSink(async () => { throw new Error("hedera down"); }, { onError: (e) => errors.push(e.message) });
  const log = createLog(join(dir(), "b.jsonl"), { agent: "B", sink });
  log.write("quote", { strike: 3000 });
  log.write("skip", { reason: "x" });
  await sink.flush();
  assert.equal(readFileSync(log.path, "utf8").trim().split("\n").length, 2);
  assert.deepEqual(errors, ["hedera down", "hedera down"]);
  assert.equal(sink.stats.failed, 2);
});

test("messages are posted in order, one at a time", async () => {
  const order = [];
  let inFlight = 0;
  const sink = hcsSink(async (msg) => {
    inFlight++; assert.equal(inFlight, 1);
    await new Promise((r) => setTimeout(r, 5));
    order.push(JSON.parse(msg).n); inFlight--;
  });
  const log = createLog(join(dir(), "c.jsonl"), { agent: "C", sink });
  for (let n = 0; n < 5; n++) log.write("tick", { n });
  await sink.flush();
  assert.deepEqual(order, [0, 1, 2, 3, 4]);
  assert.equal(sink.stats.posted, 5);
});
