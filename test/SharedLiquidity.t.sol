// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "forge-std/Test.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import { Aqua } from "@1inch/aqua/src/Aqua.sol";

import { AquaCollateralVault } from "../src/vaults/AquaCollateralVault.sol";
import { AquaOptionSettlement } from "../src/vaults/AquaOptionSettlement.sol";
import { SmileSwapVMRouter } from "../src/swapvm/SmileSwapVMRouter.sol";
import { RfqVault } from "../src/periphery/RfqVault.sol";
import { OptionTokenFactory } from "../src/OptionTokenFactory.sol";
import { MockV3Aggregator } from "../src/mocks/MockV3Aggregator.sol";
import { MockERC20 } from "./PythPriceAge.t.sol";

/// @notice One LP wallet backs both tiers: a formula range on the main vault and a
/// signed-quote range on RfqVault, each shipped through Aqua with the wallet's
/// full 1 WETH as capacity. Aqua's capacities are allowances, not reservations:
/// collateral stays in the wallet until a fill pulls it, so whichever fill comes
/// first takes it. After that an RFQ fill reverts, and a main-vault buy fails soft
/// and switches the LP's formula range off (a firmness failure). No buyer loses
/// money, but the displayed depth of both tiers counts the same WETH twice. The frontend's "firm depth" (hooks/useFirmDepth.ts)
/// caps each range at the wallet's balance for this reason.
contract SharedLiquidityTest is Test {
    Aqua aqua;
    AquaCollateralVault vault;
    RfqVault rfq;
    MockERC20 weth;
    MockERC20 usdc;
    uint256 lpKey = 0xA11CE;
    address lp;
    address buyer = address(0xB0B);
    uint256 constant STRIKE = 3000e18;
    uint256 expiry;
    uint256 vaultRange;
    uint256 rfqRange;

    function setUp() public {
        lp = vm.addr(lpKey);
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        aqua = new Aqua();
        SmileSwapVMRouter router = new SmileSwapVMRouter(address(aqua), address(weth), address(this));
        OptionTokenFactory factory = new OptionTokenFactory();
        MockV3Aggregator oracle = new MockV3Aggregator(8, 3000e8);

        vault = new AquaCollateralVault(address(aqua), payable(address(router)), address(oracle), address(this), address(factory));
        vault.setPricingDefaults(50, 25, 0.001e18);
        AquaOptionSettlement s1 = new AquaOptionSettlement(address(this), address(this), address(oracle));
        s1.setRegistrar(address(vault));
        vault.setSettlement(address(s1));

        rfq = new RfqVault(address(aqua), address(oracle), address(0), address(this), address(factory), address(weth), address(usdc));
        rfq.setPricingDefaults(50, 25, 0.001e18);
        AquaOptionSettlement s2 = new AquaOptionSettlement(address(this), address(this), address(oracle));
        s2.setRegistrar(address(rfq));
        rfq.setSettlement(address(s2));

        expiry = block.timestamp + 30 days;
        weth.mint(lp, 1e18); // one WETH backs both ranges
        usdc.mint(buyer, 100_000e6);
        vm.startPrank(buyer);
        usdc.approve(address(vault), type(uint256).max);
        usdc.approve(address(rfq), type(uint256).max);
        vm.stopPrank();

        vm.startPrank(lp);
        weth.approve(address(aqua), type(uint256).max);
        vaultRange = vault.authorizeRange(2500e18, 3500e18, expiry, 1e18, address(weth), address(usdc), true);
        (address app, bytes memory strategy, address[] memory tokens, uint256[] memory amounts) = vault.getShipParams(vaultRange);
        aqua.ship(app, strategy, tokens, amounts);
        rfqRange = rfq.openRange(2500e18, 3500e18, expiry, 1e18, true);
        (app, strategy, tokens, amounts) = rfq.getShipParams(rfqRange);
        aqua.ship(app, strategy, tokens, amounts);
        vm.stopPrank();
    }

    function _rfqFill(uint256 amount, uint256 nonce) internal {
        RfqVault.Quote memory q = RfqVault.Quote(rfqRange, STRIKE, 1e18, 270e6, block.timestamp + 60, nonce);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(lpKey, rfq.quoteHash(q));
        vm.prank(buyer);
        rfq.fill(q, abi.encodePacked(r, s, v), amount, type(uint256).max);
    }

    function test_formulaFillFirst_thenRfqFillReverts() public {
        vm.prank(buyer);
        vault.buy(vaultRange, STRIKE, 1e18, type(uint256).max);
        assertEq(weth.balanceOf(lp), 0, "the formula tier took the WETH");
        vm.expectRevert();
        this.rfqFillExternal(1e18, 1);
    }

    /// The main vault does not revert on a failed pull: it treats it as the LP failing to
    /// honour its depth. The buyer pays nothing and gets nothing, the LP's main-vault range
    /// is switched off and counted against it (failedPulls), and a firmness bond, if any,
    /// is split with the buyer. So an LP that backs both tiers with one wallet loses its
    /// formula range the first time the RFQ tier empties the wallet.
    function test_rfqFillFirst_thenFormulaFillFailsSoft_andDeactivatesTheRange() public {
        _rfqFill(1e18, 1);
        assertEq(weth.balanceOf(lp), 0, "the RFQ tier took the WETH");
        uint256 usdcBefore = usdc.balanceOf(buyer);
        vm.prank(buyer);
        (address token, uint256 paid) = vault.buy(vaultRange, STRIKE, 1e18, type(uint256).max);
        assertEq(token, address(0), "no option");
        assertEq(paid, 0);
        assertEq(usdc.balanceOf(buyer), usdcBefore, "the buyer paid nothing");
        assertEq(vault.failedPulls(lp), 1, "counted against the LP");
        (,,,,,,,, bool active,,,,,,,,) = vault.authorizations(vaultRange);
        assertFalse(active, "the formula range is switched off");
    }

    function test_splitFills_upToTheWallet() public {
        vm.prank(buyer);
        vault.buy(vaultRange, STRIKE, 0.6e18, type(uint256).max);
        _rfqFill(0.4e18, 1); // what is left in the wallet still fills
        assertEq(weth.balanceOf(lp), 0);
        vm.expectRevert();
        this.rfqFillExternal(0.1e18, 2); // one wei of WETH more than the wallet holds fails
        // Every unit sold is fully backed: 1 WETH escrowed across the two tiers.
        assertEq(weth.balanceOf(address(vault)) + weth.balanceOf(address(rfq)), 1e18);
    }

    function rfqFillExternal(uint256 amount, uint256 nonce) external {
        _rfqFill(amount, nonce);
    }
}
