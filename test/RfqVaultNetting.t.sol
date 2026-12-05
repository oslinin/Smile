// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "forge-std/Test.sol";
import { ERC20 } from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import { Aqua } from "@1inch/aqua/src/Aqua.sol";

import { RfqVault } from "../src/periphery/RfqVault.sol";
import { AquaOptionSettlement } from "../src/vaults/AquaOptionSettlement.sol";
import { OptionTokenFactory } from "../src/OptionTokenFactory.sol";
import { MockV3Aggregator } from "../src/mocks/MockV3Aggregator.sol";

contract NtMockERC20 is ERC20 {
    uint8 private immutable _dec;
    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) { _dec = d; }
    function decimals() public view override returns (uint8) { return _dec; }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
}

/// @notice Fix 3: RfqVault series keyed by terms; an offsetting position frees capital.
contract RfqVaultNettingTest is Test {
    Aqua aqua;
    RfqVault rfq;
    AquaOptionSettlement settlement;
    MockV3Aggregator oracle;
    NtMockERC20 weth;
    NtMockERC20 usdc;

    uint256 keyA = 0xA11CE;
    uint256 keyB = 0xB0B0;
    address lpA;
    address lpB;
    address holder = address(0xB0B);
    address holder2 = address(0xC0C);
    uint256 constant K = 3000e18;
    uint256 expiry;

    function setUp() public {
        lpA = vm.addr(keyA);
        lpB = vm.addr(keyB);
        weth = new NtMockERC20("Wrapped Ether", "WETH", 18);
        usdc = new NtMockERC20("USD Coin", "USDC", 6);
        aqua = new Aqua();
        oracle = new MockV3Aggregator(8, 3000e8);
        rfq = new RfqVault(address(aqua), address(oracle), address(0), address(this), address(new OptionTokenFactory()), address(weth), address(usdc));
        rfq.setPricingDefaults(50, 25, 0.001e18);
        rfq.setProtocolFee(0.01e9, address(this));
        settlement = new AquaOptionSettlement(address(this), address(this), address(oracle));
        settlement.setRegistrar(address(rfq));
        rfq.setSettlement(address(settlement));
        expiry = vm.getBlockTimestamp() + 30 days;
        for (uint256 i; i < 2; ++i) {
            address lp = i == 0 ? lpA : lpB;
            weth.mint(lp, 10e18);
            usdc.mint(lp, 100_000e6);
            vm.startPrank(lp);
            weth.approve(address(aqua), type(uint256).max);
            usdc.approve(address(aqua), type(uint256).max);
            usdc.approve(address(rfq), type(uint256).max);
            vm.stopPrank();
        }
        for (uint256 i; i < 2; ++i) {
            address h = i == 0 ? holder : holder2;
            usdc.mint(h, 1_000_000e6);
            vm.prank(h);
            usdc.approve(address(rfq), type(uint256).max);
        }
    }

    function _open(uint256 key, bool isCall, uint256 cap) internal returns (uint256 authId) {
        address lp = vm.addr(key);
        vm.prank(lp);
        authId = rfq.openRange(2500e18, 3500e18, expiry, cap, isCall);
        (address app, bytes memory strategy, address[] memory tokens, uint256[] memory amounts) = rfq.getShipParams(authId);
        vm.prank(lp);
        aqua.ship(app, strategy, tokens, amounts);
    }

    function _fill(uint256 key, uint256 authId, address buyer, uint256 amount, uint256 nonce) internal returns (address token) {
        RfqVault.Quote memory q = RfqVault.Quote(authId, K, amount, 270e6, vm.getBlockTimestamp() + 60, nonce);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, rfq.quoteHash(q));
        bytes memory sig = abi.encodePacked(r, s, v);
        vm.prank(buyer);
        (token,) = rfq.fill(q, sig, amount, type(uint256).max);
    }

    function test_identicalTerms_mintTheSameToken() public {
        uint256 a = _open(keyA, true, 5e18);
        uint256 b = _open(keyB, true, 5e18);
        address tA = _fill(keyA, a, holder, 1e18, 1);
        address tB = _fill(keyB, b, holder, 1e18, 1);
        assertEq(tA, tB, "one token per (expiry, strike, call)");
        assertEq(rfq.seriesId(a, K), rfq.seriesId(b, K), "one settlement series");
        assertEq(IERC20(tA).balanceOf(holder), 2e18);
        assertEq(rfq.seriesLocked(tA), 2e18, "both writers' escrow pooled");
    }

    function test_coverShort_releasesExactEscrow_callAndPut() public {
        uint256 a = _open(keyA, true, 5e18);
        address token = _fill(keyA, a, holder, 2e18, 1);
        vm.prank(holder);
        IERC20(token).transfer(lpA, 0.5e18);
        uint256 w0 = weth.balanceOf(lpA);
        vm.prank(lpA);
        uint256 released = rfq.coverShort(a, K, 0.5e18);
        assertEq(released, 0.5e18, "a call releases 1 WETH per unit");
        assertEq(weth.balanceOf(lpA) - w0, 0.5e18);

        uint256 p = _open(keyB, false, 50_000e6);
        address putToken = _fill(keyB, p, holder, 1e18, 2);
        vm.prank(holder);
        IERC20(putToken).transfer(lpB, 1e18);
        uint256 u0 = usdc.balanceOf(lpB);
        vm.prank(lpB);
        assertEq(rfq.coverShort(p, K, 1e18), 3000e6, "a put releases the strike in USDC");
        assertEq(usdc.balanceOf(lpB) - u0, 3000e6);
    }

    function test_coverShort_onlyLp_onlyOwnUnits_beforeExpiry() public {
        uint256 a = _open(keyA, true, 5e18);
        address token = _fill(keyA, a, holder, 1e18, 1);
        vm.prank(holder);
        vm.expectRevert(RfqVault.NotLp.selector);
        rfq.coverShort(a, K, 1e18);
        // lpB holds tokens but is not short through range a's series units beyond its own.
        uint256 b = _open(keyB, true, 5e18);
        vm.prank(holder);
        IERC20(token).transfer(lpB, 1e18);
        vm.prank(lpB);
        vm.expectRevert(RfqVault.NotEnoughShort.selector);
        rfq.coverShort(b, K, 1e18);
        vm.warp(expiry);
        vm.prank(lpA);
        vm.expectRevert(RfqVault.Expired.selector);
        rfq.coverShort(a, K, 1e18);
    }

    /// The tradfi early exit: B is short to a holder, buys the same option
    /// from A, nets it, and gets its escrow back; A's holder is unaffected.
    function test_netting_otherHoldersUnaffected() public {
        uint256 a = _open(keyA, true, 5e18);
        uint256 b = _open(keyB, true, 5e18);
        address token = _fill(keyB, b, holder, 1e18, 1);   // B short 1 to holder
        _fill(keyA, a, lpB, 1e18, 1);                      // B buys the same option from A
        uint256 w0 = weth.balanceOf(lpB);
        vm.prank(lpB);
        rfq.coverShort(b, K, 1e18);                         // B nets: flat, escrow back
        assertEq(weth.balanceOf(lpB) - w0, 1e18);
        assertEq(IERC20(token).totalSupply(), 1e18, "holder's option still outstanding");

        vm.warp(expiry);
        settlement.settleSeries(rfq.seriesId(a, K), 3600e18);
        vm.prank(holder);
        uint256 paid = rfq.redeem(b, K, 1e18);              // redeemed through either range
        assertEq(paid, uint256(1e18) * 600e18 / 3600e18, "paid in full from A's escrow");
        vm.prank(lpA);
        uint256 back = rfq.reclaim(a, K);
        assertApproxEqAbs(paid + back, 1e18, 1);
        vm.prank(lpB);
        vm.expectRevert(RfqVault.NothingToReclaim.selector);
        rfq.reclaim(b, K);
    }

    function testFuzz_escrowConservedThroughSettlement(uint256 priceE18, uint256 amtA, uint256 amtB, bool writersFirst) public {
        priceE18 = bound(priceE18, 2000e18, 5000e18);
        amtA = bound(amtA, 1e15, 3e18);
        amtB = bound(amtB, 1e15, 3e18);
        uint256 a = _open(keyA, true, 5e18);
        uint256 b = _open(keyB, true, 5e18);
        address token = _fill(keyA, a, holder, amtA, 1);
        _fill(keyB, b, holder2, amtB, 1);
        vm.warp(expiry);
        settlement.settleSeries(rfq.seriesId(a, K), priceE18);

        uint256 owedA = priceE18 > K ? amtA * (priceE18 - K) / priceE18 : 0;
        uint256 owedB = priceE18 > K ? amtB * (priceE18 - K) / priceE18 : 0;
        uint256 p1;
        uint256 p2;
        if (writersFirst) {
            _tryReclaim(lpA, a);
            _tryReclaim(lpB, b);
            vm.prank(holder2); p2 = rfq.redeem(a, K, amtB);
            vm.prank(holder); p1 = rfq.redeem(b, K, amtA);
        } else {
            vm.prank(holder); p1 = rfq.redeem(a, K, amtA);
            vm.prank(holder2); p2 = rfq.redeem(b, K, amtB);
            _tryReclaim(lpA, a);
            _tryReclaim(lpB, b);
        }
        // Holders are paid in full whatever the order (the writers' reserves are rounded up).
        assertEq(p1, owedA, "holder 1 paid in full");
        assertEq(p2, owedB, "holder 2 paid in full");
        assertEq(IERC20(token).totalSupply(), 0);
        // Nothing created: every WETH that came in went to a holder, a writer, or <= 2 wei of dust.
        assertLe(weth.balanceOf(address(rfq)), 2);
        assertEq(weth.balanceOf(address(rfq)), rfq.seriesLocked(token));
    }

    function _tryReclaim(address lp, uint256 authId) internal {
        vm.prank(lp);
        try rfq.reclaim(authId, K) { } catch { }
    }
}
