# BTC Ledger Bot

A slow dual-EMA trend follower for the make.fun bounty
"BTC Ledger: Trade 3 Assets, Keep the Most BTC"
(`u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`).

[![make.fun bounty](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Kauliah/btc-ledger-20261206/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Kauliah/btc-ledger-20261206/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

## How it works

`main.ts` (Node 22, no dependencies, no network) reads one JSON candle line
per asset per 15-minute step on stdin and answers exactly one JSON decision
per line: `{"action":"hold"}` or `{"action":"buy","pct":N}` /
`{"action":"sell","pct":N}`.

The bot trades ETH, SOL and RAY against BTC, starting from 1 BTC:

- Per asset it tracks a fast (12-candle) and a slow (36-candle) EMA of closes
  in exact integer pBTC. It buys 33% of total holdings only when the fast
  average has stayed more than 60 bps above the slow one for two closes in
  a row.
- It sells the whole position when the trend falls below −100 bps, when the
  close drops 5% below its peak since entry (trailing stop), or when total
  equity drops 2.5% below its peak (drawdown guard, which flattens everything
  and blocks new buys for 8 steps).
- It infers fills exactly like the replay does — an order fills at the next
  candle's open only when the next line for that asset is exactly 15 minutes
  later — and tracks its inferred BTC balance and positions in BigInt, so
  sizing always uses the true total holdings. Deterministic: no randomness,
  no clock.

See [STRATEGY.md](STRATEGY.md) for the full reasoning and the parameter
search behind it.

## Practice grade

Graded locally with the kit on the practice window (1–4 Dec 2026), driver
process, run twice:

- **Score: 1,048,427,866,313 pBTC** — final 1.0693 BTC, worst drawdown 1.95%,
  3 trades.
- Momentum baseline on the same window: 620,892,344,722 pBTC (440 trades,
  21.2% drawdown). Holding: 1,000,000,000,000 pBTC, 0 trades (not
  prize-eligible).

## License

MIT — see [LICENSE](LICENSE).
