// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import "forge-std/Test.sol";
import { ERC20 } from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import { Aqua } from "@1inch/aqua/src/Aqua.sol";

import { RfqVault } from "../src/periphery/RfqVault.sol";
import { SmilePremiumLib } from "../src/periphery/SmilePremiumLib.sol";
import { AquaOptionSettlement } from "../src/vaults/AquaOptionSettlement.sol";
import { OptionTokenFactory } from "../src/OptionTokenFactory.sol";
import { MockV3Aggregator } from "../src/mocks/MockV3Aggregator.sol";

contract DsMockERC20 is ERC20 {
    uint8 private immutable _dec;
    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) { _dec = d; }
    function decimals() public view override returns (uint8) { return _dec; }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
}

/// @notice Test double for the parts of a Bloxchain BasicAccount that A5a
/// relies on (read from the Bloxchain repo at a7fd898, see the plan):
/// - `hasRole(role, wallet)` is a public view that REVERTS once the role
///   itself has been removed (EngineBlox ResourceNotFound).
/// - Role changes are instant (owner-signed batch, broadcaster-submitted).
/// - A selector can be granted only on the time-locked request path: a
///   request records a PENDING call released after the account's time lock;
///   approval works only after release; the owner can cancel while pending.
/// - The instant meta path (requestAndApproveExecution) runs a call at once.
/// - When the TARGET reverts, Bloxchain does not revert the outer call: it
///   records the call as FAILED. Both paths here do the same.
/// It is not Bloxchain; the fork test against the official factory is the
/// real check (plan, A5a).
contract MockBloxAccount {
    enum Status { NONE, PENDING, COMPLETED, FAILED, CANCELLED }

    struct Pending {
        address target;
        bytes data;
        uint256 releaseTime;
        Status status;
    }

    error ResourceNotFound();
    error NoPermission();
    error NotReleased();
    error NotPending();

    address public immutable owner;
    address public immutable broadcaster;
    uint256 public immutable timeLock;

    mapping(bytes32 => bool) public roleExists;
    mapping(bytes32 => mapping(address => bool)) internal _member;
    /// Selectors granted ONLY on the time-locked path (no meta pair).
    mapping(bytes4 => bool) public timeLockOnly;

    Pending[] internal _pending;

    constructor(address owner_, address broadcaster_, uint256 timeLock_) {
        owner = owner_;
        broadcaster = broadcaster_;
        timeLock = timeLock_;
    }

    modifier onlyOwnerViaBroadcaster() {
        // Stand-in for "owner signs, broadcaster submits": tests prank the broadcaster.
        require(msg.sender == broadcaster, NoPermission());
        _;
    }

    function hasRole(bytes32 role, address wallet) external view returns (bool) {
        require(roleExists[role], ResourceNotFound());
        return _member[role][wallet];
    }

    function createRole(bytes32 role) external onlyOwnerViaBroadcaster { roleExists[role] = true; }
    function addWallet(bytes32 role, address w) external onlyOwnerViaBroadcaster { _member[role][w] = true; }
    function revokeWallet(bytes32 role, address w) external onlyOwnerViaBroadcaster { _member[role][w] = false; }
    function removeRole(bytes32 role) external onlyOwnerViaBroadcaster { roleExists[role] = false; }
    function setTimeLockOnly(bytes4 sel, bool on) external onlyOwnerViaBroadcaster { timeLockOnly[sel] = on; }

    /// Instant meta path: runs at once unless the selector is time-lock only.
    function requestAndApproveExecution(address target, bytes calldata data)
        external
        onlyOwnerViaBroadcaster
        returns (Status)
    {
        require(!timeLockOnly[bytes4(data[:4])], NoPermission());
        (bool ok,) = target.call(data);
        return ok ? Status.COMPLETED : Status.FAILED;
    }

    /// Time-locked path: the owner requests; approval after release; owner cancels.
    function executeWithTimeLock(address target, bytes calldata data) external returns (uint256 id) {
        require(msg.sender == owner, NoPermission());
        id = _pending.length;
        _pending.push(Pending(target, data, block.timestamp + timeLock, Status.PENDING));
    }

    function approveTimeLockExecution(uint256 id) external returns (Status) {
        require(msg.sender == owner, NoPermission());
        Pending storage p = _pending[id];
        require(p.status == Status.PENDING, NotPending());
        require(block.timestamp >= p.releaseTime, NotReleased());
        (bool ok,) = p.target.call(p.data);
        p.status = ok ? Status.COMPLETED : Status.FAILED;
        return p.status;
    }

    function cancelTimeLockExecution(uint256 id) external {
        require(msg.sender == owner, NoPermission());
        Pending storage p = _pending[id];
        require(p.status == Status.PENDING, NotPending());
        p.status = Status.CANCELLED;
    }

    function statusOf(uint256 id) external view returns (Status) { return _pending[id].status; }
}

/// @notice A5a: RfqVault quotes signed by a wallet in a Bloxchain account's
/// role, with LP-set on-chain limits (floor vs formulaQuote, maximum quote
/// lifetime, daily fill cap). Loosening goes through the account's time
/// lock; tightening and revoking are instant.
contract RfqVaultDelegatedSignerTest is Test {
    Aqua aqua;
    RfqVault rfq;
    AquaOptionSettlement settlement;
    MockV3Aggregator oracle;
    DsMockERC20 weth;
    DsMockERC20 usdc;
    MockBloxAccount account;

    address owner = address(this);
    address lpOwner = address(0x0A0A);
    address broadcaster = address(0xB0A5);
    uint256 agentKey = 0xA6E47;
    address agent;
    uint256 strangerKey = 0x5712A9;
    address buyer = address(0xB0B);

    bytes32 constant QUOTE_SIGNER = keccak256("SMILE_QUOTE_SIGNER");
    uint256 constant K = 3000e18;
    uint256 expiry;
    uint256 authId;

    function setUp() public {
        agent = vm.addr(agentKey);
        weth = new DsMockERC20("Wrapped Ether", "WETH", 18);
        usdc = new DsMockERC20("USD Coin", "USDC", 6);
        aqua = new Aqua();
        oracle = new MockV3Aggregator(8, 3000e8);
        rfq = new RfqVault(
            address(aqua), address(oracle), address(0), owner, address(new OptionTokenFactory()), address(weth), address(usdc)
        );
        rfq.setPricingDefaults(50, 25, 0.001e18);
        rfq.setProtocolFee(0.01e9, owner);
        settlement = new AquaOptionSettlement(owner, owner, address(oracle));
        settlement.setRegistrar(address(rfq));
        rfq.setSettlement(address(settlement));
        expiry = vm.getBlockTimestamp() + 30 days;

        // The LP is a Bloxchain-style account: owner lpOwner, a separate broadcaster, 1-day time lock.
        account = new MockBloxAccount(lpOwner, broadcaster, 1 days);
        weth.mint(address(account), 10e18);
        usdc.mint(buyer, 1_000_000e6);
        vm.prank(buyer);
        usdc.approve(address(rfq), type(uint256).max);

        vm.startPrank(broadcaster);
        account.createRole(QUOTE_SIGNER);
        account.addWallet(QUOTE_SIGNER, agent);
        // The loosening setter is granted only on the time-locked path.
        account.setTimeLockOnly(RfqVault.setSignerPolicy.selector, true);
        // Range setup through the instant meta path (msg.sender = the account).
        _ok(account.requestAndApproveExecution(address(weth), abi.encodeCall(IERC20.approve, (address(aqua), type(uint256).max))));
        _ok(account.requestAndApproveExecution(
            address(rfq), abi.encodeCall(RfqVault.openRange, (2500e18, 3500e18, expiry, 5e18, true))
        ));
        vm.stopPrank();
        authId = rfq.nextAuthId() - 1;
        (address app, bytes memory strategy, address[] memory tokens, uint256[] memory amounts) = rfq.getShipParams(authId);
        vm.prank(broadcaster);
        _ok(account.requestAndApproveExecution(address(aqua), abi.encodeCall(Aqua.ship, (app, strategy, tokens, amounts))));

        _setPolicyTimeLocked(QUOTE_SIGNER, 9000, 120, 2e18);
    }

    // ── helpers ──────────────────────────────────────────────────────────────

    function _ok(MockBloxAccount.Status st) internal pure {
        require(st == MockBloxAccount.Status.COMPLETED, "account call failed");
    }

    /// @dev Loosening path: request, wait out the time lock, approve. The
    /// oracle is refreshed after the warp so formula quotes stay fresh.
    function _setPolicyTimeLocked(bytes32 role, uint16 floorBps, uint32 life, uint128 cap) internal {
        vm.prank(lpOwner);
        uint256 id = account.executeWithTimeLock(
            address(rfq), abi.encodeCall(RfqVault.setSignerPolicy, (authId, role, floorBps, life, cap))
        );
        vm.warp(vm.getBlockTimestamp() + 1 days);
        oracle.setAnswer(3000e8);
        vm.prank(lpOwner);
        assertEq(uint8(account.approveTimeLockExecution(id)), uint8(MockBloxAccount.Status.COMPLETED));
    }

    /// @dev Sign first: _sign calls rfq.quoteHash, an external call that would
    /// consume a pending vm.prank if it ran inside the fill's arguments.
    function _fillAs(RfqVault.Quote memory q, uint256 key, uint256 amount) internal returns (address token) {
        bytes memory sig = _sign(key, q);
        vm.prank(buyer);
        (token,) = rfq.fill(q, sig, amount, type(uint256).max);
    }

    function _sign(uint256 key, RfqVault.Quote memory q) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, rfq.quoteHash(q));
        return abi.encodePacked(r, s, v);
    }

    /// @dev A quote at `pctOfFormula`% of the formula LP premium for `amount`.
    function _quoteAt(uint256 pctOfFormula, uint256 amount, uint256 ttlIn, uint256 nonce)
        internal
        view
        returns (RfqVault.Quote memory q)
    {
        (uint256 formula,) = rfq.formulaQuote(authId, K, amount);
        q = RfqVault.Quote({
            authId: authId,
            strike: K,
            maxAmount: amount,
            premiumPerUnit: (formula * pctOfFormula / 100) * 1e18 / amount,
            ttl: vm.getBlockTimestamp() + ttlIn,
            nonce: nonce
        });
    }

    function _policy() internal view returns (bytes32 role, uint16 floorBps, uint32 life, uint128 cap) {
        (role, floorBps, life, cap,,) = rfq.signerPolicy(authId);
    }

    // ── tests ────────────────────────────────────────────────────────────────

    function test_delegatedQuote_fills() public {
        RfqVault.Quote memory q = _quoteAt(97, 1e18, 60, 1);
        uint256 acctWeth0 = weth.balanceOf(address(account));
        (uint256 lpPremium,) = rfq.fillCost(q, 1e18);

        address token = _fillAs(q, agentKey, 1e18);

        assertEq(IERC20(token).balanceOf(buyer), 1e18, "taker holds the option");
        assertEq(acctWeth0 - weth.balanceOf(address(account)), 1e18, "collateral pulled from the account, not the agent");
        assertEq(usdc.balanceOf(address(account)), lpPremium, "premium paid to the account");
        assertEq(usdc.balanceOf(agent), 0, "the agent holds nothing");
        assertTrue(rfq.nonceUsed(address(account), 1), "nonce spent under the LP (the account)");
    }

    function test_quoteBelowFloor_rejected() public {
        // Agent B's off-market quote: 85% of the formula, under the 90% floor.
        RfqVault.Quote memory q = _quoteAt(85, 1e18, 60, 2);
        (uint256 lpPremium,) = rfq.fillCost(q, 1e18);
        (uint256 formula,) = rfq.formulaQuote(authId, K, 1e18);
        bytes memory sig = _sign(agentKey, q);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(RfqVault.QuoteBelowFloor.selector, lpPremium, formula));
        rfq.fill(q, sig, 1e18, type(uint256).max);

        // An honest quote inside the floor still fills.
        RfqVault.Quote memory ok = _quoteAt(95, 1e18, 60, 3);
        _fillAs(ok, agentKey, 1e18);
    }

    function test_floor_failsClosedOnStaleOracle_offWithoutFloor() public {
        RfqVault.Quote memory q = _quoteAt(97, 1e18, 3 hours, 4);
        bytes memory sig;
        // Lift the lifetime limit (time-locked), keep the floor, then let the price go stale.
        _setPolicyTimeLocked(QUOTE_SIGNER, 9000, 0, 2e18);
        q.ttl = vm.getBlockTimestamp() + 3 hours;
        sig = _sign(agentKey, q);
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        vm.prank(buyer);
        vm.expectRevert(SmilePremiumLib.StaleOraclePrice.selector);
        rfq.fill(q, sig, 1e18, type(uint256).max);

        // With the floor off, the signed fill needs no oracle (Fix 2 behaviour).
        _setPolicyTimeLocked(QUOTE_SIGNER, 0, 0, 2e18);
        q.ttl = vm.getBlockTimestamp() + 3 hours;
        q.nonce = 5;
        sig = _sign(agentKey, q);
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        vm.prank(buyer);
        rfq.fill(q, sig, 1e18, type(uint256).max);
    }

    function test_quoteLifetimeAboveMax_rejected() public {
        RfqVault.Quote memory q = _quoteAt(97, 1e18, 121, 6);
        bytes memory sig = _sign(agentKey, q);
        vm.prank(buyer);
        vm.expectRevert(RfqVault.QuoteLifeTooLong.selector);
        rfq.fill(q, sig, 1e18, type(uint256).max);

        RfqVault.Quote memory ok = _quoteAt(97, 1e18, 120, 7);
        _fillAs(ok, agentKey, 1e18);
    }

    function test_dailyCap_rejected() public {
        RfqVault.Quote memory a = _quoteAt(97, 1.5e18, 60, 8);
        _fillAs(a, agentKey, 1.5e18);

        RfqVault.Quote memory b = _quoteAt(97, 1e18, 60, 9);
        bytes memory sigB = _sign(agentKey, b);
        vm.prank(buyer);
        vm.expectRevert(RfqVault.DailyCapExceeded.selector);
        rfq.fill(b, sigB, 1e18, type(uint256).max);

        // A new day resets the cap.
        vm.warp(vm.getBlockTimestamp() + 1 days);
        oracle.setAnswer(3000e8);
        RfqVault.Quote memory c = _quoteAt(97, 1e18, 60, 10);
        _fillAs(c, agentKey, 1e18);
    }

    function test_loosenLimit_waitsTimeLock_ownerCanCancel() public {
        // Loosening on the instant path is not granted.
        vm.prank(broadcaster);
        vm.expectRevert(MockBloxAccount.NoPermission.selector);
        account.requestAndApproveExecution(
            address(rfq), abi.encodeCall(RfqVault.setSignerPolicy, (authId, QUOTE_SIGNER, 0, 0, 0))
        );
        // The tighten setter on the instant path cannot loosen: Smile rejects it and Bloxchain records FAILED.
        vm.prank(broadcaster);
        MockBloxAccount.Status st = account.requestAndApproveExecution(
            address(rfq), abi.encodeCall(RfqVault.tightenSignerPolicy, (authId, false, 0, 0, 0))
        );
        assertEq(uint8(st), uint8(MockBloxAccount.Status.FAILED), "loosening via tighten is rejected");
        (, uint16 f0,,) = _policy();
        assertEq(f0, 9000, "floor unchanged");

        // Time-locked request: approval before release reverts; the owner cancels.
        vm.prank(lpOwner);
        uint256 id = account.executeWithTimeLock(
            address(rfq), abi.encodeCall(RfqVault.setSignerPolicy, (authId, QUOTE_SIGNER, 5000, 600, 10e18))
        );
        vm.warp(vm.getBlockTimestamp() + 12 hours);
        vm.prank(lpOwner);
        vm.expectRevert(MockBloxAccount.NotReleased.selector);
        account.approveTimeLockExecution(id);
        vm.prank(lpOwner);
        account.cancelTimeLockExecution(id);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        vm.prank(lpOwner);
        vm.expectRevert(MockBloxAccount.NotPending.selector);
        account.approveTimeLockExecution(id);
        (, uint16 f1, uint32 l1, uint128 c1) = _policy();
        assertEq(f1, 9000);
        assertEq(l1, 120);
        assertEq(c1, 2e18);

        // A new request, after the time lock, applies.
        _setPolicyTimeLocked(QUOTE_SIGNER, 5000, 600, 10e18);
        (, uint16 f2, uint32 l2, uint128 c2) = _policy();
        assertEq(f2, 5000);
        assertEq(l2, 600);
        assertEq(c2, 10e18);

        // Tightening is instant.
        vm.prank(broadcaster);
        st = account.requestAndApproveExecution(
            address(rfq), abi.encodeCall(RfqVault.tightenSignerPolicy, (authId, false, 9500, 60, 1e18))
        );
        assertEq(uint8(st), uint8(MockBloxAccount.Status.COMPLETED));
        (, uint16 f3, uint32 l3, uint128 c3) = _policy();
        assertEq(f3, 9500);
        assertEq(l3, 60);
        assertEq(c3, 1e18);
    }

    function test_revokedSigner_nextQuoteRejected() public {
        RfqVault.Quote memory q = _quoteAt(97, 1e18, 60, 11);
        bytes memory sig = _sign(agentKey, q);
        vm.prank(broadcaster);
        account.revokeWallet(QUOTE_SIGNER, agent);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(RfqVault.BadSigner.selector, agent, address(account)));
        rfq.fill(q, sig, 1e18, type(uint256).max);
    }

    function test_removedRole_reverting_hasRole_readsAsFalse() public {
        RfqVault.Quote memory q = _quoteAt(97, 1e18, 60, 12);
        bytes memory sig = _sign(agentKey, q);
        vm.prank(broadcaster);
        account.removeRole(QUOTE_SIGNER);
        vm.expectRevert(MockBloxAccount.ResourceNotFound.selector);
        account.hasRole(QUOTE_SIGNER, agent);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(RfqVault.BadSigner.selector, agent, address(account)));
        rfq.fill(q, sig, 1e18, type(uint256).max);
    }

    function test_clearRole_revokesAllSignersInstantly() public {
        vm.prank(broadcaster);
        account.requestAndApproveExecution(
            address(rfq), abi.encodeCall(RfqVault.tightenSignerPolicy, (authId, true, 9000, 120, 2e18))
        );
        RfqVault.Quote memory q = _quoteAt(97, 1e18, 60, 13);
        bytes memory sig = _sign(agentKey, q);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(RfqVault.BadSigner.selector, agent, address(account)));
        rfq.fill(q, sig, 1e18, type(uint256).max);
    }

    function test_strangerSignature_rejected() public {
        RfqVault.Quote memory q = _quoteAt(97, 1e18, 60, 14);
        bytes memory sig = _sign(strangerKey, q);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(RfqVault.BadSigner.selector, vm.addr(strangerKey), address(account)));
        rfq.fill(q, sig, 1e18, type(uint256).max);
    }

    function test_cancelQuoteFor_byDelegate() public {
        RfqVault.Quote memory q = _quoteAt(97, 1e18, 60, 15);
        bytes memory sig = _sign(agentKey, q);
        vm.prank(agent);
        rfq.cancelQuoteFor(authId, 15);
        assertTrue(rfq.nonceUsed(address(account), 15), "cancelled under the LP's key");
        vm.prank(buyer);
        vm.expectRevert(RfqVault.QuoteUsed.selector);
        rfq.fill(q, sig, 1e18, type(uint256).max);

        vm.prank(vm.addr(strangerKey));
        vm.expectRevert(RfqVault.NotSigner.selector);
        rfq.cancelQuoteFor(authId, 16);
    }

    function test_policySetters_onlyLp() public {
        vm.prank(agent);
        vm.expectRevert(RfqVault.NotLp.selector);
        rfq.setSignerPolicy(authId, QUOTE_SIGNER, 0, 0, 0);
        vm.prank(agent);
        vm.expectRevert(RfqVault.NotLp.selector);
        rfq.tightenSignerPolicy(authId, false, 9500, 60, 1e18);
    }

    function test_eoaLp_unchanged_roleIgnoredForEoa() public {
        uint256 lpKey = 0xA11CE;
        address lp = vm.addr(lpKey);
        weth.mint(lp, 2e18);
        vm.startPrank(lp);
        weth.approve(address(aqua), type(uint256).max);
        uint256 eoaAuth = rfq.openRange(2500e18, 3500e18, expiry, 2e18, true);
        (address app, bytes memory strategy, address[] memory tokens, uint256[] memory amounts) = rfq.getShipParams(eoaAuth);
        aqua.ship(app, strategy, tokens, amounts);
        // An EOA LP setting a role does not let anyone else sign: it has no hasRole.
        rfq.setSignerPolicy(eoaAuth, QUOTE_SIGNER, 9000, 0, 0);
        vm.stopPrank();

        (uint256 formula,) = rfq.formulaQuote(eoaAuth, K, 1e18);
        RfqVault.Quote memory q = RfqVault.Quote(eoaAuth, K, 1e18, formula * 1e18 / 1e18, vm.getBlockTimestamp() + 60, 1);
        bytes memory agentSig = _sign(agentKey, q);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(RfqVault.BadSigner.selector, agent, lp));
        rfq.fill(q, agentSig, 1e18, type(uint256).max);

        _fillAs(q, lpKey, 1e18);
    }

    /// Review fix (medium): a delegated role with no floor and no daily cap would let the
    /// delegate sign zero-premium quotes against the LP's collateral. The LP cannot set
    /// that policy: the time-locked call reverts and the account records FAILED.
    function test_roleWithoutLimits_refused() public {
        vm.prank(lpOwner);
        uint256 id = account.executeWithTimeLock(
            address(rfq), abi.encodeCall(RfqVault.setSignerPolicy, (authId, QUOTE_SIGNER, 0, 0, 0))
        );
        vm.warp(vm.getBlockTimestamp() + 1 days);
        vm.prank(lpOwner);
        assertEq(
            uint8(account.approveTimeLockExecution(id)),
            uint8(MockBloxAccount.Status.FAILED),
            "a role with neither a floor nor a daily cap is refused"
        );
        (bytes32 role, uint16 floorBps,, uint128 cap) = _policy();
        assertEq(role, QUOTE_SIGNER, "role unchanged");
        assertEq(floorBps, 9000, "floor unchanged");
        assertEq(cap, 2e18, "cap unchanged");
    }
}
