// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "forge-std/Test.sol";
import { ERC20 } from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import { Aqua } from "@1inch/aqua/src/Aqua.sol";

import { BookVault } from "../src/periphery/BookVault.sol";
import { StressBookVault } from "../src/periphery/StressBookVault.sol";
import { RfqVault } from "../src/periphery/RfqVault.sol";
import { AquaOptionSettlement } from "../src/vaults/AquaOptionSettlement.sol";
import { OptionTokenFactory } from "../src/OptionTokenFactory.sol";
import { MockV3Aggregator } from "../src/mocks/MockV3Aggregator.sol";
import { DemoSwapRouter } from "../src/mocks/DemoSwapRouter.sol";
import { BlackScholes } from "../src/swapvm/BlackScholes.sol";

contract SbMockERC20 is ERC20 {
    uint8 private immutable _dec;
    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) { _dec = d; }
    function decimals() public view override returns (uint8) { return _dec; }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
}

/// @notice Fix 5: stress-tested margin lets a partial delta hedge count;
/// margin call, then liquidation by takeover into a fully covered book.
contract StressBookVaultTest is Test {
    SbMockERC20 usdc;
    SbMockERC20 weth;
    MockV3Aggregator oracle;
    RfqVault rfq;
    StressBookVault book;
    AquaOptionSettlement settlement;

    uint256 writerKey = 0x5E11;
    address writer;
    address taker = address(0x7A4E);
    address liquidator = address(0x1100D);
    uint256 constant K = 3000e18;
    uint256 expiry;

    function setUp() public {
        writer = vm.addr(writerKey);
        usdc = new SbMockERC20("USD Coin", "USDC", 6);
        weth = new SbMockERC20("Wrapped Ether", "WETH", 18);
        oracle = new MockV3Aggregator(8, 3000e8);
        OptionTokenFactory factory = new OptionTokenFactory();
        rfq = new RfqVault(address(new Aqua()), address(oracle), address(0), address(this), address(factory), address(weth), address(usdc));
        DemoSwapRouter router = new DemoSwapRouter(address(oracle), address(weth), address(usdc));
        book = new StressBookVault(address(usdc), address(weth), address(oracle), address(rfq), address(router), 500, address(factory), address(this));
        settlement = new AquaOptionSettlement(address(this), address(this), address(oracle));
        settlement.setRegistrar(address(book));
        book.setSettlement(address(settlement));
        book.setProtocolFee(0.01e9, address(0xDA0));
        expiry = vm.getBlockTimestamp() + 30 days;

        weth.mint(writer, 10e18);
        usdc.mint(writer, 100_000e6);
        usdc.mint(taker, 1_000_000e6);
        weth.mint(liquidator, 10e18);
        usdc.mint(liquidator, 100_000e6);
        vm.startPrank(writer);
        weth.approve(address(book), type(uint256).max);
        usdc.approve(address(book), type(uint256).max);
        vm.stopPrank();
        vm.prank(taker);
        usdc.approve(address(book), type(uint256).max);
        vm.startPrank(liquidator);
        weth.approve(address(book), type(uint256).max);
        usdc.approve(address(book), type(uint256).max);
        vm.stopPrank();
    }

    function _quote(uint256 exp, uint256 nonce) internal view returns (BookVault.Quote memory q) {
        q = BookVault.Quote(writer, exp, K, true, 1e18, 268.68e6, vm.getBlockTimestamp() + 60, nonce);
    }

    function _sell(uint256 exp, uint256 nonce) internal returns (address token) {
        BookVault.Quote memory q = _quote(exp, nonce);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(writerKey, book.quoteHash(q));
        vm.prank(taker);
        (token,) = book.fill(q, abi.encodePacked(r, s, v), 1e18, type(uint256).max);
    }

    function _stressBook(uint256 wethAmt) internal returns (address token) {
        vm.startPrank(writer);
        book.enableStress(expiry);
        book.deposit(expiry, 0, wethAmt);
        vm.stopPrank();
        token = _sell(expiry, 1);
    }

    function _status() internal view returns (StressBookVault.Status st) {
        (,, st) = book.stressOf(writer, expiry);
    }

    // ── a partial hedge counts only under stress ─────────────────────────────

    function test_partialHedge_fix4Rejects_stressAccepts() public {
        // Fix 4 book (another expiry): 0.55 WETH cannot cover a short call.
        uint256 exp2 = expiry + 1 days;
        vm.prank(writer);
        book.deposit(exp2, 0, 0.55e18);
        BookVault.Quote memory q = _quote(exp2, 9);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(writerKey, book.quoteHash(q));
        vm.prank(taker);
        vm.expectPartialRevert(BookVault.BookUndercollateralized.selector);
        book.fill(q, abi.encodePacked(r, s, v), 1e18, type(uint256).max);

        // Stress book: the same 0.55 WETH hedge passes the +/-30% stress test.
        _stressBook(0.55e18);
        (int256 minEq, int256 buf, StressBookVault.Status st) = book.stressOf(writer, expiry);
        assertEq(uint8(st), uint8(StressBookVault.Status.HEALTHY));
        assertEq(buf, 60e18, "buffer: 2% of $3,000 notional");
        assertGt(minEq, buf);
    }

    function test_stressMatchesIndependentGrid() public {
        _stressBook(0.55e18);
        (int256 minEq,,) = book.stressOf(writer, expiry);
        uint256 t = expiry - vm.getBlockTimestamp();
        int256 want = type(int256).max;
        uint256 usdcWad = book.bookOf(writer, expiry).usdc * 1e12;
        for (uint256 i; i < 7; ++i) {
            uint256 s = 3000e18 * (7000 + 1000 * i) / 1e4;
            for (uint256 j; j < 2; ++j) {
                uint256 sig = j == 0 ? 0.7e18 : 0.9e18;
                (uint256 c,) = BlackScholes.price(s, K, t, sig, true);
                // shorts rounded up, as the vault does: ceil(1e18 * c / 1e18) == c for one unit
                int256 eq = int256(usdcWad + 0.55e18 * s / 1e18) - int256(c);
                assertEq(book.equityAt(writer, expiry, s, sig), eq, "equity at a grid point");
                if (eq < want) want = eq;
            }
        }
        assertEq(minEq, want, "min over the 14 grid points");
    }

    function test_writerCanWithdrawDownToTheStressLimit() public {
        _stressBook(0.55e18);
        // About 0.2 WETH covers the +30% / high-vol point (equity >= $60 buffer); 0.1 does not.
        vm.prank(writer);
        vm.expectPartialRevert(StressBookVault.StressMarginShort.selector);
        book.withdraw(expiry, 0, 0.45e18);
        vm.prank(writer);
        book.withdraw(expiry, 0, 0.3e18);
        assertEq(uint8(_status()), uint8(StressBookVault.Status.HEALTHY));
    }

    // ── margin call, then liquidation by takeover ────────────────────────────

    function test_marginCall_thenLiquidation_takeoverRestoresFullCoverage() public {
        _stressBook(0.3e18);
        assertEq(uint8(_status()), uint8(StressBookVault.Status.HEALTHY));

        // Find a rally that puts the book in the margin-call band.
        int256 p = 3000;
        while (_status() == StressBookVault.Status.HEALTHY && p < 5000) {
            p += 10;
            oracle.setAnswer(p * 1e8);
        }
        assertEq(uint8(_status()), uint8(StressBookVault.Status.MARGIN_CALL), "margin call before liquidation");
        // In a margin call, risk-adding actions revert; adding collateral works.
        vm.prank(writer);
        vm.expectPartialRevert(StressBookVault.StressMarginShort.selector);
        book.withdraw(expiry, 1e6, 0);
        vm.prank(liquidator);
        vm.expectRevert(StressBookVault.NotLiquidatable.selector);
        book.takeover(writer, expiry, 0, 1e18);

        // Further rally: liquidatable.
        while (_status() != StressBookVault.Status.LIQUIDATABLE && p < 6000) {
            p += 25;
            oracle.setAnswer(p * 1e8);
        }
        assertEq(uint8(_status()), uint8(StressBookVault.Status.LIQUIDATABLE));

        // Too little collateral: the takeover must leave the book fully covered (Fix 4 rule).
        vm.prank(liquidator);
        vm.expectPartialRevert(BookVault.BookUndercollateralized.selector);
        book.takeover(writer, expiry, 0, 0.5e18);
        vm.prank(liquidator);
        book.takeover(writer, expiry, 0, 0.7e18);

        assertEq(book.ownerOf(writer, expiry), liquidator, "liquidator owns the book");
        assertFalse(book.stressMode(book.bookKey(writer, expiry)), "back under the worst-case rule");
        (,, bool ok) = book.worstCase(writer, expiry);
        assertTrue(ok, "fully covered: 1 WETH per short call");

        // The original writer lost control: no withdrawals, no new quotes.
        vm.prank(writer);
        vm.expectRevert(BookVault.NotWriter.selector);
        book.withdraw(expiry, 1e6, 0);
        BookVault.Quote memory q = _quote(expiry, 2);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(writerKey, book.quoteHash(q));
        vm.prank(taker);
        vm.expectRevert(BookVault.BadSigner.selector);
        book.fill(q, abi.encodePacked(r, s, v), 1e18, type(uint256).max);
        // The liquidator can take the premium (free under the worst-case rule).
        vm.prank(liquidator);
        book.withdrawFrom(writer, expiry, 268.68e6, 0);
    }

    function test_coverShort_allowedInMarginCall() public {
        address token = _stressBook(0.3e18);
        int256 p = 3000;
        while (_status() == StressBookVault.Status.HEALTHY && p < 5000) {
            p += 10;
            oracle.setAnswer(p * 1e8);
        }
        vm.prank(taker);
        IERC20(token).transfer(writer, 1e18);
        vm.prank(writer);
        book.coverShort(token, 1e18);
        assertEq(uint8(_status()), uint8(StressBookVault.Status.HEALTHY), "no shorts left");
    }

    function test_enableStress_onlyOnEmptyBook() public {
        vm.prank(writer);
        book.deposit(expiry, 0, 1e18);
        _sell(expiry, 1);
        vm.prank(writer);
        vm.expectRevert(StressBookVault.NotEmpty.selector);
        book.enableStress(expiry);
    }

    function test_stressParams_onlyOwnerAndBounded() public {
        vm.prank(writer);
        vm.expectPartialRevert(bytes4(keccak256("OwnableUnauthorizedAccount(address)")));
        book.setStressParams(0.8e18, 0.1e18, 200);
        vm.expectRevert(StressBookVault.BadParam.selector);
        book.setStressParams(0.8e18, 0.1e18, 6000);
        book.setStressParams(1e18, 0.2e18, 500);
        assertEq(book.bufferBps(), 500);
    }

    // ── review fix: an open book keeps the parameters it opted into ──────────

    function test_ownerParamChange_doesNotRepriceOpenBook() public {
        _stressBook(0.55e18);
        // Inside the setter's bounds, but enough to liquidate the open book if it were live.
        book.setStressParams(5e18, 1e18, 200);
        (,, StressBookVault.Status st) = book.stressOf(writer, expiry);
        assertEq(uint8(st), uint8(StressBookVault.Status.HEALTHY), "the writer's book keeps its snapshot");
        // So the owner cannot take it over without a real liquidation.
        vm.prank(liquidator);
        vm.expectRevert(StressBookVault.NotLiquidatable.selector);
        book.takeover(writer, expiry, 0, 0.45e18);
        assertEq(book.ownerOf(writer, expiry), writer, "owner unchanged");
    }

    function test_newBook_takesParamsCurrentWhenOpened() public {
        book.setStressParams(0.8e18, 0.1e18, 500);
        uint256 exp2 = expiry + 1 days;
        vm.startPrank(writer);
        book.enableStress(exp2);
        book.deposit(exp2, 0, 0.55e18);
        vm.stopPrank();
        _sell(exp2, 2);
        (, int256 buf,) = book.stressOf(writer, exp2);
        assertEq(buf, 150e18, "5% of $3,000 notional, from the bufferBps in force when the book opened");
        (uint256 sg, uint256 vs, uint256 bb) = book.stressParamsOf(writer, exp2);
        assertEq(sg, 0.8e18);
        assertEq(vs, 0.1e18);
        assertEq(bb, 500, "the snapshot is what the book was opened with");
    }
}
