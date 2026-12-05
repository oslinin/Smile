// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "forge-std/Test.sol";

import { Aqua } from "@1inch/aqua/src/Aqua.sol";

import { RfqVault } from "../src/periphery/RfqVault.sol";
import { AquaOptionSettlement } from "../src/vaults/AquaOptionSettlement.sol";
import { OptionTokenFactory } from "../src/OptionTokenFactory.sol";
import { OptionPricingHook } from "../src/hooks/OptionPricingHook.sol";
import { MockV3Aggregator } from "../src/mocks/MockV3Aggregator.sol";
import { SmileMath } from "../src/swapvm/SmileMath.sol";
import { BlackScholes } from "../src/swapvm/BlackScholes.sol";
import { NtMockERC20 } from "./RfqVaultNetting.t.sol";

/// @notice Fix 1: one LP range funds many strikes, all priced from one shared surface:
/// σ per expiry bucket (the hook), skew β (hook, admin-set), curvature α = 2 (a constant).
/// Calibrate σ and β to market implied vols and measure what the surface can and cannot fit.
///
/// Market: the 30-day expiry of agents/fixtures/deribit-eth-synthetic.json (synthetic:
/// iv = a + b k + c k² with c = 0.9, plus noise). σ and β come from
/// fitOnchainSmile (agents/lib/surface.mjs), the least-squares fit with α held at 2:
/// σ = 0.73887, β = -0.14696.
contract SurfaceCalibrationTest is Test {
    uint256 constant SPOT = 3000e18;
    uint256 constant SIGMA = 0.73887e18;
    int256 constant BETA = -0.14696e18;
    uint256 constant ALPHA = 2e18; // SmilePremiumLib.ALPHA
    uint16 constant FLOOR_BPS = 9000; // the demo's delegate floor: 10% under formulaQuote
    uint256 constant AGENT_HALF_SPREAD_BPS = 60; // agents' base half-spread, 0.6%

    Aqua aqua;
    RfqVault rfq;
    OptionPricingHook hook;
    NtMockERC20 weth;
    NtMockERC20 usdc;
    uint256 lpKey = 0xA11CE;
    address lp;
    address taker = address(0x7A4E);
    uint256 expiry;
    uint256 authId;

    uint256[11] strikes = [uint256(2000), 2250, 2500, 2750, 3000, 3250, 3500, 3750, 4000, 4250, 4500];
    uint256[11] marketIv = [uint256(0.9693e18), 0.8852e18, 0.8266e18, 0.7948e18, 0.7812e18, 0.779e18, 0.7833e18, 0.8036e18, 0.8255e18, 0.8569e18, 0.8893e18];

    function setUp() public {
        lp = vm.addr(lpKey);
        weth = new NtMockERC20("Wrapped Ether", "WETH", 18);
        usdc = new NtMockERC20("USD Coin", "USDC", 6);
        aqua = new Aqua();
        MockV3Aggregator oracle = new MockV3Aggregator(8, 3000e8);
        hook = new OptionPricingHook(address(1), address(1), SIGMA);
        hook.setBeta(BETA);
        rfq = new RfqVault(address(aqua), address(oracle), address(hook), address(this), address(new OptionTokenFactory()), address(weth), address(usdc));
        rfq.setPricingDefaults(50, 25, 0.001e18); // as Deploy.s.sol
        AquaOptionSettlement settlement = new AquaOptionSettlement(address(this), address(this), address(oracle));
        settlement.setRegistrar(address(rfq));
        rfq.setSettlement(address(settlement));
        expiry = vm.getBlockTimestamp() + 30 days;

        weth.mint(lp, 20e18);
        usdc.mint(taker, 100_000e6);
        vm.prank(taker);
        usdc.approve(address(rfq), type(uint256).max);
        vm.startPrank(lp);
        weth.approve(address(aqua), type(uint256).max);
        authId = rfq.openRange(2000e18, 4500e18, expiry, 20e18, true); // snapshots β
        (address app, bytes memory strategy, address[] memory tokens, uint256[] memory amounts) = rfq.getShipParams(authId);
        aqua.ship(app, strategy, tokens, amounts);
        rfq.setSignerPolicy(authId, bytes32(0), FLOOR_BPS, 0, 0);
        vm.stopPrank();
    }

    function _onchainIv(uint256 strike) internal view returns (uint256) {
        return SmileMath.smileVol(SPOT, strike * 1e18, hook.sigmaFor(30 days), ALPHA, BETA);
    }

    function _absDiff(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a - b : b - a;
    }

    /// The agent's Ask for one call at the market's IV, in USDC.
    function _agentAsk(uint256 strike, uint256 iv) internal view returns (uint256) {
        (uint256 mid,) = BlackScholes.price(SPOT, strike * 1e18, expiry - block.timestamp, iv, true);
        return (mid * (1e4 + AGENT_HALF_SPREAD_BPS)) / 1e4 / 1e12;
    }

    function _passesFloor(uint256 strike, uint256 lpPremium) internal view returns (bool) {
        (uint256 formula,) = rfq.formulaQuote(authId, strike * 1e18, 1e18);
        return lpPremium * 1e4 >= formula * FLOOR_BPS;
    }

    /// With α fixed at 2 the surface is about 1.6x the market's curvature (c = 2σ vs 0.9).
    /// The best σ and β then miss by up to ~5.7 vol points; calibrating still beats the
    /// deploy default (σ 80%, β 0), which misses by ~17 (at 4,500).
    function test_surface_calibratesAcrossStrikes() public view {
        uint256 maxErr;
        uint256 maxErrDefault;
        uint256 within1pt;
        for (uint256 i; i < strikes.length; ++i) {
            uint256 err = _absDiff(_onchainIv(strikes[i]), marketIv[i]);
            uint256 errDefault = _absDiff(SmileMath.smileVol(SPOT, strikes[i] * 1e18, 0.8e18, ALPHA, 0), marketIv[i]);
            if (err > maxErr) maxErr = err;
            if (errDefault > maxErrDefault) maxErrDefault = errDefault;
            if (err <= 0.01e18) ++within1pt;
            console.log("strike", strikes[i]);
            console.log("  market iv bps", marketIv[i] / 1e14, "on-chain iv bps", _onchainIv(strikes[i]) / 1e14);
        }
        console.log("max error (vol bps): calibrated", maxErr / 1e14, "default", maxErrDefault / 1e14);
        console.log("strikes within 1 vol point:", within1pt, "of", strikes.length);
        assertLt(maxErr, maxErrDefault, "calibrating sigma and beta beats the default");
        assertLt(maxErr, 0.06e18, "best fit with alpha = 2 is within 6 vol points");
        // The gap the constant α leaves: most strikes are more than 1 vol point off.
        assertLt(within1pt, 6, "alpha = 2 cannot fit this market to 1 vol point");
    }

    /// An agent quoting the market's IV must clear the 90% floor wherever the formula
    /// does not overprice. Near the money the on-chain IV is below the market, so it does;
    /// in the wings α = 2 overprices, and a fair agent quote can fall under the floor.
    function test_surface_agentQuoteVsFloor() public {
        uint256 passed;
        uint256 firstFail;
        for (uint256 i; i < strikes.length; ++i) {
            uint256 ask = _agentAsk(strikes[i], marketIv[i]);
            (uint256 formula,) = rfq.formulaQuote(authId, strikes[i] * 1e18, 1e18);
            bool ok = _passesFloor(strikes[i], ask);
            console.log("strike", strikes[i], ok ? "passes" : "BELOW FLOOR");
            console.log("  agent ask", ask, "formula ask", formula);
            if (ok) ++passed;
            else if (firstFail == 0) firstFail = strikes[i];
        }
        console.log("strikes passing the floor:", passed, "of", strikes.length);
        // At the money a fair agent quote passes, end to end.
        _fill(3000, _agentAsk(3000, marketIv[4]), 1, false);
        // Recorded on this market: 2,000-4,000 pass; from 4,250 up α = 2 overprices the wing
        // by more than 10%, and a fair quote reverts with QuoteBelowFloor.
        assertEq(passed, 9);
        assertEq(firstFail, 4250);
        _fill(4250, _agentAsk(4250, marketIv[9]), 2, true);
    }

    function _fill(uint256 strike, uint256 ask, uint256 nonce, bool expectFloorRevert) internal {
        RfqVault.Quote memory q = RfqVault.Quote(authId, strike * 1e18, 1e18, ask, vm.getBlockTimestamp() + 60, nonce);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(lpKey, rfq.quoteHash(q));
        if (expectFloorRevert) {
            (uint256 formula,) = rfq.formulaQuote(authId, strike * 1e18, 1e18);
            vm.expectRevert(abi.encodeWithSelector(RfqVault.QuoteBelowFloor.selector, ask, formula));
        }
        vm.prank(taker);
        rfq.fill(q, abi.encodePacked(r, s, v), 1e18, type(uint256).max);
    }

    /// Order flow sets the level per expiry, not the shape: one main-vault buy moves σ
    /// for every strike in the bucket by the same factor, so the smile's shape is unchanged.
    function test_surface_bumpMovesWholeBucket() public {
        hook.setVault(address(this));
        uint256 lo = _onchainIv(2500);
        uint256 atm = _onchainIv(3000);
        uint256 hi = _onchainIv(4000);
        (uint256 hiAskBefore,) = rfq.formulaQuote(authId, 4000e18, 1e18);
        (uint256 loAskBefore,) = rfq.formulaQuote(authId, 2500e18, 1e18);

        hook.bumpSigma(true, 30 days); // a buy, wherever its strike was

        assertEq(hook.sigmaFor(30 days), SIGMA + hook.GAMMA());
        assertGt(_onchainIv(2500), lo);
        assertGt(_onchainIv(4000), hi);
        // Shape preserved: every strike's IV relative to the money is unchanged (to rounding).
        assertApproxEqAbs((_onchainIv(4000) * 1e18) / _onchainIv(3000), (hi * 1e18) / atm, 1e6);
        assertApproxEqAbs((_onchainIv(2500) * 1e18) / _onchainIv(3000), (lo * 1e18) / atm, 1e6);
        // Both quotes reprice, though only one strike traded.
        (uint256 hiAskAfter,) = rfq.formulaQuote(authId, 4000e18, 1e18);
        (uint256 loAskAfter,) = rfq.formulaQuote(authId, 2500e18, 1e18);
        assertGt(hiAskAfter, hiAskBefore);
        assertGt(loAskAfter, loAskBefore);
    }
}
