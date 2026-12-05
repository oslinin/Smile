// RfqVault (signed quotes and, A6a, bids): the agents' venue. Same entities as
// the main vault, so "open interest by strike" is one query across both.
// Authorization ids are "rfq-<authId>" (RfqVault numbers its ranges from 0
// too). Fix 3 keys RfqVault series by terms, so one Instrument (one option
// token) can be written by several ranges: it keeps the first range it saw.
import { Address, BigInt, Bytes } from "@graphprotocol/graph-ts";
import { RangeOpened, RangeRevoked, OptionBought, Redeemed, ShortCovered, BidFilled } from "../generated/RfqVault/RfqVault";
import { Authorization, Fill } from "../generated/schema";
import { loadOrCreateInstrument, loadOrCreatePosition, debit } from "./vault";

const WAD = BigInt.fromString("1000000000000000000");
const rfqId = (authId: BigInt): string => "rfq-" + authId.toString();

export function handleRangeOpened(event: RangeOpened): void {
  let auth = new Authorization(rfqId(event.params.authId));
  auth.authId = event.params.authId;
  auth.lp = event.params.lp;
  auth.strikeMin = event.params.strikeMin;
  auth.strikeMax = event.params.strikeMax;
  auth.expiry = event.params.expiry;
  auth.isCall = event.params.isCall;
  auth.collateralToken = Bytes.empty();
  auth.maxCollateral = event.params.maxCollateral;
  auth.usedCollateral = BigInt.zero();
  auth.active = true;
  auth.venue = "rfq";
  auth.fillCount = 0;
  auth.createdAtBlock = event.block.number;
  auth.createdAtTimestamp = event.block.timestamp;
  auth.save();
}

export function handleRangeRevoked(event: RangeRevoked): void {
  let auth = Authorization.load(rfqId(event.params.authId));
  if (auth == null) return;
  auth.active = false;
  auth.revokedAtBlock = event.block.number;
  auth.save();
}

export function handleRfqOptionBought(event: OptionBought): void {
  let id = rfqId(event.params.authId);
  let auth = Authorization.load(id);
  if (auth == null) return;
  let inst = loadOrCreateInstrument(event.params.optionToken, auth, event.params.strike);
  inst.openInterest = inst.openInterest.plus(event.params.amount);
  inst.volume = inst.volume.plus(event.params.amount);
  inst.fillCount = inst.fillCount + 1;
  if (event.params.amount.gt(BigInt.zero())) inst.lastPremiumPerUnit = event.params.premium.times(WAD).div(event.params.amount);
  inst.lastTradeAt = event.block.timestamp;
  inst.save();

  let pos = loadOrCreatePosition(event.params.optionToken, event.params.buyer, inst.id);
  pos.balance = pos.balance.plus(event.params.amount);
  pos.updatedAt = event.block.timestamp;
  pos.save();

  let fill = new Fill(event.transaction.hash.toHexString() + "-" + event.logIndex.toString());
  fill.authorization = id;
  fill.instrument = inst.id;
  fill.lp = auth.lp;
  fill.buyer = event.params.buyer;
  fill.optionToken = event.params.optionToken;
  fill.strike = event.params.strike;
  fill.amount = event.params.amount;
  fill.premium = event.params.premium;
  fill.isCall = auth.isCall;
  fill.expiry = auth.expiry;
  fill.blockNumber = event.block.number;
  fill.timestamp = event.block.timestamp;
  fill.save();

  auth.fillCount = auth.fillCount + 1;
  auth.usedCollateral = auth.usedCollateral.plus(auth.isCall ? event.params.amount : event.params.strike.times(event.params.amount).div(BigInt.fromString("1000000000000000000000000000000")));
  auth.save();
}

export function handleRfqRedeemed(event: Redeemed): void {
  debit(event.params.optionToken, event.params.holder, event.params.amount, event.block.timestamp);
}

// Fix 3: the writer burned options it held against its own shorts; open interest drops.
export function handleShortCovered(event: ShortCovered): void {
  debit(event.params.optionToken, event.params.lp, event.params.amount, event.block.timestamp);
}

// A6a: the seller's options moved to the bidding LP; open interest is unchanged.
export function handleBidFilled(event: BidFilled): void {
  let auth = Authorization.load(rfqId(event.params.authId));
  if (auth == null) return;
  let from = loadOrCreatePosition(event.params.optionToken, event.params.seller, event.params.optionToken.toHexString());
  from.balance = from.balance.gt(event.params.amount) ? from.balance.minus(event.params.amount) : BigInt.zero();
  from.updatedAt = event.block.timestamp;
  from.save();
  let to = loadOrCreatePosition(event.params.optionToken, changetype<Address>(auth.lp), event.params.optionToken.toHexString());
  to.balance = to.balance.plus(event.params.amount);
  to.updatedAt = event.block.timestamp;
  to.save();
}
