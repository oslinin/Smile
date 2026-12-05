// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import { IPriceOracle } from "@1inch/swap-vm/src/instructions/interfaces/IPriceOracle.sol";

/// @notice Demo stand-in for Uniswap V3's SwapRouter02 on a local Anvil
/// chain (no pools there): `exactInputSingle` for WETH <-> USDC at the
/// Chainlink-style oracle price minus a fee, paid from inventory it is
/// funded with. Same call shape as mainnet SwapRouter02 (no deadline field),
/// so the agents and BookVault use it unchanged. Not for production.
contract DemoSwapRouter {
    using SafeERC20 for IERC20;

    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    IPriceOracle public immutable oracle;
    address public immutable weth;
    address public immutable usdc;
    uint256 public feeBps = 30;
    address public immutable owner;

    event Swap(address indexed sender, address tokenIn, uint256 amountIn, uint256 amountOut);

    constructor(address oracle_, address weth_, address usdc_) {
        oracle = IPriceOracle(oracle_);
        weth = weth_;
        usdc = usdc_;
        owner = msg.sender;
    }

    function setFeeBps(uint256 feeBps_) external {
        require(msg.sender == owner, "owner");
        require(feeBps_ < 1e4, "fee");
        feeBps = feeBps_;
    }

    /// @notice Quote without trading: output for `amountIn` of `tokenIn`.
    function quote(address tokenIn, uint256 amountIn) public view returns (uint256 out) {
        (, int256 answer,,,) = oracle.latestRoundData();
        require(answer > 0, "price");
        uint256 spotWad = uint256(answer) * 10 ** (18 - oracle.decimals());
        if (tokenIn == weth) out = amountIn * spotWad / 1e18 / 1e12; // WETH (18) -> USDC (6)
        else if (tokenIn == usdc) out = amountIn * 1e12 * 1e18 / spotWad; // USDC (6) -> WETH (18)
        else revert("pair");
        out = out * (1e4 - feeBps) / 1e4;
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 amountOut) {
        require(
            (p.tokenIn == weth && p.tokenOut == usdc) || (p.tokenIn == usdc && p.tokenOut == weth), "pair"
        );
        amountOut = quote(p.tokenIn, p.amountIn);
        require(amountOut >= p.amountOutMinimum, "Too little received");
        IERC20(p.tokenIn).safeTransferFrom(msg.sender, address(this), p.amountIn);
        IERC20(p.tokenOut).safeTransfer(p.recipient, amountOut);
        emit Swap(msg.sender, p.tokenIn, p.amountIn, amountOut);
    }
}
