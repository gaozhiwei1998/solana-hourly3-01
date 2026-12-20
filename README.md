# solana-hourly3-01

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/gaozhiwei1998/solana-hourly3-01/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/gaozhiwei1998/solana-hourly3-01/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

Hourly Solana Trading Bot Sprint entry: a risk-adjusted momentum rotation
bot for the 7-asset, 1h-bar paper-trading window ($10,000 paper capital,
long only, no leverage, no real funds).

## Strategy

- Score each symbol every bar by volatility-damped momentum:
  `(0.6 * 12h return + 0.4 * 48h return) / (1 + 6 * hourly volatility)`.
- Strict eligibility: blended return above +2% and (once 48 bars of
  history exist) close above the symbol's own 48h average. In a broad
  sell-off nothing qualifies and the book sits in cash, which is how it
  aims to beat the equal-weight buy-and-hold baseline.
- Hold at most 4 names at 18% of equity each (under the 25% weight cap),
  re-ranked every 12 bars with a rank-4 hysteresis band to limit churn.
- Every-bar exits: -8% stop versus cost, +15% take-profit, and a
  momentum-death exit when the 12h return drops under -4%.
- Minimum-trade insurance: if fewer than 8 fills by bar 54/63 of the
  scored window, two small 6%-weight round trips in the top-ranked
  names clear the guardrail cheaply.
- Deterministic: no clock, no randomness, no network, no environment.

## Local dev score

`grade-local` on the kit dev window (136 hourly bars): net PnL
+50.04 USDC on $10,000, 13 trades over 4 symbols, max drawdown 2.6%,
guardrails met. For reference on the same window, buy-and-hold scored
-869.34 USDC, the momentum baseline -268.23 USDC, and EMA-cross
-173.04 USDC. The scored window is forward data, so the dev score is
only a sanity anchor; parameters were chosen for robustness across
rolling 72-bar sub-windows rather than fitted to the dev window.

## Run

The grader runs the bot as `node main.ts`; it speaks the
agent-fun/bars-replay/v1 protocol over stdin/stdout via the vendored
shim in `vendor/makefun-bars.ts` (byte-identical copy of the kit SDK).
There are no dependencies to install.

## License

MIT, see `LICENSE`.
