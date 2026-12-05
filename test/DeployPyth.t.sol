// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "forge-std/Test.sol";

import { Deploy } from "../script/Deploy.s.sol";
import { AquaCollateralVault } from "../src/vaults/AquaCollateralVault.sol";
import { AquaOptionSettlement } from "../src/vaults/AquaOptionSettlement.sol";
import { SpreadVault } from "../src/periphery/SpreadVault.sol";
import { RfqVault } from "../src/periphery/RfqVault.sol";
import { MarginVault } from "../src/periphery/MarginVault.sol";
import { PythSpotAdapter } from "../src/oracles/PythSpotAdapter.sol";
import { MockPyth } from "../src/mocks/MockPyth.sol";

/// @notice F2b (docs/plans/2026-12-04-agentic-markets.md, Fix 2): runs the
/// real Deploy.s.sol and checks which oracle each vault quotes from.
/// With PYTH set, the main vault, SpreadVault and RfqVault quote from the
/// PythSpotAdapter at a 10-second price age; MarginVault stays on the
/// Chainlink feed (its worst-of-hour mark walks getRoundData, which the
/// adapter does not implement, and its quotes read the same oracle); every
/// settlement stays on Chainlink.
/// F2c: a vault quoting from Chainlink gets deviationBps = 50 (the feed's
/// 0.5% deviation threshold, the most it can lag with no new round); a vault
/// quoting from fresh Pyth prices gets 0. F2f: k is 1.0 everywhere.
/// The Pyth price age and deviationBps are deploy-time settings
/// (PYTH_MAX_PRICE_AGE, default 10; PYTH_DEVIATION_BPS, default 0) for an
/// operator whose takers cannot land the update and the trade within
/// 10 seconds (README §6); MarginVault ignores both.
contract DeployPythTest is Test {
    bytes32 constant ETH_USD_ID = keccak256("ETH/USD");
    /// @dev Anvil account 0, the key the local deploy uses.
    uint256 constant DEPLOYER_KEY = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;

    /// @dev One test for both cases: they share process-wide environment
    /// variables, so they must run in sequence, not as parallel tests.
    function test_deploy_pythQuotesOnlyWhereItCan() public {
        vm.setEnv("PRIVATE_KEY", vm.toString(DEPLOYER_KEY));

        // ── Pyth off: everything on the Chainlink feed, 1-hour default ─────
        vm.setEnv("PYTH", vm.toString(address(0)));
        Deploy off = new Deploy();
        off.run();
        address feed = off.deployedChainlinkFeed();
        assertEq(off.deployedQuoteOracle(), feed, "no Pyth: quotes read the Chainlink feed");
        _assertQuoting(off, feed, 1 hours, 50);
        _assertMarginAndSettlementOn(off, feed);

        // ── Pyth on: quoting vaults move to the adapter at 10 seconds ──────
        MockPyth pyth = new MockPyth();
        vm.setEnv("PYTH", vm.toString(address(pyth)));
        vm.setEnv("PYTH_PRICE_ID", vm.toString(ETH_USD_ID));
        Deploy on = new Deploy();
        on.run();
        feed = on.deployedChainlinkFeed();
        address adapter = on.deployedQuoteOracle();
        assertTrue(adapter != feed, "Pyth: quotes read the adapter");
        assertEq(address(PythSpotAdapter(adapter).pyth()), address(pyth));
        assertEq(PythSpotAdapter(adapter).priceId(), ETH_USD_ID);
        _assertQuoting(on, adapter, 10, 0);
        _assertMarginAndSettlementOn(on, feed);
        assertEq(on.pythMaxPriceAge(), 10, "default PYTH_MAX_PRICE_AGE");
        assertEq(on.pythDeviationBps(), 0, "default PYTH_DEVIATION_BPS");

        // ── Pyth on, keeper-pushed prices: a longer age and a deviation
        //    floor from env, on the three Pyth vaults only ──────────────────
        vm.setEnv("PYTH_MAX_PRICE_AGE", "120");
        vm.setEnv("PYTH_DEVIATION_BPS", "15");
        Deploy keeper = new Deploy();
        keeper.run();
        feed = keeper.deployedChainlinkFeed();
        adapter = keeper.deployedQuoteOracle();
        assertTrue(adapter != feed, "still quoting from the adapter");
        _assertQuoting(keeper, adapter, 120, 15);
        _assertMarginAndSettlementOn(keeper, feed);

        // Out-of-range values stop the script before it deploys anything.
        vm.setEnv("PYTH_MAX_PRICE_AGE", "0");
        Deploy bad = new Deploy();
        vm.expectRevert(bytes("PYTH_MAX_PRICE_AGE must be 1 to 65535 seconds"));
        bad.run();
        vm.setEnv("PYTH_MAX_PRICE_AGE", "65536");
        vm.expectRevert(bytes("PYTH_MAX_PRICE_AGE must be 1 to 65535 seconds"));
        bad.run();
        vm.setEnv("PYTH_MAX_PRICE_AGE", "65535");
        vm.setEnv("PYTH_DEVIATION_BPS", "2001");
        vm.expectRevert(bytes("PYTH_DEVIATION_BPS must be at most 2000"));
        bad.run();

        // Back to the defaults (an empty value reads as unset).
        vm.setEnv("PYTH_MAX_PRICE_AGE", "");
        vm.setEnv("PYTH_DEVIATION_BPS", "");
        assertEq(vm.envOr("PYTH_MAX_PRICE_AGE", uint256(10)), 10, "empty PYTH_MAX_PRICE_AGE: the default");
        assertEq(vm.envOr("PYTH_DEVIATION_BPS", uint256(0)), 0, "empty PYTH_DEVIATION_BPS: the default");
    }

    /// @dev The three vaults that quote from `oracle` at `maxAge` seconds,
    /// with the F2c floor sized for that oracle's hidden move.
    function _assertQuoting(Deploy d, address oracle, uint256 maxAge, uint16 deviationBps) internal view {
        AquaCollateralVault vault = AquaCollateralVault(d.deployedVault());
        SpreadVault spread = SpreadVault(d.deployedSpread());
        RfqVault rfq = RfqVault(d.deployedRfq());
        assertEq(address(vault.oracle()), oracle, "main vault oracle");
        assertEq(address(spread.oracle()), oracle, "SpreadVault oracle");
        assertEq(address(rfq.oracle()), oracle, "RfqVault oracle");
        assertEq(vault.maxSpotStaleness(), maxAge, "main vault price age");
        assertEq(spread.maxSpotStaleness(), maxAge, "SpreadVault price age");
        assertEq(rfq.maxSpotStaleness(), maxAge, "RfqVault price age");
        assertEq(vault.defaultDeviationBps(), deviationBps, "main vault deviation floor");
        assertEq(spread.defaultDeviationBps(), deviationBps, "SpreadVault deviation floor");
        assertEq(rfq.defaultDeviationBps(), deviationBps, "RfqVault deviation floor");
        assertEq(vault.defaultConfMulBps(), 10_000, "main vault k = 1.0");
        assertEq(spread.defaultConfMulBps(), 10_000, "SpreadVault k = 1.0");
        assertEq(rfq.defaultConfMulBps(), 10_000, "RfqVault k = 1.0");
    }

    /// @dev MarginVault (mark AND quotes) and every settlement read Chainlink.
    function _assertMarginAndSettlementOn(Deploy d, address feed) internal view {
        MarginVault margin = MarginVault(d.deployedMargin());
        assertEq(address(margin.oracle()), feed, "MarginVault stays on Chainlink");
        assertEq(margin.maxSpotStaleness(), 1 hours, "Chainlink heartbeat bound, not the Pyth one");
        assertEq(margin.defaultDeviationBps(), 50, "MarginVault quotes from Chainlink: 0.5% floor");
        assertEq(margin.defaultConfMulBps(), 10_000, "MarginVault k = 1.0");
        assertEq(address(AquaOptionSettlement(margin.settlement()).feed()), feed, "margin settlement");
        assertEq(
            address(AquaOptionSettlement(address(AquaCollateralVault(d.deployedVault()).settlement())).feed()),
            feed,
            "main settlement"
        );
        assertEq(address(AquaOptionSettlement(SpreadVault(d.deployedSpread()).settlement()).feed()), feed, "spread settlement");
        assertEq(address(AquaOptionSettlement(RfqVault(d.deployedRfq()).settlement()).feed()), feed, "rfq settlement");
        // The margin mark works: it needs the round history only Chainlink has.
        (uint256 mark,, uint256 rounds) = margin.markSpot();
        assertGt(mark, 0);
        assertGe(rounds, 1);
    }
}
