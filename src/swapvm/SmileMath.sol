// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { BlackScholes } from "./BlackScholes.sol";

/// @notice An oracle that publishes a confidence band with its price
/// (PythSpotAdapter). F2f widens quotes by it.
interface IConfidenceBand {
    /// @return The band's half-width in bps of the price.
    function confidenceBps() external view returns (uint256);
}

/// @notice Fixed-point option-premium math shared by the on-chain quoting
/// facade (`OptionPricingEngine`) and the custom SwapVM instruction
/// (`OptionPremiumInstruction`), so both paths price identically.
///
/// Model: premium = Black-Scholes value at a strike-dependent implied vol
/// from a parametric volatility smile  σ_strike = σ_global · (1 + α · ln(K/S)²).
library SmileMath {
    uint256 internal constant WAD = 1e18;

    /// Ask floor: 1 bp of spot per option unit (spot / 10_000; $0.30 at
    /// S = 3,000), the same minimum Deribit lists ETH options at (0.0001
    /// ETH). Black-Scholes values a short-dated far out-of-the-money option
    /// at ~0, and without a floor its Ask is 1 wei: 100 options locking 100
    /// units of LP collateral would cost $0.000001. The floor makes locking
    /// collateral cost at least 1 bp of spot per unit, every spread and fee
    /// in bps then applies on top of it, and every pricing path inherits it.
    /// Applied in {BlackScholes.quote}.
    uint256 internal constant MIN_ASK_SPOT_DIVISOR = BlackScholes.MIN_ASK_SPOT_DIVISOR;

    error LnNonPositive();

    /// @notice σ_strike = σ_global · (1 + α · ln(K/S)²)  — symmetric smile.
    /// OTM/ITM strikes scale above σ_global; ATM (K==S) returns σ_global exactly.
    function smileVol(
        uint256 spot,
        uint256 strike,
        uint256 sigmaGlobal,
        uint256 alpha
    ) internal pure returns (uint256) {
        return smileVol(spot, strike, sigmaGlobal, alpha, 0);
    }

    /// @notice σ_strike = σ · (1 + α · ln(K/S)² + β · ln(K/S))  — smile + skew.
    /// β < 0 tilts the surface so low strikes (downside) price richer, matching
    /// the empirical equity/crypto skew; β = 0 recovers the symmetric smile.
    /// The multiplier is floored at 0.1 so deep wings can never zero out σ.
    function smileVol(
        uint256 spot,
        uint256 strike,
        uint256 sigma,
        uint256 alpha,
        int256 beta
    ) internal pure returns (uint256) {
        if (spot == 0) return sigma;
        // ln(K/S) in WAD
        int256 lnKS = lnWad(int256((strike * WAD) / spot));
        // lnKS² in WAD
        uint256 lnKS2 = uint256((lnKS * lnKS) / int256(WAD));
        // multiplier = 1 + α·lnKS² + β·lnKS  (in WAD, signed while skew applies)
        int256 multiplier = int256(WAD + (alpha * lnKS2) / WAD) + (beta * lnKS) / int256(WAD);
        int256 floorMultiplier = int256(WAD / 10);
        if (multiplier < floorMultiplier) multiplier = floorMultiplier;
        return (sigma * uint256(multiplier)) / WAD;
    }

    /// @notice Premium per 1e18 option units, in WAD USD: the Black-Scholes
    /// value (r = 0, T = timeToExpiry / 365 days) at σ_strike, so σ is an
    /// implied volatility. Never below intrinsic value; intrinsic at T = 0.
    /// The math lives in the linked {BlackScholes} library (one external
    /// call), which keeps it out of every caller's bytecode.
    /// Asymmetric rounding: BUY adds 1 wei (Ask), SELL keeps floor (Bid).
    /// Ask floor: the Ask is at least spot / MIN_ASK_SPOT_DIVISOR per unit
    /// (see the constant), so a near-worthless option cannot lock a unit of
    /// collateral for free. The Bid has no floor and can be 0.
    /// @param isCall true prices a call (intrinsic = S−K), false a put (K−S).
    function premium(
        uint256 spot,
        uint256 strike,
        uint256 timeToExpiry,
        uint256 sigmaStrike,
        bool isCall,
        bool isBuy
    ) internal pure returns (uint256) {
        // No half-spread: the Ask floor and the 1-wei Ask rounding only.
        return BlackScholes.quote(spot, strike, timeToExpiry, sigmaStrike, isCall, isBuy, 0, 0, 0);
    }

    /// @notice {premium} with the half-spread applied: R3/R4 (`spreadBps`,
    /// the base half-spread plus the oracle-age slope), the F2c delta-sized
    /// floor for an oracle that can hide a `deviationBps` move, and the F2f
    /// confidence band (`confSpreadBps`, from {readConfSpreadBps}), capped at
    /// 20%. See {BlackScholes.quote} for the rule; it runs in the linked
    /// library, so no caller inlines it.
    function quote(
        uint256 spot,
        uint256 strike,
        uint256 timeToExpiry,
        uint256 sigmaStrike,
        bool isCall,
        bool isBuy,
        uint256 spreadBps,
        uint256 deviationBps,
        uint256 confSpreadBps
    ) internal pure returns (uint256) {
        return BlackScholes.quote(
            spot, strike, timeToExpiry, sigmaStrike, isCall, isBuy, spreadBps, deviationBps, confSpreadBps
        );
    }

    /// @notice F2f: the half-spread added for the quoting oracle's confidence
    /// band, ceil(confMulBps * band / 1e4) bps, where band is the oracle's
    /// `confidenceBps()` (PythSpotAdapter: Pyth's conf / price). A feed with
    /// no such view (Chainlink, mocks) reverts or returns no word and adds 0,
    /// as does confMulBps = 0, which skips the call.
    /// @dev A low-level staticcall, so an oracle without the view cannot
    /// revert the quote. Starving it of gas to get 0 is not an attack: the
    /// caller keeps only 1/64 of the gas, far less than the pricing after it.
    function readConfSpreadBps(address oracle, uint256 confMulBps) internal view returns (uint256) {
        if (confMulBps == 0) return 0;
        bytes4 selector = IConfidenceBand.confidenceBps.selector;
        uint256 band;
        assembly ("memory-safe") {
            mstore(0, selector)
            // The call must run before returndatasize() is read: Yul
            // evaluates arguments right to left, so `and(staticcall(..),
            // gt(returndatasize(), 31))` would read the PREVIOUS call's size.
            let ok := staticcall(gas(), oracle, 0, 4, 0, 32)
            if and(ok, gt(returndatasize(), 31)) { band := mload(0) }
        }
        return Math.ceilDiv(band * confMulBps, 1e4);
    }

    /// @dev Natural log ln(x / 1e18) in WAD, accurate to ~1e-18 for any
    /// x > 0 ({BlackScholes.ln}: range-reduced atanh series, reached through
    /// the linked library like `price`, so no caller inlines it).
    /// Exactness matters here: under Black-Scholes a wing option's price is
    /// steep in σ, so an error in ln(K/S) moves it by many times as much.
    /// The truncated series this replaced, 2(u + u²/3 + u⁴/5), had the
    /// wrong powers: at the default smile it put σ 2.7% low at K/S = 0.7
    /// and 14% low at K/S = 0.5, which moved 7-day wing prices 10-20% off
    /// the frontend's exact Math.log.
    function lnWad(int256 x) internal pure returns (int256) {
        require(x > 0, LnNonPositive());
        return BlackScholes.lnWad(uint256(x));
    }

    /// @dev Integer sqrt returning WAD-scaled result given a WAD-scaled input.
    /// sqrt(x/WAD) in WAD = sqrt(x * WAD). Newton converges to this directly.
    function sqrtWad(uint256 x) internal pure returns (uint256) {
        if (x == 0) return 0;
        uint256 s = x * WAD;
        uint256 z = (s + 1) / 2;
        uint256 y = s;
        while (z < y) { y = z; z = (s / z + z) / 2; }
        return y;
    }

    /// @notice Scale a WAD (18-dec) USD amount into a token's own decimals.
    /// @param roundUp true → ceil (Ask side), false → floor (Bid side).
    function scaleFromWad(uint256 amountWad, uint8 decimals, bool roundUp) internal pure returns (uint256) {
        if (decimals == 18) return amountWad;
        if (decimals < 18) {
            uint256 factor = 10 ** (18 - decimals);
            uint256 scaled = amountWad / factor;
            if (roundUp && scaled * factor != amountWad) scaled += 1;
            return scaled;
        }
        return amountWad * (10 ** (decimals - 18));
    }

    /// @notice Scale a token-decimals amount up to WAD (18-dec).
    function scaleToWad(uint256 amount, uint8 decimals) internal pure returns (uint256) {
        if (decimals == 18) return amount;
        if (decimals < 18) return amount * (10 ** (18 - decimals));
        return amount / (10 ** (decimals - 18));
    }
}
