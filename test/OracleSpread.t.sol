// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "forge-std/Test.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { ERC20 } from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { Aqua } from "@1inch/aqua/src/Aqua.sol";
import { TakerTraitsLib } from "@1inch/swap-vm/src/libs/TakerTraits.sol";
import { IPriceOracle } from "@1inch/swap-vm/src/instructions/interfaces/IPriceOracle.sol";

import { AquaCollateralVault } from "../src/vaults/AquaCollateralVault.sol";
import { SmileSwapVMRouter } from "../src/swapvm/SmileSwapVMRouter.sol";
import { BlackScholes } from "../src/swapvm/BlackScholes.sol";
import { SmileMath } from "../src/swapvm/SmileMath.sol";
import { SpreadVault } from "../src/periphery/SpreadVault.sol";
import { RfqVault } from "../src/periphery/RfqVault.sol";
import { MarginVault } from "../src/periphery/MarginVault.sol";
import { SmilePremiumLib } from "../src/periphery/SmilePremiumLib.sol";
import { OptionTokenFactory } from "../src/OptionTokenFactory.sol";
import { PythSpotAdapter } from "../src/oracles/PythSpotAdapter.sol";
import { MockPyth } from "../src/mocks/MockPyth.sol";
import { MockV3Aggregator } from "../src/mocks/MockV3Aggregator.sol";

contract MockERC20 is ERC20 {
    uint8 private immutable _dec;
    constructor(string memory name, string memory symbol, uint8 dec_) ERC20(name, symbol) { _dec = dec_; }
    function decimals() public view override returns (uint8) { return _dec; }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
}

/// @dev A feed whose fallback accepts any call and returns no data.
contract SilentFeed {
    fallback() external { }
}

/// @notice Fix 2 (docs/plans/2026-12-04-agentic-markets.md), F2c and F2f.
///
/// F2c: a deviation-threshold oracle (Chainlink ETH/USD: 0.5%) can lag spot
/// by up to `deviationBps` with no on-chain signal, which is worth
/// delta x deviation x spot to a fast taker. Every pricing path widens its
/// half-spread to at least that: half >= ceil(delta x deviationBps x spot / price).
///
/// The 20% half-spread cap still applies, so on short-dated, slightly
/// out-of-the-money options (1 day, K = 3,300 call or K = 2,700 put at
/// S = 3,000) the floor is cut short and the edge is below the move.
///
/// SpreadVault structures are the exception to the per-option floor: their
/// legs carry none, and the structure gets ONE edge,
/// ceil(|net delta| x deviationBps x spot), on its net premium, which is
/// then capped at the structure's maximum payoff.
///
/// F2f: a Pyth price carries a confidence band; every pricing path adds
/// k x the band (bps of the price) to the half-spread, inside the 20% cap.
/// Feeds without a band (Chainlink, mocks) add nothing.
///
/// The pricing paths: the main vault's puts (`_putUnitPremiumWad`), its
/// calls (the SwapVM instruction, terms carried in the shipped strategy),
/// and SmilePremiumLib (SpreadVault, RfqVault, MarginVault).
contract OracleSpreadTest is Test {
    bytes32 constant ETH_USD_ID = keccak256("ETH/USD");
    uint256 constant SPOT = 3000e18;
    uint256 constant ALPHA = 2e18;
    uint256 constant SIGMA = 0.8e18; // every vault's default surface (no hook wired)
    uint64 constant IMPACT = 0.001e18; // Deploy.s.sol's default
    uint16 constant BASE_SPREAD = 50; // Deploy.s.sol's default
    uint16 constant DEVIATION = 50; // Chainlink ETH/USD deviation threshold
    uint16 constant K_ONE = 10_000; // k = 1.0

    Aqua aqua;
    SmileSwapVMRouter router;
    OptionTokenFactory factory;
    MockV3Aggregator chainlink;
    MockPyth pyth;
    PythSpotAdapter adapter;
    MockERC20 weth;
    MockERC20 usdc;

    AquaCollateralVault clVault; // quotes from Chainlink
    AquaCollateralVault pythVault; // quotes from the Pyth adapter
    RfqVault clRfq;
    RfqVault pythRfq;
    SpreadVault clSpread;
    MarginVault clMargin;

    address owner = address(this);
    address lp = address(0xA11CE);
    uint256 expiry;

    function setUp() public {
        vm.warp(1_765_000_000);
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        aqua = new Aqua();
        router = new SmileSwapVMRouter(address(aqua), address(weth), owner);
        factory = new OptionTokenFactory();

        chainlink = new MockV3Aggregator(8, 3000e8);
        pyth = new MockPyth();
        pyth.setPrice(ETH_USD_ID, 3000e8, -8, block.timestamp);
        adapter = new PythSpotAdapter(address(pyth), ETH_USD_ID, 8);

        // No protocol fee anywhere: lpPremium for one unit is the unit Ask.
        clVault = new AquaCollateralVault(address(aqua), payable(address(router)), address(chainlink), owner, address(factory));
        clVault.setPricingDefaults(BASE_SPREAD, 25, IMPACT);
        pythVault = new AquaCollateralVault(address(aqua), payable(address(router)), address(adapter), owner, address(factory));
        pythVault.setPricingDefaults(BASE_SPREAD, 25, IMPACT);
        clRfq = new RfqVault(address(aqua), address(chainlink), address(0), owner, address(factory), address(weth), address(usdc));
        clRfq.setPricingDefaults(BASE_SPREAD, 25, IMPACT);
        pythRfq = new RfqVault(address(aqua), address(adapter), address(0), owner, address(factory), address(weth), address(usdc));
        pythRfq.setPricingDefaults(BASE_SPREAD, 25, IMPACT);
        clSpread = new SpreadVault(address(aqua), address(chainlink), address(0), owner, address(weth), address(usdc));
        clSpread.setPricingDefaults(BASE_SPREAD, 25, IMPACT);
        clMargin = new MarginVault(address(aqua), address(chainlink), address(0), owner, address(factory), address(usdc));
        clMargin.setPricingDefaults(BASE_SPREAD, 25, IMPACT);

        expiry = block.timestamp + 30 days;
    }

    // ── helpers ──────────────────────────────────────────────────────────────

    function _vaultRange(AquaCollateralVault v, bool isCall) internal returns (uint256 authId) {
        vm.startPrank(lp);
        authId = isCall
            ? v.authorizeRange(2400e18, 3600e18, expiry, 10e18, address(weth), address(usdc), true)
            : v.authorizeRange(2400e18, 3600e18, expiry, 100_000e6, address(usdc), address(usdc), false);
        (address app, bytes memory strategy, address[] memory tokens, uint256[] memory amounts) = v.getShipParams(authId);
        aqua.ship(app, strategy, tokens, amounts);
        vm.stopPrank();
    }

    function _rfqRange(RfqVault r, bool isCall) internal returns (uint256 authId) {
        vm.prank(lp);
        authId = r.openRange(2400e18, 3600e18, expiry, isCall ? 10e18 : 100_000e6, isCall);
    }

    function _marginRange() internal returns (uint256 authId) {
        vm.prank(lp);
        authId = clMargin.openRange(2400e18, 3600e18, expiry, 100_000e6, 0, false, 0);
    }

    function _putCredit(uint256 kLow, uint256 kHigh) internal returns (uint256 authId) {
        uint256[4] memory strikes;
        strikes[0] = kLow;
        strikes[1] = kHigh;
        vm.prank(lp);
        authId = clSpread.openStructure(SpreadVault.Kind.PutCredit, strikes, expiry, 100_000e6);
    }

    function _takerData(bool isExactIn, uint256 strike) internal view returns (bytes memory) {
        TakerTraitsLib.Args memory args;
        args.taker = address(this);
        args.isExactIn = isExactIn;
        args.isFirstTransferFromTaker = true;
        args.useTransferFromAndAquaPush = true;
        args.instructionsArgs = abi.encodePacked(strike);
        return TakerTraitsLib.build(args);
    }

    /// @dev One-unit call Ask (USDC, 6 decimals) through the SwapVM program.
    function _callAsk(AquaCollateralVault v, uint256 authId, uint256 strike) internal returns (uint256 amountIn) {
        (amountIn,,) = router.quote(v.buildOrder(authId), address(usdc), address(weth), 1e18, _takerData(false, strike));
    }

    /// @dev One-unit call Bid (USDC, 6 decimals): the reverse swap.
    function _callBid(AquaCollateralVault v, uint256 authId, uint256 strike) internal returns (uint256 amountOut) {
        (, amountOut,) = router.quote(v.buildOrder(authId), address(weth), address(usdc), 1e18, _takerData(true, strike));
    }

    function _putAsk(AquaCollateralVault v, uint256 authId, uint256 strike) internal view returns (uint256 lpPremium) {
        (lpPremium,) = v.putQuote(authId, strike, 1e18);
    }

    function _rfqAsk(RfqVault r, uint256 authId, uint256 strike) internal view returns (uint256 lpPremium) {
        (lpPremium,) = r.formulaQuote(authId, strike, 1e18);
    }

    /// @dev Black-Scholes value and |delta| at the surface sigma: the fair
    /// value a taker compares a quote with.
    function _fair(uint256 strike, bool isCall) internal view returns (uint256 fair, uint256 delta) {
        uint256 sigma = SmileMath.smileVol(SPOT, strike, SIGMA, ALPHA, 0);
        (fair, delta) = BlackScholes.price(SPOT, strike, expiry - block.timestamp, sigma, isCall);
    }

    /// @dev The quote rule, written out independently of the contracts:
    ///   price = Black-Scholes at the surface sigma +- one unit of impact,
    ///           lifted to the Ask floor (spot / 10_000 + 1 wei) on the Ask
    ///   floor = ceil(delta x deviationBps x spot / price), 0 at price 0
    ///   half  = min(2000, max(spreadBps, floor) + confSpreadBps)
    ///   Ask   = ceil(price x (1e4 + half) / 1e4), Bid = floor(price x (1e4 - half) / 1e4)
    function _unitWad(uint256 strike, bool isCall, bool isBuy, uint256 spreadBps, uint256 deviationBps, uint256 confSpreadBps)
        internal
        view
        returns (uint256 unit)
    {
        uint256 sigma = SmileMath.smileVol(SPOT, strike, SIGMA, ALPHA, 0);
        uint256 impact = uint256(IMPACT) / 2; // one unit: impactPerUnit x 1e18 / 2e18
        sigma = isBuy ? sigma + impact : sigma - impact;
        (uint256 price, uint256 delta) = BlackScholes.price(SPOT, strike, expiry - block.timestamp, sigma, isCall);
        if (isBuy) price = (price > SPOT / 10_000 ? price : SPOT / 10_000) + 1;
        uint256 floorBps = deviationBps != 0 && price != 0
            ? Math.mulDiv(delta * deviationBps, SPOT, price * 1e18, Math.Rounding.Ceil)
            : 0;
        uint256 half = (spreadBps > floorBps ? spreadBps : floorBps) + confSpreadBps;
        if (half > 2000) half = 2000;
        unit = isBuy ? Math.ceilDiv(price * (1e4 + half), 1e4) : (price * (1e4 - half)) / 1e4;
    }

    function _ask6(uint256 strike, bool isCall, uint256 deviationBps, uint256 confSpreadBps) internal view returns (uint256) {
        return Math.ceilDiv(_unitWad(strike, isCall, true, BASE_SPREAD, deviationBps, confSpreadBps), 1e12);
    }

    function _bid6(uint256 strike, bool isCall, uint256 deviationBps, uint256 confSpreadBps) internal view returns (uint256) {
        return _unitWad(strike, isCall, false, BASE_SPREAD, deviationBps, confSpreadBps) / 1e12;
    }

    /// @dev delta x deviation x spot in WAD USD, rounded up: the most a
    /// lagging oracle hides in one option unit.
    function _hiddenMove(uint256 delta, uint256 deviationBps) internal pure returns (uint256) {
        return Math.mulDiv(delta * deviationBps, SPOT, 1e4 * 1e18, Math.Rounding.Ceil);
    }

    function _strikes() internal pure returns (uint256[9] memory) {
        return [uint256(2400e18), 2550e18, 2700e18, 2850e18, 3000e18, 3150e18, 3300e18, 3450e18, 3600e18];
    }

    /// @dev The quote rule's sigma for one unit: surface +- one unit of impact.
    function _quoteSigma(uint256 strike, bool isBuy) internal pure returns (uint256 sigma) {
        sigma = SmileMath.smileVol(SPOT, strike, SIGMA, ALPHA, 0);
        uint256 impact = uint256(IMPACT) / 2;
        sigma = isBuy ? sigma + impact : sigma - impact;
    }

    /// @dev The F2c floor the rule computes for one unit, before the 20% cap.
    function _floorBps(uint256 strike, bool isCall, bool isBuy) internal view returns (uint256) {
        (uint256 price, uint256 delta) =
            BlackScholes.price(SPOT, strike, expiry - block.timestamp, _quoteSigma(strike, isBuy), isCall);
        if (isBuy) price = (price > SPOT / 10_000 ? price : SPOT / 10_000) + 1;
        return price == 0 ? 0 : Math.mulDiv(delta * DEVIATION, SPOT, price * 1e18, Math.Rounding.Ceil);
    }

    /// @dev |delta| of one unit at the sigma its leg is quoted at.
    function _quoteDelta(uint256 strike, bool isCall, bool isBuy) internal view returns (uint256 delta) {
        (, delta) = BlackScholes.price(SPOT, strike, expiry - block.timestamp, _quoteSigma(strike, isBuy), isCall);
    }

    struct Leg {
        uint256 strike;
        bool isCall;
    }

    function _legs(uint256 k, bool isCall) internal pure returns (Leg[] memory l) {
        l = new Leg[](1);
        l[0] = Leg(k, isCall);
    }

    function _legs(uint256 k0, bool c0, uint256 k1, bool c1) internal pure returns (Leg[] memory l) {
        l = new Leg[](2);
        l[0] = Leg(k0, c0);
        l[1] = Leg(k1, c1);
    }

    /// @dev SpreadVault's rule for one unit, written out independently:
    ///   net  = sum of long legs' Asks - sum of short legs' Bids, each leg
    ///          with the base half-spread and NO F2c floor of its own
    ///   edge = ceil(|net delta| x deviationBps x spot), net delta the sum
    ///          of signed deltas from the taker's side (long call / short
    ///          put +, long put / short call -) at each leg's quote sigma
    ///   premium = min(maxPayoff, max(1 USDC, net + edge))
    function _structureRule(Leg[] memory longs, Leg[] memory shorts, uint256 deviationBps, uint256 maxPayoff6)
        internal
        view
        returns (uint256 premium, uint256 edge6)
    {
        uint256 ask;
        uint256 bid;
        uint256 up;
        uint256 down;
        for (uint256 i; i < longs.length; ++i) {
            ask += _ask6(longs[i].strike, longs[i].isCall, 0, 0);
            uint256 d = _quoteDelta(longs[i].strike, longs[i].isCall, true);
            if (longs[i].isCall) up += d;
            else down += d;
        }
        for (uint256 i; i < shorts.length; ++i) {
            bid += _bid6(shorts[i].strike, shorts[i].isCall, 0, 0);
            uint256 d = _quoteDelta(shorts[i].strike, shorts[i].isCall, false);
            if (shorts[i].isCall) down += d;
            else up += d;
        }
        uint256 netDelta = up > down ? up - down : down - up;
        edge6 = Math.ceilDiv(Math.mulDiv(netDelta * deviationBps, SPOT, 1e4 * 1e18, Math.Rounding.Ceil), 1e12);
        premium = (ask > bid ? ask - bid : 0) + edge6;
        if (premium < 1e6) premium = 1e6;
        if (premium > maxPayoff6) premium = maxPayoff6;
    }

    /// @dev Opens a structure at the current `expiry` (strikes in SpreadVault's layout).
    function _openSpread(SpreadVault v, SpreadVault.Kind kind, uint256 k0, uint256 k1, uint256 k2, uint256 k3)
        internal
        returns (uint256 authId)
    {
        uint256[4] memory strikes = [k0, k1, k2, k3];
        vm.prank(lp);
        authId = v.openStructure(kind, strikes, expiry, 100_000e6);
    }

    // ── F2c: the delta-sized floor ───────────────────────────────────────────

    /// @dev Plan test. With deviationBps = 50, on every pricing path and for
    /// every strike on the grid, Ask - fair >= delta x 0.5% x spot (and
    /// fair - Bid >= the same on the paths that quote a Bid). Below the
    /// floor, a taker who sees the true price before the feed does would
    /// buy options the vault sells for less than they are worth.
    ///
    /// At 30 and 7 days that holds on the whole grid. At 1 day the 20% cap
    /// binds on slightly out-of-the-money strikes (delta x spot / price
    /// above 40), so the floor is asserted wherever the cap does not bind,
    /// and where it does the quote is exactly the capped rule (see
    /// test_spreadFloor_capLeavesShortDatedOtmBelowTheMove).
    function test_spreadFloor_coversDeviationMove() public {
        clVault.setOracleSpreadDefaults(DEVIATION, K_ONE);
        clRfq.setOracleSpreadDefaults(DEVIATION, K_ONE);
        clMargin.setOracleSpreadDefaults(DEVIATION, K_ONE);

        expiry = block.timestamp + 30 days;
        (uint256 floorBinds, uint256 capBinds) = _coverGrid();
        assertGe(floorBinds, 7, "30 days: the floor sets the half-spread on most strikes");
        assertEq(capBinds, 0, "30 days: the cap never binds on the grid");

        expiry = block.timestamp + 7 days;
        (floorBinds, capBinds) = _coverGrid();
        assertGe(floorBinds, 7, "7 days: the floor sets the half-spread on most strikes");
        assertEq(capBinds, 0, "7 days: the cap never binds on the grid");

        expiry = block.timestamp + 1 days;
        (floorBinds, capBinds) = _coverGrid();
        assertGe(floorBinds, 3, "1 day: the floor still binds where the cap does not");
        assertGe(capBinds, 4, "1 day: the cap binds near the money (K = 2,700 to 3,300)");
    }

    /// @dev One tenor of test_spreadFloor_coversDeviationMove, at the
    /// current `expiry`. Counts the strikes where the floor (not the base
    /// spread) sets the put Ask, and the quotes where the 20% cap binds.
    function _coverGrid() internal returns (uint256 floorBinds, uint256 capBinds) {
        uint256 putRange = _vaultRange(clVault, false);
        uint256 callRange = _vaultRange(clVault, true);
        uint256 rfqPut = _rfqRange(clRfq, false);
        uint256 rfqCall = _rfqRange(clRfq, true);
        uint256 marginPut = _marginRange();

        uint256[9] memory ks = _strikes();
        for (uint256 i; i < ks.length; ++i) {
            (uint256 fairPut, uint256 deltaPut) = _fair(ks[i], false);
            (uint256 fairCall, uint256 deltaCall) = _fair(ks[i], true);
            uint256 movePut = _hiddenMove(deltaPut, DEVIATION);
            uint256 moveCall = _hiddenMove(deltaCall, DEVIATION);
            (uint256 marginAsk,) = clMargin.quote(marginPut, ks[i], 1e18);

            // 6-decimal quotes in WAD: Asks round up and Bids down, so each
            // side is at least as wide as its unrounded unit price.
            if (_floorBps(ks[i], false, true) <= 2000) {
                assertGe(_putAsk(clVault, putRange, ks[i]) * 1e12, fairPut + movePut, "vault put Ask");
                assertGe(_rfqAsk(clRfq, rfqPut, ks[i]) * 1e12, fairPut + movePut, "lib put Ask");
                assertGe(marginAsk * 1e12, fairPut + movePut, "margin put Ask");
            } else {
                ++capBinds;
                assertEq(_putAsk(clVault, putRange, ks[i]), _ask6(ks[i], false, DEVIATION, 0), "capped vault put Ask");
                assertEq(_rfqAsk(clRfq, rfqPut, ks[i]), _ask6(ks[i], false, DEVIATION, 0), "capped lib put Ask");
                assertEq(marginAsk, _ask6(ks[i], false, DEVIATION, 0), "capped margin put Ask");
            }
            if (_floorBps(ks[i], true, true) <= 2000) {
                assertGe(_callAsk(clVault, callRange, ks[i]) * 1e12, fairCall + moveCall, "SwapVM call Ask");
                assertGe(_rfqAsk(clRfq, rfqCall, ks[i]) * 1e12, fairCall + moveCall, "lib call Ask");
            } else {
                ++capBinds;
                assertEq(_callAsk(clVault, callRange, ks[i]), _ask6(ks[i], true, DEVIATION, 0), "capped SwapVM call Ask");
                assertEq(_rfqAsk(clRfq, rfqCall, ks[i]), _ask6(ks[i], true, DEVIATION, 0), "capped lib call Ask");
            }
            if (_floorBps(ks[i], true, false) <= 2000) {
                assertLe(_callBid(clVault, callRange, ks[i]) * 1e12 + moveCall, fairCall, "SwapVM call Bid");
            } else {
                ++capBinds;
                assertEq(_callBid(clVault, callRange, ks[i]), _bid6(ks[i], true, DEVIATION, 0), "capped SwapVM call Bid");
            }

            // Not vacuous: the floor, not the 0.5% base half-spread, is what
            // covers the move.
            if (_putAsk(clVault, putRange, ks[i]) > _ask6(ks[i], false, 0, 0)) ++floorBinds;
        }
    }

    /// @dev The cap's known gap (README, BlackScholes.quote): one day out,
    /// a call 10% out of the money and a put 10% out of the money need a
    /// half-spread well above 20% to cover delta x 0.5% x spot, so at the
    /// cap their Ask is above fair value by less than that move. Longer
    /// expiries (7 and 30 days above) are covered on the whole grid.
    function test_spreadFloor_capLeavesShortDatedOtmBelowTheMove() public {
        clVault.setOracleSpreadDefaults(DEVIATION, K_ONE);
        expiry = block.timestamp + 1 days;
        uint256 putRange = _vaultRange(clVault, false);
        uint256 callRange = _vaultRange(clVault, true);

        assertGt(_floorBps(3300e18, true, true), 2000, "K = 3,300 call: the floor exceeds the cap");
        assertGt(_floorBps(2700e18, false, true), 2000, "K = 2,700 put: the floor exceeds the cap");
        (uint256 fairCall, uint256 deltaCall) = _fair(3300e18, true);
        (uint256 fairPut, uint256 deltaPut) = _fair(2700e18, false);
        uint256 callEdge = _callAsk(clVault, callRange, 3300e18) * 1e12 - fairCall;
        uint256 putEdge = _putAsk(clVault, putRange, 2700e18) * 1e12 - fairPut;
        assertLt(callEdge, _hiddenMove(deltaCall, DEVIATION), "1-day 3,300 call: edge below the move");
        assertLt(putEdge, _hiddenMove(deltaPut, DEVIATION), "1-day 2,700 put: edge below the move");
    }

    /// @dev Default deviationBps is 0, which is what a vault quoting from
    /// fresh Pyth prices uses: quotes are exactly the pre-F2c rule (base
    /// spread only). Turning it on widens the at-the-money put's edge over
    /// fair value more than 4x (half-spread 0.5% -> ~2.5%).
    function test_spreadFloor_offWhenDeviationZero() public {
        assertEq(clVault.defaultDeviationBps(), 0);
        uint256 putRange = _vaultRange(clVault, false);
        uint256 callRange = _vaultRange(clVault, true);
        uint256 rfqPut = _rfqRange(clRfq, false);

        uint256[9] memory ks = _strikes();
        for (uint256 i; i < ks.length; ++i) {
            assertEq(_putAsk(clVault, putRange, ks[i]), _ask6(ks[i], false, 0, 0), "vault put Ask: base spread only");
            assertEq(_callAsk(clVault, callRange, ks[i]), _ask6(ks[i], true, 0, 0), "call Ask: base spread only");
            assertEq(_callBid(clVault, callRange, ks[i]), _bid6(ks[i], true, 0, 0), "call Bid: base spread only");
            assertEq(_rfqAsk(clRfq, rfqPut, ks[i]), _ask6(ks[i], false, 0, 0), "lib put Ask: base spread only");
        }

        clVault.setOracleSpreadDefaults(DEVIATION, K_ONE);
        uint256 floored = _vaultRange(clVault, false);
        (uint256 fair,) = _fair(3000e18, false);
        uint256 baseEdge = _putAsk(clVault, putRange, 3000e18) * 1e12 - fair;
        uint256 flooredEdge = _putAsk(clVault, floored, 3000e18) * 1e12 - fair;
        assertGt(flooredEdge, baseEdge * 4, "ATM: the floor is several times the 0.5% base half-spread");
    }

    /// @dev Every path quotes exactly the written-out rule, Ask and Bid,
    /// with the floor live: the vault's puts, the SwapVM calls, and the
    /// shared library through RfqVault and MarginVault. SpreadVault quotes
    /// its own rule (_structureRule): a put credit spread is its long leg's
    /// Ask minus its short leg's Bid, neither leg floored, plus one edge
    /// sized from the structure's net delta.
    function test_spreadFloor_everyPathMatchesTheRule() public {
        clVault.setOracleSpreadDefaults(DEVIATION, K_ONE);
        clRfq.setOracleSpreadDefaults(DEVIATION, K_ONE);
        clMargin.setOracleSpreadDefaults(DEVIATION, K_ONE);
        clSpread.setOracleSpreadDefaults(DEVIATION, K_ONE);
        uint256 putRange = _vaultRange(clVault, false);
        uint256 callRange = _vaultRange(clVault, true);
        uint256 rfqCall = _rfqRange(clRfq, true);
        uint256 marginPut = _marginRange();

        uint256[9] memory ks = _strikes();
        for (uint256 i; i < ks.length; ++i) {
            assertEq(_putAsk(clVault, putRange, ks[i]), _ask6(ks[i], false, DEVIATION, 0), "vault put Ask");
            assertEq(_callAsk(clVault, callRange, ks[i]), _ask6(ks[i], true, DEVIATION, 0), "SwapVM call Ask");
            assertEq(_callBid(clVault, callRange, ks[i]), _bid6(ks[i], true, DEVIATION, 0), "SwapVM call Bid");
            assertEq(_rfqAsk(clRfq, rfqCall, ks[i]), _ask6(ks[i], true, DEVIATION, 0), "RfqVault call Ask");
            (uint256 marginAsk,) = clMargin.quote(marginPut, ks[i], 1e18);
            assertEq(marginAsk, _ask6(ks[i], false, DEVIATION, 0), "MarginVault put Ask");
        }

        uint256 structure = _putCredit(3000e18, 3200e18);
        (uint256 premium,,) = clSpread.quote(structure, 1e18);
        (uint256 want, uint256 edge) = _structureRule(_legs(3200e18, false), _legs(3000e18, false), DEVIATION, 200e6);
        assertGt(edge, 0, "the structure edge is live");
        assertEq(premium, want, "SpreadVault: Ask(long) - Bid(short), no per-leg floor, plus one net-delta edge");
    }

    // ── F2c for structures: one edge from the net delta ──────────────────────

    /// @dev Reviewer's cases (Chainlink, deviationBps = 50, base spread
    /// 0.5%): a per-leg floor charged |delta| x 0.5% x spot on BOTH legs,
    /// which deep in the money quoted debit spreads above their $100
    /// maximum payoff ($106 to $113). Quoted as one structure they come in
    /// below it by the rule itself (not by the cap), at exactly the rule,
    /// and still above fair value by the net-delta move.
    function test_spreadFloor_structureNeverQuotesAboveMaxPayoff() public {
        clSpread.setOracleSpreadDefaults(DEVIATION, K_ONE);
        _assertBelowMaxPayoff(30 days, 2400e18, 2500e18, true); // 30-day 2,400/2,500 call spread
        _assertBelowMaxPayoff(30 days, 3600e18, 3500e18, false); // 30-day 3,500/3,600 put spread
        _assertBelowMaxPayoff(7 days, 3400e18, 3300e18, false); // 7-day 3,300/3,400 put spread
        _assertBelowMaxPayoff(1 days, 3200e18, 3100e18, false); // 1-day 3,100/3,200 put spread
    }

    /// @dev A $100-wide debit spread, taker long `kLong`, short `kShort`.
    function _assertBelowMaxPayoff(uint256 tenor, uint256 kLong, uint256 kShort, bool isCall) internal {
        expiry = block.timestamp + tenor;
        uint256 authId = isCall
            ? _openSpread(clSpread, SpreadVault.Kind.CallCredit, 0, 0, kLong, kShort)
            : _openSpread(clSpread, SpreadVault.Kind.PutCredit, kShort, kLong, 0, 0);
        uint256 maxPayoff = 100e6;
        (uint256 premium,,) = clSpread.quote(authId, 1e18);

        uint256 perLeg = _ask6(kLong, isCall, DEVIATION, 0) - _bid6(kShort, isCall, DEVIATION, 0);
        assertGt(perLeg, maxPayoff, "a per-leg floor would quote above the max payoff");
        (uint256 want,) = _structureRule(_legs(kLong, isCall), _legs(kShort, isCall), DEVIATION, maxPayoff);
        assertEq(premium, want, "the structure rule");
        assertLt(premium, maxPayoff, "below the max payoff by the rule, not the cap");

        (uint256 fairLong, uint256 deltaLong) = _fair(kLong, isCall);
        (uint256 fairShort, uint256 deltaShort) = _fair(kShort, isCall);
        uint256 need = _hiddenMove(deltaLong > deltaShort ? deltaLong - deltaShort : deltaShort - deltaLong, DEVIATION);
        assertGe(premium * 1e12, fairLong - fairShort + need, "edge over fair covers the net-delta move");
    }

    /// @dev Reviewer's at-the-money case: a 30-day 3,000/3,200 call spread
    /// has net delta 0.5456 - 0.4351 = 0.11, so a 0.5% lag moves it by
    /// about $1.66. The structure's F2c edge (its premium with the floor
    /// minus without) is exactly ceil(|net delta| x 0.5% x spot) at the
    /// quote sigma, within 1% of that $1.66, where a per-leg floor needs
    /// (0.5456 + 0.4351) x 0.5% x 3,000 = $14.71.
    function test_spreadFloor_structureEdgeIsTheNetDeltaMove() public {
        uint256 plain = _openSpread(clSpread, SpreadVault.Kind.CallCredit, 0, 0, 3000e18, 3200e18);
        clSpread.setOracleSpreadDefaults(DEVIATION, K_ONE);
        uint256 floored = _openSpread(clSpread, SpreadVault.Kind.CallCredit, 0, 0, 3000e18, 3200e18);
        (uint256 p0,,) = clSpread.quote(plain, 1e18);
        (uint256 p1,,) = clSpread.quote(floored, 1e18);
        uint256 edge = p1 - p0;

        (uint256 want0,) = _structureRule(_legs(3000e18, true), _legs(3200e18, true), 0, 200e6);
        (uint256 want1, uint256 wantEdge) = _structureRule(_legs(3000e18, true), _legs(3200e18, true), DEVIATION, 200e6);
        assertEq(p0, want0, "deviationBps 0: legs' spreads only");
        assertEq(p1, want1, "deviationBps 50: plus the structure edge");
        assertEq(edge, wantEdge, "the F2c edge is exactly ceil(|net delta| x 0.5% x spot)");

        (, uint256 deltaLong) = _fair(3000e18, true);
        (, uint256 deltaShort) = _fair(3200e18, true);
        uint256 need = _hiddenMove(deltaLong - deltaShort, DEVIATION);
        assertApproxEqAbs(need, 1.66e18, 0.01e18, "net-delta move ~ $1.66");
        assertGe(edge * 1e12, need, "covers the net-delta move");
        assertApproxEqRel(edge * 1e12, need, 0.01e18, "close to the net-delta minimum");
        uint256 perLegNeed = _hiddenMove(deltaLong, DEVIATION) + _hiddenMove(deltaShort, DEVIATION);
        assertApproxEqAbs(perLegNeed, 14.71e18, 0.01e18, "per-leg sum ~ $14.71");
        assertLt(edge * 1e12 * 8, perLegNeed, "far below the per-leg sum");
    }

    /// @dev An iron condor (cash-settled vault) gets one edge for all four
    /// legs: its net delta nearly cancels, so the edge is a few cents, and
    /// the premium is the rule exactly, below the $200 maximum payoff.
    function test_spreadFloor_ironCondorOneNetDeltaEdge() public {
        SpreadVault cash = new SpreadVault(address(aqua), address(chainlink), address(0), owner, address(0), address(usdc));
        cash.setPricingDefaults(BASE_SPREAD, 25, IMPACT);
        cash.setOracleSpreadDefaults(DEVIATION, K_ONE);
        // Long put 2,800 / short put 2,600, long call 3,200 / short call 3,400.
        uint256 authId = _openSpread(cash, SpreadVault.Kind.IronCondor, 2600e18, 2800e18, 3200e18, 3400e18);
        (uint256 premium,, uint256 escrow) = cash.quote(authId, 1e18);

        (uint256 want, uint256 edge) =
            _structureRule(_legs(2800e18, false, 3200e18, true), _legs(2600e18, false, 3400e18, true), DEVIATION, 200e6);
        assertEq(premium, want, "condor: both wings' Ask - Bid plus one net-delta edge");
        assertGt(edge, 0);
        assertLt(edge, 0.5e6, "net delta nearly cancels: cents, not dollars");
        assertEq(escrow, 200e6, "escrow is the wider wing");
        assertLt(premium, escrow, "below the maximum payoff");
    }

    /// @dev The cap at the maximum payoff. One day out, a 2,400/2,500 call
    /// spread is worth almost exactly its $100 width, and the legs' 0.5%
    /// spreads alone (no F2c) put Ask - Bid above it: the taker pays $100.
    /// And at a size whose maximum payoff is under one USDC, the 1-USDC
    /// minimum gives way to it.
    function test_spreadQuote_cappedAtMaxPayoff() public {
        expiry = block.timestamp + 1 days;
        uint256 deep = _openSpread(clSpread, SpreadVault.Kind.CallCredit, 0, 0, 2400e18, 2500e18);
        (uint256 uncapped,) = _structureRule(_legs(2400e18, true), _legs(2500e18, true), 0, type(uint256).max);
        assertGt(uncapped, 100e6, "Ask - Bid exceeds the width deep in the money");
        (uint256 premium, uint256 fee,) = clSpread.quote(deep, 1e18);
        assertEq(premium, 100e6, "capped at the max payoff");
        assertEq(fee, 0, "no protocol fee set in this suite");

        expiry = block.timestamp + 30 days;
        uint256 put = _putCredit(3000e18, 3200e18);
        uint256 escrow;
        (premium,, escrow) = clSpread.quote(put, 0.001e18);
        assertEq(escrow, 200_000, "0.001 units of a $200-wide spread: $0.20 max payoff");
        assertEq(premium, 200_000, "the 1-USDC minimum gives way to the max payoff");
    }

    /// @dev The floor stays inside the 20% cap. A one-day call 10% out of
    /// the money has delta x spot / price far above 40 (the ratio at which
    /// 0.5% x ratio reaches 20%), so its half-spread is exactly the cap. A
    /// worthless option (delta 0) needs no floor: its Bid stays 0 without
    /// dividing by it, and its Ask is the Ask floor plus the base spread.
    function test_spreadFloor_keepsTheCap() public pure {
        uint256 t = 1 days;
        uint256 sigma = SmileMath.smileVol(SPOT, 3300e18, SIGMA, ALPHA, 0);
        (uint256 raw, uint256 delta) = BlackScholes.price(SPOT, 3300e18, t, sigma, true);
        uint256 askPrice = (raw > SPOT / 10_000 ? raw : SPOT / 10_000) + 1;
        assertGt(Math.mulDiv(delta * DEVIATION, SPOT, askPrice * 1e18), 2000, "uncapped floor would exceed 20%");
        assertEq(
            SmileMath.quote(SPOT, 3300e18, t, sigma, true, true, BASE_SPREAD, DEVIATION, 0),
            Math.ceilDiv(askPrice * 12_000, 1e4),
            "Ask = price x 1.2"
        );
        assertEq(
            SmileMath.quote(SPOT, 3300e18, t, sigma, true, false, BASE_SPREAD, DEVIATION, 0),
            (raw * 8000) / 1e4,
            "Bid = price x 0.8"
        );
        // Worthless option (1 hour, 20% out of the money): price and delta are 0.
        uint256 sigma1h = SmileMath.smileVol(SPOT, 3600e18, SIGMA, ALPHA, 0);
        (raw, delta) = BlackScholes.price(SPOT, 3600e18, 1 hours, sigma1h, true);
        assertEq(raw, 0);
        assertEq(delta, 0);
        assertEq(SmileMath.quote(SPOT, 3600e18, 1 hours, sigma1h, true, false, BASE_SPREAD, DEVIATION, 500), 0, "Bid 0");
        assertEq(
            SmileMath.quote(SPOT, 3600e18, 1 hours, sigma1h, true, true, BASE_SPREAD, DEVIATION, 0),
            Math.ceilDiv((SPOT / 10_000 + 1) * 10_050, 1e4),
            "Ask = Ask floor x 1.005"
        );
    }

    /// @dev deviationBps is carried like baseSpreadBps: an owner-set
    /// default, snapshotted into each range when it is created (a shipped
    /// call strategy commits to it), at most the 20% cap.
    function test_spreadFloor_ownerDefaultSnapshottedPerRange() public {
        assertEq(clVault.defaultConfMulBps(), K_ONE, "k defaults to 1.0");
        assertEq(clRfq.defaultConfMulBps(), K_ONE);
        assertEq(clSpread.defaultConfMulBps(), K_ONE);
        assertEq(clMargin.defaultConfMulBps(), K_ONE);

        vm.startPrank(lp);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, lp));
        clVault.setOracleSpreadDefaults(DEVIATION, K_ONE);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, lp));
        clRfq.setOracleSpreadDefaults(DEVIATION, K_ONE);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, lp));
        clSpread.setOracleSpreadDefaults(DEVIATION, K_ONE);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, lp));
        clMargin.setOracleSpreadDefaults(DEVIATION, K_ONE);
        vm.stopPrank();

        vm.expectRevert(AquaCollateralVault.SpreadTooHigh.selector);
        clVault.setOracleSpreadDefaults(2001, K_ONE);
        vm.expectRevert("spread too wide");
        clRfq.setOracleSpreadDefaults(2001, K_ONE);
        vm.expectRevert("spread too wide");
        clSpread.setOracleSpreadDefaults(2001, K_ONE);
        vm.expectRevert("spread too wide");
        clMargin.setOracleSpreadDefaults(2001, K_ONE);

        uint256 oldCall = _vaultRange(clVault, true);
        uint256 oldRfq = _rfqRange(clRfq, false);
        uint256 oldMargin = _marginRange();
        uint256 oldSpread = _putCredit(3000e18, 3200e18);
        clVault.setOracleSpreadDefaults(DEVIATION, 25_000);
        clRfq.setOracleSpreadDefaults(DEVIATION, 25_000);
        clMargin.setOracleSpreadDefaults(DEVIATION, 25_000);
        clSpread.setOracleSpreadDefaults(DEVIATION, 25_000);
        uint256 newCall = _vaultRange(clVault, true);
        uint256 newRfq = _rfqRange(clRfq, false);
        uint256 newMargin = _marginRange();
        uint256 newSpread = _putCredit(3000e18, 3200e18);

        (,,,,,,, uint16 dev, uint16 k,) = clVault.pricingOf(oldCall);
        assertEq(dev, 0, "existing range keeps its deviation");
        assertEq(k, K_ONE, "existing range keeps its k");
        (,,,,,,, dev, k,) = clVault.pricingOf(newCall);
        assertEq(dev, DEVIATION, "new range snapshots the deviation");
        assertEq(k, 25_000, "new range snapshots k");
        (,,,,, dev, k,) = clRfq.pricingOf(oldRfq);
        assertEq(dev, 0);
        assertEq(k, K_ONE);
        (,,,,, dev, k,) = clRfq.pricingOf(newRfq);
        assertEq(dev, DEVIATION);
        assertEq(k, 25_000);
        (,,, dev, k) = clMargin.pricingOf(oldMargin);
        assertEq(dev, 0);
        assertEq(k, K_ONE);
        (,,, dev, k) = clMargin.pricingOf(newMargin);
        assertEq(dev, DEVIATION);
        assertEq(k, 25_000);
        (,,,,,, dev, k,) = clSpread.pricingOf(oldSpread);
        assertEq(dev, 0);
        assertEq(k, K_ONE);
        (,,,,,, dev, k,) = clSpread.pricingOf(newSpread);
        assertEq(dev, DEVIATION);
        assertEq(k, 25_000);

        // The old range still quotes the old rule; the shipped call
        // strategy carries the new terms, so its order (and hash) differ.
        assertEq(_callAsk(clVault, oldCall, 3000e18), _ask6(3000e18, true, 0, 0));
        assertEq(_callAsk(clVault, newCall, 3000e18), _ask6(3000e18, true, DEVIATION, 0));
        (,,,,,,,,,,,, bytes32 oldHash,,,,) = clVault.authorizations(oldCall);
        assertEq(oldHash, keccak256(abi.encode(clVault.buildOrder(oldCall))));
    }

    // ── F2f: Pyth's confidence band ──────────────────────────────────────────

    /// @dev conf = 0 (the mock's default, and a calm market): k x 0 adds
    /// nothing, so a k = 1.0 range quotes exactly like a k = 0 range and
    /// exactly the spread-only rule, on every path.
    function test_conf_zero_leavesQuoteUnchanged() public {
        assertEq(adapter.confidenceBps(), 0);
        uint256 putK1 = _vaultRange(pythVault, false);
        uint256 callK1 = _vaultRange(pythVault, true);
        uint256 rfqK1 = _rfqRange(pythRfq, true);
        pythVault.setOracleSpreadDefaults(0, 0);
        pythRfq.setOracleSpreadDefaults(0, 0);
        uint256 putK0 = _vaultRange(pythVault, false);
        uint256 callK0 = _vaultRange(pythVault, true);
        uint256 rfqK0 = _rfqRange(pythRfq, true);

        uint256[9] memory ks = _strikes();
        for (uint256 i; i < ks.length; ++i) {
            assertEq(_putAsk(pythVault, putK1, ks[i]), _putAsk(pythVault, putK0, ks[i]), "put Ask");
            assertEq(_putAsk(pythVault, putK1, ks[i]), _ask6(ks[i], false, 0, 0), "put Ask = spread-only rule");
            assertEq(_callAsk(pythVault, callK1, ks[i]), _callAsk(pythVault, callK0, ks[i]), "call Ask");
            assertEq(_callAsk(pythVault, callK1, ks[i]), _ask6(ks[i], true, 0, 0), "call Ask = spread-only rule");
            assertEq(_callBid(pythVault, callK1, ks[i]), _bid6(ks[i], true, 0, 0), "call Bid = spread-only rule");
            assertEq(_rfqAsk(pythRfq, rfqK1, ks[i]), _rfqAsk(pythRfq, rfqK0, ks[i]), "lib Ask");
        }
    }

    /// @dev A 0.3% band (conf = $9 at $3,000) adds k x 30 bps to the
    /// half-spread on both sides: the Ask rises and the Bid falls, exactly
    /// by the rule, on every path; k = 2.0 doubles it; a band wider than
    /// the cap leaves the half-spread at 20%.
    function test_conf_widensAskAndBid() public {
        uint256 put = _vaultRange(pythVault, false);
        uint256 call = _vaultRange(pythVault, true);
        uint256 rfqPut = _rfqRange(pythRfq, false);
        pythVault.setOracleSpreadDefaults(0, 20_000);
        uint256 putK2 = _vaultRange(pythVault, false);

        uint256 askBefore = _putAsk(pythVault, put, 3000e18);
        uint256 callAskBefore = _callAsk(pythVault, call, 3000e18);
        uint256 callBidBefore = _callBid(pythVault, call, 3000e18);
        uint256 rfqBefore = _rfqAsk(pythRfq, rfqPut, 3000e18);

        pyth.setPriceWithConf(ETH_USD_ID, 3000e8, 9e8, -8, block.timestamp);
        assertEq(adapter.confidenceBps(), 30, "9 / 3000 = 30 bps");

        uint256[9] memory ks = _strikes();
        for (uint256 i; i < ks.length; ++i) {
            assertEq(_putAsk(pythVault, put, ks[i]), _ask6(ks[i], false, 0, 30), "vault put Ask + 30 bps");
            assertEq(_putAsk(pythVault, putK2, ks[i]), _ask6(ks[i], false, 0, 60), "k = 2.0: + 60 bps");
            assertEq(_callAsk(pythVault, call, ks[i]), _ask6(ks[i], true, 0, 30), "SwapVM call Ask + 30 bps");
            assertEq(_callBid(pythVault, call, ks[i]), _bid6(ks[i], true, 0, 30), "SwapVM call Bid - 30 bps");
            assertEq(_rfqAsk(pythRfq, rfqPut, ks[i]), _ask6(ks[i], false, 0, 30), "lib put Ask + 30 bps");
        }
        assertGt(_putAsk(pythVault, put, 3000e18), askBefore, "Ask widens");
        assertGt(_callAsk(pythVault, call, 3000e18), callAskBefore, "call Ask widens");
        assertLt(_callBid(pythVault, call, 3000e18), callBidBefore, "call Bid widens");
        assertGt(_rfqAsk(pythRfq, rfqPut, 3000e18), rfqBefore, "lib Ask widens");

        // A 25% band: the half-spread stops at the 20% cap.
        pyth.setPriceWithConf(ETH_USD_ID, 3000e8, 750e8, -8, block.timestamp);
        assertEq(adapter.confidenceBps(), 2500);
        assertEq(_putAsk(pythVault, put, 3000e18), _ask6(3000e18, false, 0, 2500), "capped");
        assertEq(_putAsk(pythVault, put, 3000e18), Math.ceilDiv(_unitWad(3000e18, false, true, 2000, 0, 0), 1e12));
    }

    /// @dev The band comes from the same Pyth price struct as the spot the
    /// adapter returns: each update moves both together, and the band is
    /// in bps of that update's own price (rounded up, maker-safe). It is
    /// subject to the same validity check as the price.
    function test_conf_readFromSamePriceAsSpot() public {
        pyth.setPriceWithConf(ETH_USD_ID, 3000e8, 3e8, -8, block.timestamp);
        (, int256 answer,, uint256 updatedAt,) = adapter.latestRoundData();
        assertEq(answer, 3000e8);
        assertEq(updatedAt, block.timestamp);
        assertEq(adapter.confidenceBps(), 10, "3 / 3000 = 10 bps");

        // A taker posts a newer update: price and band move together.
        vm.warp(block.timestamp + 5);
        pyth.setPriceWithConf(ETH_USD_ID, 2500e8, 5e8, -8, block.timestamp);
        (, answer,, updatedAt,) = adapter.latestRoundData();
        assertEq(answer, 2500e8);
        assertEq(updatedAt, block.timestamp);
        assertEq(adapter.confidenceBps(), 20, "5 / 2500 = 20 bps");

        // Same conf, double the price: half the bps (it divides by that price).
        pyth.setPriceWithConf(ETH_USD_ID, 5000e8, 5e8, -8, block.timestamp);
        assertEq(adapter.confidenceBps(), 10);
        // Rounded up: a 1-cent band at $3,000 is 0.03 bps.
        pyth.setPriceWithConf(ETH_USD_ID, 3000e8, 1e6, -8, block.timestamp);
        assertEq(adapter.confidenceBps(), 1);

        // Same check as the price.
        pyth.setPriceWithConf(ETH_USD_ID, 0, 5e8, -8, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(PythSpotAdapter.BadPythPrice.selector, int64(0)));
        adapter.latestRoundData();
        vm.expectRevert(abi.encodeWithSelector(PythSpotAdapter.BadPythPrice.selector, int64(0)));
        adapter.confidenceBps();
    }

    /// @dev Chainlink feeds and mocks have no confidence view: a k = 1.0
    /// range on a Chainlink vault quotes exactly like a k = 0 range, on
    /// every path, and the band helper reads 0 from them.
    function test_nonPythFeed_quoteUnchanged() public {
        assertEq(SmileMath.readConfSpreadBps(address(chainlink), K_ONE), 0, "no band on a Chainlink feed");
        assertEq(SmileMath.readConfSpreadBps(address(adapter), 0), 0, "k = 0 reads nothing");
        // Read right after a call that returned no data (setPriceWithConf):
        // the band's own return size must be what is checked.
        pyth.setPriceWithConf(ETH_USD_ID, 3000e8, 9e8, -8, block.timestamp);
        assertEq(SmileMath.readConfSpreadBps(address(adapter), K_ONE), 30);
        assertEq(SmileMath.readConfSpreadBps(address(adapter), 15_000), 45, "k = 1.5");
        // And right after one that returned a word: a feed that answers
        // with no data still adds nothing.
        SilentFeed silent = new SilentFeed();
        chainlink.decimals();
        assertEq(SmileMath.readConfSpreadBps(address(silent), K_ONE), 0, "empty answer: no band");

        uint256 putK1 = _vaultRange(clVault, false);
        uint256 callK1 = _vaultRange(clVault, true);
        uint256 rfqK1 = _rfqRange(clRfq, false);
        uint256 marginK1 = _marginRange();
        clVault.setOracleSpreadDefaults(0, 0);
        clRfq.setOracleSpreadDefaults(0, 0);
        clMargin.setOracleSpreadDefaults(0, 0);
        uint256 putK0 = _vaultRange(clVault, false);
        uint256 callK0 = _vaultRange(clVault, true);
        uint256 rfqK0 = _rfqRange(clRfq, false);
        uint256 marginK0 = _marginRange();

        uint256[9] memory ks = _strikes();
        for (uint256 i; i < ks.length; ++i) {
            assertEq(_putAsk(clVault, putK1, ks[i]), _putAsk(clVault, putK0, ks[i]), "put Ask");
            assertEq(_callAsk(clVault, callK1, ks[i]), _callAsk(clVault, callK0, ks[i]), "call Ask");
            assertEq(_callBid(clVault, callK1, ks[i]), _callBid(clVault, callK0, ks[i]), "call Bid");
            assertEq(_rfqAsk(clRfq, rfqK1, ks[i]), _rfqAsk(clRfq, rfqK0, ks[i]), "lib Ask");
            (uint256 m1,) = clMargin.quote(marginK1, ks[i], 1e18);
            (uint256 m0,) = clMargin.quote(marginK0, ks[i], 1e18);
            assertEq(m1, m0, "margin Ask");
        }
    }

    // ── The library still reproduces the vault, with both defenses live ─────

    /// @dev test_quote_putLegMatchesVaultPutQuote (SpreadVault.t.sol) with
    /// the F2c floor and the F2f band switched on: SmilePremiumLib, built
    /// from the main vault's own getters, still equals vault.putQuote to
    /// the wei, with the staleness slope and the fee gross-up live too.
    function test_quote_putLegMatchesVaultPutQuote_withFloorAndBand() public {
        pythVault.setProtocolFee(0.01e9, owner);
        pythVault.setOracleSpreadDefaults(DEVIATION, 15_000);
        vm.prank(lp);
        uint256 authId =
            pythVault.authorizeRange(2400e18, 3600e18, expiry, 100_000e6, address(usdc), address(usdc), false);
        // A 20-minute-old price (inside the range's 1-hour bound) with a 20 bps band.
        pyth.setPriceWithConf(ETH_USD_ID, 3000e8, 6e8, -8, block.timestamp - 20 minutes);

        (,,, uint256 exp,,,,,,, address sigmaSource, uint8 premiumDecimals,, int256 beta, uint16 spotStaleness, uint32 feeBps,) =
            pythVault.authorizations(authId);
        (uint16 base, uint16 slope, uint64 impact, uint16 sigmaMulBps,,,, uint16 dev, uint16 k, uint64 alphaSnap) = pythVault.pricingOf(authId);
        (uint256 spotWad, uint256 ageSec) = SmilePremiumLib.readSpot(IPriceOracle(address(adapter)), spotStaleness);
        assertGt(ageSec, 0, "staleness slope live");

        uint256[9] memory ks = _strikes();
        for (uint256 i; i < ks.length; ++i) {
            SmilePremiumLib.Terms memory t = SmilePremiumLib.Terms({
                spotWad: spotWad,
                ageSec: ageSec,
                strike: ks[i],
                expiry: exp,
                sigmaSource: sigmaSource,
                beta: beta,
                alpha: alphaSnap,
                sigmaMulBps: sigmaMulBps,
                baseSpreadBps: base,
                stalenessSpreadBpsPerHour: slope,
                impactPerUnit: impact,
                isCall: false,
                deviationBps: dev,
                confSpreadBps: SmileMath.readConfSpreadBps(address(adapter), k)
            });
            (uint256 libPremium, uint256 libFee) = SmilePremiumLib.quote(t, 1e18, true, premiumDecimals, feeBps);
            (uint256 vaultPremium, uint256 vaultFee) = pythVault.putQuote(authId, ks[i], 1e18);
            assertEq(libPremium, vaultPremium, "library Ask == vault.putQuote, to the wei");
            assertEq(libFee, vaultFee, "fee gross-up identical");
        }
        assertEq(SmileMath.readConfSpreadBps(address(adapter), k), 30, "k = 1.5 x 20 bps band");
    }
}
