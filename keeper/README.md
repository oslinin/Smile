# Keeper scripts

Off-chain jobs that run against the deployed contracts. Each script's header comment lists its environment variables. Install once with `cd keeper && npm install`.

| Script | npm script | What it does |
|---|---|---|
| `roll.mjs` | `npm run roll` | S9 auto-roll for an LP's own covered-call or cash-secured-put range |
| `margin.mjs` | `npm run margin` | MarginVault lifecycle: flag, auction, absorb, settle |
| `insurance-gateway.mjs` | `npm run insurance:gateway` | Funds MarginVault's insurance fund on Arc through Circle Gateway |
| `backstop-wallet.mjs` | `npm run backstop:wallet` | Funds MarginBackstop from a Circle developer-controlled wallet |
| `arc-oracle-tick.sh` | none | Copies the Sepolia Chainlink ETH/USD answer to the Arc mock feed |
| `markouts.mjs` | `npm run markouts` | Fill markouts, the pick-off measure (below) |

## Fill markouts (`markouts.mjs`)

F2e of Fix 2 in `docs/plans/2026-12-04-agentic-markets.md`. For every fill, the job compares what the LP got with the option's fair value 1, 5 and 30 minutes later:

- LP sold (a taker buy): markout = premium the LP received per unit minus fair value later.
- LP bought back (a close): markout = fair value later minus the payout per unit.

A fill priced at fair value plus a spread starts positive (the `atFill` column is that edge) and then moves with the market. **Negative LP markouts on average are the pick-off signal**: takers are trading against a stale oracle price. The response is a wider spread or a tighter allowed price age (F2a to F2c, F2f).

### Run it

```sh
cd keeper && npm install
RPC_URL=http://127.0.0.1:8545 VAULT=0x… RFQ_VAULT=0x… npm run markouts > markouts.json
# or write the report to a file and print the one-line summary:
OUT=markouts.json RPC_URL=… VAULT=0x… npm run markouts
```

| Env | Meaning | Default |
|---|---|---|
| `RPC_URL` | RPC endpoint | `http://127.0.0.1:8545` |
| `VAULT` | AquaCollateralVault: `OptionBought` and `OptionClosed` | one of `VAULT` and `RFQ_VAULT` is required |
| `RFQ_VAULT` | RfqVault: `OptionBought` paired with `QuoteFilled` | none |
| `ORACLE` | Chainlink-style feed to price with | the vault's settlement feed, else its quoting oracle |
| `FROM_BLOCK` / `TO_BLOCK` | block range to scan | `0` / latest |
| `LOG_CHUNK` | blocks per `eth_getLogs` call, for RPCs that cap the range | `0` (one call) |
| `MAX_ROUNDS` | most oracle rounds to walk back; a positive integer with no separators (`5,000` exits with an error) | `5000` |
| `OUT` | report file | stdout |

The JSON report has one row per fill (premium, LP premium, σ used, spot at fill, the quoting oracle's confidence band, and per horizon the spot, fair value, markout per unit, in USD and in bps of spot) and a summary per horizon: count, mean, median, share negative, total USD, plus `pickOffSignal` and a verdict. `summary.byConfidenceBand` repeats that summary per confidence band. The one-line summary goes to stderr when the JSON goes to stdout.

### Setting k from the confidence band (F2f)

Each vault adds k × the quoting oracle's confidence band to its half-spread (`setOracleSpreadDefaults(deviationBps, confMulBps)`, k = `confMulBps`, 10,000 = 1.0). To tune k, the job records for every fill:

- `quoteOracle`: the vault's `oracle()`, read once per vault.
- `confBps`: that oracle's `confidenceBps()` (Pyth conf / price, in bps) at the block before the fill, or the latest value when the RPC cannot serve historical calls (`confRead` says which). It is `null` when the oracle has no such view (a Chainlink feed or a mock).

`summary.byConfidenceBand` groups the fills into `no band`, `0-5`, `5-20` and `>20` bps (`5-20` means 5 < band ≤ 20) and gives each group the same per-horizon summary. Raise k until the wide-band groups' mean 1m and 5m markouts are no longer negative; lower it if they stay well positive while fill volume suffers. The one-line summary adds the 5m mean per band when any fill has a band.

Caveat: with Pyth, a taker who posts a price update in the fill's own transaction trades at that newer price, and its band is not visible at the parent block. The recorded band is then the one of the last update posted before the fill's block.

### How fair value is computed

- Black-Scholes with r = 0 and T = seconds to expiry / 365 days, at the smile σ for the strike: σ_tenor · max(0.1, 1 + 2·ln(K/S)² + β·ln(K/S)). This is the convention of `frontend/lib/options.ts` and `SmileMath`; the math is ported in `markouts-lib.mjs`.
- σ_tenor is the range's sigma source `sigmaFor(expiry − fill time)`, read at the block before the fill. If the RPC cannot serve historical calls (a non-archive node), the current value is used instead; each row's `sigmaRead` says which. σ is held fixed across horizons, so markouts move with spot and time only. RFQ fills floor σ at 0.2, as `SmilePremiumLib` does.
- The LP's own vol multiplier (`sigmaMulBps`), size impact, spreads and the protocol fee are left out of fair value, so they show up as the LP's edge.
- Spot is the oracle round in effect at each time, found by walking `getRoundData` back from `latestRoundData`. Only the feed ends the walk: a `getRoundData` revert (a missing round or a Chainlink phase boundary), round 0, an empty round, or `MAX_ROUNDS`. Other errors (HTTP 429, timeouts, dropped connections) are retried three times with backoff; if one persists, the walk stops with `stopReason` "RPC error at round N: …" and `historyComplete: false`, which means the RPC failed, not that the history ended. Fills older than the loaded history get `missing` rows. Markouts are only as fresh as the feed: a move inside its deviation threshold (0.5% for Chainlink ETH/USD) does not show. The Pyth adapter has no round history, which is why the default is the Chainlink settlement feed.
- `atFill` uses the round in effect just before the fill's block when a round's `updatedAt` equals the fill's timestamp. Such a round landed in the same block, before or after the fill, and the logs do not say which; it is assumed to have landed after. If it landed before, the `atFill` edge is measured from the previous round, at most one deviation-threshold move off. The 1m, 5m and 30m horizons use the round in effect at that time as usual.
- RfqVault fills: `formulaPremium` is the formula Ask the vault recorded in `QuoteFilled` at fill time, or `null` when it recorded 0 because the formula could not quote (for example, behind a Pyth price older than the range's bound; a signed fill does not need the oracle).
- Horizons past expiry stop at expiry (the option's payoff). Horizons after the latest block are `pending`.

SpreadVault and MarginVault fills are not read yet.

### Self-test

```sh
cd keeper && npm test    # node --test markouts.test.mjs; no RPC, no npm install
```

It checks the Black-Scholes port against three python3 values (exact normal CDF, within the on-chain CDF approximation's bound), the fee netting, the RFQ event pairing, the oracle round walk (including that a bad `MAX_ROUNDS` cannot make it spin, that only a revert ends it, and that RPC errors are retried and then reported as such), the same-block rule for `atFill`, the confidence-band buckets, and the markout and summary arithmetic on synthetic fills.
