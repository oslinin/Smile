// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { SafeCast } from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import { BlackScholes } from "../swapvm/BlackScholes.sol";
import { BookVault } from "./BookVault.sol";
import { SmilePremiumLib } from "./SmilePremiumLib.sol";

/// @notice Fix 5: stress-tested margin for books a worst case cannot bound.
///
/// A writer opts a book into stress mode before it holds any position. From
/// then on the Fix 4 worst-case rule (which demands that long calls plus
/// WETH cover every short call) is replaced by a stress test, so a PARTIAL
/// delta hedge counts: short one call with 0.55 WETH held is unbounded above
/// the strike, but over a +/-30% move it can lose only a few hundred dollars.
///
/// The test marks the book to market with Black-Scholes at seven spots
/// (spot x 0.7, 0.8, ..., 1.3) and two volatilities (stressSigma -/+ volShift):
///   equity(S', s') = USDC + WETH x S' + sum(longs - shorts) x BS(S', K, T, s').
/// Margin levels, with buffer = bufferBps x short units x spot:
///   - min equity >= buffer: healthy; every risk-adding action must leave it here;
///   - 0 <= min equity < buffer: margin call (the owner adds collateral or covers);
///   - min equity < 0: liquidatable. Anyone may take the book over by adding
///     enough collateral that it passes the full Fix 4 worst-case rule; they
///     become its owner and the book leaves stress mode.
/// The parameters (stressSigma, volShift, bufferBps) are snapshotted into the
/// book when it opts in, as RfqVault snapshots a range's pricing. The owner
/// sets them for books opened afterwards; a writer's open book is never
/// repriced by a later change, so the owner cannot push it into liquidation.
/// This is an opt-in tier: if nobody takes a failing book over before expiry,
/// a holder can be paid less than the payoff. Every other book keeps Fix 4's
/// "a written option always pays". Borrowed ETH (an Aave short inside the
/// book) is not supported yet.
contract StressBookVault is BookVault {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    enum Status { NONE, HEALTHY, MARGIN_CALL, LIQUIDATABLE }

    uint256 public constant MAX_STRESS_LEGS = 4;
    uint256 public constant MAX_BUFFER_BPS = 5000;

    uint256 public stressSigma = 0.8e18; // WAD
    uint256 public volShift = 0.1e18;    // WAD
    uint256 public bufferBps = 200;      // initial margin: 2% of short notional

    /// @dev The stress parameters a book opted into (fixed for its life).
    struct StressParams {
        uint256 sigma;
        uint256 volShift;
        uint256 bufferBps;
    }

    mapping(bytes32 => bool) public stressMode;
    /// @dev Book key -> expiry for stress books (keys are hashes; the check needs T).
    mapping(bytes32 => uint256) internal _expiryOfKey;
    /// @dev Book key -> the parameters snapshotted at enableStress.
    mapping(bytes32 => StressParams) internal _paramsOf;

    error NotEmpty();
    error AlreadyStress();
    error NotStress();
    error TooManyStressLegs();
    error StressMarginShort(int256 minEquityWad, int256 bufferWad);
    error NotLiquidatable();
    error BadParam();

    event StressEnabled(address indexed writer, uint256 indexed expiry);
    event StressParamsSet(uint256 stressSigma, uint256 volShift, uint256 bufferBps);
    event TakenOver(address indexed writer, uint256 indexed expiry, address indexed newOwner, uint256 usdcIn, uint256 wethIn);

    constructor(
        address usdc_,
        address weth_,
        address oracle_,
        address rfq_,
        address router_,
        uint24 poolFee_,
        address tokenFactory_,
        address owner_
    ) BookVault(usdc_, weth_, oracle_, rfq_, router_, poolFee_, tokenFactory_, owner_) {}

    function setStressParams(uint256 stressSigma_, uint256 volShift_, uint256 bufferBps_) external onlyOwner {
        require(stressSigma_ >= 0.05e18 && stressSigma_ <= 5e18 && volShift_ <= 1e18 && bufferBps_ <= MAX_BUFFER_BPS, BadParam());
        stressSigma = stressSigma_;
        volShift = volShift_;
        bufferBps = bufferBps_;
        emit StressParamsSet(stressSigma_, volShift_, bufferBps_);
    }

    /// @notice Opt your (empty) book at `expiry` into stress-tested margin. The
    /// book takes the stress parameters in force now and keeps them.
    function enableStress(uint256 expiry) external {
        require(block.timestamp < expiry, Expired());
        bytes32 key = bookKey(msg.sender, expiry);
        require(!stressMode[key], AlreadyStress());
        require(_legs[key].length == 0 && _holdings[key].length == 0, NotEmpty());
        stressMode[key] = true;
        _expiryOfKey[key] = expiry;
        _paramsOf[key] = StressParams(stressSigma, volShift, bufferBps);
        emit StressEnabled(msg.sender, expiry);
    }

    /// @notice The parameters a stress book opted into (zero for other books).
    function stressParamsOf(address writer, uint256 expiry) external view returns (uint256 sigma, uint256 volShift_, uint256 bufferBps_) {
        StressParams storage p = _paramsOf[bookKey(writer, expiry)];
        return (p.sigma, p.volShift, p.bufferBps);
    }

    /// @notice The stress test: lowest equity over the grid, the buffer, and the status.
    function stressOf(address writer, uint256 expiry)
        external
        view
        returns (int256 minEquityWad, int256 bufferWad, Status status)
    {
        bytes32 key = bookKey(writer, expiry);
        if (!stressMode[key]) return (0, 0, Status.NONE);
        (minEquityWad, bufferWad) = _stress(key, expiry);
        status = minEquityWad >= bufferWad ? Status.HEALTHY : minEquityWad >= 0 ? Status.MARGIN_CALL : Status.LIQUIDATABLE;
    }

    /// @notice Equity at one stressed point (for the demo and tests).
    function equityAt(address writer, uint256 expiry, uint256 spotWad, uint256 sigmaWad) external view returns (int256) {
        bytes32 key = bookKey(writer, expiry);
        return _equityAt(key, spotWad, sigmaWad, expiry > block.timestamp ? expiry - block.timestamp : 0);
    }

    /// @notice Take over a liquidatable stress book: add collateral so it
    /// passes the full Fix 4 worst-case rule, and become its owner.
    function takeover(address writer, uint256 expiry, uint256 usdcIn, uint256 wethIn) external nonReentrant {
        bytes32 key = bookKey(writer, expiry);
        require(stressMode[key], NotStress());
        require(block.timestamp < expiry, Expired());
        (int256 minEq,) = _stress(key, expiry);
        require(minEq < 0, NotLiquidatable());
        if (usdcIn > 0) usdc.safeTransferFrom(msg.sender, address(this), usdcIn);
        if (wethIn > 0) weth.safeTransferFrom(msg.sender, address(this), wethIn);
        Book storage b = _books[key];
        b.usdc += usdcIn;
        b.weth += wethIn;
        stressMode[key] = false;
        BookVault._check(key); // fully covered again: "a written option always pays"
        _owner[key] = msg.sender;
        emit TakenOver(writer, expiry, msg.sender, usdcIn, wethIn);
    }

    // ── Internals ────────────────────────────────────────────────────────────

    function _check(bytes32 key) internal view override {
        if (!stressMode[key]) return BookVault._check(key);
        // Covering a short only lowers the book's liability: always allowed.
        if (msg.sig == this.coverShort.selector) return;
        require(_legs[key].length <= MAX_STRESS_LEGS, TooManyStressLegs());
        (int256 minEq, int256 buf) = _stress(key, _expiryOfKey[key]);
        require(minEq >= buf, StressMarginShort(minEq, buf));
    }

    function _stress(bytes32 key, uint256 expiry) internal view returns (int256 minEq, int256 buf) {
        (uint256 spot,) = SmilePremiumLib.readSpot(oracle, SPOT_STALENESS);
        uint256 t = expiry > block.timestamp ? expiry - block.timestamp : 0;
        StressParams storage p = _paramsOf[key];
        uint256 sLo = p.sigma > p.volShift + 0.05e18 ? p.sigma - p.volShift : 0.05e18;
        uint256 sHi = p.sigma + p.volShift;
        minEq = type(int256).max;
        for (uint256 i; i < 7; ++i) {
            uint256 s = (spot * (7000 + 1000 * i)) / 1e4;
            int256 lo = _equityAt(key, s, sLo, t);
            int256 hi = _equityAt(key, s, sHi, t);
            if (lo < minEq) minEq = lo;
            if (hi < minEq) minEq = hi;
        }
        uint256 shortUnits;
        Leg[] storage legs = _legs[key];
        for (uint256 i; i < legs.length; ++i) shortUnits += legs[i].shortCalls + legs[i].shortPuts;
        buf = ((shortUnits * spot / WAD) * p.bufferBps / 1e4).toInt256();
    }

    function _equityAt(bytes32 key, uint256 s, uint256 sigma, uint256 t) internal view returns (int256 eq) {
        Book storage b = _books[key];
        eq = (b.usdc * USDC_TO_WAD + (b.weth * s) / WAD).toInt256();
        Leg[] storage legs = _legs[key];
        for (uint256 i; i < legs.length; ++i) {
            Leg storage l = legs[i];
            if (l.longCalls != 0 || l.shortCalls != 0) {
                (uint256 c,) = BlackScholes.price(s, l.strike, t, sigma, true);
                eq += ((l.longCalls * c) / WAD).toInt256() - ((l.shortCalls * c + WAD - 1) / WAD).toInt256();
            }
            if (l.longPuts != 0 || l.shortPuts != 0) {
                (uint256 p,) = BlackScholes.price(s, l.strike, t, sigma, false);
                eq += ((l.longPuts * p) / WAD).toInt256() - ((l.shortPuts * p + WAD - 1) / WAD).toInt256();
            }
        }
    }
}
