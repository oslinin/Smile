// RfqVault quotes: price, guard, sign. The EIP-712 domain and type match
// src/periphery/RfqVault.sol exactly: EIP712("Smile RFQ", "1") and
// Quote(uint256 authId,uint256 strike,uint256 maxAmount,uint256 premiumPerUnit,uint256 ttl,uint256 nonce).
// premiumPerUnit is USDC (6 decimals) per 1e18 option units; strike is WAD.

import { hashTypedData } from "viem";

export const RFQ_TYPES = {
  Quote: [
    { name: "authId", type: "uint256" },
    { name: "strike", type: "uint256" },
    { name: "maxAmount", type: "uint256" },
    { name: "premiumPerUnit", type: "uint256" },
    { name: "ttl", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};

// A6a: an LP's signed Bid to buy options of its range's terms back (fee-free).
export const BID_TYPES = {
  Bid: [
    { name: "authId", type: "uint256" },
    { name: "strike", type: "uint256" },
    { name: "maxAmount", type: "uint256" },
    { name: "pricePerUnit", type: "uint256" },
    { name: "ttl", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};

export async function signBid(account, domain, bid) {
  return account.signTypedData({ domain, types: BID_TYPES, primaryType: "Bid", message: bid });
}

/** The agent's Bid for one unit: mid x (1 - halfSpread), never above the fair value; null when unusable. */
export function priceBid({ mid, fair, halfSpread }) {
  const bid = Math.min(mid, fair) * (1 - halfSpread);
  return Number.isFinite(bid) && bid > 0 ? bid : null;
}

/**
 * Markout feedback: one evaluated fill moves a strike's half-spread one step.
 * A negative markout (the fill lost value soon after: picked off) widens it, up
 * to `max`; a non-negative one tightens it back toward `base`, never below.
 */
export function adjustHalfSpread({ halfSpread, base, markout, step = 0.001, max = 0.03 }) {
  const next = markout < 0 ? halfSpread + step : halfSpread - step;
  return Math.min(max, Math.max(base, next));
}

/** USD per unit -> USDC (6 dec) per 1e18 units, rounded down (the agent never overpays). */
export const usdToBidPerUnit = (usd) => BigInt(Math.floor(usd * 1e6));

export const bidFromJson = (b) => Object.fromEntries(["authId", "strike", "maxAmount", "pricePerUnit", "ttl", "nonce"].map((k) => [k, BigInt(b[k])]));

export const rfqDomain = (chainId, verifyingContract) => ({ name: "Smile RFQ", version: "1", chainId, verifyingContract });

export const quoteDigest = (domain, quote) => hashTypedData({ domain, types: RFQ_TYPES, primaryType: "Quote", message: quote });

export async function signQuote(account, domain, quote) {
  return account.signTypedData({ domain, types: RFQ_TYPES, primaryType: "Quote", message: quote });
}

/**
 * The agent's Ask for one unit, in USD. The mid is the fair value shaded
 * against inventory: short inventory (negative units) raises the mid, so
 * the agent sells less of what it is already short.
 *   mid = fair x (1 - skewPerUnit x inventoryUnits),  ask = mid x (1 + halfSpread)
 * Every guard is deterministic; a failed guard returns { ok: false, reason }.
 */
export function priceAsk({ fair, spot, halfSpread, inventoryUnits = 0, skewPerUnit = 0.01, maxSkew = 0.1, floorFrac = 1e-4, capFrac = 1 }) {
  if (!Number.isFinite(fair) || !(fair >= 0)) return { ok: false, reason: `bad fair value ${fair}` };
  if (!(spot > 0) || !Number.isFinite(spot)) return { ok: false, reason: `bad spot ${spot}` };
  if (!(halfSpread >= 0 && halfSpread < 0.5)) return { ok: false, reason: `bad half-spread ${halfSpread}` };
  const skew = Math.max(-maxSkew, Math.min(maxSkew, -skewPerUnit * inventoryUnits));
  const mid = fair * (1 + skew);
  let ask = mid * (1 + halfSpread);
  const floor = spot * floorFrac; // Smile's own Ask floor: 1 bp of spot per unit
  if (ask < floor) ask = floor;
  if (ask > spot * capFrac) return { ok: false, reason: `ask ${ask.toFixed(2)} above cap ${(spot * capFrac).toFixed(2)}` };
  return { ok: true, mid, ask, skew };
}

/** USD per unit -> USDC (6 dec) per 1e18 units, rounded up (the agent never undercharges). */
export const usdToPremiumPerUnit = (usd) => BigInt(Math.ceil(usd * 1e6));

/** Strike in USD -> WAD bigint. */
export const strikeWad = (usd) => BigInt(Math.round(usd)) * 10n ** 18n;

/** JSON-safe copy of a quote (bigints as decimal strings). */
export const quoteToJson = (q) => Object.fromEntries(Object.entries(q).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
export const quoteFromJson = (q) => ({
  authId: BigInt(q.authId),
  strike: BigInt(q.strike),
  maxAmount: BigInt(q.maxAmount),
  premiumPerUnit: BigInt(q.premiumPerUnit),
  ttl: BigInt(q.ttl),
  nonce: BigInt(q.nonce),
});

// BookVault (Fix 4) quotes: EIP712("Smile Book", "1") and
// Quote(address writer,uint256 expiry,uint256 strike,bool isCall,uint256 maxAmount,uint256 premiumPerUnit,uint256 ttl,uint256 nonce).
export const BOOK_TYPES = {
  Quote: [
    { name: "writer", type: "address" },
    { name: "expiry", type: "uint256" },
    { name: "strike", type: "uint256" },
    { name: "isCall", type: "bool" },
    { name: "maxAmount", type: "uint256" },
    { name: "premiumPerUnit", type: "uint256" },
    { name: "ttl", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};

export const bookDomain = (chainId, verifyingContract) => ({ name: "Smile Book", version: "1", chainId, verifyingContract });

export async function signBookQuote(account, domain, quote) {
  return account.signTypedData({ domain, types: BOOK_TYPES, primaryType: "Quote", message: quote });
}
