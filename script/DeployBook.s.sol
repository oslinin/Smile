// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "forge-std/Script.sol";

import { AquaOptionSettlement } from "../src/vaults/AquaOptionSettlement.sol";
import { BookVault } from "../src/periphery/BookVault.sol";
import { StressBookVault } from "../src/periphery/StressBookVault.sol";

/// @notice Fix 4: deploy BookVault (and its own settlement registry) next to
/// an existing RfqVault, whose options serve as the books' long hedges.
/// Env: PRIVATE_KEY, USDC, WETH, ORACLE (Chainlink-style; the same feed the
/// RfqVault settles on), RFQ_VAULT, SWAP_ROUTER (Uniswap V3 SwapRouter02;
/// mainnet 0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45, verify on the fork),
/// TOKEN_FACTORY, optional POOL_FEE (default 500), FEE_RECIPIENT, CRE_FORWARDER,
/// STRESS=true to deploy StressBookVault (Fix 5: opt-in stress-tested margin
/// on top of the Fix 4 rule; forge links the BlackScholes library).
contract DeployBook is Script {
    function run() external returns (BookVault book, AquaOptionSettlement settlement) {
        uint256 key = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(key);
        address oracle = vm.envAddress("ORACLE");
        address dao = vm.envOr("FEE_RECIPIENT", deployer);

        vm.startBroadcast(key);
        if (vm.envOr("STRESS", false)) {
            book = new StressBookVault(
                vm.envAddress("USDC"), vm.envAddress("WETH"), oracle, vm.envAddress("RFQ_VAULT"),
                vm.envAddress("SWAP_ROUTER"), uint24(vm.envOr("POOL_FEE", uint256(500))), vm.envAddress("TOKEN_FACTORY"), deployer
            );
        } else {
            book = new BookVault(
                vm.envAddress("USDC"), vm.envAddress("WETH"), oracle, vm.envAddress("RFQ_VAULT"),
                vm.envAddress("SWAP_ROUTER"), uint24(vm.envOr("POOL_FEE", uint256(500))), vm.envAddress("TOKEN_FACTORY"), deployer
            );
        }
        settlement = new AquaOptionSettlement(vm.envOr("CRE_FORWARDER", deployer), deployer, oracle);
        settlement.setRegistrar(address(book));
        book.setSettlement(address(settlement));
        book.setProtocolFee(0.01e9, dao);
        vm.stopBroadcast();

        console.log("NEXT_PUBLIC_BOOK_VAULT=%s", address(book));
        console.log("BOOK_SETTLEMENT=%s", address(settlement));
    }
}
