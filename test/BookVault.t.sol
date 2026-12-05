// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "forge-std/Test.sol";
import { ERC20 } from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import { Aqua } from "@1inch/aqua/src/Aqua.sol";

import { BookVault, ISwapRouter02Like } from "../src/periphery/BookVault.sol";
import { RfqVault } from "../src/periphery/RfqVault.sol";
import { AquaOptionSettlement } from "../src/vaults/AquaOptionSettlement.sol";
import { OptionTokenFactory } from "../src/OptionTokenFactory.sol";
import { MockV3Aggregator } from "../src/mocks/MockV3Aggregator.sol";

contract BvMockERC20 is ERC20 {
    uint8 private immutable _dec;
    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) { _dec = d; }
    function decimals() public view override returns (uint8) { return _dec; }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
}

/// @dev SwapRouter02-style exactInputSingle at the oracle price minus a fee.
contract BvMockRouter is ISwapRouter02Like {
    MockV3Aggregator public immutable oracle;
    address public immutable weth;
    uint256 public feeBps = 30;
    constructor(MockV3Aggregator o, address w) { oracle = o; weth = w; }
    function setFeeBps(uint256 f) external { feeBps = f; }
    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 out) {
        (, int256 ans,,,) = oracle.latestRoundData();
        uint256 spot = uint256(ans) * 1e10; // 8 -> 18 decimals
        IERC20(p.tokenIn).transferFrom(msg.sender, address(this), p.amountIn);
        out = p.tokenIn == weth ? p.amountIn * spot / 1e18 / 1e12 : p.amountIn * 1e12 * 1e18 / spot;
        out = out * (1e4 - feeBps) / 1e4;
        require(out >= p.amountOutMinimum, "Too little received");
        IERC20(p.tokenOut).transfer(p.recipient, out);
    }
}

/// @dev ERC-1271 smart wallet: valid when its owner EOA signed the digest.
contract BvSmartWallet {
    address public immutable owner;
    constructor(address o) { owner = o; }
    function isValidSignature(bytes32 h, bytes calldata sig) external view returns (bytes4) {
        return ECDSA.recover(h, sig) == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
    function exec(address target, bytes calldata data) external {
        require(msg.sender == owner, "not owner");
        (bool ok, bytes memory r) = target.call(data);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
}

/// @dev Exposes raw book state for the brute-force rule check.
contract BookVaultHarness is BookVault {
    constructor(address u, address w, address o, address r, address ro, address f, address own)
        BookVault(u, w, o, r, ro, 500, f, own) {}

    function h_setBook(address writer, uint256 expiry, uint256 usdc_, uint256 weth_, Leg[] calldata legs) external {
        bytes32 key = bookKey(writer, expiry);
        _books[key].usdc = usdc_;
        _books[key].weth = weth_;
        delete _legs[key];
        for (uint256 i; i < legs.length; ++i) _legs[key].push(legs[i]);
    }
}

contract BookVaultTest is Test {
    BvMockERC20 usdc;
    BvMockERC20 weth;
    MockV3Aggregator oracle;
    Aqua aqua;
    RfqVault rfq;
    AquaOptionSettlement rfqSettlement;
    AquaOptionSettlement bookSettlement;
    BookVault book;
    BvMockRouter router;
    OptionTokenFactory factory;

    address owner = address(this);
    address dao = address(0xDA0);
    uint256 writerKey = 0xB00C;
    address writer;
    uint256 agentKey = 0xA6E;
    address agent;
    uint256 lpKey = 0x11CE;
    address lp;
    address taker = address(0x7A4E);

    uint256 constant K = 3000e18;
    uint256 expiry;
    uint256 callRange;
    uint256 putRange;

    function setUp() public {
        writer = vm.addr(writerKey);
        agent = vm.addr(agentKey);
        lp = vm.addr(lpKey);
        usdc = new BvMockERC20("USD Coin", "USDC", 6);
        weth = new BvMockERC20("Wrapped Ether", "WETH", 18);
        oracle = new MockV3Aggregator(8, 3000e8);
        aqua = new Aqua();
        factory = new OptionTokenFactory();
        rfq = new RfqVault(address(aqua), address(oracle), address(0), owner, address(factory), address(weth), address(usdc));
        rfq.setPricingDefaults(50, 25, 0.001e18);
        rfq.setProtocolFee(0.01e9, dao);
        rfqSettlement = new AquaOptionSettlement(owner, owner, address(oracle));
        rfqSettlement.setRegistrar(address(rfq));
        rfq.setSettlement(address(rfqSettlement));

        router = new BvMockRouter(oracle, address(weth));
        book = new BookVault(address(usdc), address(weth), address(oracle), address(rfq), address(router), 500, address(factory), owner);
        bookSettlement = new AquaOptionSettlement(owner, owner, address(oracle));
        bookSettlement.setRegistrar(address(book));
        book.setSettlement(address(bookSettlement));
        book.setProtocolFee(0.01e9, dao);

        expiry = block.timestamp + 30 days;

        // RfqVault LP with call and put ranges (the source of the book's longs).
        weth.mint(lp, 100e18);
        usdc.mint(lp, 1_000_000e6);
        vm.startPrank(lp);
        weth.approve(address(aqua), type(uint256).max);
        usdc.approve(address(aqua), type(uint256).max);
        callRange = rfq.openRange(2500e18, 3500e18, expiry, 50e18, true);
        putRange = rfq.openRange(2500e18, 3500e18, expiry, 500_000e6, false);
        vm.stopPrank();
        _ship(callRange);
        _ship(putRange);

        // Writer and taker funds; router inventory.
        weth.mint(writer, 100e18);
        usdc.mint(writer, 1_000_000e6);
        usdc.mint(taker, 1_000_000e6);
        weth.mint(address(router), 1_000e18);
        usdc.mint(address(router), 10_000_000e6);
        vm.startPrank(writer);
        weth.approve(address(book), type(uint256).max);
        usdc.approve(address(book), type(uint256).max);
        book.setLimits(agent, 100, 1_000e6);
        book.setSellCap(10e18);
        vm.stopPrank();
        vm.prank(taker);
        usdc.approve(address(book), type(uint256).max);
    }

    // ── helpers ──────────────────────────────────────────────────────────────

    function _ship(uint256 authId) internal {
        (address app, bytes memory strategy, address[] memory tokens, uint256[] memory amounts) = rfq.getShipParams(authId);
        vm.prank(lp);
        aqua.ship(app, strategy, tokens, amounts);
    }

    function _bookQuote(uint256 strike, bool isCall, uint256 amount, uint256 premiumUsdc, uint256 nonce)
        internal
        view
        returns (BookVault.Quote memory q)
    {
        q = BookVault.Quote(writer, expiry, strike, isCall, amount, premiumUsdc * 1e18 / amount, vm.getBlockTimestamp() + 60, nonce);
    }

    function _signBook(uint256 key, BookVault.Quote memory q) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, book.quoteHash(q));
        return abi.encodePacked(r, s, v);
    }

    function _fill(BookVault.Quote memory q, uint256 key, uint256 amount) internal returns (address token) {
        bytes memory sig = _signBook(key, q);
        vm.prank(taker);
        (token,) = book.fill(q, sig, amount, type(uint256).max);
    }

    function _rfqQuote(uint256 authId, uint256 strike, uint256 amount, uint256 premiumUsdc, uint256 nonce)
        internal
        view
        returns (RfqVault.Quote memory q, bytes memory sig)
    {
        q = RfqVault.Quote(authId, strike, amount, premiumUsdc * 1e18 / amount, vm.getBlockTimestamp() + 60, nonce);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(lpKey, rfq.quoteHash(q));
        sig = abi.encodePacked(r, s, v);
    }

    function _deposit(uint256 usdcAmt, uint256 wethAmt) internal {
        vm.prank(writer);
        book.deposit(expiry, usdcAmt, wethAmt);
    }

    function _buyLongAs(address who, uint256 authId, uint256 strike, uint256 amount, uint256 premiumUsdc, uint256 nonce)
        internal
        returns (address token, uint256 paid)
    {
        (RfqVault.Quote memory q, bytes memory sig) = _rfqQuote(authId, strike, amount, premiumUsdc, nonce);
        vm.prank(who);
        (token, paid) = book.buyLong(writer, expiry, q, sig, amount, premiumUsdc * 2);
    }

    function _settleAt(uint256 priceE8) internal {
        vm.warp(expiry + 1);
        oracle.setAnswer(int256(priceE8));
        (uint80 rid,,,,) = oracle.latestRoundData();
        bookSettlement.settleWithChainlinkRound(book.expirySeriesId(expiry), rid);
        for (uint256 s = 2500e18; s <= 3500e18; s += 100e18) {
            if (rfq.optionTokens(callRange, s) != address(0)) rfqSettlement.settleWithChainlinkRound(rfq.seriesId(callRange, s), rid);
            if (rfq.optionTokens(putRange, s) != address(0)) rfqSettlement.settleWithChainlinkRound(rfq.seriesId(putRange, s), rid);
        }
    }

    // ── the rule ─────────────────────────────────────────────────────────────

    function test_coveredCall_oneEthQualifies() public {
        _deposit(0, 1e18);
        address token = _fill(_bookQuote(K, true, 1e18, 270e6, 1), writerKey, 1e18);
        assertEq(IERC20(token).balanceOf(taker), 1e18);
        (,, bool ok) = book.worstCase(writer, expiry);
        assertTrue(ok);
        assertEq(book.bookOf(writer, expiry).usdc, 270e6, "premium stays in the book");
    }

    function test_coveredCall_045EthRejected() public {
        _deposit(0, 0.45e18);
        BookVault.Quote memory q = _bookQuote(K, true, 1e18, 270e6, 1);
        bytes memory sig = _signBook(writerKey, q);
        vm.prank(taker);
        vm.expectPartialRevert(BookVault.BookUndercollateralized.selector);
        book.fill(q, sig, 1e18, type(uint256).max);
    }

    function test_addingLongCall_releasesCollateral() public {
        _deposit(0, 1e18);
        _fill(_bookQuote(K, true, 1e18, 270e6, 1), writerKey, 1e18);
        assertEq(book.freeWeth(writer, expiry), 0, "the covering ETH is locked");
        vm.prank(writer);
        vm.expectPartialRevert(BookVault.BookUndercollateralized.selector);
        book.withdraw(expiry, 0, 1e18);

        // Buy the 3200 call (premium ~$190 from the book's $270): worst case becomes the $200 width.
        (address longToken, uint256 paid) = _buyLongAs(writer, callRange, 3200e18, 1e18, 60e6, 1);
        assertEq(IERC20(longToken).balanceOf(address(book)), 1e18, "long held in custody");
        // Book USDC = 270 - paid; it must cover the $200 worst case, so top it up.
        _deposit(200e6, 0);
        assertEq(book.freeWeth(writer, expiry), 1e18, "the long call releases the ETH");
        vm.prank(writer);
        book.withdraw(expiry, 0, 1e18);
        (int256 minV,, bool ok) = book.worstCase(writer, expiry);
        assertTrue(ok);
        uint256 u = book.bookOf(writer, expiry).usdc;
        assertEq(u, 270e6 - paid + 200e6);
        assertEq(minV, int256(u * 1e12) - 200e18, "worst case = USDC - width");
    }

    function test_putSpread_shortPutHedgedWithLongPut_locksWidthOnly() public {
        _deposit(3000e6, 0);
        _fill(_bookQuote(K, false, 1e18, 250e6, 1), writerKey, 1e18);
        uint256 freeBefore = book.freeUsdc(writer, expiry);
        (, uint256 paid) = _buyLongAs(writer, putRange, 2800e18, 1e18, 150e6, 1);
        uint256 freeAfter = book.freeUsdc(writer, expiry);
        // The long 2800 put frees 2800 of the 3000 locked, minus its premium and the dust margin.
        assertEq(freeAfter, freeBefore + 2800e6 - paid - 1, "only the $200 width stays locked (1 micro-USDC margin per long)");
        vm.prank(writer);
        book.withdraw(expiry, freeAfter, 0);
    }

    function test_writerCannotWithdrawBacking() public {
        _deposit(0, 1e18);
        _fill(_bookQuote(K, true, 1e18, 270e6, 1), writerKey, 1e18);
        vm.prank(writer);
        vm.expectPartialRevert(BookVault.BookUndercollateralized.selector);
        book.withdraw(expiry, 0, 0.1e18);
        // The premium is free.
        vm.prank(writer);
        book.withdraw(expiry, 270e6, 0);
    }

    function test_agentCannotWithdraw() public {
        _deposit(1000e6, 1e18);
        vm.prank(agent);
        vm.expectRevert(BookVault.InsufficientBookBalance.selector);
        book.withdraw(expiry, 1, 0);
        assertEq(book.bookOf(writer, expiry).usdc, 1000e6, "writer's book untouched");
    }

    // ── swaps ────────────────────────────────────────────────────────────────

    function test_swapThatUncoversShortCall_reverts() public {
        _deposit(0, 1e18);
        _fill(_bookQuote(K, true, 1e18, 270e6, 1), writerKey, 1e18);
        vm.prank(agent);
        vm.expectPartialRevert(BookVault.BookUndercollateralized.selector);
        book.swap(writer, expiry, true, 0.5e18, 1490e6);
    }

    function test_swap_respectsSlippageLimit() public {
        _deposit(3000e6, 0);
        vm.prank(agent);
        vm.expectRevert(BookVault.MinOutBelowLimit.selector);
        book.swap(writer, expiry, false, 3000e6, 0.98e18); // 2% below fair, limit is 1%
        vm.prank(agent);
        uint256 out = book.swap(writer, expiry, false, 3000e6, 0.99e18);
        assertEq(out, 0.997e18);
        assertEq(book.bookOf(writer, expiry).weth, 0.997e18);
        assertEq(book.bookOf(writer, expiry).usdc, 0);
    }

    function test_agentRevoked_cannotSignOrSwap() public {
        _deposit(1000e6, 1e18);
        vm.prank(writer);
        book.setLimits(address(0), 100, 0);
        BookVault.Quote memory q = _bookQuote(K, true, 0.1e18, 27e6, 1);
        bytes memory sig = _signBook(agentKey, q);
        vm.prank(taker);
        vm.expectRevert(BookVault.BadSigner.selector);
        book.fill(q, sig, 0.1e18, type(uint256).max);
        vm.prank(agent);
        vm.expectRevert(BookVault.NotWriterOrAgent.selector);
        book.swap(writer, expiry, true, 0.1e18, 290e6);
    }

    // ── quotes ───────────────────────────────────────────────────────────────

    function test_fill_agentSigns() public {
        _deposit(0, 1e18);
        address token = _fill(_bookQuote(K, true, 1e18, 270e6, 1), agentKey, 1e18);
        assertEq(IERC20(token).balanceOf(taker), 1e18);
    }

    function test_fill_replayRejected() public {
        _deposit(0, 2e18);
        BookVault.Quote memory q = _bookQuote(K, true, 1e18, 270e6, 1);
        bytes memory sig = _signBook(writerKey, q);
        vm.prank(taker);
        book.fill(q, sig, 0.5e18, type(uint256).max);
        vm.prank(taker);
        vm.expectRevert(BookVault.QuoteUsed.selector);
        book.fill(q, sig, 0.5e18, type(uint256).max);
    }

    function test_fill_expiredQuoteRejected() public {
        _deposit(0, 1e18);
        BookVault.Quote memory q = _bookQuote(K, true, 1e18, 270e6, 1);
        bytes memory sig = _signBook(writerKey, q);
        vm.warp(vm.getBlockTimestamp() + 61);
        vm.prank(taker);
        vm.expectRevert(BookVault.QuoteExpired.selector);
        book.fill(q, sig, 1e18, type(uint256).max);
    }

    function test_fill_erc1271WriterSigns() public {
        uint256 ownerKey = 0x0517;
        BvSmartWallet wallet = new BvSmartWallet(vm.addr(ownerKey));
        weth.mint(address(wallet), 1e18);
        vm.startPrank(vm.addr(ownerKey));
        wallet.exec(address(weth), abi.encodeCall(IERC20.approve, (address(book), type(uint256).max)));
        wallet.exec(address(book), abi.encodeCall(BookVault.deposit, (expiry, 0, 1e18)));
        vm.stopPrank();
        BookVault.Quote memory q = BookVault.Quote(address(wallet), expiry, K, true, 1e18, 270e6, vm.getBlockTimestamp() + 60, 1);
        bytes memory sig = _signBook(ownerKey, q);
        vm.prank(taker);
        (address token,) = book.fill(q, sig, 1e18, type(uint256).max);
        assertEq(IERC20(token).balanceOf(taker), 1e18);
    }

    function test_fill_feeMatchesRfqVaultConvention() public {
        BookVault.Quote memory q = _bookQuote(K, true, 1e18, 268_680_000, 1);
        (uint256 lpB, uint256 feeB) = book.fillCost(q, 1e18);
        (RfqVault.Quote memory rq,) = _rfqQuote(callRange, K, 1e18, 268_680_000, 1);
        (uint256 lpR, uint256 feeR) = rfq.fillCost(rq, 1e18);
        assertEq(lpB, lpR);
        assertEq(feeB, feeR);
        assertEq(feeB, 2_713_940, "1% of the gross: $2.71 on $268.68");
    }

    function test_depositLong_rejectsFakeOrWrongExpiryToken() public {
        // A token RfqVault never issued for (authId, strike).
        vm.prank(writer);
        vm.expectRevert(BookVault.NotRfqToken.selector);
        book.depositLong(expiry, callRange, 3300e18, 1e18);

        // A genuine RfqVault token of another expiry.
        vm.prank(lp);
        uint256 later = rfq.openRange(2500e18, 3500e18, expiry + 30 days, 5e18, true);
        _ship(later);
        (RfqVault.Quote memory q, bytes memory sig) = _rfqQuote(later, K, 1e18, 300e6, 7);
        usdc.mint(writer, 0);
        vm.startPrank(writer);
        usdc.approve(address(rfq), type(uint256).max);
        rfq.fill(q, sig, 1e18, type(uint256).max);
        IERC20(rfq.optionTokens(later, K)).approve(address(book), 1e18);
        vm.expectRevert(BookVault.WrongExpiry.selector);
        book.depositLong(expiry, later, K, 1e18);
        vm.stopPrank();
    }

    function test_dailyBuyCap_enforced() public {
        _deposit(5000e6, 1e18);
        _fill(_bookQuote(K, true, 1e18, 270e6, 1), writerKey, 1e18);
        // Cap is $1,000 per day for the agent.
        _buyLongAs(agent, callRange, 3200e18, 1e18, 600e6, 1);
        (RfqVault.Quote memory q, bytes memory sig) = _rfqQuote(callRange, 3300e18, 1e18, 500e6, 2);
        vm.prank(agent);
        vm.expectRevert(BookVault.DailyBuyCapExceeded.selector);
        book.buyLong(writer, expiry, q, sig, 1e18, 1000e6);
        // The writer itself is not capped.
        _buyLongAs(writer, callRange, 3300e18, 1e18, 500e6, 2);
    }

    /// Review fix (high): an agent that signs a quote must not be able to fill it itself.
    function test_agentCannotFillItsOwnQuote() public {
        _deposit(0, 10e18);
        BookVault.Quote memory q = _bookQuote(K, true, 10e18, 0, 1);
        bytes memory sig = _signBook(agentKey, q);
        vm.prank(agent);
        vm.expectRevert(BookVault.AgentSelfFill.selector);
        book.fill(q, sig, 10e18, type(uint256).max);
        assertEq(book.legsOf(writer, expiry).length, 0, "no short recorded");
    }

    /// Review fix (high): the agent's sales by quote are capped per UTC day, even at zero premium
    /// and even when a second wallet takes them. The writer's own quotes are not capped.
    function test_agentSales_cappedPerDay() public {
        _deposit(0, 10e18);
        vm.prank(writer);
        book.setSellCap(2e18);
        BookVault.Quote memory q1 = _bookQuote(K, true, 1.5e18, 0, 1);
        _fill(q1, agentKey, 1.5e18);
        BookVault.Quote memory q2 = _bookQuote(K, true, 1e18, 0, 2);
        bytes memory sig2 = _signBook(agentKey, q2);
        vm.prank(taker);
        vm.expectRevert(BookVault.SellCapExceeded.selector);
        book.fill(q2, sig2, 1e18, type(uint256).max);
        // The cap resets on the next UTC day; the writer signs without a cap.
        vm.warp(vm.getBlockTimestamp() + 1 days);
        BookVault.Quote memory q3 = _bookQuote(K, true, 1e18, 0, 3);
        _fill(q3, agentKey, 1e18);
        BookVault.Quote memory q4 = _bookQuote(K, true, 5e18, 0, 4);
        _fill(q4, writerKey, 5e18);
    }

    /// Review fix (medium): a long bought into a book is checked against the rule like every other change.
    function test_depositLong_runsWorstCaseRule() public {
        // Zero-premium covered call: the book holds 1 WETH and no USDC, so V(0) = 0.
        _deposit(0, 1e18);
        _fill(_bookQuote(K, true, 1e18, 0, 1), writerKey, 1e18);
        (RfqVault.Quote memory rq, bytes memory rsig) = _rfqQuote(callRange, 3200e18, 1e18, 0, 2);
        vm.prank(writer);
        (address long,) = rfq.fill(rq, rsig, 1e18, type(uint256).max);
        vm.startPrank(writer);
        IERC20(long).approve(address(book), 1e18);
        vm.expectPartialRevert(BookVault.BookUndercollateralized.selector);
        book.depositLong(expiry, callRange, 3200e18, 1e18);
        // One micro-USDC of margin per long (the redemption rounding) makes it pass.
        book.deposit(expiry, 1e6, 0);
        book.depositLong(expiry, callRange, 3200e18, 1e18);
        vm.stopPrank();
        assertEq(book.holdingsOf(writer, expiry).length, 1);
    }

    function test_coverShort_burnsOwnTokens() public {
        _deposit(0, 1e18);
        address token = _fill(_bookQuote(K, true, 1e18, 270e6, 1), writerKey, 1e18);
        vm.prank(taker);
        IERC20(token).transfer(writer, 1e18);
        vm.prank(writer);
        book.coverShort(token, 1e18);
        assertEq(book.freeWeth(writer, expiry), 1e18, "covering the short frees the ETH");
    }

    // ── settlement ───────────────────────────────────────────────────────────

    function test_settlement_callPaidInWethThenUsdc() public {
        _deposit(0, 1e18);
        address token = _fill(_bookQuote(K, true, 1e18, 270e6, 1), writerKey, 1e18);
        _settleAt(3600e8);
        vm.prank(taker);
        (uint256 u, uint256 w) = book.redeem(token, 1e18);
        // $600 owed at $3,600: 1/6 WETH.
        assertEq(u, 0);
        assertApproxEqAbs(w, uint256(1e18) / 6, 1);
    }

    function test_settlement_callSpread_usdcCoversRemainder() public {
        // Short 3000 call covered by a long 3200 call and USDC: the long pays WETH, the rest is USDC.
        _deposit(200e6, 1e18);
        address token = _fill(_bookQuote(K, true, 1e18, 270e6, 1), writerKey, 1e18);
        _buyLongAs(writer, callRange, 3200e18, 1e18, 190e6, 1);
        vm.prank(writer);
        book.withdraw(expiry, 0, 1e18);
        _settleAt(4000e8);
        vm.prank(taker);
        (uint256 u, uint256 w) = book.redeem(token, 1e18);
        // Owed $1,000: the long 3200 call redeemed 0.2 WETH ($800), the other $200 in USDC.
        assertApproxEqAbs(w, 0.2e18, 1);
        assertApproxEqAbs(u, 200e6, 1);
    }

    function testFuzz_settlement_conservesFunds(uint256 priceE8, uint256 sellAmt, bool redeemFirst) public {
        priceE8 = bound(priceE8, 1500e8, 5000e8);
        sellAmt = bound(sellAmt, 0.01e18, 1e18);
        uint256 priceWad = priceE8 * 1e10;
        _deposit(1000e6, 1e18);
        address token = _fill(_bookQuote(K, true, sellAmt, 270e6, 1), writerKey, sellAmt);
        _buyLongAs(writer, callRange, 3200e18, 0.5e18, 95e6, 1);
        _settleAt(priceE8);

        uint256 owedWad = _owedWad(sellAmt, priceWad);
        uint256 holderUsdc;
        uint256 holderWeth;
        if (redeemFirst) {
            vm.prank(taker);
            (holderUsdc, holderWeth) = book.redeem(token, sellAmt);
            BookVault.Book memory b = book.bookOf(writer, expiry);
            vm.prank(writer);
            book.withdraw(expiry, b.usdc, b.weth); // nothing is owed any more: everything comes out
            assertEq(usdc.balanceOf(address(book)), 0, "no USDC stuck");
            assertEq(weth.balanceOf(address(book)), 0, "no WETH stuck");
        } else {
            book.settleBook(writer, expiry);
            BookVault.Book memory b = book.bookOf(writer, expiry);
            // The writer takes everything above what the outstanding option is owed (plus dust).
            uint256 valueWad = b.usdc * 1e12 + b.weth * priceWad / 1e18;
            uint256 keep = owedWad == 0 ? 0 : owedWad + 2e12;
            uint256 spareWad = valueWad > keep ? valueWad - keep : 0;
            uint256 spareUsdc = spareWad / 1e12 > b.usdc ? b.usdc : spareWad / 1e12;
            vm.prank(writer);
            book.withdraw(expiry, spareUsdc, 0);
            vm.prank(taker);
            (holderUsdc, holderWeth) = book.redeem(token, sellAmt);
        }
        // The holder is paid in full, to the floor of each part.
        uint256 paidWad = holderUsdc * 1e12 + holderWeth * priceWad / 1e18;
        assertGe(paidWad + 2e12, owedWad, "holder paid in full");
        assertLe(paidWad, owedWad, "never more than owed");
        // The book's accounting matches the vault's real balances (one book in this vault).
        BookVault.Book memory a = book.bookOf(writer, expiry);
        assertEq(usdc.balanceOf(address(book)), a.usdc, "USDC accounted");
        assertEq(weth.balanceOf(address(book)), a.weth, "WETH accounted");
    }

    function _owedWad(uint256 units, uint256 priceWad) internal pure returns (uint256) {
        return priceWad > K ? (priceWad - K) * units / 1e18 : 0;
    }

    // ── brute force ──────────────────────────────────────────────────────────

    function testFuzz_worstCase_matchesBruteForceGrid(uint256 seed) public {
        BookVaultHarness h = new BookVaultHarness(
            address(usdc), address(weth), address(oracle), address(rfq), address(router), address(factory), owner
        );
        uint256 n = 1 + seed % 6;
        BookVault.Leg[] memory legs = new BookVault.Leg[](n);
        for (uint256 i; i < n; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            legs[i].strike = (2000 + 200 * i + (r % 5) * 37) * 1e18;
            legs[i].shortCalls = (r >> 8) % 3 * 0.5e18;
            legs[i].shortPuts = (r >> 16) % 3 * 0.5e18;
            legs[i].longCalls = (r >> 24) % 3 * 0.5e18;
            legs[i].longPuts = (r >> 32) % 3 * 0.5e18;
        }
        uint256 u = (uint256(keccak256(abi.encode(seed, "u"))) % 4000) * 1e6;
        uint256 w = (uint256(keccak256(abi.encode(seed, "w"))) % 3) * 0.5e18;
        h.h_setBook(writer, expiry, u, w, legs);
        (int256 minV, int256 slope, bool ok) = h.worstCase(writer, expiry);

        // Independent minimum over the kinks (S = 0 and every strike) and the tail slope.
        int256 atKinks = _indepValue(u, w, legs, 0);
        int256 tailSlope = int256(w);
        for (uint256 i; i < n; ++i) {
            int256 v = _indepValue(u, w, legs, legs[i].strike);
            if (v < atKinks) atKinks = v;
            tailSlope += int256(legs[i].longCalls) - int256(legs[i].shortCalls);
        }
        int256 margin = 0; // no RfqVault longs in the harness book
        assertEq(minV, atKinks, "contract minimum = independent minimum over the kinks");
        assertEq(slope, tailSlope, "tail slope");
        assertEq(ok, tailSlope >= 0 && atKinks >= margin, "accept iff the rule holds");

        // Brute force: an accepted book is non-negative everywhere on a fine grid up to 3x the top
        // strike; a rejected book really goes negative (at a kink, or far out on a negative tail).
        int256 gridMin = type(int256).max;
        for (uint256 s; s <= 9000e18; s += 5e18) {
            int256 v = _indepValue(u, w, legs, s);
            if (v < gridMin) gridMin = v;
        }
        if (ok) assertGe(gridMin, 0, "accepted books never go negative");
        else if (tailSlope < 0) assertLt(_indepValue(u, w, legs, 1e30), 0, "negative tail goes negative");
        else assertLt(atKinks, margin, "rejected at a kink below the margin");
    }

    function _indepValue(uint256 u, uint256 w, BookVault.Leg[] memory legs, uint256 s) internal pure returns (int256 v) {
        v = int256(u * 1e12 + w * s / 1e18);
        for (uint256 i; i < legs.length; ++i) {
            uint256 k = legs[i].strike;
            uint256 c = s > k ? s - k : 0;
            uint256 p = k > s ? k - s : 0;
            v += int256(c * legs[i].longCalls / 1e18 + p * legs[i].longPuts / 1e18);
            // shorts rounded up, as the contract does
            v -= int256(_ceilMul(c, legs[i].shortCalls) + _ceilMul(p, legs[i].shortPuts));
        }
    }

    function _ceilMul(uint256 a, uint256 b) internal pure returns (uint256) {
        return a == 0 || b == 0 ? 0 : (a * b + 1e18 - 1) / 1e18;
    }
}
