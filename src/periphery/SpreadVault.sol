// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { IERC20Metadata } from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { SafeCast } from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import { AquaApp } from "@1inch/aqua/src/AquaApp.sol";
import { IAqua } from "@1inch/aqua/src/interfaces/IAqua.sol";
import { IPriceOracle } from "@1inch/swap-vm/src/instructions/interfaces/IPriceOracle.sol";
import { BPS } from "@1inch/swap-vm/src/instructions/Fee.sol";

import { SmileMath } from "../swapvm/SmileMath.sol";
import { AquaOptionSettlement } from "../vaults/AquaOptionSettlement.sol";
import { SmilePremiumLib } from "./SmilePremiumLib.sol";
import { SpreadToken } from "./SpreadToken.sol";

interface IBetaSource {
    function beta() external view returns (int256);
    function alpha() external view returns (uint256);
}

/// @notice Defined-risk netting sibling vault (S12, rung 2 of the capital-
/// efficiency ladder — design: docs/plans/2026-07-12-s12-defined-risk-netting.md).
/// A call credit spread (short K1, long K2) escrows only its true worst
/// case, `(K2-K1)/K2` WETH, instead of a full WETH as if the short leg were
/// naked; a put credit spread escrows `K2-K1` USDC instead of `K2`. A
/// separate AquaApp, same pattern as FirmEscrow/SmileQuoteLens —
/// `AquaCollateralVault` is never touched.
///
/// Pricing is not a new model: both legs are quoted off the identical
/// surface the main vault uses (SmilePremiumLib is that math lifted into a
/// library), so a spread is a collateral-accounting layer. Two things are
/// structure-level (see {quote}): the F2c oracle-lag edge, sized from the
/// structure's net delta instead of floored per leg, and a cap at the
/// structure's maximum payoff.
///
/// Scope: A1 scaffold, A2 quote, A3 buy, A4 settle/redeem/reclaim for call
/// credit, put credit, and — on a cash-settled (USDC-native) vault — the iron
/// condor, which escrows max(putWidth, callWidth) USDC in one structure, not
/// the sum of two separate spreads.
contract SpreadVault is AquaApp, Ownable {
    using SafeERC20 for IERC20;

    enum Kind { CallCredit, PutCredit, IronCondor }

    /// @dev strikes layout: CallCredit uses [2]=K1,[3]=K2; PutCredit uses
    /// [0]=K1,[1]=K2; IronCondor uses all four: long put K0 < short put K1 <=
    /// short call K2 < long call K3.
    struct Structure {
        address lp;
        Kind kind;
        uint256[4] strikes;
        uint256 expiry;
        uint256 maxCollateral;
        bool active;
        bytes32 strategyHash;
        uint32 feeBps;
        address feeRecipient;
    }

    /// @dev Pricing/risk terms snapshotted at open, same knobs as the main
    /// vault's AuthPricing so the two vaults quote identically.
    struct Pricing {
        uint16 baseSpreadBps;
        uint16 stalenessSpreadBpsPerHour;
        uint64 impactPerUnit;
        uint16 sigmaMulBps;
        uint16 spotStaleness;
        int256 beta;
        uint16 deviationBps; // F2c: delta-sized floor for a lagging oracle (appended: getter prefix unchanged)
        uint16 confMulBps;   // F2f: k on the oracle's confidence band (1e4 = 1.0)
        uint64 alpha;        // smile curvature snapshot, like beta (appended)
    }

    /// @dev Escrow held here per (series token, writer) — what settlement
    /// pays holders from and the writer reclaims the remainder of (A4).
    struct Position {
        uint256 escrow;
        address collateralToken;
    }

    bytes32 private constant SPREAD_STRATEGY_TYPE = keccak256("SMILE-SPREAD-1");
    uint32 public constant MAX_PROTOCOL_FEE_BPS = 0.05e9;
    uint16 internal constant MAX_HALF_SPREAD_BPS = 2000;

    address public immutable weth;
    address public immutable usdc;
    /// @notice True when deployed with no WETH (a USDC-native chain such as
    /// Arc): call credit spreads then escrow K2−K1 USDC per unit and settle
    /// the intrinsic in USDC — the same dollar max loss, cash numéraire.
    bool public immutable cashSettledCalls;
    uint8 public immutable usdcDecimals;
    IPriceOracle public immutable oracle;
    address public immutable hook;
    address public settlement;

    uint256 public maxSpotStaleness = 1 hours;
    uint16 public defaultBaseSpreadBps;
    uint16 public defaultStalenessSpreadBpsPerHour;
    uint64 public defaultImpactPerUnit;
    /// @notice F2c/F2f defaults snapshotted into new structures (see {setOracleSpreadDefaults}).
    uint16 public defaultDeviationBps;
    uint16 public defaultConfMulBps = 10_000;
    uint32 public protocolFeeBps;
    address public feeRecipient;

    uint256 public nextAuthId;
    mapping(uint256 => Structure) public structures;
    mapping(uint256 => Pricing) public pricingOf;
    /// @notice One SpreadToken series per structure — the structure trades as a unit.
    mapping(uint256 => address) public spreadTokens;
    mapping(address => uint256) public structureOf;
    mapping(address => mapping(address => Position)) public positions;

    error ExpiryInPast();
    error Expired();
    error ZeroCapacity();
    error ZeroAmount();
    error InvalidStrikes();
    error UnknownStructure();
    error StructureInactive();
    error UnsupportedKind();
    error CondorNeedsCashSettle();
    error PremiumAboveMax();
    error SelfOnly();
    error NotLp();
    error AlreadySet();
    error StalenessTooLong();

    event StructureOpened(
        uint256 indexed authId, address indexed lp, Kind kind, uint256[4] strikes, uint256 expiry, uint256 maxCollateral
    );
    event StructureRevoked(uint256 indexed authId);
    /// @dev Same ABI as AquaCollateralVault.OptionBought so indexers and the
    /// frontend consume both vaults with one decoder. `strike` is the leg the
    /// taker is long; `premium` includes the protocol fee.
    event OptionBought(
        uint256 indexed authId, address indexed optionToken, address indexed buyer, uint256 strike, uint256 amount, uint256 premium
    );

    constructor(address aqua_, address oracle_, address hook_, address owner_, address weth_, address usdc_)
        AquaApp(IAqua(aqua_))
        Ownable(owner_)
    {
        oracle = IPriceOracle(oracle_);
        hook = hook_;
        weth = weth_;
        usdc = usdc_;
        cashSettledCalls = weth_ == address(0);
        usdcDecimals = IERC20Metadata(usdc_).decimals();
    }

    // ── Admin ────────────────────────────────────────────────────────────────

    /// @notice One-time wiring, mirrors AquaCollateralVault.setSettlement.
    /// The settlement's registrar must be this vault for series to register.
    function setSettlement(address settlement_) external onlyOwner {
        require(settlement == address(0), AlreadySet());
        settlement = settlement_;
    }

    /// @notice Max age (seconds) of the oracle answer a quote accepts,
    /// snapshotted into each structure at creation: it applies to structures
    /// opened afterwards, existing ones keep theirs (same rule as
    /// AquaCollateralVault.setMaxSpotStaleness; 0 disables the check). Behind
    /// a Pyth pull oracle this is the pick-off bound, since the taker picks
    /// which signed update to post. Must fit the uint16 snapshot.
    function setMaxSpotStaleness(uint256 maxSpotStaleness_) external onlyOwner {
        require(maxSpotStaleness_ <= type(uint16).max, StalenessTooLong());
        maxSpotStaleness = maxSpotStaleness_;
    }

    /// @notice R3/R4 + R2 defaults snapshotted into NEW structures.
    function setPricingDefaults(uint16 baseSpreadBps_, uint16 stalenessSpreadBpsPerHour_, uint64 impactPerUnit_)
        external
        onlyOwner
    {
        require(baseSpreadBps_ <= MAX_HALF_SPREAD_BPS && stalenessSpreadBpsPerHour_ <= MAX_HALF_SPREAD_BPS, "spread too wide");
        defaultBaseSpreadBps = baseSpreadBps_;
        defaultStalenessSpreadBpsPerHour = stalenessSpreadBpsPerHour_;
        defaultImpactPerUnit = impactPerUnit_;
    }

    /// @notice F2c/F2f defaults snapshotted into NEW structures, like the
    /// spreads; existing structures keep theirs. F2c: {quote} adds
    /// |net delta| x `deviationBps_` x spot to a structure's net premium,
    /// once for the whole structure (the move a deviation-threshold oracle
    /// can hide: 50 behind Chainlink ETH/USD, 0 behind fresh Pyth prices).
    /// F2f: k x the oracle's confidence band on every leg's half-spread,
    /// k = `confMulBps_` (1e4 = 1.0, the default; 0 = off; set from F2e's
    /// markouts, see AquaCollateralVault.setOracleSpreadDefaults).
    function setOracleSpreadDefaults(uint16 deviationBps_, uint16 confMulBps_) external onlyOwner {
        require(deviationBps_ <= MAX_HALF_SPREAD_BPS, "spread too wide");
        defaultDeviationBps = deviationBps_;
        defaultConfMulBps = confMulBps_;
    }

    /// @notice Protocol fee on spread BUYS (1e9 = 100%), grossed up on the
    /// taker's net premium; snapshotted per structure.
    function setProtocolFee(uint32 feeBps_, address recipient_) external onlyOwner {
        require(feeBps_ <= MAX_PROTOCOL_FEE_BPS, "fee too high");
        require(feeBps_ == 0 || recipient_ != address(0), "no recipient");
        protocolFeeBps = feeBps_;
        feeRecipient = recipient_;
    }

    // ── Structures ───────────────────────────────────────────────────────────

    /// @notice Opens a defined-risk structure. `maxCollateral` is the total
    /// escrow capacity in the structure's collateral token; per-unit escrow
    /// is derived in {quote} from the S12 table, and {buy} pulls exactly
    /// that per fill. Capacity is enforced by Aqua's virtual balance, same
    /// as the main vault.
    function openStructure(Kind kind, uint256[4] calldata strikes, uint256 expiry, uint256 maxCollateral)
        external
        returns (uint256 authId)
    {
        require(expiry > block.timestamp, ExpiryInPast());
        require(maxCollateral > 0, ZeroCapacity());
        if (kind == Kind.CallCredit) {
            require(strikes[2] < strikes[3], InvalidStrikes());
        } else if (kind == Kind.PutCredit) {
            require(strikes[0] < strikes[1], InvalidStrikes());
        } else {
            // Iron condor: long put K0, short put K1, short call K2, long call K3.
            // Escrow is max(put wing, call wing) in ONE token, so both wings
            // must be USDC — only a cash-settled vault (no WETH) qualifies.
            require(cashSettledCalls, CondorNeedsCashSettle());
            require(strikes[0] < strikes[1] && strikes[1] <= strikes[2] && strikes[2] < strikes[3], InvalidStrikes());
        }

        authId = nextAuthId++;

        // Snapshot pricing terms BEFORE the strategy hash is computed — the
        // shipped strategy commits to them, same discipline as the main vault.
        Pricing storage p = pricingOf[authId];
        p.baseSpreadBps = defaultBaseSpreadBps;
        p.stalenessSpreadBpsPerHour = defaultStalenessSpreadBpsPerHour;
        p.impactPerUnit = defaultImpactPerUnit;
        p.spotStaleness = SafeCast.toUint16(maxSpotStaleness);
        p.beta = hook != address(0) ? IBetaSource(hook).beta() : int256(0);
        p.alpha = uint64(hook != address(0) ? IBetaSource(hook).alpha() : SmilePremiumLib.ALPHA);
        p.deviationBps = defaultDeviationBps;
        p.confMulBps = defaultConfMulBps;

        Structure storage s = structures[authId];
        s.lp = msg.sender;
        s.kind = kind;
        s.strikes = strikes;
        s.expiry = expiry;
        s.maxCollateral = maxCollateral;
        s.active = true;
        s.feeBps = protocolFeeBps;
        s.feeRecipient = feeRecipient;
        s.strategyHash = keccak256(_strategy(authId));

        emit StructureOpened(authId, msg.sender, kind, strikes, expiry, maxCollateral);
    }

    /// @notice LP revokes in this vault's registry. The Aqua allowance
    /// itself is revoked separately via `Aqua.dock()` with {getDockParams},
    /// same two-step pattern as the main vault's revokeAuthorization.
    /// Already-filled positions (SpreadTokens in circulation) are unaffected.
    function revokeStructure(uint256 authId) external {
        require(structures[authId].lp == msg.sender, NotLp());
        structures[authId].active = false;
        emit StructureRevoked(authId);
    }

    // ── Quote ────────────────────────────────────────────────────────────────

    /// @notice Taker-side quote for `units` of a structure.
    /// @return premium Net premium the taker pays, in USDC units:
    ///           the legs they go long at Ask minus the legs they go short
    ///           at Bid (the spread's natural debit; both wings for a
    ///           condor), each leg with its base, staleness and confidence
    ///           half-spread but no F2c floor of its own,
    ///         + the structure's F2c edge (see {_deviationEdge}),
    ///         floored at one whole USDC so a degenerate spread never
    ///         quotes zero, then capped at the structure's maximum payoff,
    ///         width x units in USDC (the wider wing for a condor; rounded
    ///         up, so it equals the USDC escrow): a taker never pays more
    ///         than the structure can ever pay out. The fee is on top.
    /// @return fee Protocol-fee gross-up on the net premium (same shape as
    ///         the main vault's `_putQuote` / the SwapVM fee opcode).
    /// @return escrow The S12 true max loss for `units`, in the structure's
    ///         collateral token — exactly what {buy} pulls from the LP.
    ///
    /// F2c is sized once for the whole structure, not per leg. An oracle
    /// that lags spot by deviationBps moves the structure by its NET delta
    /// times that move; a per-leg floor charges |delta| on every leg, which
    /// for a spread is several times the exposure and, deep in the money,
    /// pushed the quote past the maximum payoff.
    function quote(uint256 authId, uint256 units)
        public
        view
        returns (uint256 premium, uint256 fee, uint256 escrow)
    {
        Structure storage s = structures[authId];
        require(s.lp != address(0), UnknownStructure());
        require(s.active, StructureInactive());
        require(units > 0, ZeroAmount());

        // Legs from the taker's side, in pairs: even index long (at Ask),
        // odd index short (at Bid).
        SmilePremiumLib.Terms[4] memory legs;
        uint256 n = 2;
        uint256 width;
        if (s.kind == Kind.CallCredit) {
            // Taker: long the K1 call at Ask, short the K2 call at Bid.
            legs[0] = _terms(authId, s.strikes[2], true);
            legs[1] = _terms(authId, s.strikes[3], true);
            width = s.strikes[3] - s.strikes[2];
            // (K2-K1)/K2 WETH per unit — or K2-K1 USDC when cash-settled.
            escrow = cashSettledCalls
                ? SmileMath.scaleFromWad(Math.ceilDiv(units * width, 1e18), usdcDecimals, true)
                : Math.mulDiv(units, width, s.strikes[3], Math.Rounding.Ceil);
        } else if (s.kind == Kind.PutCredit) {
            // Taker: long the K2 put at Ask, short the K1 put at Bid.
            legs[0] = _terms(authId, s.strikes[1], false);
            legs[1] = _terms(authId, s.strikes[0], false);
            width = s.strikes[1] - s.strikes[0];
            // K2-K1 USDC per unit.
            escrow = SmileMath.scaleFromWad(Math.ceilDiv(units * width, 1e18), usdcDecimals, true);
        } else {
            // Iron condor = put credit spread (K0,K1) + call credit spread (K2,K3),
            // both cash-settled. Premium is the sum of the two wings' net debits;
            // escrow is the WIDER wing, not their sum — price can't be below K1
            // and above K2 at once, so only one wing ever pays out (A4).
            legs[0] = _terms(authId, s.strikes[1], false);
            legs[1] = _terms(authId, s.strikes[0], false);
            legs[2] = _terms(authId, s.strikes[2], true);
            legs[3] = _terms(authId, s.strikes[3], true);
            n = 4;
            uint256 putWidth = s.strikes[1] - s.strikes[0];
            uint256 callWidth = s.strikes[3] - s.strikes[2];
            width = putWidth > callWidth ? putWidth : callWidth;
            escrow = SmileMath.scaleFromWad(Math.ceilDiv(units * width, 1e18), usdcDecimals, true);
        }

        uint256 ask;
        uint256 bid;
        for (uint256 i; i < n; i += 2) {
            (uint256 legAsk,) = SmilePremiumLib.quote(legs[i], units, true, usdcDecimals, 0);
            (uint256 legBid,) = SmilePremiumLib.quote(legs[i + 1], units, false, usdcDecimals, 0);
            ask += legAsk;
            bid += legBid;
        }

        premium = ask > bid ? ask - bid : 0;
        uint16 deviationBps = pricingOf[authId].deviationBps;
        if (deviationBps != 0) premium += _deviationEdge(legs, n, units, deviationBps);
        uint256 minPremium = 10 ** usdcDecimals;
        if (premium < minPremium) premium = minPremium;
        // Maximum payoff: deep in the money the legs' spreads alone (and a
        // smile steep enough to break the no-arbitrage bound) can push the
        // debit past the width, and so can the 1-USDC floor on tiny sizes.
        uint256 maxPayoff = SmileMath.scaleFromWad(Math.ceilDiv(units * width, 1e18), usdcDecimals, true);
        if (premium > maxPayoff) premium = maxPayoff;
        fee = s.feeBps > 0 ? Math.ceilDiv(premium * s.feeBps, BPS - s.feeBps) : 0;
    }

    /// @dev F2c for a structure, in USDC, rounded up:
    ///   |net delta| x deviationBps / 1e4 x spot x units
    /// Net delta is the sum of the legs' signed deltas from the taker's side
    /// (a long call or a short put +|delta|, a long put or a short call
    /// -|delta|), each at the sigma its leg is quoted at
    /// (SmilePremiumLib.unitDeltaWad). An oracle lagging spot by deviationBps
    /// hides a move worth up to this much in the structure, so a taker who
    /// sees spot first gains at most this; it is added to the net premium
    /// once, on top of the legs' own half-spreads. No 20% cap: the
    /// max-payoff cap in {quote} bounds the total.
    function _deviationEdge(SmilePremiumLib.Terms[4] memory legs, uint256 n, uint256 units, uint256 deviationBps)
        internal
        view
        returns (uint256)
    {
        uint256 up;
        uint256 down;
        for (uint256 i; i < n; ++i) {
            bool isLong = i % 2 == 0;
            uint256 delta = SmilePremiumLib.unitDeltaWad(legs[i], units, isLong);
            if (legs[i].isCall == isLong) up += delta;
            else down += delta;
        }
        uint256 perUnitWad =
            Math.mulDiv((up > down ? up - down : down - up) * deviationBps, legs[0].spotWad, 1e4 * 1e18, Math.Rounding.Ceil);
        return SmileMath.scaleFromWad(Math.ceilDiv(perUnitWad * units, 1e18), usdcDecimals, true);
    }

    // ── Buy ──────────────────────────────────────────────────────────────────

    /// @notice Buy `units` of a structure: the taker pays the net premium
    /// (+ fee) in USDC, and exactly the S12 true-max-loss escrow is pulled
    /// JIT from the LP's wallet through this vault's own Aqua strategy —
    /// not a full leg's worth of collateral. One SpreadToken series per
    /// structure is deployed lazily and minted to the buyer.
    ///
    /// No firmness bond here, so a failed pull reverts loudly instead of
    /// returning `(0, 0)` the way the main vault's S2 path does.
    function buy(uint256 authId, uint256 units, uint256 maxPremium)
        external
        returns (address token, uint256 premiumPaid)
    {
        Structure storage s = structures[authId];
        require(s.active, StructureInactive());
        require(block.timestamp < s.expiry, Expired());

        (uint256 premium, uint256 fee, uint256 escrow) = quote(authId, units);
        premiumPaid = premium + fee;
        require(premiumPaid <= maxPremium, PremiumAboveMax());

        address collateralToken = _collateralToken(s.kind);
        this.execPull(s.lp, s.strategyHash, msg.sender, s.feeRecipient, premium, fee, collateralToken, escrow);

        token = _mintSeries(authId, s, units, escrow, msg.sender, collateralToken);

        bool isCall = s.kind == Kind.CallCredit;
        emit OptionBought(authId, token, msg.sender, isCall ? s.strikes[2] : s.strikes[1], units, premiumPaid);
    }

    /// @dev Self-call wrapper under the official per-strategy reentrancy
    /// guard (this vault is the AquaApp): premium and fee in, then the JIT
    /// pull of exactly the netted escrow. Same shape as the main vault's
    /// execPutLeg.
    function execPull(
        address lp,
        bytes32 strategyHash,
        address buyer,
        address feeRecipient_,
        uint256 premium,
        uint256 fee,
        address collateralToken,
        uint256 escrow
    ) external nonReentrantStrategy(lp, strategyHash) {
        require(msg.sender == address(this), SelfOnly());
        IERC20(usdc).safeTransferFrom(buyer, lp, premium);
        if (fee > 0) {
            IERC20(usdc).safeTransferFrom(buyer, feeRecipient_, fee);
        }
        AQUA.pull(lp, strategyHash, collateralToken, escrow, address(this));
    }

    /// @notice Series id for the settlement registry — one per structure.
    function seriesId(uint256 authId) public pure returns (bytes32) {
        return keccak256(abi.encode("SMILE-SPREAD-1", authId));
    }

    /// @notice The four strike slots of a structure. Struct getters omit
    /// array members, so the frontend and any indexer read them here.
    function strikesOf(uint256 authId) external view returns (uint256[4] memory) {
        return structures[authId].strikes;
    }

    // ── Settlement, redeem, reclaim (A4) ────────────────────────────────────

    /// @dev Same ABIs as AquaCollateralVault's, so one decoder covers both vaults.
    event Redeemed(address indexed optionToken, address indexed holder, uint256 amount, uint256 payout);
    event CollateralReleased(address indexed optionToken, address indexed lp, uint256 amount);

    error NotSettled();
    error NothingToReclaim();
    error SettlementNotSet();

    /// @notice The structure's net payout to a holder of `units` at settlement
    /// price `settlementPrice`, in the structure's collateral token — the S12
    /// table's single floored expression per structure, so both legs settle
    /// at ONE price through ONE formula (no per-leg rounding drift):
    ///   call credit (short K1, long K2): units · (clamp(S, K1, K2) − K1) / S    WETH
    ///                     cash-settled: units · (clamp(S, K1, K2) − K1) / 1e30 USDC
    ///   put credit  (short K2, long K1): units · (K2 − clamp(S, K1, K2)) / 1e30  USDC
    /// Its maximum over S is exactly the escrow {quote} charges, so escrow
    /// always covers it — solvency is the same fully-collateralized property
    /// as the main vault, just at the structure's true worst case.
    function netPayout(uint256 authId, uint256 settlementPrice, uint256 units) public view returns (uint256) {
        Structure storage s = structures[authId];
        if (s.kind == Kind.CallCredit) {
            uint256 k1 = s.strikes[2];
            uint256 k2 = s.strikes[3];
            uint256 c = settlementPrice < k1 ? k1 : settlementPrice > k2 ? k2 : settlementPrice;
            if (cashSettledCalls) return (units * (c - k1)) / 1e30;
            return settlementPrice == 0 ? 0 : (units * (c - k1)) / settlementPrice;
        }
        if (s.kind == Kind.PutCredit) {
            uint256 k1 = s.strikes[0];
            uint256 k2 = s.strikes[1];
            uint256 c = settlementPrice < k1 ? k1 : settlementPrice > k2 ? k2 : settlementPrice;
            return (units * (k2 - c)) / 1e30;
        }
        // Iron condor (cash-settled): sum of the two wings' payouts. At most one
        // is non-zero (S below K1 → put wing; S above K2 → call wing), so this
        // sum never exceeds max(putWidth, callWidth) = the escrow.
        uint256 pc = settlementPrice < s.strikes[0] ? s.strikes[0] : settlementPrice > s.strikes[1] ? s.strikes[1] : settlementPrice;
        uint256 putPayout = (units * (s.strikes[1] - pc)) / 1e30; // long K1 put vs short K0 put
        uint256 cc = settlementPrice < s.strikes[2] ? s.strikes[2] : settlementPrice > s.strikes[3] ? s.strikes[3] : settlementPrice;
        uint256 callPayout = (units * (cc - s.strikes[2])) / 1e30; // long K2 call vs short K3 call
        return putPayout + callPayout;
    }

    /// @notice Holder burns `units` of the structure's SpreadToken after
    /// settlement and receives the net intrinsic from the writer's escrow.
    /// OTM redeems burn for zero — the escrow belongs to the writer.
    function redeem(uint256 authId, uint256 units) external returns (uint256 payout) {
        require(units > 0, ZeroAmount());
        address token = spreadTokens[authId];
        require(token != address(0), UnknownStructure());
        (bool settled, uint256 price) = _settlementOf(authId);
        require(settled, NotSettled());

        SpreadToken(token).burn(msg.sender, units);

        payout = netPayout(authId, price, units);
        Position storage pos = positions[token][structures[authId].lp];
        if (payout > pos.escrow) payout = pos.escrow;
        if (payout > 0) {
            pos.escrow -= payout;
            IERC20(pos.collateralToken).safeTransfer(msg.sender, payout);
        }
        emit Redeemed(token, msg.sender, units, payout);
    }

    /// @notice Writer takes back everything not owed to outstanding holders
    /// after settlement: escrow minus the net payout on the whole remaining
    /// supply (OTM → all of it; ITM → the non-intrinsic remainder).
    function reclaim(uint256 authId) external returns (uint256 amount) {
        Structure storage s = structures[authId];
        require(msg.sender == s.lp, NotLp());
        address token = spreadTokens[authId];
        require(token != address(0), UnknownStructure());
        (bool settled, uint256 price) = _settlementOf(authId);
        require(settled, NotSettled());

        uint256 owed = netPayout(authId, price, IERC20(token).totalSupply());
        Position storage pos = positions[token][s.lp];
        require(pos.escrow > owed, NothingToReclaim());

        amount = pos.escrow - owed;
        pos.escrow = owed;
        IERC20(pos.collateralToken).safeTransfer(s.lp, amount);
        emit CollateralReleased(token, s.lp, amount);
    }

    function _settlementOf(uint256 authId) internal view returns (bool settled, uint256 settlementPrice) {
        require(settlement != address(0), SettlementNotSet());
        (,,,, settled, settlementPrice) = AquaOptionSettlement(settlement).series(seriesId(authId));
    }

    // ── Official Aqua strategy plumbing ──────────────────────────────────────

    /// @notice Everything needed for `Aqua.ship(app, strategy, tokens, amounts)`.
    function getShipParams(uint256 authId)
        external
        view
        returns (address app, bytes memory strategy, address[] memory tokens, uint256[] memory amounts)
    {
        Structure storage s = structures[authId];
        require(s.lp != address(0), UnknownStructure());
        app = address(this);
        strategy = _strategy(authId);
        tokens = new address[](1);
        tokens[0] = _collateralToken(s.kind);
        amounts = new uint256[](1);
        amounts[0] = s.maxCollateral;
    }

    /// @notice Everything needed for `Aqua.dock(app, strategyHash, tokens)`.
    function getDockParams(uint256 authId)
        external
        view
        returns (address app, bytes32 strategyHash, address[] memory tokens)
    {
        Structure storage s = structures[authId];
        require(s.lp != address(0), UnknownStructure());
        app = address(this);
        strategyHash = s.strategyHash;
        tokens = new address[](1);
        tokens[0] = _collateralToken(s.kind);
    }

    // ── Internals ────────────────────────────────────────────────────────────

    /// @dev Deploy the structure's SpreadToken lazily, register it with the
    /// settlement registry (nominal strike = the leg the taker is long; the
    /// payout math in A4 uses both strikes from `structures`), book the
    /// writer's escrow, mint.
    function _mintSeries(
        uint256 authId,
        Structure storage s,
        uint256 units,
        uint256 escrow,
        address buyer,
        address collateralToken
    ) internal returns (address token) {
        token = spreadTokens[authId];
        if (token == address(0)) {
            bool condor = s.kind == Kind.IronCondor;
            bool isCall = s.kind == Kind.CallCredit;
            // Condor token spans the outer strikes K0..K3; the settlement
            // registry's strike/isCall are metadata, payout reads all four.
            (uint256 lo, uint256 hi) = condor ? (s.strikes[0], s.strikes[3]) : isCall ? (s.strikes[2], s.strikes[3]) : (s.strikes[0], s.strikes[1]);
            token = address(
                new SpreadToken(
                    string(
                        abi.encodePacked(
                            condor ? "CONDOR-" : isCall ? "CALL-SPREAD-" : "PUT-SPREAD-", _uint2str(lo / 1e18), "-", _uint2str(hi / 1e18)
                        )
                    ),
                    condor ? "CNDR" : isCall ? "CSPRD" : "PSPRD",
                    lo,
                    hi,
                    s.expiry,
                    isCall,
                    address(this)
                )
            );
            spreadTokens[authId] = token;
            structureOf[token] = authId;
            if (settlement != address(0)) {
                AquaOptionSettlement(settlement).registerSeries(seriesId(authId), token, s.expiry, hi, isCall);
            }
        }

        Position storage pos = positions[token][s.lp];
        pos.escrow += escrow;
        pos.collateralToken = collateralToken;

        SpreadToken(token).mint(buyer, units);
    }

    /// @dev Call credit spreads escrow WETH (the S12 table's `(K2-K1)/K2`
    /// WETH) unless the vault is cash-settled; put credit escrows USDC. Iron
    /// condor's max-not-sum requirement isn't wired yet — it inherits the
    /// USDC slot for now.
    function _collateralToken(Kind kind) internal view returns (address) {
        // Iron condor is cash-settled USDC (gated at openStructure); call
        // credit is WETH only on a non-cash-settled vault.
        return kind == Kind.CallCredit && !cashSettledCalls ? weth : usdc;
    }

    function _terms(uint256 authId, uint256 strike, bool isCall)
        internal
        view
        returns (SmilePremiumLib.Terms memory t)
    {
        Structure storage s = structures[authId];
        Pricing storage p = pricingOf[authId];
        (t.spotWad, t.ageSec) = SmilePremiumLib.readSpot(oracle, p.spotStaleness);
        t.strike = strike;
        t.expiry = s.expiry;
        t.sigmaSource = hook;
        t.beta = p.beta;
        t.alpha = p.alpha;
        t.sigmaMulBps = p.sigmaMulBps;
        t.baseSpreadBps = p.baseSpreadBps;
        t.stalenessSpreadBpsPerHour = p.stalenessSpreadBpsPerHour;
        t.impactPerUnit = p.impactPerUnit;
        t.isCall = isCall;
        // No per-leg F2c floor (t.deviationBps stays 0): {quote} adds one
        // edge sized from the structure's net delta and p.deviationBps.
        t.confSpreadBps = SmileMath.readConfSpreadBps(address(oracle), p.confMulBps);
    }

    /// @dev Self-hosted AquaApp strategy (this vault is `app`), same pattern
    /// as AquaCollateralVault._putStrategy — a plain encoded terms blob, no
    /// SwapVM order. Full terms included for Aqua's data-availability
    /// requirement per Aqua docs.
    function _strategy(uint256 authId) internal view returns (bytes memory) {
        Structure storage s = structures[authId];
        return abi.encode(
            SPREAD_STRATEGY_TYPE, authId, s.lp, s.kind, s.strikes, s.expiry, s.maxCollateral, _collateralToken(s.kind)
        );
    }

    function _uint2str(uint256 v) internal pure returns (string memory) {
        if (v == 0) return "0";
        uint256 tmp = v;
        uint256 digits;
        while (tmp != 0) { digits++; tmp /= 10; }
        bytes memory b = new bytes(digits);
        while (v != 0) { digits--; b[digits] = bytes1(uint8(48 + v % 10)); v /= 10; }
        return string(b);
    }
}
