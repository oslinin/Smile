// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "forge-std/Test.sol";
import { ERC20 } from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import { Aqua } from "@1inch/aqua/src/Aqua.sol";

import { AquaCollateralVault } from "../src/vaults/AquaCollateralVault.sol";
import { AquaOptionSettlement } from "../src/vaults/AquaOptionSettlement.sol";
import { SmileSwapVMRouter } from "../src/swapvm/SmileSwapVMRouter.sol";
import { OptionPremiumInstruction } from "../src/swapvm/OptionPremiumInstruction.sol";
import { SpreadVault } from "../src/periphery/SpreadVault.sol";
import { RfqVault } from "../src/periphery/RfqVault.sol";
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

/// @notice F2a/F2b (docs/plans/2026-12-04-agentic-markets.md, Fix 2): with
/// Pyth in front of the quoting oracle the taker chooses which signed update
/// to post, so the allowed price age is the pick-off bound. At the 10-second
/// bound Deploy.s.sol sets, a quote against an 11-second-old Pyth price
/// reverts in every vault that quotes from the adapter, and the taker's own
/// fresh update makes it quote again. Settlement stays on a Chainlink feed.
contract PythPriceAgeTest is Test {
    bytes32 constant ETH_USD_ID = keccak256("ETH/USD");
    /// @dev Deploy.s.sol's PYTH_MAX_PRICE_AGE.
    uint256 constant MAX_AGE = 10;

    Aqua aqua;
    SmileSwapVMRouter router;
    OptionTokenFactory factory;
    MockPyth pyth;
    PythSpotAdapter adapter;
    MockV3Aggregator chainlink;
    AquaCollateralVault vault;
    SpreadVault spread;
    RfqVault rfq;
    MockERC20 weth;
    MockERC20 usdc;

    address owner = address(this);
    uint256 lpKey = 0xA11CE;
    address lp;
    address buyer = address(0xB0B);

    uint256 constant STRIKE = 3000e18;
    uint256 expiry;
    uint256 publishedAt;

    function setUp() public {
        vm.warp(1_765_000_000);
        lp = vm.addr(lpKey);
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        aqua = new Aqua();
        router = new SmileSwapVMRouter(address(aqua), address(weth), owner);
        factory = new OptionTokenFactory();

        chainlink = new MockV3Aggregator(8, 3000e8); // settlement only
        pyth = new MockPyth();
        publishedAt = block.timestamp;
        pyth.setPrice(ETH_USD_ID, 3000e8, -8, publishedAt);
        adapter = new PythSpotAdapter(address(pyth), ETH_USD_ID, 8);

        vault = new AquaCollateralVault(address(aqua), payable(address(router)), address(adapter), owner, address(factory));
        vault.setPricingDefaults(50, 25, 0.001e18);
        vault.setMaxSpotStaleness(MAX_AGE);
        AquaOptionSettlement vaultSettlement = new AquaOptionSettlement(owner, owner, address(chainlink));
        vaultSettlement.setRegistrar(address(vault));
        vault.setSettlement(address(vaultSettlement));

        spread = new SpreadVault(address(aqua), address(adapter), address(0), owner, address(weth), address(usdc));
        spread.setPricingDefaults(50, 25, 0.001e18);
        spread.setMaxSpotStaleness(MAX_AGE);
        AquaOptionSettlement spreadSettlement = new AquaOptionSettlement(owner, owner, address(chainlink));
        spreadSettlement.setRegistrar(address(spread));
        spread.setSettlement(address(spreadSettlement));

        rfq = new RfqVault(address(aqua), address(adapter), address(0), owner, address(factory), address(weth), address(usdc));
        rfq.setPricingDefaults(50, 25, 0.001e18);
        rfq.setMaxSpotStaleness(MAX_AGE);
        AquaOptionSettlement rfqSettlement = new AquaOptionSettlement(owner, owner, address(chainlink));
        rfqSettlement.setRegistrar(address(rfq));
        rfq.setSettlement(address(rfqSettlement));

        expiry = block.timestamp + 30 days;

        weth.mint(lp, 10e18);
        usdc.mint(lp, 1_000_000e6);
        vm.startPrank(lp);
        weth.approve(address(aqua), type(uint256).max);
        usdc.approve(address(aqua), type(uint256).max);
        vm.stopPrank();

        usdc.mint(buyer, 1_000_000e6);
        vm.startPrank(buyer);
        usdc.approve(address(vault), type(uint256).max);
        usdc.approve(address(spread), type(uint256).max);
        usdc.approve(address(rfq), type(uint256).max);
        vm.stopPrank();
    }

    // ── helpers ──────────────────────────────────────────────────────────────

    /// @dev The taker posts a freshly signed update in their own tx, as the
    /// real Hermes flow does through the adapter.
    function _postFresh(int64 price) internal {
        bytes[] memory update = new bytes[](1);
        update[0] = abi.encode(ETH_USD_ID, price, int32(-8), block.timestamp);
        vm.deal(buyer, 1 ether);
        vm.prank(buyer);
        adapter.refresh{ value: 1 }(update);
    }

    function _shipVault(uint256 authId) internal {
        (address app, bytes memory strategy, address[] memory tokens, uint256[] memory amounts) =
            vault.getShipParams(authId);
        vm.prank(lp);
        aqua.ship(app, strategy, tokens, amounts);
    }

    // ── main vault ───────────────────────────────────────────────────────────

    function test_mainVaultPut_rejectsElevenSecondOldPythPrice() public {
        vm.prank(lp);
        uint256 authId = vault.authorizeRange(2500e18, 3500e18, expiry, 10_000e6, address(usdc), address(usdc), false);
        _shipVault(authId);
        (,,,,,,,,,,,,,, uint16 bound,,) = vault.authorizations(authId);
        assertEq(bound, MAX_AGE, "the range snapshots the 10-second bound");

        vm.warp(publishedAt + MAX_AGE); // exactly at the bound: still quotes
        vault.putQuote(authId, STRIKE, 1e18);

        vm.warp(publishedAt + MAX_AGE + 1); // 11 seconds old
        vm.expectRevert(AquaCollateralVault.StaleOraclePrice.selector);
        vault.putQuote(authId, STRIKE, 1e18);
        vm.prank(buyer);
        vm.expectRevert(AquaCollateralVault.StaleOraclePrice.selector);
        vault.buy(authId, STRIKE, 1e18, type(uint256).max);

        _postFresh(3000e8);
        (uint256 lpPremium,) = vault.putQuote(authId, STRIKE, 1e18);
        assertGt(lpPremium, 0);
        vm.prank(buyer);
        (address token,) = vault.buy(authId, STRIKE, 1e18, type(uint256).max);
        assertEq(IERC20(token).balanceOf(buyer), 1e18, "a fresh price fills");
    }

    function test_mainVaultCall_rejectsElevenSecondOldPythPrice() public {
        vm.prank(lp);
        uint256 authId = vault.authorizeRange(2500e18, 3500e18, expiry, 1e18, address(weth), address(usdc), true);
        _shipVault(authId);

        vm.warp(publishedAt + MAX_AGE + 1);
        vm.prank(buyer);
        vm.expectRevert(
            abi.encodeWithSelector(
                OptionPremiumInstruction.OptionPremiumStaleOraclePrice.selector, publishedAt, MAX_AGE, block.timestamp
            )
        );
        vault.buy(authId, STRIKE, 0.5e18, type(uint256).max);

        _postFresh(3000e8);
        vm.prank(buyer);
        (address token,) = vault.buy(authId, STRIKE, 0.5e18, type(uint256).max);
        assertEq(IERC20(token).balanceOf(buyer), 0.5e18, "a fresh price fills");
    }

    // ── sibling vaults ───────────────────────────────────────────────────────

    function test_spreadVault_rejectsElevenSecondOldPythPrice() public {
        uint256[4] memory strikes;
        strikes[0] = 3000e18;
        strikes[1] = 3200e18;
        vm.prank(lp);
        uint256 authId = spread.openStructure(SpreadVault.Kind.PutCredit, strikes, expiry, 10_000e6);
        (address app, bytes memory strategy, address[] memory tokens, uint256[] memory amounts) =
            spread.getShipParams(authId);
        vm.prank(lp);
        aqua.ship(app, strategy, tokens, amounts);

        vm.warp(publishedAt + MAX_AGE);
        spread.quote(authId, 1e18);

        vm.warp(publishedAt + MAX_AGE + 1);
        vm.expectRevert(SmilePremiumLib.StaleOraclePrice.selector);
        spread.quote(authId, 1e18);
        vm.prank(buyer);
        vm.expectRevert(SmilePremiumLib.StaleOraclePrice.selector);
        spread.buy(authId, 1e18, type(uint256).max);

        _postFresh(3000e8);
        (uint256 premium,,) = spread.quote(authId, 1e18);
        assertGt(premium, 0);
        vm.prank(buyer);
        (address token,) = spread.buy(authId, 1e18, type(uint256).max);
        assertEq(IERC20(token).balanceOf(buyer), 1e18, "a fresh price fills");
    }

    function _signRfq(uint256 authId, uint256 premiumPerUnit, uint256 nonce)
        internal
        view
        returns (RfqVault.Quote memory q, bytes memory sig)
    {
        q = RfqVault.Quote({
            authId: authId,
            strike: STRIKE,
            maxAmount: 1e18,
            premiumPerUnit: premiumPerUnit,
            ttl: block.timestamp + 60,
            nonce: nonce
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(lpKey, rfq.quoteHash(q));
        sig = abi.encodePacked(r, s, v);
    }

    /// @dev The formula tier of RfqVault is gated by the 10-second bound like
    /// every other quote. A signed fill is not: its price is the LP's
    /// signature (bounded by the quote's ttl), not the oracle, so a quiet Pyth
    /// feed must not block it. The fill re-reads the formula only for its
    /// QuoteFilled event, which records 0 when the formula cannot quote and
    /// the formula premium once a fresh price is posted.
    function test_rfqVault_formulaRejectsElevenSecondOldPythPrice_signedFillDoesNot() public {
        vm.prank(lp);
        uint256 authId = rfq.openRange(2500e18, 3500e18, expiry, 2e18, true);
        (address app, bytes memory strategy, address[] memory tokens, uint256[] memory amounts) = rfq.getShipParams(authId);
        vm.prank(lp);
        aqua.ship(app, strategy, tokens, amounts);

        (uint256 formula,) = rfq.formulaQuote(authId, STRIKE, 1e18);
        uint256 signed = formula * 99 / 100;
        (RfqVault.Quote memory q1, bytes memory sig1) = _signRfq(authId, signed, 1);
        (RfqVault.Quote memory q2, bytes memory sig2) = _signRfq(authId, signed, 2);

        vm.warp(publishedAt + MAX_AGE + 1);
        vm.expectRevert(SmilePremiumLib.StaleOraclePrice.selector);
        rfq.formulaQuote(authId, STRIKE, 1e18);

        // Stale price: the signed fill still goes through at the signed
        // premium, and the event's reference formula premium is 0.
        uint256 lpUsdcBefore = usdc.balanceOf(lp);
        vm.expectEmit(address(rfq));
        emit RfqVault.QuoteFilled(rfq.quoteHash(q1), authId, buyer, 1e18, signed, 0);
        vm.prank(buyer);
        (address token,) = rfq.fill(q1, sig1, 1e18, type(uint256).max);
        assertEq(IERC20(token).balanceOf(buyer), 1e18, "a signed quote fills without a fresh price");
        assertEq(usdc.balanceOf(lp) - lpUsdcBefore, signed, "at the signed premium");

        _postFresh(3000e8);
        (uint256 fresh,) = rfq.formulaQuote(authId, STRIKE, 1e18);
        assertGt(fresh, 0);
        vm.expectEmit(address(rfq));
        emit RfqVault.QuoteFilled(rfq.quoteHash(q2), authId, buyer, 1e18, signed, fresh);
        vm.prank(buyer);
        rfq.fill(q2, sig2, 1e18, type(uint256).max);
        assertEq(IERC20(token).balanceOf(buyer), 2e18, "a fresh price records the formula premium");
    }
}
