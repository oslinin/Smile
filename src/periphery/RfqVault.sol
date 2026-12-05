// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { IERC20Metadata } from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { EIP712 } from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { SafeCast } from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import { AquaApp } from "@1inch/aqua/src/AquaApp.sol";
import { IAqua } from "@1inch/aqua/src/interfaces/IAqua.sol";
import { IPriceOracle } from "@1inch/swap-vm/src/instructions/interfaces/IPriceOracle.sol";
import { BPS } from "@1inch/swap-vm/src/instructions/Fee.sol";

import { SmileMath } from "../swapvm/SmileMath.sol";
import { AquaOptionSettlement } from "../vaults/AquaOptionSettlement.sol";
import { OptionToken } from "../OptionToken.sol";
import { OptionTokenFactory } from "../OptionTokenFactory.sol";
import { SmilePremiumLib } from "./SmilePremiumLib.sol";

interface IBetaSource {
    function beta() external view returns (int256);
    function alpha() external view returns (uint256);
}

/// @notice The one Bloxchain account view A5a reads: whether `wallet` holds
/// `roleHash` (BaseStateMachine.hasRole; public, no permission needed). It
/// reverts once the role itself is removed, so callers wrap it.
interface IBloxRoles {
    function hasRole(bytes32 roleHash, address wallet) external view returns (bool);
}

/// @notice Hybrid RFQ tier (R6 in docs/limitations.md — tradfi's "NBBO +
/// price improvement"). Tier 1 is the formula-priced on-chain surface the
/// main vault runs: permissionless, always live, the guaranteed fallback.
/// Tier 2 is this vault: an LP ships the same kind of range to Aqua, then
/// signs EIP-712 quotes off-chain — `(authId, strike, maxAmount,
/// premiumPerUnit, ttl, nonce)` — from whatever fast repricing or toxicity
/// model they like, and a taker who holds a quote fills it here. The
/// collateral still sits in the LP wallet until the fill pulls it JIT
/// through the official Aqua registry, exactly as tier 1 does; a signed
/// quote changes the price, never the custody model.
///
/// {formulaQuote} exposes the tier-1 Ask for the same range so a taker (or
/// the UI) can see the improvement a signed quote offers; a quote worse
/// than the formula is legal but nobody should take it. Quotes are
/// single-use (nonce), time-boxed (ttl), and size-capped (maxAmount);
/// the LP can cancel a nonce at any time. No `close()` in this vault —
/// sellbacks go through tier 1 so holders are never captive to a market
/// maker's uptime.
contract RfqVault is AquaApp, Ownable, EIP712 {
    using SafeERC20 for IERC20;

    struct Range {
        address lp;
        uint256 strikeMin;
        uint256 strikeMax;
        uint256 expiry;
        uint256 maxCollateral;
        address collateralToken;
        address premiumToken;
        bool isCall;
        bool active;
        bytes32 strategyHash;
        uint32 feeBps;
        address feeRecipient;
    }

    /// @notice What an LP signs. `premiumPerUnit` is in premium-token units
    /// per 1e18 option units, protocol fee excluded (grossed up on fill).
    struct Quote {
        uint256 authId;
        uint256 strike;
        uint256 maxAmount;
        uint256 premiumPerUnit;
        uint256 ttl;
        uint256 nonce;
    }

    /// @notice A6a: what an LP signs to BUY options of its range's terms back
    /// (a Bid). `pricePerUnit` is premium-token units per 1e18 option units;
    /// the LP pays it in full, fee-free (the protocol fee applies only on buys).
    struct Bid {
        uint256 authId;
        uint256 strike;
        uint256 maxAmount;
        uint256 pricePerUnit;
        uint256 ttl;
        uint256 nonce;
    }

    struct Pricing {
        uint16 baseSpreadBps;
        uint16 stalenessSpreadBpsPerHour;
        uint64 impactPerUnit;
        uint16 spotStaleness;
        int256 beta;
        uint16 deviationBps; // F2c: delta-sized floor for a lagging oracle (appended: getter prefix unchanged)
        uint16 confMulBps;   // F2f: k on the oracle's confidence band (1e4 = 1.0)
        uint64 alpha;        // smile curvature snapshot, like beta (appended)
    }

    struct Position {
        uint256 locked;
        address collateralToken;
        uint256 units; // Fix 3: this writer's outstanding short units in the series
    }

    bytes32 public constant QUOTE_TYPEHASH =
        keccak256("Quote(uint256 authId,uint256 strike,uint256 maxAmount,uint256 premiumPerUnit,uint256 ttl,uint256 nonce)");
    bytes32 public constant BID_TYPEHASH =
        keccak256("Bid(uint256 authId,uint256 strike,uint256 maxAmount,uint256 pricePerUnit,uint256 ttl,uint256 nonce)");
    bytes32 private constant RFQ_STRATEGY_TYPE = keccak256("SMILE-RFQ-1");

    address public immutable weth;
    address public immutable usdc;
    IPriceOracle public immutable oracle;
    address public immutable hook;
    OptionTokenFactory public immutable tokenFactory;
    address public settlement;

    uint256 public maxSpotStaleness = 1 hours;
    uint16 public defaultBaseSpreadBps;
    uint16 public defaultStalenessSpreadBpsPerHour;
    uint64 public defaultImpactPerUnit;
    /// @notice F2c/F2f defaults snapshotted into new ranges (see {setOracleSpreadDefaults}).
    uint16 public defaultDeviationBps;
    uint16 public defaultConfMulBps = 10_000;
    uint32 public protocolFeeBps;
    address public feeRecipient;

    uint256 public nextAuthId;
    mapping(uint256 => Range) public ranges;
    mapping(uint256 => Pricing) public pricingOf;
    /// @notice authId => strike => OptionToken (deployed on first fill).
    /// @notice The option token for (range, strike). Fix 3: series are keyed
    /// by terms (expiry, strike, call/put), so every range with the same
    /// terms maps to the SAME token, and identical options net.
    mapping(uint256 => mapping(uint256 => address)) public optionTokens;
    /// @notice Fix 3: terms series id => token.
    mapping(bytes32 => address) public tokenOfSeries;
    /// @notice Fix 3: collateral held for a token across all its writers.
    mapping(address => uint256) public seriesLocked;
    mapping(address => mapping(address => Position)) public positions;
    /// @notice lp => nonce => consumed (filled or cancelled).
    mapping(address => mapping(uint256 => bool)) public nonceUsed;

    /// @dev A5a: per-range quote limits and delegated signers, set by the
    /// range's LP. All zero = today's behaviour (only the LP signs, no limits).
    /// For a Bloxchain-account LP, {setSignerPolicy} (which can loosen) is
    /// meant to be granted only on the account's time-locked request path,
    /// and {tightenSignerPolicy} on the instant meta path; Bloxchain's guard
    /// cannot see parameters, so the limits themselves live here.
    struct SignerPolicy {
        bytes32 role;          // wallets holding this role on r.lp (a Bloxchain account) may sign for it; 0 = only r.lp
        uint16 floorBps;       // a fill's LP premium must be >= floorBps/1e4 x formulaQuote's; 0 = off
        // The ttl may be at most this many seconds after the fill; 0 = off. This bounds the quote's remaining
        // validity at fill, not when it was signed: a quote carries no issue time, so one signed long ago with
        // a far ttl can fill once its ttl is near. The floor is what bounds a stale price.
        uint32 maxQuoteLife;
        uint128 dailyCap;      // option units filled per UTC day on the range; 0 = off
        uint64 day;            // day index of filledToday
        uint128 filledToday;
    }

    mapping(uint256 => SignerPolicy) public signerPolicy;

    error ExpiryInPast();
    error ZeroCapacity();
    error ZeroAmount();
    error InvalidRange();
    error UnknownRange();
    error RangeInactive();
    error Expired();
    error StrikeOutOfRange();
    error QuoteExpired();
    error QuoteUsed();
    error OverQuoteSize();
    error BadSigner(address recovered, address lp);
    error PremiumAboveMax();
    error SelfOnly();
    error NotLp();
    error AlreadySet();
    error NotSettled();
    error NothingToReclaim();
    error NotEnoughShort();
    error StalenessTooLong();
    error QuoteBelowFloor(uint256 lpPremium, uint256 formulaLpPremium);
    error QuoteLifeTooLong();
    error DailyCapExceeded();
    error NotTighter();
    error NotSigner();
    error BidAboveFormula(uint256 proceeds, uint256 formulaLpPremium);
    error RoleNeedsLimit();

    event RangeOpened(uint256 indexed authId, address indexed lp, uint256 strikeMin, uint256 strikeMax, uint256 expiry, bool isCall, uint256 maxCollateral);
    event RangeRevoked(uint256 indexed authId);
    event QuoteCancelled(address indexed lp, uint256 indexed nonce);
    event SignerPolicySet(uint256 indexed authId, bytes32 role, uint16 floorBps, uint32 maxQuoteLife, uint128 dailyCap);
    /// @dev Same ABI as AquaCollateralVault.OptionBought; `premium` includes the fee.
    event OptionBought(uint256 indexed authId, address indexed optionToken, address indexed buyer, uint256 strike, uint256 amount, uint256 premium);
    /// @dev `premium` is the signed LP premium (fee excluded); `formulaPremium`
    /// is {formulaQuote}'s LP premium at fill time, for reference, or 0 when
    /// the formula could not quote (a price older than the range's bound).
    event QuoteFilled(bytes32 indexed quoteHash, uint256 indexed authId, address indexed buyer, uint256 amount, uint256 premium, uint256 formulaPremium);
    /// @dev A6a: `seller` delivered `amount` of `optionToken` to the range's LP for `paid` (fee-free).
    event BidFilled(bytes32 indexed bidHash, uint256 indexed authId, address indexed seller, address optionToken, uint256 amount, uint256 paid);
    event Redeemed(address indexed optionToken, address indexed holder, uint256 amount, uint256 payout);
    event CollateralReleased(address indexed optionToken, address indexed lp, uint256 amount);
    event ShortCovered(address indexed optionToken, address indexed lp, uint256 amount, uint256 released);

    constructor(address aqua_, address oracle_, address hook_, address owner_, address tokenFactory_, address weth_, address usdc_)
        AquaApp(IAqua(aqua_))
        Ownable(owner_)
        EIP712("Smile RFQ", "1")
    {
        oracle = IPriceOracle(oracle_);
        hook = hook_;
        tokenFactory = OptionTokenFactory(tokenFactory_);
        weth = weth_;
        usdc = usdc_;
    }

    // ── Admin ────────────────────────────────────────────────────────────────

    function setSettlement(address settlement_) external onlyOwner {
        require(settlement == address(0), AlreadySet());
        settlement = settlement_;
    }

    /// @notice Max age (seconds) of the oracle answer a quote accepts,
    /// snapshotted into each range at creation: it applies to ranges created
    /// afterwards, existing ones keep theirs (same rule as
    /// AquaCollateralVault.setMaxSpotStaleness; 0 disables the check). Behind
    /// a Pyth pull oracle this is the pick-off bound, since the taker picks
    /// which signed update to post. Must fit the uint16 snapshot.
    function setMaxSpotStaleness(uint256 maxSpotStaleness_) external onlyOwner {
        require(maxSpotStaleness_ <= type(uint16).max, StalenessTooLong());
        maxSpotStaleness = maxSpotStaleness_;
    }

    function setPricingDefaults(uint16 baseSpreadBps_, uint16 stalenessSpreadBpsPerHour_, uint64 impactPerUnit_) external onlyOwner {
        require(baseSpreadBps_ <= 2000 && stalenessSpreadBpsPerHour_ <= 2000, "spread too wide");
        defaultBaseSpreadBps = baseSpreadBps_;
        defaultStalenessSpreadBpsPerHour = stalenessSpreadBpsPerHour_;
        defaultImpactPerUnit = impactPerUnit_;
    }

    /// @notice F2c/F2f defaults snapshotted into NEW ranges, like the
    /// spreads; existing ranges keep theirs. Every half-spread is at least
    /// delta x `deviationBps_` x spot / price (the move a deviation-threshold
    /// oracle can hide: 50 behind Chainlink ETH/USD, 0 behind fresh Pyth
    /// prices), plus k x the oracle's confidence band, k = `confMulBps_`
    /// (1e4 = 1.0, the default; 0 = off; set from F2e's markouts, see
    /// AquaCollateralVault.setOracleSpreadDefaults).
    function setOracleSpreadDefaults(uint16 deviationBps_, uint16 confMulBps_) external onlyOwner {
        require(deviationBps_ <= 2000, "spread too wide");
        defaultDeviationBps = deviationBps_;
        defaultConfMulBps = confMulBps_;
    }

    function setProtocolFee(uint32 feeBps_, address recipient_) external onlyOwner {
        require(feeBps_ <= 0.05e9, "fee too high");
        require(feeBps_ == 0 || recipient_ != address(0), "no recipient");
        protocolFeeBps = feeBps_;
        feeRecipient = recipient_;
    }

    // ── Ranges ───────────────────────────────────────────────────────────────

    /// @notice Same terms as the main vault's range: strikes, expiry, and
    /// the collateral capacity Aqua may pull (WETH for calls, USDC for
    /// puts — fully collateralized, tier-1 rules). Premiums are USDC.
    function openRange(uint256 strikeMin, uint256 strikeMax, uint256 expiry, uint256 maxCollateral, bool isCall)
        external
        returns (uint256 authId)
    {
        require(strikeMin > 0 && strikeMin <= strikeMax, InvalidRange());
        require(expiry > block.timestamp, ExpiryInPast());
        require(maxCollateral > 0, ZeroCapacity());

        authId = nextAuthId++;
        Pricing storage p = pricingOf[authId];
        p.baseSpreadBps = defaultBaseSpreadBps;
        p.stalenessSpreadBpsPerHour = defaultStalenessSpreadBpsPerHour;
        p.impactPerUnit = defaultImpactPerUnit;
        p.spotStaleness = SafeCast.toUint16(maxSpotStaleness);
        p.beta = hook != address(0) ? IBetaSource(hook).beta() : int256(0);
        p.alpha = uint64(hook != address(0) ? IBetaSource(hook).alpha() : SmilePremiumLib.ALPHA);
        p.deviationBps = defaultDeviationBps;
        p.confMulBps = defaultConfMulBps;

        Range storage r = ranges[authId];
        r.lp = msg.sender;
        r.strikeMin = strikeMin;
        r.strikeMax = strikeMax;
        r.expiry = expiry;
        r.maxCollateral = maxCollateral;
        r.collateralToken = isCall ? weth : usdc;
        r.premiumToken = usdc;
        r.isCall = isCall;
        r.active = true;
        r.feeBps = protocolFeeBps;
        r.feeRecipient = feeRecipient;
        r.strategyHash = keccak256(_strategy(authId));
        emit RangeOpened(authId, msg.sender, strikeMin, strikeMax, expiry, isCall, maxCollateral);
    }

    function revokeRange(uint256 authId) external {
        require(ranges[authId].lp == msg.sender, NotLp());
        ranges[authId].active = false;
        emit RangeRevoked(authId);
    }

    /// @notice Burn a quote the LP no longer stands behind.
    function cancelQuote(uint256 nonce) external {
        nonceUsed[msg.sender][nonce] = true;
        emit QuoteCancelled(msg.sender, nonce);
    }

    /// @notice A5a: burn a quote for range `authId`'s LP. The LP or any wallet
    /// currently allowed to sign for it may call; {cancelQuote} would burn the
    /// nonce under the caller's own key, which a delegated signer's quotes
    /// do not use.
    function cancelQuoteFor(uint256 authId, uint256 nonce) external {
        address lp = ranges[authId].lp;
        require(lp != address(0), UnknownRange());
        require(msg.sender == lp || _isDelegate(signerPolicy[authId].role, lp, msg.sender), NotSigner());
        nonceUsed[lp][nonce] = true;
        emit QuoteCancelled(lp, nonce);
    }

    // ── A5a: signer policy ───────────────────────────────────────────────────

    /// @notice Set range `authId`'s delegated-signer role and quote limits to
    /// any values, looser or stricter. A Bloxchain-account LP grants this
    /// selector only on the time-locked request path, so loosening waits out
    /// the account's time lock and the owner can cancel it.
    function setSignerPolicy(uint256 authId, bytes32 role, uint16 floorBps, uint32 maxQuoteLife, uint128 dailyCap)
        external
    {
        require(ranges[authId].lp == msg.sender, NotLp());
        // A delegate with neither a price floor nor a daily cap could sign zero-premium quotes against
        // the LP's collateral, so a role must come with at least one of them.
        require(role == bytes32(0) || floorBps != 0 || dailyCap != 0, RoleNeedsLimit());
        SignerPolicy storage sp = signerPolicy[authId];
        sp.role = role;
        sp.floorBps = floorBps;
        sp.maxQuoteLife = maxQuoteLife;
        sp.dailyCap = dailyCap;
        emit SignerPolicySet(authId, role, floorBps, maxQuoteLife, dailyCap);
    }

    /// @notice Tighten range `authId`'s limits; never loosens, so it is safe
    /// on the account's instant meta path. Each value must be at least as
    /// strict as the current one (for maxQuoteLife and dailyCap, 0 means
    /// "off", the loosest). `clearRole` revokes every delegated signer at once.
    function tightenSignerPolicy(uint256 authId, bool clearRole, uint16 floorBps, uint32 maxQuoteLife, uint128 dailyCap)
        external
    {
        require(ranges[authId].lp == msg.sender, NotLp());
        SignerPolicy storage sp = signerPolicy[authId];
        require(floorBps >= sp.floorBps, NotTighter());
        require(sp.maxQuoteLife == 0 || (maxQuoteLife != 0 && maxQuoteLife <= sp.maxQuoteLife), NotTighter());
        require(sp.dailyCap == 0 || (dailyCap != 0 && dailyCap <= sp.dailyCap), NotTighter());
        if (clearRole) sp.role = bytes32(0);
        sp.floorBps = floorBps;
        sp.maxQuoteLife = maxQuoteLife;
        sp.dailyCap = dailyCap;
        emit SignerPolicySet(authId, sp.role, floorBps, maxQuoteLife, dailyCap);
    }

    /// @dev True when `who` holds `role` on the Bloxchain account `lp`. A
    /// role of 0, an EOA LP, a removed role (hasRole reverts) or a short
    /// return all read as false.
    function _isDelegate(bytes32 role, address lp, address who) internal view returns (bool) {
        if (role == bytes32(0) || lp.code.length == 0) return false;
        try IBloxRoles(lp).hasRole(role, who) returns (bool ok) {
            return ok;
        } catch {
            return false;
        }
    }

    // ── Quotes ───────────────────────────────────────────────────────────────

    /// @notice EIP-712 digest an LP signs for `q` (domain: "Smile RFQ" v1, this chain, this vault).
    function quoteHash(Quote memory q) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(QUOTE_TYPEHASH, q.authId, q.strike, q.maxAmount, q.premiumPerUnit, q.ttl, q.nonce))
        );
    }

    /// @notice Tier-1 reference: what the formula surface would charge for
    /// the same (range, strike, amount) right now — LP premium and fee.
    /// A signed quote's job is to beat `lpPremium`.
    function formulaQuote(uint256 authId, uint256 strike, uint256 amount)
        public
        view
        returns (uint256 lpPremium, uint256 fee)
    {
        Range storage r = ranges[authId];
        require(r.lp != address(0), UnknownRange());
        Pricing storage p = pricingOf[authId];
        SmilePremiumLib.Terms memory t;
        (t.spotWad, t.ageSec) = SmilePremiumLib.readSpot(oracle, p.spotStaleness);
        t.strike = strike;
        t.expiry = r.expiry;
        t.sigmaSource = hook;
        t.beta = p.beta;
        t.alpha = p.alpha;
        t.baseSpreadBps = p.baseSpreadBps;
        t.stalenessSpreadBpsPerHour = p.stalenessSpreadBpsPerHour;
        t.impactPerUnit = p.impactPerUnit;
        t.isCall = r.isCall;
        t.deviationBps = p.deviationBps;
        t.confSpreadBps = SmileMath.readConfSpreadBps(address(oracle), p.confMulBps);
        return SmilePremiumLib.quote(t, amount, true, IERC20Metadata(r.premiumToken).decimals(), r.feeBps);
    }

    /// @notice What a fill of `amount` against quote `q` costs the taker: LP premium + fee.
    function fillCost(Quote memory q, uint256 amount) public view returns (uint256 lpPremium, uint256 fee) {
        lpPremium = Math.ceilDiv(q.premiumPerUnit * amount, 1e18);
        uint32 feeBps = ranges[q.authId].feeBps;
        fee = feeBps > 0 ? Math.ceilDiv(lpPremium * feeBps, BPS - feeBps) : 0;
    }

    // ── Fill ─────────────────────────────────────────────────────────────────

    /// @notice Take an LP's signed quote for `amount` units. Verifies the
    /// EIP-712 signature against the range's LP (or, A5a, a wallet holding
    /// the range's role on a Bloxchain-account LP), the ttl, the size cap,
    /// the nonce and the range's signer-policy limits (floor vs
    /// formulaQuote, maximum quote lifetime, daily fill cap), then settles
    /// exactly like a tier-1 fill: premium (+ fee)
    /// from the taker, collateral pulled JIT from the LP wallet through
    /// this vault's Aqua strategy, one OptionToken series per (range, strike).
    function fill(Quote calldata q, bytes calldata signature, uint256 amount, uint256 maxPremium)
        external
        returns (address token, uint256 premiumPaid)
    {
        Range storage r = ranges[q.authId];
        require(r.lp != address(0), UnknownRange());
        require(r.active, RangeInactive());
        require(block.timestamp < r.expiry, Expired());
        require(q.strike >= r.strikeMin && q.strike <= r.strikeMax, StrikeOutOfRange());
        require(amount > 0, ZeroAmount());
        require(amount <= q.maxAmount, OverQuoteSize());
        require(block.timestamp <= q.ttl, QuoteExpired());
        require(!nonceUsed[r.lp][q.nonce], QuoteUsed());

        bytes32 digest = quoteHash(q);
        address signer = ECDSA.recover(digest, signature);
        SignerPolicy storage sp = signerPolicy[q.authId];
        // A5a: a wallet holding the range's role on a Bloxchain-account LP may
        // sign for it; revoking the wallet from the role stops the next quote.
        require(signer == r.lp || _isDelegate(sp.role, r.lp, signer), BadSigner(signer, r.lp));
        nonceUsed[r.lp][q.nonce] = true;
        _enforceLifeAndCap(sp, q.ttl, amount);

        (uint256 lpPremium, uint256 fee) = fillCost(q, amount);
        premiumPaid = lpPremium + fee;
        require(premiumPaid <= maxPremium, PremiumAboveMax());
        uint256 formulaPremium = _formulaForFill(sp.floorBps, q, amount, lpPremium);

        uint256 collateral = r.isCall ? amount : (q.strike * amount) / 1e30;
        this.execPull(r.lp, r.strategyHash, msg.sender, r.feeRecipient, r.premiumToken, r.collateralToken, lpPremium, fee, collateral);

        token = _mintSeries(q.authId, r, q.strike, amount, collateral, msg.sender);

        emit QuoteFilled(digest, q.authId, msg.sender, amount, lpPremium, formulaPremium);
        emit OptionBought(q.authId, token, msg.sender, q.strike, amount, premiumPaid);
    }

    /// @notice A6a: EIP-712 digest an LP signs for bid `b` (same domain as quotes).
    function bidHash(Bid memory b) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(BID_TYPEHASH, b.authId, b.strike, b.maxAmount, b.pricePerUnit, b.ttl, b.nonce))
        );
    }

    /// @notice A6a: sell `amount` option units into an LP's signed bid. The
    /// taker delivers the series token for the range's terms (only a genuine
    /// RfqVault token: it is looked up here, never passed in) to the LP and
    /// receives `pricePerUnit x amount` from the LP's wallet, fee-free. Same
    /// signer rules (LP or A5a delegate), ttl, size cap and single-use nonce
    /// as {fill}; the range's quote lifetime and daily cap apply too. A
    /// delegate's bid may not pay more than {formulaQuote}'s LP premium. The
    /// LP can then {coverShort} against its own shorts in the series.
    function fillBid(Bid calldata b, bytes calldata signature, uint256 amount, uint256 minProceeds)
        external
        returns (uint256 proceeds)
    {
        Range storage r = ranges[b.authId];
        require(r.lp != address(0), UnknownRange());
        require(r.active, RangeInactive());
        require(block.timestamp < r.expiry, Expired());
        require(amount > 0, ZeroAmount());
        require(amount <= b.maxAmount, OverQuoteSize());
        require(block.timestamp <= b.ttl, QuoteExpired());
        require(!nonceUsed[r.lp][b.nonce], QuoteUsed());
        address token = _tokenFor(b.authId, b.strike);
        require(token != address(0), UnknownRange());

        bytes32 digest = bidHash(b);
        address signer = ECDSA.recover(digest, signature);
        SignerPolicy storage sp = signerPolicy[b.authId];
        require(signer == r.lp || _isDelegate(sp.role, r.lp, signer), BadSigner(signer, r.lp));
        nonceUsed[r.lp][b.nonce] = true;
        _enforceLifeAndCap(sp, b.ttl, amount);

        proceeds = (b.pricePerUnit * amount) / 1e18;
        require(proceeds >= minProceeds, PremiumAboveMax());
        // A delegate (an agent) must not bid above the protocol's own Ask for the same
        // option: otherwise it could sell its own tokens into its own bid and drain the
        // LP's USDC. Fails closed when the formula cannot quote. The LP's own bids are free.
        if (signer != r.lp) {
            (uint256 formulaPremium,) = formulaQuote(b.authId, b.strike, amount);
            require(proceeds <= formulaPremium, BidAboveFormula(proceeds, formulaPremium));
        }
        IERC20(token).safeTransferFrom(msg.sender, r.lp, amount);
        if (proceeds > 0) IERC20(r.premiumToken).safeTransferFrom(r.lp, msg.sender, proceeds);
        emit BidFilled(digest, b.authId, msg.sender, token, amount, proceeds);
    }

    /// @dev A5a: the quote-lifetime and daily-fill limits (each off at 0).
    function _enforceLifeAndCap(SignerPolicy storage sp, uint256 ttl, uint256 amount) internal {
        if (sp.maxQuoteLife != 0) require(ttl <= block.timestamp + sp.maxQuoteLife, QuoteLifeTooLong());
        if (sp.dailyCap != 0) {
            uint64 today = uint64(block.timestamp / 1 days);
            uint256 filled = (sp.day == today ? sp.filledToday : 0) + amount;
            require(filled <= sp.dailyCap, DailyCapExceeded());
            sp.day = today;
            sp.filledToday = uint128(filled);
        }
    }

    /// @dev The formula LP premium for the QuoteFilled event, and A5a's price
    /// floor. Without a floor it is reference only: the signed price needs no
    /// oracle, so the fill must not depend on the formula being able to quote;
    /// with a stale price (beyond the range's bound, 10 s behind Pyth)
    /// formulaQuote reverts and the event records 0 (the formula Ask is never
    /// 0 otherwise). With a floor the formula is required: a floor that cannot
    /// be checked fails closed.
    function _formulaForFill(uint16 floorBps, Quote calldata q, uint256 amount, uint256 lpPremium)
        internal
        view
        returns (uint256 formulaPremium)
    {
        if (floorBps == 0) {
            try this.formulaQuote(q.authId, q.strike, amount) returns (uint256 f, uint256) {
                formulaPremium = f;
            } catch { }
            return formulaPremium;
        }
        (formulaPremium,) = formulaQuote(q.authId, q.strike, amount);
        require(lpPremium * 1e4 >= formulaPremium * floorBps, QuoteBelowFloor(lpPremium, formulaPremium));
    }

    /// @dev Self-call under the official per-strategy reentrancy guard.
    function execPull(
        address lp,
        bytes32 strategyHash,
        address buyer,
        address feeRecipient_,
        address premiumToken,
        address collateralToken,
        uint256 lpPremium,
        uint256 fee,
        uint256 collateral
    ) external nonReentrantStrategy(lp, strategyHash) {
        require(msg.sender == address(this), SelfOnly());
        if (lpPremium > 0) IERC20(premiumToken).safeTransferFrom(buyer, lp, lpPremium);
        if (fee > 0) IERC20(premiumToken).safeTransferFrom(buyer, feeRecipient_, fee);
        AQUA.pull(lp, strategyHash, collateralToken, collateral, address(this));
    }

    /// @notice Settlement series id for (range, strike). Fix 3: keyed by the
    /// terms, so ranges with the same expiry, strike and type share it.
    function seriesId(uint256 authId, uint256 strike) public view returns (bytes32) {
        Range storage r = ranges[authId];
        return termsSeriesId(r.expiry, strike, r.isCall);
    }

    /// @dev The series token for (range, strike), resolved by terms, so any
    /// range with the same expiry and type reaches it.
    function _tokenFor(uint256 authId, uint256 strike) internal view returns (address) {
        Range storage r = ranges[authId];
        return tokenOfSeries[termsSeriesId(r.expiry, strike, r.isCall)];
    }

    function termsSeriesId(uint256 expiry, uint256 strike, bool isCall) public pure returns (bytes32) {
        return keccak256(abi.encode("SMILE-RFQ-2", expiry, strike, isCall));
    }

    /// @notice Fix 3: a writer burns tokens it holds of a series it is short
    /// (e.g. bought back from another writer) and gets that escrow back at
    /// once. Identical options net: no need to wait for expiry.
    function coverShort(uint256 authId, uint256 strike, uint256 amount) external returns (uint256 released) {
        Range storage r = ranges[authId];
        require(msg.sender == r.lp, NotLp());
        require(block.timestamp < r.expiry, Expired());
        require(amount > 0, ZeroAmount());
        address token = _tokenFor(authId, strike);
        require(token != address(0), UnknownRange());
        Position storage pos = positions[token][r.lp];
        require(pos.units >= amount, NotEnoughShort());
        OptionToken(token).burn(msg.sender, amount);
        // The last unit releases whatever is left, so per-fill rounding never strands collateral.
        released = pos.units == amount ? pos.locked : Math.min(pos.locked, r.isCall ? amount : (strike * amount) / 1e30);
        pos.units -= amount;
        pos.locked -= released;
        seriesLocked[token] -= released;
        if (released > 0) IERC20(pos.collateralToken).safeTransfer(r.lp, released);
        emit ShortCovered(token, r.lp, amount, released);
    }

    // ── Settlement, redeem, reclaim (same shape as the main vault) ───────────

    function redeem(uint256 authId, uint256 strike, uint256 amount) external returns (uint256 payout) {
        require(amount > 0, ZeroAmount());
        address token = _tokenFor(authId, strike);
        require(token != address(0), UnknownRange());
        (bool settled, uint256 price) = _settlementOf(authId, strike);
        require(settled, NotSettled());
        Range storage r = ranges[authId];

        OptionToken(token).burn(msg.sender, amount);
        // Fix 3: paid from the series' pooled collateral (every writer of it
        // escrowed its own units in full, so the pool always covers holders).
        payout = _intrinsic(r.isCall, price, strike, amount);
        if (payout > seriesLocked[token]) payout = seriesLocked[token];
        if (payout > 0) {
            seriesLocked[token] -= payout;
            IERC20(r.collateralToken).safeTransfer(msg.sender, payout);
        }
        emit Redeemed(token, msg.sender, amount, payout);
    }

    function reclaim(uint256 authId, uint256 strike) external returns (uint256 amount) {
        Range storage r = ranges[authId];
        require(msg.sender == r.lp, NotLp());
        address token = _tokenFor(authId, strike);
        require(token != address(0), UnknownRange());
        (bool settled, uint256 price) = _settlementOf(authId, strike);
        require(settled, NotSettled());

        // Fix 3: this writer owes the payoff on its own outstanding units,
        // rounded up, so the writers' reserves always cover every holder.
        Position storage pos = positions[token][r.lp];
        uint256 owed = _intrinsicUp(r.isCall, price, strike, pos.units);
        require(pos.locked > owed, NothingToReclaim());
        amount = pos.locked - owed;
        pos.locked = owed;
        seriesLocked[token] -= amount;
        IERC20(pos.collateralToken).safeTransfer(r.lp, amount);
        emit CollateralReleased(token, r.lp, amount);
    }

    function _intrinsicUp(bool isCall, uint256 price, uint256 strike, uint256 amount) internal pure returns (uint256) {
        if (isCall) return price > strike ? Math.mulDiv(amount, price - strike, price, Math.Rounding.Ceil) : 0;
        return price < strike ? Math.mulDiv(amount, strike - price, 1e30, Math.Rounding.Ceil) : 0;
    }

    function _intrinsic(bool isCall, uint256 price, uint256 strike, uint256 amount) internal pure returns (uint256) {
        if (isCall) return price > strike ? (amount * (price - strike)) / price : 0;
        return price < strike ? (amount * (strike - price)) / 1e30 : 0;
    }

    function _settlementOf(uint256 authId, uint256 strike) internal view returns (bool settled, uint256 price) {
        require(settlement != address(0), AlreadySet());
        (,,,, settled, price) = AquaOptionSettlement(settlement).series(seriesId(authId, strike));
    }

    // ── Official Aqua strategy plumbing ──────────────────────────────────────

    function getShipParams(uint256 authId)
        external
        view
        returns (address app, bytes memory strategy, address[] memory tokens, uint256[] memory amounts)
    {
        Range storage r = ranges[authId];
        require(r.lp != address(0), UnknownRange());
        app = address(this);
        strategy = _strategy(authId);
        tokens = new address[](1);
        tokens[0] = r.collateralToken;
        amounts = new uint256[](1);
        amounts[0] = r.maxCollateral;
    }

    function getDockParams(uint256 authId)
        external
        view
        returns (address app, bytes32 strategyHash, address[] memory tokens)
    {
        Range storage r = ranges[authId];
        require(r.lp != address(0), UnknownRange());
        app = address(this);
        strategyHash = r.strategyHash;
        tokens = new address[](1);
        tokens[0] = r.collateralToken;
    }

    function _strategy(uint256 authId) internal view returns (bytes memory) {
        Range storage r = ranges[authId];
        return abi.encode(RFQ_STRATEGY_TYPE, authId, r.lp, r.strikeMin, r.strikeMax, r.expiry, r.maxCollateral, r.collateralToken, r.isCall);
    }

    function _mintSeries(uint256 authId, Range storage r, uint256 strike, uint256 amount, uint256 collateral, address buyer)
        internal
        returns (address token)
    {
        token = optionTokens[authId][strike];
        if (token == address(0)) {
            bytes32 sid = termsSeriesId(r.expiry, strike, r.isCall);
            token = tokenOfSeries[sid];
            if (token == address(0)) {
                token = tokenFactory.deployOption(r.collateralToken, strike, r.expiry, r.isCall, address(this));
                tokenOfSeries[sid] = token;
                if (settlement != address(0)) {
                    AquaOptionSettlement(settlement).registerSeries(sid, token, r.expiry, strike, r.isCall);
                }
            }
            optionTokens[authId][strike] = token;
        }
        Position storage pos = positions[token][r.lp];
        pos.locked += collateral;
        pos.units += amount;
        pos.collateralToken = r.collateralToken;
        seriesLocked[token] += collateral;
        OptionToken(token).mint(buyer, amount);
    }
}
