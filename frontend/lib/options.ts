// Options strategy engine for the payoff builder.
//
// Valuation approach (T+0 curve, expiry-payoff-as-t-minus-minT, strategy
// value = Σ Black-Scholes leg values, P&L = value(x) − entry value) adapted
// from react-option-charts © Adam Hwang, MIT licensed:
//   https://github.com/adamhwang/react-option-charts
// Pricing/greeks via the MIT `black-scholes` and `greeks` packages.
//
// Entry premiums intentionally use the SAME pricing the on-chain SwapVM
// instruction quotes (SmileMath.sol: Black-Scholes at the parametric smile σ,
// with the contracts' exact ln(K/S), Abramowitz-Stegun normal CDF and Ask
// floor), so the builder's cost basis matches what `vault.buy()` actually
// charges. test/BlackScholes.t.sol (test_smilePrice_matchesFrontendMirror)
// pins the chain to this file's formula to under 1e-12 USD on wing options.
// Deployments recorded before that change still charge the old formula; see
// PricingModel below.

import { blackScholes } from "black-scholes";
import { getDelta, getGamma, getTheta, getVega } from "greeks";

export const RISK_FREE_RATE = 0; // protocol premium model carries no rate term

// ── Protocol smile (mirrors SmileMath.sol / OptionPricingEngine) ─────────────

export const SIGMA_GLOBAL = 0.8;
export const ALPHA = 2.0;
export const BETA = 0.0;

export type SmileParams = { sigma: number; alpha: number; beta: number };
export const DEFAULT_SMILE: SmileParams = { sigma: SIGMA_GLOBAL, alpha: ALPHA, beta: BETA };

/** σ_strike = σ_tenor · max(0.1, 1 + α·ln(K/S)² + β·ln(K/S)) — SmileMath.smileVol. */
export function smileSigma(spot: number, strike: number, p: SmileParams = DEFAULT_SMILE): number {
  const lnKS = Math.log(strike / spot);
  const multiplier = Math.max(0.1, 1 + p.alpha * lnKS * lnKS + p.beta * lnKS);
  return p.sigma * multiplier;
}

// ── Trader-native surface quotes (ATM vol / risk reversal / butterfly) ───────
//
// The α/β smile above is exactly the "level / skew / curvature" decomposition
// every options desk uses, so we can re-express it in the three numbers vol
// traders actually quote — no new model, just the standard dictionary:
//
//   ATM vol        — the market's price for movement itself, regardless of
//                    direction. σ·√t of it is the "expected move" by expiry:
//                    the size of drift the premium is charging for.
//   Risk reversal  — 25Δ call vol minus 25Δ put vol: which DIRECTION costs
//     (RR)           more. Negative = downside insurance is pricier (crash
//                    fear); positive = upside chasing is pricier.
//   Butterfly      — average 25Δ wing vol minus ATM vol: how much EXTRA a
//     (BF)           big move costs vs a small one. The market's fat-tails
//                    charge; zero would mean it believes in perfect bell
//                    curves.
//
// "25Δ" (25-delta) just names the reference strikes: the OTM call and OTM put
// that each have ~25% probability of finishing in the money — near-universal
// convention for where to measure the wings.
//
// Values are computed by evaluating the actual smile at the actual 25Δ
// strikes (not a Taylor approximation), so they are exactly what the on-chain
// instruction charges at those strikes.

export interface SurfaceQuotes {
  /** ATM implied vol (annualized, e.g. 0.8 = 80%). */
  atmVol: number;
  /** Expected move by expiry as a fraction of spot: atmVol·√t. */
  expectedMovePct: number;
  /** 25Δ risk reversal: σ(25Δ call) − σ(25Δ put). Sign = which side costs more. */
  rr25: number;
  /** 25Δ butterfly: mean 25Δ wing vol − ATM vol. The fat-tails premium. */
  bf25: number;
  /** The reference strikes the wings were measured at. */
  k25call: number;
  k25put: number;
}

export function surfaceQuotes(spot: number, tYears: number): SurfaceQuotes {
  const atmVol = smileSigma(spot, spot);
  const k25call = strikeForDelta(spot, 0.25, true, tYears);
  const k25put = strikeForDelta(spot, 0.25, false, tYears);
  const volC = smileSigma(spot, k25call);
  const volP = smileSigma(spot, k25put);
  return {
    atmVol,
    expectedMovePct: atmVol * Math.sqrt(Math.max(tYears, 0)),
    rr25: volC - volP,
    bf25: (volC + volP) / 2 - atmVol,
    k25call,
    k25put,
  };
}

// ── Pricing model per deployment ─────────────────────────────────────────────

/**
 * The formula a deployment's contracts charge. "black-scholes" is SmileMath
 * since Fix 1, so every deploy from this tree (Anvil included). "legacy" is
 * what contracts deployed before Fix 1 still run: intrinsic +
 * S·σ·√T·min(S,K)/max(S,K), about 2.5x Black-Scholes at the money and far
 * more in short-dated wings. config/wagmi.ts maps each recorded deployment
 * to its model. In the browser, setActiveChainId sets the connected chain's
 * model here; server code (the copilot) passes `pricingModelFor(chainId)`
 * explicitly, since one server answers every chain.
 */
export type PricingModel = "black-scholes" | "legacy";

let activeModel: PricingModel = "black-scholes";
export function setActivePricingModel(model: PricingModel) { activeModel = model; }
export function activePricingModel(): PricingModel { return activeModel; }

/**
 * Ask floor per unit as a fraction of spot (SmileMath.MIN_ASK_SPOT_DIVISOR =
 * 10,000: 1 bp, $0.30 at S = 3,000). Black-Scholes deployments only; the
 * legacy formula never prices near zero and its contracts have no floor.
 */
export const MIN_ASK_FRACTION_OF_SPOT = 1e-4;

/**
 * Per-unit premium in USD before the vault's spread and fee: the Bid side
 * of SmileMath.premium. Under "black-scholes" it mirrors BlackScholes.price:
 * r = 0 at the smile σ, T in years (days / 365). The call is
 * S·N(d1) − K·N(d2) floored at intrinsic; the put is call − S + K (exact
 * parity, as on-chain). Below σ·√T = 1e-12 the option is worth intrinsic;
 * σ·√T is capped at 100, where the call is already worth S. Under "legacy"
 * it is the pre-Fix-1 formula (see PricingModel). The Ask is protocolAsk.
 */
export function protocolPremium(
  spot: number,
  strike: number,
  isCall: boolean,
  tYears: number,
  p: SmileParams = DEFAULT_SMILE,
  model: PricingModel = activeModel
): number {
  const callIntrinsic = Math.max(spot - strike, 0);
  const putIntrinsic = Math.max(strike - spot, 0);
  const sigma = smileSigma(spot, strike, p);
  if (model === "legacy") {
    const moneyFactor = Math.min(spot, strike) / Math.max(spot, strike);
    const timeValue = spot * sigma * Math.sqrt(Math.max(tYears, 0)) * moneyFactor;
    return (isCall ? callIntrinsic : putIntrinsic) + timeValue;
  }
  const v = Math.min(sigma * Math.sqrt(Math.max(tYears, 0)), 100);
  if (!(v >= 1e-12) || spot <= 0 || strike <= 0) return isCall ? callIntrinsic : putIntrinsic;
  const d1 = (Math.log(spot / strike) + (v * v) / 2) / v;
  const call = Math.max(spot * normCdf(d1) - strike * normCdf(d1 - v), callIntrinsic);
  return isCall ? call : call - spot + strike;
}

/**
 * Per-unit Ask in USD before the vault's spread and fee: protocolPremium
 * lifted to the SmileMath Ask floor (1 bp of spot) on Black-Scholes
 * deployments, so a short-dated far out-of-the-money option shows the
 * $0.30 it costs, not $0.00.
 */
export function protocolAsk(
  spot: number,
  strike: number,
  isCall: boolean,
  tYears: number,
  p: SmileParams = DEFAULT_SMILE,
  model: PricingModel = activeModel
): number {
  const premium = protocolPremium(spot, strike, isCall, tYears, p, model);
  return model === "black-scholes" ? Math.max(premium, spot * MIN_ASK_FRACTION_OF_SPOT) : premium;
}

// ── Delta-targeted strike selection (S9 one-click income) ────────────────────

/**
 * Strike whose Black-Scholes |delta| equals `targetAbsDelta`, under the same
 * smile-adjusted σ the on-chain instruction quotes. Calls: delta falls as K
 * rises; puts: |delta| falls as K falls — both monotone, so bisection is safe.
 * Thetagang presets are expressed in delta ("sell the 15Δ call") because
 * delta ≈ P(expiring ITM): the knob users actually reason with.
 */
export function strikeForDelta(
  spot: number,
  targetAbsDelta: number,
  isCall: boolean,
  tYears: number
): number {
  const type = isCall ? "call" : "put";
  const absDelta = (k: number) =>
    Math.abs(getDelta(spot, k, Math.max(tYears, 1e-4), smileSigma(spot, k), RISK_FREE_RATE, type));
  // |delta| decreases as the strike moves OTM for both sides.
  let nearMoney = spot;
  let farOtm = isCall ? spot * 3 : spot * 0.2;
  for (let i = 0; i < 60; i++) {
    const mid = (nearMoney + farOtm) / 2;
    if (absDelta(mid) > targetAbsDelta) nearMoney = mid;
    else farOtm = mid;
  }
  return (nearMoney + farOtm) / 2;
}

/** Round a strike to the protocol's UI convention ($50 increments). */
export const roundStrike = (k: number) => Math.max(50, Math.round(k / 50) * 50);

// ── Leg & strategy model ─────────────────────────────────────────────────────

export interface BuilderLeg {
  direction: "buy" | "sell";
  isCall: boolean;
  strike: number;
  amount: number;
  /** Days to expiry; defaults to 30 when omitted (legacy legs). */
  expiryDays?: number;
}

export const DEFAULT_DTE = 30;

const dte = (leg: BuilderLeg) => leg.expiryDays ?? DEFAULT_DTE;
const sign = (leg: BuilderLeg) => (leg.direction === "buy" ? 1 : -1);

/** A leg's per-unit entry premium: a buy pays the Ask, a sell receives the Bid. */
export function legPremium(leg: BuilderLeg, spot: number, model: PricingModel = activeModel): number {
  const price = leg.direction === "buy" ? protocolAsk : protocolPremium;
  return price(spot, leg.strike, leg.isCall, dte(leg) / 365, DEFAULT_SMILE, model);
}

/** Entry cost (debit > 0, credit < 0) at the protocol's quoted premiums. */
export function entryCost(legs: BuilderLeg[], spot: number, model: PricingModel = activeModel): number {
  return legs.reduce((sum, leg) => sum + sign(leg) * leg.amount * legPremium(leg, spot, model), 0);
}

/**
 * Strategy value at underlying `x` after `elapsedDays`.
 * Remaining t ≤ 0 collapses a leg to intrinsic — so evaluating at the
 * nearest expiry (elapsed = min DTE) yields the classic payoff diagram while
 * longer-dated legs keep their remaining time value (calendars work).
 */
export function strategyValue(legs: BuilderLeg[], x: number, elapsedDays: number): number {
  return legs.reduce((sum, leg) => {
    const tRem = (dte(leg) - elapsedDays) / 365;
    const type = leg.isCall ? "call" : "put";
    const value =
      tRem <= 0
        ? leg.isCall
          ? Math.max(x - leg.strike, 0)
          : Math.max(leg.strike - x, 0)
        : blackScholes(x, leg.strike, tRem, smileSigma(x, leg.strike), RISK_FREE_RATE, type);
    return sum + sign(leg) * leg.amount * (value || 0);
  }, 0);
}

// ── P&L series, breakevens, stats ────────────────────────────────────────────

export interface PnlPoint {
  s: number;
  expiry: number; // P&L at nearest expiry
  now: number;    // P&L today (T+0 curve)
  mid: number;    // P&L halfway to the nearest expiry
}

export function pnlSeries(
  legs: BuilderLeg[],
  spot: number,
  points = 200,
  model: PricingModel = activeModel
): PnlPoint[] {
  const cost = entryCost(legs, spot, model);
  const minDte = Math.min(...legs.map(dte));
  const lo = spot * 0.6;
  const hi = spot * 1.4;
  return Array.from({ length: points }, (_, i) => {
    const s = lo + ((hi - lo) * i) / (points - 1);
    return {
      s: Math.round(s),
      expiry: round2(strategyValue(legs, s, minDte) - cost),
      now: round2(strategyValue(legs, s, 0) - cost),
      mid: round2(strategyValue(legs, s, minDte / 2) - cost),
    };
  });
}

/**
 * OptionStrat-style P&L matrix: rows are underlying prices, columns are
 * calendar days from today to the nearest expiry. Each cell is the
 * strategy's P&L if the underlying is at that price on that day.
 */
export function pnlMatrix(
  legs: BuilderLeg[],
  spot: number,
  rows = 15,
  cols = 8,
  model: PricingModel = activeModel
): { prices: number[]; days: number[]; pnl: number[][] } {
  const cost = entryCost(legs, spot, model);
  const minDte = Math.min(...legs.map(dte));
  const prices = Array.from({ length: rows }, (_, i) => Math.round(spot * (1.3 - (0.6 * i) / (rows - 1))));
  const days = Array.from({ length: cols }, (_, j) => Math.round((minDte * j) / (cols - 1)));
  const pnl = prices.map((p) => days.map((d) => round2(strategyValue(legs, p, d) - cost)));
  return { prices, days, pnl };
}

/**
 * What a writer locks on Smile for each sell leg of the strategy, per unit:
 * naked (the main vault), netted if the same-type long leg caps the loss
 * (SpreadVault, S12), and margined for puts (MarginVault, S13 — intrinsic
 * plus a 50% buffer of spot, capped at the strike).
 */
/** A sell leg that pairs with a long into a credit spread writable on the Spreads tab. */
export interface SpreadPrefill {
  isCall: boolean;
  k1: number; // lower strike
  k2: number; // higher strike
  units: number;
}

export interface WriterCollateralRow {
  leg: BuilderLeg;
  naked: string;
  netted: string | null;
  margined: string | null;
  /** Present when this sell leg has a matching long → a writable credit spread. */
  spread: SpreadPrefill | null;
  /** True when the paired long is on the debit side (a long call BELOW a short
   * call, or a long put ABOVE a short put): the structure is a bought debit
   * spread, not a written credit spread, so there's no writer collateral. */
  debit: boolean;
}

/**
 * What a writer locks per unit for each sell leg, per vault, in the collateral
 * token of the connected chain. On a USDC-native chain (Arc, chainId 5042002)
 * the SpreadVault is cash-settled, so a call credit spread escrows USDC, not
 * WETH; the main vault's naked covered call still needs the asset itself, a
 * WETH stand-in on Arc since the chain has no ether.
 */
export function writerCollateral(legs: BuilderLeg[], spot: number, chainId?: number): WriterCollateralRow[] {
  const usdcNative = chainId === 5042002; // Arc testnet
  return legs
    .filter((l) => l.direction === "sell")
    .map((leg): WriterCollateralRow => {
      const longs = legs.filter((l) => l.direction === "buy" && l.isCall === leg.isCall && l.amount >= leg.amount);
      let netted: string | null = null;
      let spread: SpreadPrefill | null = null;
      let debit = false;
      const units = leg.amount || 1;
      if (leg.isCall) {
        const cap = longs.filter((l) => l.strike > leg.strike).sort((a, b) => a.strike - b.strike)[0];
        if (cap) {
          // Cash-settled on Arc: K2−K1 USDC. Otherwise (K2−K1)/K2 WETH.
          netted = usdcNative
            ? `$${(cap.strike - leg.strike).toLocaleString()} USDC`
            : `${((cap.strike - leg.strike) / cap.strike).toFixed(4)} WETH`;
          spread = { isCall: true, k1: leg.strike, k2: cap.strike, units };
        } else if (longs.some((l) => l.strike < leg.strike)) {
          // A long call BELOW the short → bull call spread (a bought debit spread).
          debit = true;
        }
      } else {
        const cap = longs.filter((l) => l.strike < leg.strike).sort((a, b) => b.strike - a.strike)[0];
        if (cap) {
          netted = `$${(leg.strike - cap.strike).toLocaleString()} USDC`;
          spread = { isCall: false, k1: cap.strike, k2: leg.strike, units };
        } else if (longs.some((l) => l.strike > leg.strike)) {
          // A long put ABOVE the short → bear put spread (a bought debit spread).
          debit = true;
        }
      }
      const naked = leg.isCall
        ? (usdcNative ? "1 WETH (mock on Arc)" : "1 WETH")
        : `$${leg.strike.toLocaleString()} USDC`;
      const margined = leg.isCall ? null : `$${Math.min(leg.strike, Math.max(leg.strike - spot, 0) + spot * 0.5).toLocaleString(undefined, { maximumFractionDigits: 0 })} USDC`;
      return { leg, naked, netted, margined, spread, debit };
    });
}

const round2 = (v: number) => Math.round(v * 100) / 100;

export function breakevens(data: PnlPoint[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < data.length; i++) {
    const a = data[i - 1];
    const b = data[i];
    if (a.expiry === 0 || a.expiry * b.expiry < 0) {
      const t = a.expiry === 0 ? 0 : -a.expiry / (b.expiry - a.expiry);
      out.push(a.s + t * (b.s - a.s));
    }
  }
  return out;
}

export interface StrategyStats {
  cost: number;              // debit (+) or credit (−)
  maxProfit: number | null;  // null = unlimited
  maxLoss: number | null;    // null = unlimited
  pop: number;               // probability of profit at expiry (lognormal, ATM σ)
  greeks: { delta: number; gamma: number; theta: number; vega: number };
}

export function strategyStats(
  legs: BuilderLeg[],
  spot: number,
  data: PnlPoint[],
  model: PricingModel = activeModel
): StrategyStats {
  const cost = entryCost(legs, spot, model);
  const first = data[0];
  const last = data[data.length - 1];

  // Unbounded tails: if the expiry P&L is still rising/falling at the edges,
  // profit/loss is unlimited in that direction.
  const leftSlope = data[1].expiry - first.expiry;
  const rightSlope = last.expiry - data[data.length - 2].expiry;
  let maxProfit: number | null = Math.max(...data.map((d) => d.expiry));
  let maxLoss: number | null = Math.min(...data.map((d) => d.expiry));
  if ((rightSlope > 1e-9 && last.expiry >= maxProfit!) || (leftSlope < -1e-9 && first.expiry >= maxProfit!)) maxProfit = null;
  if ((rightSlope < -1e-9 && last.expiry <= maxLoss!) || (leftSlope > 1e-9 && first.expiry <= maxLoss!)) maxLoss = null;

  // Net greeks at current spot (per-1%-IV vega, per-day theta).
  const g = legs.reduce(
    (acc, leg) => {
      const t = Math.max(dte(leg), 0.01) / 365;
      const v = smileSigma(spot, leg.strike);
      const type = leg.isCall ? "call" : "put";
      const q = sign(leg) * leg.amount;
      acc.delta += q * getDelta(spot, leg.strike, t, v, RISK_FREE_RATE, type);
      acc.gamma += q * getGamma(spot, leg.strike, t, v, RISK_FREE_RATE);
      acc.theta += q * getTheta(spot, leg.strike, t, v, RISK_FREE_RATE, type);
      acc.vega += q * getVega(spot, leg.strike, t, v, RISK_FREE_RATE);
      return acc;
    },
    { delta: 0, gamma: 0, theta: 0, vega: 0 }
  );

  return { cost, maxProfit, maxLoss, pop: probabilityOfProfit(legs, spot, data), greeks: g };
}

/**
 * P(profit at nearest expiry) under a lognormal terminal distribution with
 * the ATM smile σ — the same simplification OptionStrat-style tools make.
 */
function probabilityOfProfit(legs: BuilderLeg[], spot: number, data: PnlPoint[]): number {
  const minDte = Math.min(...legs.map(dte));
  const t = Math.max(minDte, 0.01) / 365;
  const sigma = smileSigma(spot, spot) * Math.sqrt(t);

  // P(S_T <= x) for lognormal centered on spot (zero drift, matching r = 0).
  const cdf = (x: number) => normCdf((Math.log(x / spot) + (sigma * sigma) / 2) / sigma);

  // Sum the probability mass of each profitable region between breakevens.
  let pop = 0;
  let profitable = data[0].expiry > 0;
  let prev = 0; // CDF at the previous boundary (0 at the left tail)
  for (const be of [...breakevens(data), Infinity]) {
    const cdfAt = be === Infinity ? 1 : cdf(be);
    if (profitable) pop += cdfAt - prev;
    prev = cdfAt;
    profitable = !profitable;
  }
  return Math.min(Math.max(pop, 0), 1);
}

/**
 * Standard normal CDF, Abramowitz & Stegun 26.2.17 (max abs error 7.5e-8) —
 * the same approximation BlackScholes.normCdf uses on-chain, including
 * N(0) = 0.5 exactly and |x| clamped at 40, so protocolPremium matches the
 * chain to float precision (at every strike: the chain's ln(K/S) is exact
 * too) rather than to the approximation's error.
 */
export function normCdf(x: number): number {
  if (x === 0) return 0.5;
  if (x >= 40) return 1;
  if (x <= -40) return 0;
  const b = [0.31938153, -0.356563782, 1.781477937, -1.821255978, 1.330274429];
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (b[0] + t * (b[1] + t * (b[2] + t * (b[3] + t * b[4]))));
  const nd = (1 / Math.sqrt(2 * Math.PI)) * Math.exp((-x * x) / 2) * poly;
  return x >= 0 ? 1 - nd : nd;
}
