// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { IPriceOracle } from "@1inch/swap-vm/src/instructions/interfaces/IPriceOracle.sol";

/// @notice Demo stand-in for an Aave V3 Pool on a local Anvil chain: USDC
/// collateral, WETH debt, no interest, prices from the Chainlink-style
/// oracle. Implements the Aave V3 call shapes the agents use (supply,
/// withdraw, borrow, repay, getUserAccountData), so the hedging code runs
/// unchanged against the real pool on a mainnet fork. LTV 80%, liquidation
/// threshold 85%. No liquidations. Not for production.
contract DemoAavePool {
    using SafeERC20 for IERC20;

    IPriceOracle public immutable oracle;
    address public immutable usdc;
    address public immutable weth;
    uint256 public constant LTV_BPS = 8000;
    uint256 public constant LIQ_THRESHOLD_BPS = 8500;

    mapping(address => uint256) public collateralUsdc; // 6 dec
    mapping(address => uint256) public debtWeth;       // 18 dec

    event Supply(address indexed onBehalfOf, uint256 amount);
    event Withdraw(address indexed user, uint256 amount);
    event Borrow(address indexed onBehalfOf, uint256 amount);
    event Repay(address indexed onBehalfOf, uint256 amount);

    constructor(address oracle_, address usdc_, address weth_) {
        oracle = IPriceOracle(oracle_);
        usdc = usdc_;
        weth = weth_;
    }

    function supply(address asset, uint256 amount, address onBehalfOf, uint16) external {
        require(asset == usdc, "collateral is USDC");
        IERC20(usdc).safeTransferFrom(msg.sender, address(this), amount);
        collateralUsdc[onBehalfOf] += amount;
        emit Supply(onBehalfOf, amount);
    }

    function withdraw(address asset, uint256 amount, address to) external returns (uint256) {
        require(asset == usdc, "collateral is USDC");
        if (amount == type(uint256).max) amount = collateralUsdc[msg.sender];
        collateralUsdc[msg.sender] -= amount;
        require(_healthFactor(msg.sender) >= 1e18, "health factor");
        IERC20(usdc).safeTransfer(to, amount);
        emit Withdraw(msg.sender, amount);
        return amount;
    }

    function borrow(address asset, uint256 amount, uint256, uint16, address onBehalfOf) external {
        require(asset == weth, "debt is WETH");
        require(onBehalfOf == msg.sender, "no credit delegation");
        debtWeth[onBehalfOf] += amount;
        (uint256 coll, uint256 debt,,,,) = getUserAccountData(onBehalfOf);
        require(debt * 1e4 <= coll * LTV_BPS, "LTV");
        IERC20(weth).safeTransfer(msg.sender, amount);
        emit Borrow(onBehalfOf, amount);
    }

    function repay(address asset, uint256 amount, uint256, address onBehalfOf) external returns (uint256) {
        require(asset == weth, "debt is WETH");
        amount = Math.min(amount, debtWeth[onBehalfOf]);
        IERC20(weth).safeTransferFrom(msg.sender, address(this), amount);
        debtWeth[onBehalfOf] -= amount;
        emit Repay(onBehalfOf, amount);
        return amount;
    }

    /// @notice Aave V3 shape: values in USD with 8 decimals; health factor in 1e18.
    function getUserAccountData(address user)
        public
        view
        returns (
            uint256 totalCollateralBase,
            uint256 totalDebtBase,
            uint256 availableBorrowsBase,
            uint256 currentLiquidationThreshold,
            uint256 ltv,
            uint256 healthFactor
        )
    {
        totalCollateralBase = collateralUsdc[user] * 100; // 6 -> 8 decimals
        totalDebtBase = debtWeth[user] * _spot8() / 1e18;
        uint256 maxDebt = totalCollateralBase * LTV_BPS / 1e4;
        availableBorrowsBase = maxDebt > totalDebtBase ? maxDebt - totalDebtBase : 0;
        currentLiquidationThreshold = LIQ_THRESHOLD_BPS;
        ltv = LTV_BPS;
        healthFactor = _healthFactor(user);
    }

    function _healthFactor(address user) internal view returns (uint256) {
        uint256 debt = debtWeth[user] * _spot8() / 1e18;
        if (debt == 0) return type(uint256).max;
        return collateralUsdc[user] * 100 * LIQ_THRESHOLD_BPS / 1e4 * 1e18 / debt;
    }

    function _spot8() internal view returns (uint256) {
        (, int256 answer,,,) = oracle.latestRoundData();
        require(answer > 0, "price");
        uint8 d = oracle.decimals();
        return d >= 8 ? uint256(answer) / 10 ** (d - 8) : uint256(answer) * 10 ** (8 - d);
    }
}
