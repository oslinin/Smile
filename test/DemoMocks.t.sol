// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "forge-std/Test.sol";
import { ERC20 } from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

import { DemoSwapRouter } from "../src/mocks/DemoSwapRouter.sol";
import { DemoAavePool } from "../src/mocks/DemoAavePool.sol";
import { MockV3Aggregator } from "../src/mocks/MockV3Aggregator.sol";

contract DmERC20 is ERC20 {
    uint8 private immutable _dec;
    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) { _dec = d; }
    function decimals() public view override returns (uint8) { return _dec; }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
}

contract DemoMocksTest is Test {
    DmERC20 usdc;
    DmERC20 weth;
    MockV3Aggregator oracle;
    DemoSwapRouter router;
    DemoAavePool pool;
    address user = address(0xA11);

    function setUp() public {
        usdc = new DmERC20("USD Coin", "USDC", 6);
        weth = new DmERC20("Wrapped Ether", "WETH", 18);
        oracle = new MockV3Aggregator(8, 3000e8);
        router = new DemoSwapRouter(address(oracle), address(weth), address(usdc));
        pool = new DemoAavePool(address(oracle), address(usdc), address(weth));
        usdc.mint(address(router), 10_000_000e6);
        weth.mint(address(router), 1_000e18);
        weth.mint(address(pool), 1_000e18);
        usdc.mint(user, 100_000e6);
        weth.mint(user, 10e18);
        vm.startPrank(user);
        usdc.approve(address(router), type(uint256).max);
        weth.approve(address(router), type(uint256).max);
        usdc.approve(address(pool), type(uint256).max);
        weth.approve(address(pool), type(uint256).max);
        vm.stopPrank();
    }

    function _params(address tin, address tout, uint256 amt, uint256 minOut)
        internal
        view
        returns (DemoSwapRouter.ExactInputSingleParams memory)
    {
        return DemoSwapRouter.ExactInputSingleParams(tin, tout, 500, user, amt, minOut, 0);
    }

    function test_router_buyWethAtOracleMinusFee() public {
        vm.prank(user);
        uint256 out = router.exactInputSingle(_params(address(usdc), address(weth), 3000e6, 0));
        assertEq(out, 0.997e18, "1 ETH at $3,000 minus 30 bps");
    }

    function test_router_sellWeth_respectsMinOut() public {
        vm.prank(user);
        vm.expectRevert(bytes("Too little received"));
        router.exactInputSingle(_params(address(weth), address(usdc), 1e18, 2995e6));
        vm.prank(user);
        assertEq(router.exactInputSingle(_params(address(weth), address(usdc), 1e18, 2991e6)), 2991e6);
    }

    function test_router_followsOracle() public {
        oracle.setAnswer(3300e8);
        assertEq(router.quote(address(weth), 1e18), 3290.1e6);
    }

    function test_aave_shortEth_supplyBorrowRepayWithdraw() public {
        vm.startPrank(user);
        pool.supply(address(usdc), 3000e6, user, 0);
        pool.borrow(address(weth), 0.5e18, 2, 0, user);
        (uint256 coll, uint256 debt,,,, uint256 hf) = pool.getUserAccountData(user);
        assertEq(coll, 3000e8);
        assertEq(debt, 1500e8);
        assertEq(hf, 1.7e18, "3000 x 85% / 1500");
        vm.expectRevert(bytes("LTV"));
        pool.borrow(address(weth), 0.4e18, 2, 0, user);
        pool.repay(address(weth), 0.5e18, 2, user);
        pool.withdraw(address(usdc), type(uint256).max, user);
        vm.stopPrank();
        assertEq(usdc.balanceOf(user), 100_000e6);
    }

    function test_aave_healthFactorFallsWithEthRally() public {
        vm.startPrank(user);
        pool.supply(address(usdc), 3000e6, user, 0);
        pool.borrow(address(weth), 0.5e18, 2, 0, user);
        vm.stopPrank();
        oracle.setAnswer(4500e8);
        (,,,,, uint256 hf) = pool.getUserAccountData(user);
        assertEq(hf, uint256(3000e8) * 8500 / 1e4 * 1e18 / 2250e8);
        vm.prank(user);
        vm.expectRevert(bytes("health factor"));
        pool.withdraw(address(usdc), 1500e6, user);
    }
}
