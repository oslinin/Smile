// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { EIP712 } from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import { SignatureChecker } from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";
import { SafeCast } from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import { IPriceOracle } from "@1inch/swap-vm/src/instructions/interfaces/IPriceOracle.sol";

import { AquaOptionSettlement } from "../vaults/AquaOptionSettlement.sol";
import { OptionToken } from "../OptionToken.sol";
import { OptionTokenFactory } from "../OptionTokenFactory.sol";
import { RfqVault } from "./RfqVault.sol";
import { SmilePremiumLib } from "./SmilePremiumLib.sol";

/// @notice Uniswap V3 SwapRouter02 `exactInputSingle` (no deadline field).
interface ISwapRouter02Like {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// @notice Fix 4: a vault-held book account with worst-case collateral.
///
/// A book is keyed by (writer, expiry). It holds USDC and WETH and option
/// positions at that one expiry: SHORTS, options the book sold (this vault's
/// own OptionTokens, one series per (writer, expiry, strike, call/put)), and
/// LONGS, RfqVault options held here in custody. RfqVault escrows its options
/// fully, so a long's payoff never depends on another book.
///
/// The rule (no margin): the book's value at settlement price S,
///   V(S) = USDC + WETH x S + long payoffs(S) - short payoffs(S),
/// is piecewise linear with kinks only at the strikes, so V >= 0 for every
/// S >= 0 exactly when V >= 0 at S = 0 and at every strike, and the slope
/// above the top strike (WETH + long calls - short calls) is >= 0. Every
/// state change re-checks it (shorts valued rounded up, plus 1 micro-USDC
/// of margin per RfqVault long for its redemption rounding). A book never gets a margin call: whatever it sold always
/// pays. Covered calls, calls hedged by long calls, puts hedged by long
/// puts, condors and collars qualify; partial delta hedges and borrowed ETH
/// do not (that is Fix 5).
///
/// The writer, or one agent it names, sells options by signing EIP-712
/// quotes (checked with SignatureChecker, so contract wallets work), buys
/// RfqVault longs and swaps WETH/USDC within the writer's limits. Only the
/// writer withdraws, and only what the rule leaves free.
contract BookVault is Ownable, EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    struct Quote {
        address writer;
        uint256 expiry;
        uint256 strike;      // WAD USD
        bool isCall;
        uint256 maxAmount;   // option units (1e18 = one option)
        uint256 premiumPerUnit; // USDC (6 dec) per 1e18 units
        uint256 ttl;
        uint256 nonce;
    }

    /// One strike of a book: units outstanding (shorts) and held (longs).
    struct Leg {
        uint256 strike;
        uint256 shortCalls;
        uint256 shortPuts;
        uint256 longCalls;
        uint256 longPuts;
    }

    /// An RfqVault option held for a book (redeemed at settlement).
    struct Holding {
        uint256 authId;
        uint256 strike;
        bool isCall;
        uint256 amount;
    }

    struct Book {
        uint256 usdc;
        uint256 weth;
        bool settled;
        uint256 settlementPrice; // WAD, set at settleBook
    }

    /// A series this vault issued.
    struct Series {
        address writer;
        uint256 expiry;
        uint256 strike;
        bool isCall;
    }

    struct WriterLimits {
        address agent;
        uint16 maxSlippageBps; // swap minOut must be within this of the oracle price
        uint256 dailyBuyCap;   // USDC (6 dec) the agent may spend on longs per UTC day; 0 = no buys by the agent
        uint64 day;
        uint256 spentToday;
        uint256 dailySellCap;  // option units the agent may sell by signed quote per UTC day; 0 = no sales by the agent
        uint64 sellDay;
        uint256 soldToday;
    }

    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(address writer,uint256 expiry,uint256 strike,bool isCall,uint256 maxAmount,uint256 premiumPerUnit,uint256 ttl,uint256 nonce)"
    );
    uint256 public constant MAX_LEGS = 16;
    uint256 public constant MAX_HOLDINGS = 16;
    uint16 public constant MAX_SLIPPAGE_CAP_BPS = 1000;
    uint32 public constant MAX_PROTOCOL_FEE_BPS = 0.05e9;
    uint256 internal constant FEE_BPS_BASE = 1e9;
    uint256 internal constant WAD = 1e18;
    uint256 internal constant USDC_TO_WAD = 1e12;
    uint256 internal constant DUST_WAD = 1e12; // 1 micro-USDC
    uint256 public constant SPOT_STALENESS = 1 hours;

    IERC20 public immutable usdc;
    IERC20 public immutable weth;
    IPriceOracle public immutable oracle;
    RfqVault public immutable rfq;
    ISwapRouter02Like public immutable router;
    uint24 public immutable poolFee;
    OptionTokenFactory public immutable tokenFactory;

    address public settlement;
    uint32 public protocolFeeBps;
    address public feeRecipient;
    bool public salesPaused;

    mapping(bytes32 => Book) internal _books;
    mapping(bytes32 => Leg[]) internal _legs;
    mapping(bytes32 => Holding[]) internal _holdings;
    mapping(bytes32 => address[]) internal _seriesTokens; // per book
    mapping(bytes32 => address) public tokenOf;            // seriesKey => token
    mapping(address => Series) public seriesOf;            // token => series
    mapping(address => WriterLimits) public limitsOf;
    mapping(address => mapping(uint256 => bool)) public nonceUsed;
    mapping(uint256 => bool) public expiryRegistered;
    /// @dev Who controls a book (withdraws, signs, names the agent): the
    /// writer unless a Fix 5 takeover moved it. 0 = the writer.
    mapping(bytes32 => address) internal _owner;

    error AlreadySet();
    error AgentSelfFill();
    error SellCapExceeded();
    error NoSettlement();
    error ZeroAmount();
    error Expired();
    error NotExpired();
    error QuoteExpired();
    error QuoteUsed();
    error OverQuoteSize();
    error BadSigner();
    error PremiumAboveMax();
    error SalesPaused();
    error NotWriter();
    error NotWriterOrAgent();
    error BookUndercollateralized(int256 worstValueWad, int256 slopeUnits);
    error TooManyLegs();
    error TooManyHoldings();
    error NotRfqToken();
    error WrongExpiry();
    error InsufficientBookBalance();
    error DailyBuyCapExceeded();
    error SlippageTooLoose();
    error MinOutBelowLimit();
    error NotSettled();
    error AlreadySettled();
    error UnknownSeries();
    error FeeTooHigh();
    error NoRecipient();
    error ObligationsUncovered();

    event Deposited(address indexed writer, uint256 indexed expiry, uint256 usdcAmount, uint256 wethAmount);
    event Withdrawn(address indexed writer, uint256 indexed expiry, uint256 usdcAmount, uint256 wethAmount);
    event OptionSold(address indexed writer, uint256 indexed expiry, address indexed token, address buyer, uint256 strike, bool isCall, uint256 amount, uint256 lpPremium, uint256 fee);
    event LongAdded(address indexed writer, uint256 indexed expiry, address indexed rfqToken, uint256 amount, uint256 premiumPaid);
    event Swapped(address indexed writer, uint256 indexed expiry, bool wethToUsdc, uint256 amountIn, uint256 amountOut);
    event Covered(address indexed writer, address indexed token, uint256 amount);
    event BookSettled(address indexed writer, uint256 indexed expiry, uint256 settlementPrice);
    event Redeemed(address indexed token, address indexed holder, uint256 amount, uint256 usdcPaid, uint256 wethPaid);
    event LimitsSet(address indexed writer, address agent, uint16 maxSlippageBps, uint256 dailyBuyCap);
    event QuoteCancelled(address indexed writer, uint256 indexed nonce);
    event SellCapSet(address indexed writer, uint256 dailySellCap);

    constructor(
        address usdc_,
        address weth_,
        address oracle_,
        address rfq_,
        address router_,
        uint24 poolFee_,
        address tokenFactory_,
        address owner_
    ) Ownable(owner_) EIP712("Smile Book", "1") {
        usdc = IERC20(usdc_);
        weth = IERC20(weth_);
        oracle = IPriceOracle(oracle_);
        rfq = RfqVault(rfq_);
        router = ISwapRouter02Like(router_);
        poolFee = poolFee_;
        tokenFactory = OptionTokenFactory(tokenFactory_);
    }

    // ── Admin ────────────────────────────────────────────────────────────────

    function setSettlement(address settlement_) external onlyOwner {
        require(settlement == address(0), AlreadySet());
        settlement = settlement_;
    }

    function setProtocolFee(uint32 feeBps_, address recipient_) external onlyOwner {
        require(feeBps_ <= MAX_PROTOCOL_FEE_BPS, FeeTooHigh());
        require(feeBps_ == 0 || recipient_ != address(0), NoRecipient());
        protocolFeeBps = feeBps_;
        feeRecipient = recipient_;
    }

    /// @notice Pause new sales only; redemptions, settlement and withdrawals
    /// of free collateral are never blocked.
    function setSalesPaused(bool paused) external onlyOwner {
        salesPaused = paused;
    }

    // ── Writer setup ─────────────────────────────────────────────────────────

    /// @notice Name the agent (zero revokes) and its limits.
    function setLimits(address agent, uint16 maxSlippageBps, uint256 dailyBuyCap) external {
        require(maxSlippageBps <= MAX_SLIPPAGE_CAP_BPS, SlippageTooLoose());
        WriterLimits storage l = limitsOf[msg.sender];
        l.agent = agent;
        l.maxSlippageBps = maxSlippageBps;
        l.dailyBuyCap = dailyBuyCap;
        emit LimitsSet(msg.sender, agent, maxSlippageBps, dailyBuyCap);
    }

    /// @notice Cap what the agent may sell by quote, in option units per UTC
    /// day. Quotes the writer signs itself are not capped. Zero (the default)
    /// means the agent sells nothing.
    function setSellCap(uint256 dailySellCap) external {
        limitsOf[msg.sender].dailySellCap = dailySellCap;
        emit SellCapSet(msg.sender, dailySellCap);
    }

    function deposit(uint256 expiry, uint256 usdcAmount, uint256 wethAmount) external nonReentrant {
        require(block.timestamp < expiry, Expired());
        bytes32 key = bookKey(msg.sender, expiry);
        _ensureExpiry(expiry);
        if (usdcAmount > 0) usdc.safeTransferFrom(msg.sender, address(this), usdcAmount);
        if (wethAmount > 0) weth.safeTransferFrom(msg.sender, address(this), wethAmount);
        _books[key].usdc += usdcAmount;
        _books[key].weth += wethAmount;
        emit Deposited(msg.sender, expiry, usdcAmount, wethAmount);
    }

    /// @notice Withdraw what the rule leaves free (before settlement), or
    /// what exceeds the payoff owed on every outstanding option (after).
    function withdraw(uint256 expiry, uint256 usdcAmount, uint256 wethAmount) external nonReentrant {
        _withdraw(msg.sender, expiry, usdcAmount, wethAmount);
    }

    /// @notice Withdraw from `writer`'s book; only its owner may (the writer,
    /// or whoever took the book over).
    function withdrawFrom(address writer, uint256 expiry, uint256 usdcAmount, uint256 wethAmount) external nonReentrant {
        _withdraw(writer, expiry, usdcAmount, wethAmount);
    }

    function _withdraw(address writer, uint256 expiry, uint256 usdcAmount, uint256 wethAmount) internal {
        bytes32 key = bookKey(writer, expiry);
        require(msg.sender == _ownerOfKey(key, writer), NotWriter());
        Book storage b = _books[key];
        require(b.usdc >= usdcAmount && b.weth >= wethAmount, InsufficientBookBalance());
        b.usdc -= usdcAmount;
        b.weth -= wethAmount;
        if (b.settled) {
            require(_postSettlementValue(b) >= _obligationsWad(key, b.settlementPrice), ObligationsUncovered());
        } else {
            require(block.timestamp < expiry, NotSettled());
            _check(key);
        }
        if (usdcAmount > 0) usdc.safeTransfer(msg.sender, usdcAmount);
        if (wethAmount > 0) weth.safeTransfer(msg.sender, wethAmount);
        emit Withdrawn(writer, expiry, usdcAmount, wethAmount);
    }

    // ── Selling options ──────────────────────────────────────────────────────

    function quoteHash(Quote memory q) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    QUOTE_TYPEHASH, q.writer, q.expiry, q.strike, q.isCall, q.maxAmount, q.premiumPerUnit, q.ttl, q.nonce
                )
            )
        );
    }

    /// @notice What a fill costs the taker: LP premium plus the protocol fee
    /// grossed up on top (RfqVault.fillCost's convention).
    function fillCost(Quote memory q, uint256 amount) public view returns (uint256 lpPremium, uint256 fee) {
        lpPremium = Math.ceilDiv(q.premiumPerUnit * amount, WAD);
        uint32 f = protocolFeeBps;
        fee = f > 0 ? Math.ceilDiv(lpPremium * f, FEE_BPS_BASE - f) : 0;
    }

    function cancelQuote(address writer, uint256 nonce) external {
        require(msg.sender == writer || (msg.sender == limitsOf[writer].agent && msg.sender != address(0)), NotWriterOrAgent());
        nonceUsed[writer][nonce] = true;
        emit QuoteCancelled(writer, nonce);
    }

    /// @notice Take a writer's signed quote: the premium goes into the book,
    /// the option is minted to the taker, and the book must still pass the rule.
    function fill(Quote calldata q, bytes calldata signature, uint256 amount, uint256 maxPremium)
        external
        nonReentrant
        returns (address token, uint256 premiumPaid)
    {
        require(!salesPaused, SalesPaused());
        require(amount > 0, ZeroAmount());
        require(amount <= q.maxAmount, OverQuoteSize());
        require(block.timestamp <= q.ttl, QuoteExpired());
        require(block.timestamp < q.expiry, Expired());
        require(!nonceUsed[q.writer][q.nonce], QuoteUsed());
        bytes32 digest = quoteHash(q);
        bytes32 key = bookKey(q.writer, q.expiry);
        address owner_ = _ownerOfKey(key, q.writer);
        address agent = limitsOf[owner_].agent;
        bool signedByOwner = SignatureChecker.isValidSignatureNow(owner_, digest, signature);
        require(
            signedByOwner || (agent != address(0) && SignatureChecker.isValidSignatureNow(agent, digest, signature)),
            BadSigner()
        );
        nonceUsed[q.writer][q.nonce] = true;
        if (!signedByOwner) {
            // The agent prices and signs, so the agent may not take its own
            // quote, and what it sells is capped per day. The cap bounds a
            // zero-premium sale even when it goes to a second wallet.
            require(msg.sender != agent, AgentSelfFill());
            _spendSellCap(owner_, amount);
        }

        (uint256 lpPremium, uint256 fee) = fillCost(q, amount);
        premiumPaid = lpPremium + fee;
        require(premiumPaid <= maxPremium, PremiumAboveMax());

        token = _seriesToken(key, q.writer, q.expiry, q.strike, q.isCall);
        Leg storage leg = _leg(key, q.strike);
        if (q.isCall) leg.shortCalls += amount;
        else leg.shortPuts += amount;
        _books[key].usdc += lpPremium;
        _check(key);

        usdc.safeTransferFrom(msg.sender, address(this), lpPremium);
        if (fee > 0) usdc.safeTransferFrom(msg.sender, feeRecipient, fee);
        OptionToken(token).mint(msg.sender, amount);
        emit OptionSold(q.writer, q.expiry, token, msg.sender, q.strike, q.isCall, amount, lpPremium, fee);
    }

    /// @notice Burn your own tokens of your own series to cancel shorts.
    function coverShort(address token, uint256 amount) external nonReentrant {
        Series memory s = seriesOf[token];
        bytes32 key = bookKey(s.writer, s.expiry);
        require(s.writer != address(0) && msg.sender == _ownerOfKey(key, s.writer), NotWriter());
        require(block.timestamp < s.expiry, Expired());
        Leg storage leg = _leg(key, s.strike);
        if (s.isCall) leg.shortCalls -= amount;
        else leg.shortPuts -= amount;
        OptionToken(token).burn(msg.sender, amount);
        _check(key);
        emit Covered(msg.sender, token, amount);
    }

    // ── Longs ────────────────────────────────────────────────────────────────

    /// @notice Buy an RfqVault option for `writer`'s book, paid from the
    /// book's USDC. The agent's spending counts against the daily cap.
    function buyLong(
        address writer,
        uint256 expiry,
        RfqVault.Quote calldata q,
        bytes calldata signature,
        uint256 amount,
        uint256 maxPremium
    ) external nonReentrant returns (address token, uint256 paid) {
        bytes32 key = bookKey(writer, expiry);
        address owner_ = _onlyOwnerOrAgent(key, writer);
        require(block.timestamp < expiry, Expired());
        Book storage b = _books[key];
        require(b.usdc >= maxPremium, InsufficientBookBalance());

        uint256 usdc0 = usdc.balanceOf(address(this));
        usdc.forceApprove(address(rfq), maxPremium);
        (token,) = rfq.fill(q, signature, amount, maxPremium);
        usdc.forceApprove(address(rfq), 0);
        paid = usdc0 - usdc.balanceOf(address(this));
        b.usdc -= paid;
        if (msg.sender != owner_) _spendDaily(owner_, paid);

        _addHolding(key, expiry, token, q.authId, q.strike, amount);
        _check(key);
        emit LongAdded(writer, expiry, token, amount, paid);
    }

    /// @notice Move RfqVault options you already hold into your book.
    function depositLong(uint256 expiry, uint256 authId, uint256 strike, uint256 amount) external nonReentrant {
        require(block.timestamp < expiry, Expired());
        require(amount > 0, ZeroAmount());
        bytes32 key = bookKey(msg.sender, expiry);
        address token = rfq.optionTokens(authId, strike);
        require(token != address(0), NotRfqToken());
        uint256 bal0 = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        require(IERC20(token).balanceOf(address(this)) - bal0 == amount, NotRfqToken());
        _addHolding(key, expiry, token, authId, strike, amount);
        _check(key);
        emit LongAdded(msg.sender, expiry, token, amount, 0);
    }

    // ── Swaps ────────────────────────────────────────────────────────────────

    /// @notice Swap WETH <-> USDC inside the book through Uniswap. minOut
    /// must be within the writer's slippage limit of the oracle price, and
    /// the book must still pass the rule (so uncovering a short call reverts).
    function swap(address writer, uint256 expiry, bool wethToUsdc, uint256 amountIn, uint256 minOut)
        external
        nonReentrant
        returns (uint256 amountOut)
    {
        bytes32 key = bookKey(writer, expiry);
        address owner_ = _onlyOwnerOrAgent(key, writer);
        require(block.timestamp < expiry, Expired());
        require(amountIn > 0, ZeroAmount());
        Book storage b = _books[key];
        (uint256 spot,) = SmilePremiumLib.readSpot(oracle, SPOT_STALENESS);
        uint256 fair = wethToUsdc ? Math.mulDiv(amountIn, spot, WAD * USDC_TO_WAD) : Math.mulDiv(amountIn * USDC_TO_WAD, WAD, spot);
        require(minOut * 1e4 >= fair * (1e4 - limitsOf[owner_].maxSlippageBps), MinOutBelowLimit());

        (IERC20 tin, IERC20 tout) = wethToUsdc ? (weth, usdc) : (usdc, weth);
        if (wethToUsdc) {
            require(b.weth >= amountIn, InsufficientBookBalance());
            b.weth -= amountIn;
        } else {
            require(b.usdc >= amountIn, InsufficientBookBalance());
            b.usdc -= amountIn;
        }
        uint256 out0 = tout.balanceOf(address(this));
        tin.forceApprove(address(router), amountIn);
        router.exactInputSingle(
            ISwapRouter02Like.ExactInputSingleParams({
                tokenIn: address(tin),
                tokenOut: address(tout),
                fee: poolFee,
                recipient: address(this),
                amountIn: amountIn,
                amountOutMinimum: minOut,
                sqrtPriceLimitX96: 0
            })
        );
        tin.forceApprove(address(router), 0);
        amountOut = tout.balanceOf(address(this)) - out0;
        require(amountOut >= minOut, MinOutBelowLimit());
        if (wethToUsdc) b.usdc += amountOut;
        else b.weth += amountOut;
        _check(key);
        emit Swapped(writer, expiry, wethToUsdc, amountIn, amountOut);
    }

    // ── Settlement ───────────────────────────────────────────────────────────

    function expirySeriesId(uint256 expiry) public pure returns (bytes32) {
        return keccak256(abi.encode("SMILE-BOOK-1", expiry));
    }

    /// @notice After the expiry's settlement price is known: redeem the
    /// book's RfqVault longs into it and freeze the price. Permissionless.
    function settleBook(address writer, uint256 expiry) public nonReentrant {
        _settleBook(writer, expiry);
    }

    /// @notice Burn `amount` of a series and receive its payoff from the
    /// writer's book: calls in WETH first, puts in USDC first, any remainder
    /// in the other asset at the settlement price.
    function redeem(address token, uint256 amount) external nonReentrant returns (uint256 usdcPaid, uint256 wethPaid) {
        Series memory s = seriesOf[token];
        require(s.writer != address(0), UnknownSeries());
        require(amount > 0, ZeroAmount());
        bytes32 key = bookKey(s.writer, s.expiry);
        Book storage b = _books[key];
        if (!b.settled) _settleBook(s.writer, s.expiry);
        uint256 price = b.settlementPrice;

        OptionToken(token).burn(msg.sender, amount);
        uint256 owedWad = _payoffWad(s.isCall, s.strike, price, amount, false);
        (usdcPaid, wethPaid) = _payFromBook(b, owedWad, price, s.isCall);
        if (usdcPaid > 0) usdc.safeTransfer(msg.sender, usdcPaid);
        if (wethPaid > 0) weth.safeTransfer(msg.sender, wethPaid);
        emit Redeemed(token, msg.sender, amount, usdcPaid, wethPaid);
    }

    // ── Views ────────────────────────────────────────────────────────────────

    function bookKey(address writer, uint256 expiry) public pure returns (bytes32) {
        return keccak256(abi.encode(writer, expiry));
    }

    function bookOf(address writer, uint256 expiry) external view returns (Book memory) {
        return _books[bookKey(writer, expiry)];
    }

    function legsOf(address writer, uint256 expiry) external view returns (Leg[] memory) {
        return _legs[bookKey(writer, expiry)];
    }

    function holdingsOf(address writer, uint256 expiry) external view returns (Holding[] memory) {
        return _holdings[bookKey(writer, expiry)];
    }

    function seriesTokensOf(address writer, uint256 expiry) external view returns (address[] memory) {
        return _seriesTokens[bookKey(writer, expiry)];
    }

    /// @notice V(S) in WAD USD (the rule's valuation, without the dust margin).
    function bookValueAt(address writer, uint256 expiry, uint256 priceWad) external view returns (int256) {
        bytes32 key = bookKey(writer, expiry);
        return _valueAt(_books[key], _legs[key], priceWad);
    }

    /// @notice The rule's inputs: the lowest V over S = 0 and every strike,
    /// and the slope above the top strike in option/WETH units (both must be
    /// >= 0; the minimum must also cover the dust margin).
    function worstCase(address writer, uint256 expiry) public view returns (int256 minValueWad, int256 slopeUnits, bool ok) {
        bytes32 key = bookKey(writer, expiry);
        (minValueWad, slopeUnits) = _worst(_books[key], _legs[key]);
        ok = slopeUnits >= 0 && minValueWad >= _margin(key);
    }

    /// @notice USDC the writer could withdraw now while keeping the rule.
    function freeUsdc(address writer, uint256 expiry) external view returns (uint256) {
        bytes32 key = bookKey(writer, expiry);
        Book storage b = _books[key];
        if (b.settled) return 0;
        (int256 minV, int256 slope) = _worst(b, _legs[key]);
        int256 spare = minV - _margin(key);
        if (slope < 0 || spare <= 0) return 0;
        return Math.min(b.usdc, uint256(spare) / USDC_TO_WAD);
    }

    /// @notice WETH the writer could withdraw now while keeping the rule:
    /// removing x WETH lowers V(S) by x*S at every strike and the slope by x.
    function freeWeth(address writer, uint256 expiry) external view returns (uint256 x) {
        bytes32 key = bookKey(writer, expiry);
        Book storage b = _books[key];
        if (b.settled) return 0;
        Leg[] storage legs = _legs[key];
        (int256 minV, int256 slope) = _worst(b, legs);
        int256 margin = _margin(key);
        if (slope < 0 || minV < margin) return 0;
        x = Math.min(b.weth, uint256(slope));
        for (uint256 i; i < legs.length; ++i) {
            uint256 k = legs[i].strike;
            int256 spare = _valueAt(b, legs, k) - margin;
            uint256 cap = spare <= 0 ? 0 : Math.mulDiv(uint256(spare), WAD, k);
            if (cap < x) x = cap;
        }
    }

    // ── Internals ────────────────────────────────────────────────────────────

    /// @notice Who controls `writer`'s book at `expiry`.
    function ownerOf(address writer, uint256 expiry) external view returns (address) {
        return _ownerOfKey(bookKey(writer, expiry), writer);
    }

    function _ownerOfKey(bytes32 key, address writer) internal view returns (address o) {
        o = _owner[key];
        if (o == address(0)) o = writer;
    }

    /// @dev The book's owner or the owner's agent; returns the owner.
    function _onlyOwnerOrAgent(bytes32 key, address writer) internal view returns (address owner_) {
        owner_ = _ownerOfKey(key, writer);
        require(msg.sender == owner_ || (msg.sender == limitsOf[owner_].agent && msg.sender != address(0)), NotWriterOrAgent());
    }

    function _spendDaily(address writer, uint256 amount) internal {
        WriterLimits storage l = limitsOf[writer];
        uint64 today = uint64(block.timestamp / 1 days);
        uint256 spent = (l.day == today ? l.spentToday : 0) + amount;
        require(spent <= l.dailyBuyCap, DailyBuyCapExceeded());
        l.day = today;
        l.spentToday = spent;
    }

    function _spendSellCap(address writer, uint256 units) internal {
        WriterLimits storage l = limitsOf[writer];
        uint64 today = uint64(block.timestamp / 1 days);
        uint256 sold = (l.sellDay == today ? l.soldToday : 0) + units;
        require(sold <= l.dailySellCap, SellCapExceeded());
        l.sellDay = today;
        l.soldToday = sold;
    }

    function _ensureExpiry(uint256 expiry) internal {
        if (expiryRegistered[expiry]) return;
        require(settlement != address(0), NoSettlement());
        expiryRegistered[expiry] = true;
        AquaOptionSettlement(settlement).registerSeries(expirySeriesId(expiry), address(this), expiry, 0, true);
    }

    function _seriesToken(bytes32 key, address writer, uint256 expiry, uint256 strike, bool isCall)
        internal
        returns (address token)
    {
        bytes32 sk = keccak256(abi.encode(writer, expiry, strike, isCall));
        token = tokenOf[sk];
        if (token == address(0)) {
            _ensureExpiry(expiry);
            token = tokenFactory.deployOption(address(usdc), strike, expiry, isCall, address(this));
            tokenOf[sk] = token;
            seriesOf[token] = Series(writer, expiry, strike, isCall);
            _seriesTokens[key].push(token);
        }
    }

    function _leg(bytes32 key, uint256 strike) internal returns (Leg storage) {
        Leg[] storage legs = _legs[key];
        for (uint256 i; i < legs.length; ++i) {
            if (legs[i].strike == strike) return legs[i];
        }
        require(legs.length < MAX_LEGS, TooManyLegs());
        legs.push(Leg(strike, 0, 0, 0, 0));
        return legs[legs.length - 1];
    }

    function _addHolding(bytes32 key, uint256 expiry, address token, uint256 authId, uint256 strike, uint256 amount) internal {
        require(token == rfq.optionTokens(authId, strike) && token != address(0), NotRfqToken());
        require(OptionToken(token).expiry() == expiry, WrongExpiry());
        bool isCall = OptionToken(token).isCall();
        _ensureExpiry(expiry);
        Holding[] storage hs = _holdings[key];
        bool found;
        for (uint256 i; i < hs.length; ++i) {
            if (hs[i].authId == authId && hs[i].strike == strike) {
                hs[i].amount += amount;
                found = true;
                break;
            }
        }
        if (!found) {
            require(hs.length < MAX_HOLDINGS, TooManyHoldings());
            hs.push(Holding(authId, strike, isCall, amount));
        }
        Leg storage leg = _leg(key, strike);
        if (isCall) leg.longCalls += amount;
        else leg.longPuts += amount;
    }

    /// @dev Payoff of `units` at `price`, WAD USD. roundUp for what a book
    /// owes, down for what it is owed.
    function _payoffWad(bool isCall, uint256 strike, uint256 price, uint256 units, bool roundUp)
        internal
        pure
        returns (uint256)
    {
        uint256 diff = isCall ? (price > strike ? price - strike : 0) : (strike > price ? strike - price : 0);
        if (diff == 0 || units == 0) return 0;
        return Math.mulDiv(diff, units, WAD, roundUp ? Math.Rounding.Ceil : Math.Rounding.Floor);
    }

    function _valueAt(Book storage b, Leg[] storage legs, uint256 price) internal view returns (int256 v) {
        v = (b.usdc * USDC_TO_WAD + Math.mulDiv(b.weth, price, WAD)).toInt256();
        for (uint256 i; i < legs.length; ++i) {
            Leg storage l = legs[i];
            v += (_payoffWad(true, l.strike, price, l.longCalls, false) + _payoffWad(false, l.strike, price, l.longPuts, false))
                .toInt256();
            v -= (_payoffWad(true, l.strike, price, l.shortCalls, true) + _payoffWad(false, l.strike, price, l.shortPuts, true))
                .toInt256();
        }
    }

    function _worst(Book storage b, Leg[] storage legs) internal view returns (int256 minV, int256 slope) {
        minV = _valueAt(b, legs, 0);
        slope = b.weth.toInt256();
        for (uint256 i; i < legs.length; ++i) {
            int256 v = _valueAt(b, legs, legs[i].strike);
            if (v < minV) minV = v;
            slope += legs[i].longCalls.toInt256() - legs[i].shortCalls.toInt256();
        }
    }

    /// @dev Shorts are valued rounded up and holders are paid rounded down,
    /// so only redeeming an RfqVault long can return less than it is valued
    /// at (by at most 1 micro-USDC): one unit of dust per holding.
    function _margin(bytes32 key) internal view returns (int256) {
        return (_holdings[key].length * DUST_WAD).toInt256();
    }

    function _check(bytes32 key) internal view virtual {
        Book storage b = _books[key];
        (int256 minV, int256 slope) = _worst(b, _legs[key]);
        require(slope >= 0 && minV >= _margin(key), BookUndercollateralized(minV, slope));
    }

    function _settleBook(address writer, uint256 expiry) internal virtual {
        bytes32 key = bookKey(writer, expiry);
        Book storage b = _books[key];
        require(!b.settled, AlreadySettled());
        require(settlement != address(0), NoSettlement());
        (,,,, bool settled, uint256 price) = AquaOptionSettlement(settlement).series(expirySeriesId(expiry));
        require(settled, NotSettled());
        Holding[] storage hs = _holdings[key];
        for (uint256 i; i < hs.length; ++i) {
            Holding storage h = hs[i];
            if (h.amount == 0) continue;
            IERC20 asset = h.isCall ? weth : usdc;
            uint256 bal0 = asset.balanceOf(address(this));
            rfq.redeem(h.authId, h.strike, h.amount);
            uint256 got = asset.balanceOf(address(this)) - bal0;
            if (h.isCall) b.weth += got;
            else b.usdc += got;
            h.amount = 0;
        }
        b.settled = true;
        b.settlementPrice = price;
        emit BookSettled(writer, expiry, price);
    }

    function _postSettlementValue(Book storage b) internal view returns (uint256) {
        return b.usdc * USDC_TO_WAD + Math.mulDiv(b.weth, b.settlementPrice, WAD);
    }

    /// @dev What the book still owes on every outstanding token of its series.
    function _obligationsWad(bytes32 key, uint256 price) internal view returns (uint256 owed) {
        address[] storage toks = _seriesTokens[key];
        for (uint256 i; i < toks.length; ++i) {
            Series storage s = seriesOf[toks[i]];
            uint256 supply = IERC20(toks[i]).totalSupply();
            if (supply == 0) continue;
            owed += _payoffWad(s.isCall, s.strike, price, supply, true) + DUST_WAD;
        }
    }

    /// @dev Pay `owedWad` from the book in the payout asset first, the rest
    /// in the other asset at `price`. Holders get the floor of each part.
    function _payFromBook(Book storage b, uint256 owedWad, uint256 price, bool wethFirst)
        internal
        returns (uint256 usdcOut, uint256 wethOut)
    {
        if (owedWad == 0) return (0, 0);
        if (wethFirst && price > 0) {
            wethOut = Math.min(b.weth, Math.mulDiv(owedWad, WAD, price));
            uint256 covered = Math.mulDiv(wethOut, price, WAD);
            uint256 rest = owedWad > covered ? owedWad - covered : 0;
            usdcOut = Math.min(b.usdc, rest / USDC_TO_WAD);
        } else {
            usdcOut = Math.min(b.usdc, owedWad / USDC_TO_WAD);
            uint256 rest = owedWad - usdcOut * USDC_TO_WAD;
            if (rest > 0 && price > 0) wethOut = Math.min(b.weth, Math.mulDiv(rest, WAD, price));
        }
        b.usdc -= usdcOut;
        b.weth -= wethOut;
    }
}
