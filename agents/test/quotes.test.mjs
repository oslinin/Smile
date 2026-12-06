import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { keccak256, toHex, hashTypedData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { adjustHalfSpread, RFQ_TYPES, rfqDomain, quoteDigest, signQuote, priceAsk, usdToPremiumPerUnit, quoteToJson, quoteFromJson } from "../lib/quotes.mjs";

test("EIP-712 type string and domain match RfqVault.sol", () => {
  const src = readFileSync(new URL("../../src/periphery/RfqVault.sol", import.meta.url), "utf8");
  const typeStr = /keccak256\("(Quote\([^"]+\))"\)/.exec(src)[1];
  const ours = `Quote(${RFQ_TYPES.Quote.map((f) => `${f.type} ${f.name}`).join(",")})`;
  assert.equal(ours, typeStr);
  assert.match(src, /EIP712\("Smile RFQ", "1"\)/);
  assert.equal(keccak256(toHex(ours)), keccak256(toHex(typeStr)));
});

test("signature recovers to the signer over the digest", async () => {
  const acct = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
  const domain = rfqDomain(31337, "0x36C02dA8a0983159322a80FFE9F24b1acfF8B570");
  const q = { authId: 0n, strike: 3000n * 10n ** 18n, maxAmount: 10n ** 18n, premiumPerUnit: 268_560_000n, ttl: 1n, nonce: 7n };
  const sig = await signQuote(acct, domain, q);
  const { recoverTypedDataAddress } = await import("viem");
  assert.equal(await recoverTypedDataAddress({ domain, types: RFQ_TYPES, primaryType: "Quote", message: q, signature: sig }), acct.address);
  assert.equal(quoteDigest(domain, q), hashTypedData({ domain, types: RFQ_TYPES, primaryType: "Quote", message: q }));
});

test("inventory skew: short inventory raises the Ask, long lowers it, both clamped", () => {
  const base = priceAsk({ fair: 267, spot: 3000, halfSpread: 0.006 });
  const short = priceAsk({ fair: 267, spot: 3000, halfSpread: 0.006, inventoryUnits: -2 });
  const long = priceAsk({ fair: 267, spot: 3000, halfSpread: 0.006, inventoryUnits: 2 });
  assert.ok(short.ask > base.ask && long.ask < base.ask);
  assert.ok(Math.abs(base.ask - 267 * 1.006) < 1e-9);
  const huge = priceAsk({ fair: 267, spot: 3000, halfSpread: 0.006, inventoryUnits: -1e9 });
  assert.ok(Math.abs(huge.skew - 0.1) < 1e-12, "skew capped at 10%");
});

test("guards: bad inputs never produce a quote; floor and cap", () => {
  for (const fair of [NaN, -1, Infinity]) assert.equal(priceAsk({ fair, spot: 3000, halfSpread: 0.006 }).ok, false);
  assert.equal(priceAsk({ fair: 267, spot: 0, halfSpread: 0.006 }).ok, false);
  assert.equal(priceAsk({ fair: 267, spot: 3000, halfSpread: 0.9 }).ok, false);
  assert.equal(priceAsk({ fair: 0.01, spot: 3000, halfSpread: 0.006 }).ask, 0.3, "Ask floor: 1 bp of spot");
  assert.equal(priceAsk({ fair: 5000, spot: 3000, halfSpread: 0.006 }).ok, false, "above the cap");
});

test("premium rounding never undercharges; JSON round trip", () => {
  assert.equal(usdToPremiumPerUnit(268.5600001), 268_560_001n);
  const q = { authId: 3n, strike: 1n, maxAmount: 2n, premiumPerUnit: 4n, ttl: 5n, nonce: 6n };
  assert.deepEqual(quoteFromJson(JSON.parse(JSON.stringify(quoteToJson(q)))), q);
});

test("BookVault EIP-712 type string and domain match BookVault.sol", async () => {
  const { BOOK_TYPES } = await import("../lib/quotes.mjs");
  const src = readFileSync(new URL("../../src/periphery/BookVault.sol", import.meta.url), "utf8");
  const typeStr = /"(Quote\(address writer[^"]+\))"/.exec(src)[1];
  assert.equal(`Quote(${BOOK_TYPES.Quote.map((f) => `${f.type} ${f.name}`).join(",")})`, typeStr);
  assert.match(src, /EIP712\("Smile Book", "1"\)/);
});

test("A6a: Bid type string matches RfqVault.sol; a bid never exceeds fair value", async () => {
  const { BID_TYPES, priceBid, usdToBidPerUnit } = await import("../lib/quotes.mjs");
  const src = readFileSync(new URL("../../src/periphery/RfqVault.sol", import.meta.url), "utf8");
  const typeStr = /keccak256\("(Bid\([^"]+\))"\)/.exec(src)[1];
  assert.equal(`Bid(${BID_TYPES.Bid.map((f) => `${f.type} ${f.name}`).join(",")})`, typeStr);
  assert.ok(Math.abs(priceBid({ mid: 280.6, fair: 280.6, halfSpread: 0.006 }) - 278.92) < 0.01);
  assert.ok(priceBid({ mid: 300, fair: 280, halfSpread: 0.006 }) < 280, "a long-inventory skew never bids above fair");
  assert.equal(priceBid({ mid: NaN, fair: 1, halfSpread: 0.006 }), null);
  assert.equal(usdToBidPerUnit(278.929), 278_929_000n);
});

test("markout feedback: a pick-off widens the half-spread, a good fill tightens it back, within bounds", () => {
  assert.equal(adjustHalfSpread({ halfSpread: 0.006, base: 0.006, markout: -4 }), 0.007);
  assert.equal(adjustHalfSpread({ halfSpread: 0.008, base: 0.006, markout: 2 }), 0.007);
  assert.equal(adjustHalfSpread({ halfSpread: 0.006, base: 0.006, markout: 2 }), 0.006, "never below base");
  assert.equal(adjustHalfSpread({ halfSpread: 0.03, base: 0.006, markout: -9 }), 0.03, "never above max");
});
