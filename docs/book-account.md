# Book account (Fix 4): worst-case collateral

`src/periphery/BookVault.sol` gives each writer a book that the vault controls. The book holds everything that offsets the writer's short options, and the vault locks only the book's worst case. There is no margin: a book never gets a margin call, and every option it sold always pays.

## What a book holds

A book belongs to one writer and one expiry. It holds:

- **USDC and WETH** the writer deposits, plus the premiums from options it sells.
- **Shorts:** options the book sold. They are the vault's own option tokens, one series per writer, expiry, strike, and call or put.
- **Longs:** RfqVault options, held by the vault for the book. RfqVault locks their full collateral, so a long's payoff never depends on another book.

## Roles

The writer, or one agent the writer names, can:

- sell options by signing quotes (EIP-712; contract wallets work through ERC-1271);
- buy RfqVault options for the book, within a daily spending cap;
- swap WETH and USDC on Uniswap, within a slippage limit set against the oracle price.

Only the writer can withdraw, and only what the rule leaves free. The agent can never withdraw.

## The rule

At settlement price S, the book is worth

    V(S) = USDC + WETH x S + long payoffs at S - short payoffs at S

V is a straight line between strikes, so it only needs checking at a few points. V must be non-negative at S = 0 and at every strike. Above the top strike, the slope (WETH + long calls - short calls) must be non-negative.

Every sale, purchase, swap, cover and withdrawal re-checks the rule, and any action that would break it reverts. Short payoffs are rounded up. Each RfqVault long adds 1 micro-USDC of margin, for the rounding when it is redeemed.

## What qualifies

- Short puts hedged with long puts. A short 3,000 put with a long 2,800 put locks the $200 width, not $3,000.
- Short calls hedged with long calls or held ETH, as long as long calls plus ETH at least equal the short calls.
- Mixed books, such as condors and collars.

## What does not qualify

- A partial delta hedge. Short one call with 0.45 ETH held, and above the strike the book loses 0.55 for every $1 rise, with no ceiling.
- Borrowed ETH, such as an Aave short.

Both need stress-tested margin, which is Fix 5.

## Demo numbers

Illustrative, with spot at 3,000.

- Short one 30-day 3,000 call covered by 1 WETH: no extra USDC needed.
- The same short call with only 0.45 WETH: rejected.
- Buy a 3,200 call (about $190 at σ 78%) and the WETH becomes withdrawable. The worst case falls to the $200 width.

The views `worstCase`, `freeUsdc`, `freeWeth` and `bookValueAt` show the collateral before and after.

## Settlement

The vault registers one settlement series per expiry, using the same Chainlink feed the RfqVault settles on. After expiry, anyone can call `settleBook`, which redeems the book's longs into it.

Holders then redeem from the writer's book:

- calls are paid in WETH first;
- puts are paid in USDC first;
- any remainder is paid in the other asset at the settlement price.

The writer can withdraw whatever exceeds the payoff owed on every outstanding option.

## Known limits

- **One expiry per book.** WETH and USDC are not shared across expiries.
- **Matching settlement prices.** The book values its longs at its own settlement price. It assumes the RfqVault settles them at the same price, which holds when both use the first Chainlink round after expiry. A forwarder-set price that differs would break that assumption.
- **No limit on swap count.** Slippage is capped per swap, but not the number of swaps. An agent could lose up to the slippage limit on each one; the daily cap applies only to buying longs.
- **Longs cannot be withdrawn before settlement.**
- **At most 16 strikes and 16 long holdings per book.**
