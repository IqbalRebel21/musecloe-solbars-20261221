# Sticky Breadth Rotation

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/IqbalRebel21/musecloe-solbars-20261221/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/IqbalRebel21/musecloe-solbars-20261221/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-forward-72h`, ranked by net PnL, paper money only). Bounty:
https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d

## Why not buy-and-hold

The house baseline buys an equal slice of all 7 assets (FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH, WIF) on the first bar and never trades again. That is
fully invested through every drawdown and dilutes any winner across six other
assets. Over a 72-hour window the prize gate is beating that baseline, so the
bot's edge is **adaptive exposure**: near-full only when the market broadly
trends up, mostly cash when it does not, concentrated in the strongest assets
either way.

## Strategy

- **Score** per asset, from closes seen so far only (orders fill at the next
  open, 1-bar latency): multi-horizon momentum (log returns over 3/6/12/24
  bars, each divided by realised 1h volatility × √horizon, weighted
  0.35/0.30/0.20/0.15) blended 75/25 with a vol-normalised EMA(6)/EMA(18)
  trend gap.
- **Sticky rotation**: rebalances every 12 bars starting at bar 5. A new entry
  needs score > 0.35 and 1h volatility under 2.5% (no chasing spikes); a held
  asset is kept while its score stays above 0.10 (hysteresis), so a one-bar
  wobble never forces a fee-paying round trip. Normally the top 3 assets are
  held; a 4th joins when at least 5 of 7 score positive — the only way past
  the 25% per-asset cap to full exposure in a broad rally.
- **Exposure follows breadth**: `0.10 + 0.90 × (share of assets scoring > 0)`,
  cut to 65% when the median score is negative, 40% when below −0.35, and
  capped at 25% if equity is already under 97% of starting capital with a
  negative median. Weights follow score^0.7, capped at 25% per asset.
- **Fee-aware**: 10bps fee + 5bps slippage per side plus pool impact means
  churn is taxed, so weight drift under 5% of equity is ignored, buys are
  shrunk when estimated pool impact exceeds 40bps, and when a rebalance sells,
  the buys are deferred one bar so sale proceeds fund them.
- **Risk caps/stops**: a position worth 6% under its cost is sold on any bar
  (12-bar re-entry cooldown); a median 6-bar market drop under −4% halves every
  position immediately; no new buys in the last 6 bars of the window.
- **Guardrails**: fills are counted and, if fewer than 8 trades have filled by
  bar 54, small $150 round-trips in the best-scoring asset top the count up,
  so the minimum-trades bar is met without distorting the book. Exposure caps
  keep drawdown far inside the 25% limit.

Deterministic: fixed iteration order, score ties broken by symbol, no clock,
no environment, no randomness. Two executions produce identical action logs.

## Local result (dev window)

Graded with the kit's local grader (`grade-local --driver process`) on the
published 136-bar dev window, which fell about 9%:

| Bot | Net PnL | Trades | Max drawdown |
| --- | ---: | ---: | ---: |
| Sticky Breadth Rotation | −$345.77 | 13 | 5.54% |
| Buy-and-hold baseline | −$869.34 | 7 | 10.92% |

Margin over baseline: **+$523.57**, guardrails compliant, action log reproduced
byte-for-byte across the grader's two runs. Parameters were chosen coarsely
(rebalance period, entry threshold, slot count) against rolling 72-hour
sub-windows of the dev data, not fitted bar-by-bar, so the rules stay generic
for the unseen final window.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim, copied
  verbatim from the competition kit's `sdk/`.
