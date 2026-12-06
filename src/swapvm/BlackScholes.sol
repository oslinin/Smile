// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Black-Scholes price and delta for European options, r = 0, in WAD
/// fixed point, and the quote built on them (Ask floor and half-spread).
/// `price` and `quote` are EXTERNAL on purpose: the library is deployed once
/// and linked, so every caller carries only a DELEGATECALL stub instead of
/// the math (the main vault had 212 bytes of EIP-170 headroom before this).
///
///   call = S * N(d1) - K * N(d2)
///   d1   = (ln(S/K) + v^2 / 2) / v,   d2 = d1 - v,   v = sigma * sqrt(T)
///   put  = call - S + K          (put-call parity, exact in wei)
///
/// T = timeToExpiry / 365 days, the same convention SmileMath has always used.
///
/// Accuracy. ln and exp are computed to ~1e-18 absolute (series summed in
/// 1e36 fixed point, then rounded to WAD). N(x) is Abramowitz & Stegun
/// 26.2.17, absolute error <= 7.5e-8, so a price is within 7.5e-8 * (S + K)
/// of the exact Black-Scholes value plus WAD rounding; test/BlackScholes.t.sol
/// checks 2e-7 * (S + K) against an off-chain reference grid.
library BlackScholes {
    uint256 internal constant WAD = 1e18;
    int256 internal constant IWAD = 1e18;
    /// ln and exp run their series in 1e36 fixed point, then round to WAD.
    uint256 internal constant E36 = 1e36;
    uint256 internal constant E36_HALF_WAD = 5e17;
    /// Series stop once a term is below 1e-20 (1e16 at 1e36 scale), 50x
    /// under the WAD rounding step, so the dropped tail is invisible in WAD.
    uint256 internal constant SERIES_EPS = 1e16;

    /// ln(2) scaled by 1e36, so k * ln2 keeps full WAD precision for large k.
    int256 internal constant LN2_E36 = 693147180559945309417232121458176568;
    /// ln(2) in WAD.
    int256 internal constant LN2 = 693147180559945309;
    /// 1/sqrt(2) in WAD, the lower edge of ln's reduction interval.
    uint256 internal constant INV_SQRT2 = 707106781186547524;
    /// 1/sqrt(2*pi) in WAD.
    uint256 internal constant INV_SQRT_2PI = 398942280401432678;

    // Abramowitz & Stegun 26.2.17 constants, WAD.
    uint256 internal constant AS_P = 231641900000000000;
    int256 internal constant AS_B1 = 319381530000000000;
    int256 internal constant AS_B2 = -356563782000000000;
    int256 internal constant AS_B3 = 1781477937000000000;
    int256 internal constant AS_B4 = -1821255978000000000;
    int256 internal constant AS_B5 = 1330274429000000000;

    /// |d| beyond this: N(d) is 0 or 1 to far below WAD resolution.
    uint256 internal constant D_CLAMP = 40e18;
    /// exp(x) < 0.5e-18 for x below this, so it floors to 0 in WAD.
    int256 internal constant EXP_MIN = -42e18;
    /// exp(x) for x above this would overflow the 2^k scaling.
    int256 internal constant EXP_MAX = 135e18;

    /// sigma * sqrt(T) below 1e-12: the time value is under 1e-12 * S, so the
    /// option is worth its intrinsic value (and d1 = ln(S/K) / v is unsafe).
    uint256 internal constant MIN_VOL = 1e6;
    /// sigma * sqrt(T) above 100: N(d1) = 1 and N(d2) = 0 already, so the
    /// call is worth S. Capping v keeps v * v far from overflow.
    uint256 internal constant MAX_VOL = 100e18;

    /// Ask floor divisor: the Ask is at least spot / 10_000 per unit (see
    /// SmileMath.MIN_ASK_SPOT_DIVISOR for why).
    uint256 internal constant MIN_ASK_SPOT_DIVISOR = 10_000;
    /// Half-spread scale: 1e4 bps = 100%.
    uint256 internal constant BPS = 1e4;
    /// Hard cap on the half-spread: quotes never widen past 20%.
    uint256 internal constant MAX_HALF_SPREAD_BPS = 2000;

    error LnZero();
    error ExpOverflow();

    /// @notice Black-Scholes value of one option unit and its |delta|.
    /// @param spot S in WAD USD.
    /// @param strike K in WAD USD.
    /// @param timeToExpiry seconds; T = timeToExpiry / 365 days.
    /// @param sigma annualized volatility in WAD (0.8e18 = 80%).
    /// @param isCall true for a call, false for a put.
    /// @return priceWad per-unit price in WAD USD, never below intrinsic value.
    /// @return deltaWad |delta| in WAD: N(d1) for a call, 1 - N(d1) for a put.
    /// At T = 0, sigma = 0 or a vanishing sigma * sqrt(T): intrinsic value,
    /// delta 1e18 in the money and 0 otherwise.
    function price(uint256 spot, uint256 strike, uint256 timeToExpiry, uint256 sigma, bool isCall)
        external
        pure
        returns (uint256 priceWad, uint256 deltaWad)
    {
        return _price(spot, strike, timeToExpiry, sigma, isCall);
    }

    /// @notice The quoted premium of one option unit: the Black-Scholes
    /// value with the Ask floor and the half-spread applied, Ask when
    /// `isBuy`, Bid otherwise. Every pricing path quotes through here (the
    /// SwapVM instruction, the main vault's puts and SmilePremiumLib, via
    /// SmileMath), so they share one rule and none of them inlines it.
    ///
    ///   price = Black-Scholes value; on the Ask, lifted to spot / 10_000
    ///           (the Ask floor) and rounded up 1 wei
    ///   half  = min(MAX_HALF_SPREAD_BPS, max(spreadBps, floor) + confSpreadBps)
    ///   Ask   = ceil(price * (1e4 + half) / 1e4)
    ///   Bid   = floor(price * (1e4 - half) / 1e4)
    ///
    /// spreadBps (R3/R4) is the caller's base half-spread plus its oracle-age
    /// slope. floor (F2c) = ceil(delta * deviationBps * spot / price) bps:
    /// an oracle that only posts after a deviationBps move can lag spot by
    /// that much with no on-chain signal, which moves the option by up to
    /// delta * deviationBps * spot; at this half-spread the edge
    /// price * half / 1e4 covers it, on the Ask and on the Bid. It is 0 when
    /// deviationBps or price is 0 (a Bid of 0 has nothing to widen; the Ask
    /// is never 0). confSpreadBps (F2f) is k times the quoting oracle's
    /// confidence band (SmileMath.readConfSpreadBps), added on top.
    ///
    /// The 20% cap wins over the floor. Short-dated options slightly out of
    /// the money need more than 20% (delta * spot / price above 40 at
    /// deviationBps = 50): at S = 3,000 a 1-day K = 3,300 call needs about
    /// 34% and a 1-day K = 2,700 put about 33%, so their edge stays below
    /// the move the oracle can hide. From 7 days out the floor fits under
    /// the cap for strikes 2,400 to 3,600 (test/OracleSpread.t.sol).
    /// SpreadVault does not use this floor: it quotes its legs with
    /// deviationBps = 0 and adds one edge sized from the structure's net
    /// delta instead.
    /// @param spreadBps base + staleness half-spread, bps.
    /// @param deviationBps largest spot move the quoting oracle can hide, bps
    /// (50 for Chainlink ETH/USD; 0 for fresh Pyth prices).
    /// @param confSpreadBps k * confidence band, bps (0 without a band).
    function quote(
        uint256 spot,
        uint256 strike,
        uint256 timeToExpiry,
        uint256 sigma,
        bool isCall,
        bool isBuy,
        uint256 spreadBps,
        uint256 deviationBps,
        uint256 confSpreadBps
    ) external pure returns (uint256 premiumWad) {
        uint256 deltaWad;
        (premiumWad, deltaWad) = _price(spot, strike, timeToExpiry, sigma, isCall);
        if (isBuy) {
            uint256 minAsk = spot / MIN_ASK_SPOT_DIVISOR;
            premiumWad = (premiumWad > minAsk ? premiumWad : minAsk) + 1;
        }

        uint256 half = spreadBps;
        if (deviationBps != 0 && premiumWad != 0) {
            uint256 floorBps = Math.mulDiv(deltaWad * deviationBps, spot, premiumWad * WAD, Math.Rounding.Ceil);
            if (floorBps > half) half = floorBps;
        }
        half += confSpreadBps;
        if (half > MAX_HALF_SPREAD_BPS) half = MAX_HALF_SPREAD_BPS;
        if (half != 0) {
            premiumWad = isBuy
                ? Math.ceilDiv(premiumWad * (BPS + half), BPS)
                : (premiumWad * (BPS - half)) / BPS;
        }
    }

    function _price(uint256 spot, uint256 strike, uint256 timeToExpiry, uint256 sigma, bool isCall)
        private
        pure
        returns (uint256 priceWad, uint256 deltaWad)
    {
        uint256 callIntrinsic = spot > strike ? spot - strike : 0;

        uint256 v;
        if (timeToExpiry != 0 && sigma != 0 && spot != 0 && strike != 0) {
            // sqrt(T) in WAD = sqrt(T_seconds / 365d * 1e36), floored once.
            uint256 sqrtT = Math.sqrt((timeToExpiry * WAD * WAD) / 365 days);
            v = Math.mulDiv(sigma, sqrtT, WAD);
        }
        if (v < MIN_VOL) {
            if (isCall) return (callIntrinsic, spot > strike ? WAD : 0);
            return (strike > spot ? strike - spot : 0, strike > spot ? WAD : 0);
        }
        if (v > MAX_VOL) v = MAX_VOL;

        int256 iv = int256(v);
        int256 d1 = ((ln(spot) - ln(strike)) * IWAD + (iv * iv) / 2) / iv;
        uint256 n1 = normCdf(d1);
        uint256 n2 = normCdf(d1 - iv);

        // Floors S*N(d1) and K*N(d2) separately; the clamp below keeps the
        // result at or above intrinsic whatever the CDF error does.
        int256 callRaw = int256(Math.mulDiv(spot, n1, WAD)) - int256(Math.mulDiv(strike, n2, WAD));
        uint256 call = callRaw > int256(callIntrinsic) ? uint256(callRaw) : callIntrinsic;

        if (isCall) return (call, n1);
        // Parity: call >= S - K, so call + K - S cannot underflow, and the
        // put inherits put >= max(K - S, 0) from the call's clamp.
        return (call + strike - spot, WAD - n1);
    }

    /// @notice {ln} as an EXTERNAL entry point, for SmileMath.smileVol's
    /// ln(K/S): linked callers carry a DELEGATECALL stub instead of the
    /// series (the main vault and MarginVault are near EIP-170).
    function lnWad(uint256 x) external pure returns (int256) {
        return ln(x);
    }

    /// @notice Natural log: ln(x / 1e18) in WAD, for any x > 0.
    /// Reduces x = m * 2^k with m in [1/sqrt2, sqrt2), then
    /// ln(m) = 2 * atanh(u) = 2 * (u + u^3/3 + u^5/5 + ...), u = (m-1)/(m+1),
    /// |u| <= 0.172, summed in 1e36 fixed point until a term is below 1e-20
    /// (~12 terms), then rounded to WAD.
    function ln(uint256 x) internal pure returns (int256) {
        if (x == 0) revert LnZero();
        // Every product below is bounded (|u| <= 0.172e36, |k| <= 256), far
        // inside int256/uint256, so the arithmetic runs unchecked.
        unchecked {
            // 2^59 <= x / 2^k < 2^60, i.e. m in [0.576, 1.153) WAD.
            int256 k = int256(Math.log2(x)) - 59;
            uint256 m = _shift(x, k);
            if (m < INV_SQRT2) {
                k -= 1;
                m = _shift(x, k); // re-shift from x, not m << 1, to keep the low bit
            }
            // atanh is odd: sum the series on |u| in 1e36 fixed point, sign after.
            bool neg = m < WAD;
            uint256 du = neg ? WAD - m : m - WAD;
            uint256 u = (du * E36) / (m + WAD); // |u| <= 0.1716e36
            uint256 u2 = (u * u) / E36;
            uint256 term = u;
            uint256 sum = u;
            for (uint256 n = 3; ; n += 2) {
                term = (term * u2) / E36;
                uint256 step = term / n;
                if (step < SERIES_EPS) break;
                sum += step;
            }
            int256 s = neg ? -int256(sum) : int256(sum);
            return _roundE36(2 * s + k * LN2_E36);
        }
    }

    /// @notice e^x in WAD for x in WAD. Returns 0 below -42 (underflow);
    /// reverts above 135 (overflow). Reduces x = k * ln2 + r, |r| <= ~ln2 / 2,
    /// sums the Taylor series of e^r in 1e36 fixed point until the next term
    /// is below 1e-20 (~16 terms), then scales by 2^k and rounds to WAD.
    function exp(int256 x) internal pure returns (uint256) {
        if (x < EXP_MIN) return 0;
        if (x > EXP_MAX) revert ExpOverflow();
        // x in [-42, 135] bounds every product below (|r| <= 0.35e36,
        // |term| <= 1e36), so the arithmetic runs unchecked.
        unchecked {
            // k = round(x / ln2), half away from zero.
            int256 k = (x >= 0 ? x + LN2 / 2 : x - LN2 / 2) / LN2;
            int256 r = x * IWAD - k * LN2_E36; // 1e36 fixed point
            int256 term = int256(E36);
            int256 sum = term;
            for (int256 n = 1; ; ++n) {
                term = (term * r) / (n * int256(E36));
                if (term < int256(SERIES_EPS) && term > -int256(SERIES_EPS)) break;
                sum += term;
            }
            uint256 s = uint256(sum);
            if (k >= 0) return ((s + E36_HALF_WAD) / WAD) << uint256(k);
            return ((s >> uint256(-k)) + E36_HALF_WAD) / WAD;
        }
    }

    /// @notice Standard normal CDF N(x), x and result in WAD.
    /// Abramowitz & Stegun 26.2.17 for x >= 0:
    ///   N(x) = 1 - phi(x) * (b1 t + b2 t^2 + b3 t^3 + b4 t^4 + b5 t^5),
    ///   t = 1 / (1 + p x),  phi(x) = e^(-x^2/2) / sqrt(2 pi),
    /// max absolute error 7.5e-8; N(-x) = 1 - N(x), so N(x) + N(-x) is 1e18
    /// exactly (N(0) is 0.5 exactly, not the series' 0.5 + 1e-9). |x| is
    /// clamped at 40.
    function normCdf(int256 x) internal pure returns (uint256) {
        if (x == 0) return WAD / 2;
        bool neg = x < 0;
        uint256 a = neg ? (x == type(int256).min ? D_CLAMP : uint256(-x)) : uint256(x);
        if (a >= D_CLAMP) return neg ? 0 : WAD;

        // a < 40e18, t in (0, 1e18], |poly| < 2e18: every product is
        // bounded, so the arithmetic runs unchecked.
        unchecked {
            int256 t = int256((WAD * WAD) / (WAD + (AS_P * a) / WAD));
            int256 poly = AS_B5;
            poly = AS_B4 + (poly * t) / IWAD;
            poly = AS_B3 + (poly * t) / IWAD;
            poly = AS_B2 + (poly * t) / IWAD;
            poly = AS_B1 + (poly * t) / IWAD;
            poly = (poly * t) / IWAD;
            if (poly <= 0) return neg ? 0 : WAD; // not reached for t in (0, 1]

            // a * a / 2 < 8e38; below -42 exp returns 0 without a series.
            uint256 pdf = (exp(-int256((a * a) / (2 * WAD))) * INV_SQRT_2PI) / WAD;
            uint256 tail = (pdf * uint256(poly)) / WAD;
            if (tail > WAD) tail = WAD;
            return neg ? tail : WAD - tail;
        }
    }

    /// @dev x / 2^k for k >= 0, x * 2^k for k < 0.
    function _shift(uint256 x, int256 k) private pure returns (uint256) {
        return k >= 0 ? x >> uint256(k) : x << uint256(-k);
    }

    /// @dev 1e36 fixed point to WAD, rounded half away from zero.
    function _roundE36(int256 v) private pure returns (int256) {
        return v >= 0
            ? (v + int256(E36_HALF_WAD)) / IWAD
            : -((-v + int256(E36_HALF_WAD)) / IWAD);
    }
}
