// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "forge-std/Script.sol";
import { Aqua } from "@1inch/aqua/src/Aqua.sol";
import { OptionPricingEngine } from "../src/swapvm/OptionPricingEngine.sol";
import { OptionPricingHook } from "../src/hooks/OptionPricingHook.sol";
import { AquaOptionSettlement } from "../src/vaults/AquaOptionSettlement.sol";
import { MockV3Aggregator } from "../src/mocks/MockV3Aggregator.sol";
import { OptionTokenFactory } from "../src/OptionTokenFactory.sol";
import { RfqVault } from "../src/periphery/RfqVault.sol";
import { MockERC20 } from "./Deploy.s.sol";

/// @notice The slice of Smile the market-maker agents use (RfqVault and its
/// pricing, on mock tokens and a settable oracle), for chains where the full
/// Deploy.s.sol costs too much gas, e.g. Hedera testnet. Same RfqVault
/// settings as Deploy.s.sol. The demo deploys the Uniswap/Aave stand-ins and
/// BookVault itself. Prints the NEXT_PUBLIC_* lines local-demo.mjs parses.
contract DeployAgents is Script {
    function run() external {
        uint256 key = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(key);
        vm.startBroadcast(key);
        MockERC20 usdc = new MockERC20("USD Coin", "USDC", 6);
        MockERC20 weth = new MockERC20("Wrapped Ether", "WETH", 18);
        MockV3Aggregator oracle = new MockV3Aggregator(8, 3000e8);
        Aqua aqua = new Aqua();
        OptionPricingEngine engine = new OptionPricingEngine();
        OptionPricingHook hook = new OptionPricingHook(address(engine), address(1), 0.8e18); // no v4 PoolManager here
        OptionTokenFactory tokenFactory = new OptionTokenFactory();
        RfqVault rfq = new RfqVault(address(aqua), address(oracle), address(hook), deployer, address(tokenFactory), address(weth), address(usdc));
        AquaOptionSettlement settlement = new AquaOptionSettlement(deployer, deployer, address(oracle));
        settlement.setRegistrar(address(rfq));
        rfq.setSettlement(address(settlement));
        rfq.setPricingDefaults(50, 25, 0.001e18);
        rfq.setOracleSpreadDefaults(50, 10_000); // CHAINLINK_DEVIATION_BPS, CONF_MUL_BPS as in Deploy.s.sol
        rfq.setProtocolFee(0.01e9, deployer);
        vm.stopBroadcast();

        console.log("NEXT_PUBLIC_USDC_ADDRESS=%s", address(usdc));
        console.log("NEXT_PUBLIC_WETH_ADDRESS=%s", address(weth));
        console.log("NEXT_PUBLIC_SPOT_ORACLE=%s", address(oracle));
        console.log("NEXT_PUBLIC_AQUA=%s", address(aqua));
        console.log("NEXT_PUBLIC_HOOK_ADDRESS=%s", address(hook));
        console.log("NEXT_PUBLIC_RFQ_VAULT=%s", address(rfq));
        console.log("NEXT_PUBLIC_CHAIN_ID=%s", block.chainid);
    }
}
