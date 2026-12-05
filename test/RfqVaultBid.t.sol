// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "forge-std/Test.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import { Aqua } from "@1inch/aqua/src/Aqua.sol";

import { RfqVault } from "../src/periphery/RfqVault.sol";
import { AquaOptionSettlement } from "../src/vaults/AquaOptionSettlement.sol";
import { OptionTokenFactory } from "../src/OptionTokenFactory.sol";
import { MockV3Aggregator } from "../src/mocks/MockV3Aggregator.sol";
import { NtMockERC20 } from "./RfqVaultNetting.t.sol";
import { MockBloxAccount } from "./RfqVaultDelegatedSigner.t.sol";

/// @notice A6a: signed bid quotes. A writes and sells a call; B bids for it;
/// the holder sells into B's bid, fee-free.
contract RfqVaultBidTest is Test {
    Aqua aqua;
    RfqVault rfq;
    MockV3Aggregator oracle;
    NtMockERC20 weth;
    NtMockERC20 usdc;

    uint256 keyA = 0xA11CE;
    uint256 keyB = 0xB0B0;
    address lpA;
    address lpB;
    address holder = address(0xB0B);
    uint256 constant K = 3000e18;
    uint256 expiry;
    uint256 rangeA;
    uint256 rangeB;
    address token;

    function setUp() public {
        lpA = vm.addr(keyA);
        lpB = vm.addr(keyB);
        weth = new NtMockERC20("Wrapped Ether", "WETH", 18);
        usdc = new NtMockERC20("USD Coin", "USDC", 6);
        aqua = new Aqua();
        oracle = new MockV3Aggregator(8, 3000e8);
        rfq = new RfqVault(address(aqua), address(oracle), address(0), address(this), address(new OptionTokenFactory()), address(weth), address(usdc));
        rfq.setProtocolFee(0.01e9, address(0xFEE));
        AquaOptionSettlement settlement = new AquaOptionSettlement(address(this), address(this), address(oracle));
        settlement.setRegistrar(address(rfq));
        rfq.setSettlement(address(settlement));
        expiry = vm.getBlockTimestamp() + 30 days;
        for (uint256 i; i < 2; ++i) {
            address lp = i == 0 ? lpA : lpB;
            weth.mint(lp, 10e18);
            usdc.mint(lp, 100_000e6);
            vm.startPrank(lp);
            weth.approve(address(aqua), type(uint256).max);
            usdc.approve(address(rfq), type(uint256).max);
            vm.stopPrank();
        }
        usdc.mint(holder, 10_000e6);
        vm.prank(holder);
        usdc.approve(address(rfq), type(uint256).max);
        rangeA = _open(lpA);
        rangeB = _open(lpB);
        // The holder buys 1 call from A.
        RfqVault.Quote memory q = RfqVault.Quote(rangeA, K, 1e18, 270e6, vm.getBlockTimestamp() + 60, 1);
        bytes memory qs = _sig(keyA, rfq.quoteHash(q));
        vm.prank(holder);
        (token,) = rfq.fill(q, qs, 1e18, type(uint256).max);
        vm.prank(holder);
        IERC20(token).approve(address(rfq), type(uint256).max);
    }

    function _open(address lp) internal returns (uint256 authId) {
        vm.prank(lp);
        authId = rfq.openRange(2500e18, 3500e18, expiry, 5e18, true);
        (address app, bytes memory strategy, address[] memory tokens, uint256[] memory amounts) = rfq.getShipParams(authId);
        vm.prank(lp);
        aqua.ship(app, strategy, tokens, amounts);
    }

    function _sig(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _bid(uint256 nonce) internal view returns (RfqVault.Bid memory) {
        return RfqVault.Bid(rangeB, K, 1e18, 279.03e6, vm.getBlockTimestamp() + 60, nonce);
    }

    function test_bidFill_movesTokensAndUsdc() public {
        RfqVault.Bid memory b = _bid(7);
        uint256 holderUsdc = usdc.balanceOf(holder);
        uint256 lpUsdc = usdc.balanceOf(lpB);
        bytes memory sig1 = _sig(keyB, rfq.bidHash(b));
        vm.prank(holder);
        uint256 proceeds = rfq.fillBid(b, sig1, 1e18, 279e6);
        assertEq(proceeds, 279.03e6);
        assertEq(IERC20(token).balanceOf(holder), 0);
        assertEq(IERC20(token).balanceOf(lpB), 1e18, "B now holds A's option");
        assertEq(usdc.balanceOf(holder) - holderUsdc, 279.03e6);
        assertEq(lpUsdc - usdc.balanceOf(lpB), 279.03e6);
    }

    function test_bid_feeFree() public {
        uint256 feeBefore = usdc.balanceOf(address(0xFEE));
        RfqVault.Bid memory b = _bid(7);
        bytes memory sig2 = _sig(keyB, rfq.bidHash(b));
        vm.prank(holder);
        rfq.fillBid(b, sig2, 1e18, 0);
        assertEq(usdc.balanceOf(address(0xFEE)), feeBefore, "no protocol fee on a sale");
    }

    function test_bid_replayAndExpiryRejected() public {
        RfqVault.Bid memory b = RfqVault.Bid(rangeB, K, 1e18, 279e6, vm.getBlockTimestamp() + 60, 7);
        bytes memory sig = _sig(keyB, rfq.bidHash(b));
        vm.prank(holder);
        rfq.fillBid(b, sig, 0.5e18, 0);
        vm.prank(holder);
        vm.expectRevert(RfqVault.QuoteUsed.selector);
        rfq.fillBid(b, sig, 0.5e18, 0);

        RfqVault.Bid memory late = _bid(8);
        bytes memory lateSig = _sig(keyB, rfq.bidHash(late));
        vm.warp(late.ttl + 1);
        vm.prank(holder);
        vm.expectRevert(RfqVault.QuoteExpired.selector);
        rfq.fillBid(late, lateSig, 0.5e18, 0);
    }

    function test_bid_onlyGenuineRfqTokens_andRightSigner() public {
        // No series at 3,200 yet: nothing genuine to sell.
        RfqVault.Bid memory b = RfqVault.Bid(rangeB, 3200e18, 1e18, 200e6, vm.getBlockTimestamp() + 60, 9);
        bytes memory sig3 = _sig(keyB, rfq.bidHash(b));
        vm.prank(holder);
        vm.expectRevert(RfqVault.UnknownRange.selector);
        rfq.fillBid(b, sig3, 1e18, 0);
        // A's key cannot commit B's USDC.
        RfqVault.Bid memory forged = _bid(10);
        bytes memory sig4 = _sig(keyA, rfq.bidHash(forged));
        vm.prank(holder);
        vm.expectRevert(abi.encodeWithSelector(RfqVault.BadSigner.selector, lpA, lpB));
        rfq.fillBid(forged, sig4, 1e18, 0);
        // Proceeds below the seller's minimum revert.
        RfqVault.Bid memory ok = _bid(11);
        bytes memory sig5 = _sig(keyB, rfq.bidHash(ok));
        vm.prank(holder);
        vm.expectRevert(RfqVault.PremiumAboveMax.selector);
        rfq.fillBid(ok, sig5, 1e18, 280e6);
    }

    function test_bid_delegatedSigner() public {
        // A Bloxchain-account LP: its agent wallet in the role signs the bid.
        uint256 agentKey = 0xA6E;
        bytes32 role = keccak256("QUOTE_SIGNER");
        address bc = address(0xBC);
        MockBloxAccount acct = new MockBloxAccount(address(this), bc, 1 days);
        usdc.mint(address(acct), 1_000e6);
        vm.startPrank(bc);
        acct.createRole(role);
        acct.addWallet(role, vm.addr(agentKey));
        acct.requestAndApproveExecution(address(usdc), abi.encodeCall(IERC20.approve, (address(rfq), type(uint256).max)));
        acct.requestAndApproveExecution(address(rfq), abi.encodeCall(RfqVault.openRange, (2500e18, 3500e18, expiry, 1e18, true)));
        uint256 authId = rfq.nextAuthId() - 1;
        acct.requestAndApproveExecution(address(rfq), abi.encodeCall(RfqVault.setSignerPolicy, (authId, role, 0, 0, 5e18)));
        vm.stopPrank();

        RfqVault.Bid memory b = RfqVault.Bid(authId, K, 1e18, 265e6, vm.getBlockTimestamp() + 60, 1); // under formulaQuote
        bytes memory sig6 = _sig(agentKey, rfq.bidHash(b));
        vm.prank(holder);
        rfq.fillBid(b, sig6, 1e18, 0);
        assertEq(IERC20(token).balanceOf(address(acct)), 1e18);
        assertEq(usdc.balanceOf(address(acct)), 735e6);
    }

    function test_bid_delegateAboveFormula_rejected() public {
        // An agent bidding far above the protocol's Ask could sell its own tokens into its
        // own bid and drain the LP's USDC: a delegate's bid is capped at formulaQuote.
        uint256 agentKey = 0xA6E;
        bytes32 role = keccak256("QUOTE_SIGNER");
        address bc = address(0xBC);
        MockBloxAccount acct = new MockBloxAccount(address(this), bc, 1 days);
        usdc.mint(address(acct), 10_000e6);
        vm.startPrank(bc);
        acct.createRole(role);
        acct.addWallet(role, vm.addr(agentKey));
        acct.requestAndApproveExecution(address(usdc), abi.encodeCall(IERC20.approve, (address(rfq), type(uint256).max)));
        acct.requestAndApproveExecution(address(rfq), abi.encodeCall(RfqVault.openRange, (2500e18, 3500e18, expiry, 1e18, true)));
        uint256 authId = rfq.nextAuthId() - 1;
        acct.requestAndApproveExecution(address(rfq), abi.encodeCall(RfqVault.setSignerPolicy, (authId, role, 0, 0, 5e18)));
        vm.stopPrank();
        (uint256 formula,) = rfq.formulaQuote(authId, K, 1e18);
        RfqVault.Bid memory b = RfqVault.Bid(authId, K, 1e18, 9_000e6, vm.getBlockTimestamp() + 60, 1);
        bytes memory sig = _sig(agentKey, rfq.bidHash(b));
        vm.prank(holder);
        vm.expectRevert(abi.encodeWithSelector(RfqVault.BidAboveFormula.selector, 9_000e6, formula));
        rfq.fillBid(b, sig, 1e18, 0);
    }

    function test_bid_thenCoverShort_netsTheWriter() public {
        // A buys its own option back through its bid and nets it at once (Fix 3).
        RfqVault.Bid memory b = RfqVault.Bid(rangeA, K, 1e18, 268e6, vm.getBlockTimestamp() + 60, 2);
        bytes memory sig7 = _sig(keyA, rfq.bidHash(b));
        vm.prank(holder);
        rfq.fillBid(b, sig7, 1e18, 0);
        uint256 wethBefore = weth.balanceOf(lpA);
        vm.prank(lpA);
        uint256 released = rfq.coverShort(rangeA, K, 1e18);
        assertEq(released, 1e18);
        assertEq(weth.balanceOf(lpA) - wethBefore, 1e18, "covering WETH returned");
    }
}
