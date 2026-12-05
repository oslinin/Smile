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
import { AquaCollateralVault } from "../src/vaults/AquaCollateralVault.sol";
import { SmileSwapVMRouter } from "../src/swapvm/SmileSwapVMRouter.sol";

/// @notice Fix 1: one LP range funds many strikes, all priced from one shared surface:
/// σ per expiry bucket, skew β and curvature α, all in the hook. `calibrate` fits the three
/// to market implied vols; vaults snapshot β and α into each new range (σ is read live).
///
/// Market: agents/fixtures/deribit-eth-synthetic.json (synthetic: iv = a + b k + c k² with
/// c = 0.9, plus noise). Calibration from hookCalibration (agents/lib/surface.mjs):
/// σ buckets 0.82017 / 0.82017 / 0.77966 / 0.75152, β = -0.12730, α = 1.16981.
/// Before α was settable it was fixed at 2; the best fit then (fitOnchainSmile) was
/// σ = 0.73887, β = -0.14696, recorded below for comparison.
contract SurfaceCalibrationTest is Test {
    uint256 constant SPOT = 3000e18;
    uint256 constant SIGMA = 0.77966e18; // the 30-day bucket
    int256 constant BETA = -0.1273e18;
    uint256 constant ALPHA = 1.16981e18;
    uint256 constant SIGMA_A2 = 0.73887e18; // best fit with α held at 2
    int256 constant BETA_A2 = -0.14696e18;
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
    uint256 authId;   // opened after calibrate: α = 1.17
    uint256 authIdA2; // opened before: α = 2

    uint256[11] strikes = [uint256(2000), 2250, 2500, 2750, 3000, 3250, 3500, 3750, 4000, 4250, 4500];
    uint256[11] marketIv = [uint256(0.9693e18), 0.8852e18, 0.8266e18, 0.7948e18, 0.7812e18, 0.779e18, 0.7833e18, 0.8036e18, 0.8255e18, 0.8569e18, 0.8893e18];

    function setUp() public {
        lp = vm.addr(lpKey);
        weth = new NtMockERC20("Wrapped Ether", "WETH", 18);
        usdc = new NtMockERC20("USD Coin", "USDC", 6);
        aqua = new Aqua();
        MockV3Aggregator oracle = new MockV3Aggregator(8, 3000e8);
        hook = new OptionPricingHook(address(1), address(1), SIGMA_A2);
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
        vm.stopPrank();
        hook.calibrate([SIGMA_A2, SIGMA_A2, SIGMA_A2, SIGMA_A2], BETA_A2, 2e18);
        authIdA2 = _openRange(); // snapshots β and α = 2
        hook.calibrate([uint256(0.82017e18), 0.82017e18, SIGMA, 0.75152e18], BETA, ALPHA);
        authId = _openRange(); // snapshots the calibrated β and α
    }

    function _openRange() internal returns (uint256 id) {
        vm.startPrank(lp);
        id = rfq.openRange(2000e18, 4500e18, expiry, 10e18, true);
        (address app, bytes memory strategy, address[] memory tokens, uint256[] memory amounts) = rfq.getShipParams(id);
        aqua.ship(app, strategy, tokens, amounts);
        rfq.setSignerPolicy(id, bytes32(0), FLOOR_BPS, 0, 0);
        vm.stopPrank();
    }

    function _onchainIv(uint256 strike) internal view returns (uint256) {
        return SmileMath.smileVol(SPOT, strike * 1e18, hook.sigmaFor(30 days), ALPHA, BETA);
    }

    function _onchainIvA2(uint256 strike) internal pure returns (uint256) {
        return SmileMath.smileVol(SPOT, strike * 1e18, SIGMA_A2, 2e18, BETA_A2);
    }

    function _absDiff(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a - b : b - a;
    }

    /// The agent's Ask for one call at the market's IV, in USDC.
    function _agentAsk(uint256 strike, uint256 iv) internal view returns (uint256) {
        (uint256 mid,) = BlackScholes.price(SPOT, strike * 1e18, expiry - block.timestamp, iv, true);
        return (mid * (1e4 + AGENT_HALF_SPREAD_BPS)) / 1e4 / 1e12;
    }

    function _passesFloor(uint256 id, uint256 strike, uint256 lpPremium) internal view returns (bool) {
        (uint256 formula,) = rfq.formulaQuote(id, strike * 1e18, 1e18);
        return lpPremium * 1e4 >= formula * FLOOR_BPS;
    }

    /// Calibrated, the formula's IV is within 1 vol point of the market at all 11 strikes.
    /// With α held at 2 (the old constant) the best σ and β missed by up to 5.65 points,
    /// with only 2 strikes within 1 point; the deploy default (σ 80%, β 0) by 17.4.
    function test_surface_calibratesAcrossStrikes() public view {
        uint256 maxErr;
        uint256 maxErrA2;
        uint256 within1ptA2;
        for (uint256 i; i < strikes.length; ++i) {
            uint256 err = _absDiff(_onchainIv(strikes[i]), marketIv[i]);
            uint256 errA2 = _absDiff(_onchainIvA2(strikes[i]), marketIv[i]);
            if (err > maxErr) maxErr = err;
            if (errA2 > maxErrA2) maxErrA2 = errA2;
            if (errA2 <= 0.01e18) ++within1ptA2;
            console.log("strike", strikes[i]);
            console.log("  market iv bps", marketIv[i] / 1e14, "on-chain iv bps", _onchainIv(strikes[i]) / 1e14);
        }
        console.log("max error (vol bps): calibrated", maxErr / 1e14, "alpha = 2", maxErrA2 / 1e14);
        assertLe(maxErr, 0.01e18, "every strike within 1 vol point");
        assertGt(maxErrA2, 0.05e18, "alpha = 2 missed by over 5 vol points");
        assertEq(within1ptA2, 2);
        (,,,,,,, uint64 snap) = rfq.pricingOf(authId);
        assertEq(snap, ALPHA, "the range snapshotted the calibrated alpha");
    }

    /// An agent quoting the market's IV clears the 90% floor at every strike of the calibrated
    /// range (its formula Ask is within about 1% of the agent's). The range opened while α was 2
    /// keeps that α (σ is live, so it now has the calibrated level): from 4,000 up its wings
    /// are overpriced by more than 10% and the same fair quote reverts with QuoteBelowFloor.
    function test_surface_agentQuoteVsFloor() public {
        uint256 passed;
        uint256 passedA2;
        for (uint256 i; i < strikes.length; ++i) {
            uint256 ask = _agentAsk(strikes[i], marketIv[i]);
            (uint256 formula,) = rfq.formulaQuote(authId, strikes[i] * 1e18, 1e18);
            (uint256 formulaA2,) = rfq.formulaQuote(authIdA2, strikes[i] * 1e18, 1e18);
            console.log("strike", strikes[i]);
            console.log("  agent ask", ask, "formula ask", formula);
            console.log("  formula ask at alpha = 2", formulaA2);
            if (_passesFloor(authId, strikes[i], ask)) ++passed;
            if (_passesFloor(authIdA2, strikes[i], ask)) ++passedA2;
        }
        assertEq(passed, 11, "calibrated: every fair quote passes");
        assertEq(passedA2, 8, "alpha = 2: 4,000, 4,250 and 4,500 fail");
        _fill(authId, 3000, _agentAsk(3000, marketIv[4]), 1, false);
        _fill(authId, 4500, _agentAsk(4500, marketIv[10]), 2, false);
        _fill(authIdA2, 4250, _agentAsk(4250, marketIv[9]), 3, true);
    }

    function test_surface_calibrate_onlyAdminAndBounded() public {
        vm.prank(lp);
        vm.expectRevert("only admin");
        hook.calibrate([SIGMA, SIGMA, SIGMA, SIGMA], BETA, ALPHA);
        vm.expectRevert("alpha out of bounds");
        hook.calibrate([SIGMA, SIGMA, SIGMA, SIGMA], BETA, 11e18);
        vm.expectRevert("zero sigma");
        hook.calibrate([SIGMA, 0, SIGMA, SIGMA], BETA, ALPHA);
        // A later calibration does not reshape an open range: β and α stay as snapshotted.
        hook.calibrate([SIGMA, SIGMA, SIGMA, SIGMA], 0, 0.5e18);
        (,,,, int256 b,,, uint64 a) = rfq.pricingOf(authId);
        assertEq(a, ALPHA);
        assertEq(b, BETA);
    }

    function _fill(uint256 id, uint256 strike, uint256 ask, uint256 nonce, bool expectFloorRevert) internal {
        RfqVault.Quote memory q = RfqVault.Quote(id, strike * 1e18, 1e18, ask, vm.getBlockTimestamp() + 60, nonce);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(lpKey, rfq.quoteHash(q));
        if (expectFloorRevert) {
            (uint256 formula,) = rfq.formulaQuote(id, strike * 1e18, 1e18);
            vm.expectRevert(abi.encodeWithSelector(RfqVault.QuoteBelowFloor.selector, ask, formula));
        }
        vm.prank(taker);
        rfq.fill(q, abi.encodePacked(r, s, v), 1e18, type(uint256).max);
    }

    /// The main vault snapshots the calibrated α too (into the range's pricing and its
    /// SwapVM program), so its put Ask in the wing matches the calibrated RFQ formula's IV.
    function test_surface_mainVaultSnapshotsCalibratedAlpha() public {
        SmileSwapVMRouter router = new SmileSwapVMRouter(address(aqua), address(weth), address(this));
        MockV3Aggregator oracle = new MockV3Aggregator(8, 3000e8);
        AquaCollateralVault vault = new AquaCollateralVault(address(aqua), payable(address(router)), address(oracle), address(this), address(new OptionTokenFactory()));
        vault.setHook(address(hook));
        uint256 id = vault.authorizeRange(2000e18, 4500e18, expiry, 10_000e6, address(usdc), address(usdc), false);
        (,,,,,,,,, uint64 snap) = vault.pricingOf(id);
        assertEq(snap, ALPHA);
        hook.calibrate([SIGMA, SIGMA, SIGMA, SIGMA], BETA, 2e18);
        uint256 id2 = vault.authorizeRange(2000e18, 4500e18, expiry, 10_000e6, address(usdc), address(usdc), false);
        (,,,,,,,,, uint64 snap2) = vault.pricingOf(id2);
        assertEq(snap2, 2e18, "a new range takes the alpha current when it opens");
        (uint256 wingNow,) = vault.putQuote(id, 2250e18, 1e18);
        (uint256 wingA2,) = vault.putQuote(id2, 2250e18, 1e18);
        assertLt(wingNow, wingA2, "calibrated alpha (1.17) prices the 2,250 put below alpha = 2");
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
