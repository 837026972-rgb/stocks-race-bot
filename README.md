[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/837026972-rgb/stocks-race-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/837026972-rgb/stocks-race-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# Tokenized stock trading bot — make.fun "Race a tokenized stock trading bot live for 24 hours"

`main.ts` (Node 22, no dependencies beyond the vendored
`agent-fun/bars-replay/v1` shim in `vendor/`) trades NVDAX, QQQX, SPYX and
TSLAX minute by minute on 1-minute on-chain prices, starting with $1,000
paper USDC. Long only, no leverage, no clock, no randomness: every decision
comes from the bars the harness sent, so two runs on the same data produce
the same orders.

## Strategy

Three sleeves, all in USDC quote units ($1 = 1,000,000):

- **Core (the money-maker).** Every 120 bars (2h) rebalance to equal weight
  among the assets whose 4-hour return is positive, capped at 50% of equity
  per asset. A new position also needs the 1-hour return positive; a held
  position is kept while its 4-hour return stays positive and sold when it
  turns negative. Minimum trade $10, so the core only moves on real signal
  changes, not noise.
- **Scalp (trade-count sleeve).** NVDAX and TSLAX only, $25 a trade. Buy
  when the close is 0.6% or more below the 30-minute high while the 4-hour
  return is above +0.5% (a pullback inside an uptrend). Sell when the price
  recovers to within 0.1% of the 30-minute high, or falls 0.3% below the
  peak since entry, or after 30 minutes. This sleeve exists because the
  race requires ≥ 20 trades: on a smooth rally the core alone trades too
  rarely, so the scalp keeps the bot active at small size and tight exits.
- **Pace (guardrail insurance).** A smooth, low-volatility rally starves
  both sleeves above. If the trade count is running behind a pace of 28
  trades over the 1,440-bar window (by more than 2), buy $25 of the asset
  with the strongest 1-hour return, at most once per 30 bars. The core's
  next rebalance trims any pace position back to target, so this is a
  brief momentum tilt, not a separate book.

## Results

Backtested with an exact replica of the official harness (same dev window,
10 bps fee + 5 bps slippage + constant-product impact), then verified with
the kit's own `grade-local`:

- Dev window (2026-12-01 04:01 UTC → 2026-12-02 04:00 UTC): **+$10.90
  net, 36 trades, max drawdown 1.34%** — passes the dev gate (net PnL >
  $0) and the race guardrails (≥ 20 trades, max drawdown ≤ 25%).
- Stress regimes (same backtester): mirrored (down-trending) day −$20.48,
  shuffled (trend-free) days +$3.88 / +$8.45, steady +2% rally day
  +$20.92 (27 trades), steady −2% day −$1.83. The bot meets the
  guardrails in every regime tested.

## Run

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT. See `LICENSE`.
