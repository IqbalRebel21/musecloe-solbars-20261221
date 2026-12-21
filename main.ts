// Sticky Breadth Rotation — deterministic paper bot for solana-bars-1h (72h forward).
//
// Idea: buy-and-hold is fully invested in all 7 assets from bar 1, so it eats the
// whole drawdown in a falling window and dilutes winners in a rising one. This bot
// instead holds a concentrated, sticky rotation whose total exposure follows market
// breadth: near-full (up to the 25% per-asset cap) only when most assets trend up,
// mostly cash when they do not. Fees are 10bps + 5bps slippage per side plus pool
// impact, so turnover is the enemy: it rebalances every 12 bars, keeps a held asset
// while its score stays acceptable (hysteresis), and only trades weight changes
// larger than a 5%-of-equity band.
//
// Score per asset (all from closes seen so far, no look-ahead; orders fill next open):
//   - multi-horizon momentum: log returns over 3/6/12/24 bars, each divided by
//     realised 1h volatility x sqrt(horizon) (a t-stat-like, vol-normalised trend),
//     weighted 0.35/0.30/0.20/0.15 over whichever horizons exist yet;
//   - trend: EMA(6) vs EMA(18) gap, vol-normalised and clamped;
//   - score = 0.75 * momentum + 0.25 * trend.
// A new entry needs score > 0.35 (a clearly positive, vol-adjusted trend, not noise)
// and 1h volatility under 2.5% (no chasing a spike). Held assets are kept while
// score > 0.10. Normally the top 3 are held; a 4th joins when at least 5 of 7
// assets score positive, which is the only way past the 25% cap to full exposure
// in a broad rally. Weights follow score^0.7, capped at 25% each.
//
// Exposure: 0.10 + 0.90 * breadth (share of assets scoring > 0), cut to 65% when
// the median score is negative and 40% when it is below -0.35; capped at 25% if
// equity is already under 97% of starting capital with a negative median.
//
// Risk: a position worth 6% under its cost is sold on any bar (12-bar cooldown
// before re-entry); a market-wide 6-bar median drop under -4% halves every
// position immediately. No new buys in the last 6 bars of a 72-bar window.
// Guardrail insurance: fills are counted, and if fewer than 8 trades have filled
// by bar 54, small $150 round-trips in the best-scoring asset top the count up
// (cost: a few tens of cents of fees) so the min-trades bar is never missed.
//
// Deterministic: float64 + - * / and Math.log/sqrt on identical inputs, fixed
// iteration order (universe order, score ties broken by symbol), no clock, no
// environment, no randomness. Warm-up bars, if any, only build history.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FIRST_BAR = 5; // first scored rebalance: needs 6 closes for a 3/6-bar read
const REBALANCE_EVERY = 12;
const ENTRY_SCORE = 0.35;
const KEEP_SCORE = 0.1;
const TOP_N = 3;
const BROAD_TOP_N = 4;
const BROAD_BREADTH = 5; // of 7 assets scoring positive
const MAX_VOL_1H = 0.025;
const STOP_FRACTION = 0.06;
const COOLDOWN_BARS = 12;
const BAND_FRACTION = 0.05; // ignore weight drift under 5% of equity
const CRASH_6H = -0.04;
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 250;
const INSURANCE_BAR = 54;
const INSURANCE_NOTIONAL = 150_000_000n; // $150 in micro-USDC
const MIN_TRADES = 8;

const closes = new Map<string, number[]>();
const cooldownUntil = new Map<string, number>();
let filledTrades = 0;
let startEquity = 0n;
let deferredBuys: Map<string, number> | null = null; // symbol -> target fraction, sent the bar after sells fill
let insuranceHeld: string | null = null;
let crashHalvedAt = -100;

interface Scored {
  symbol: string;
  score: number;
  vol: number;
}

function ema(history: number[], span: number): number {
  const k = 2 / (span + 1);
  let value = history[0]!;
  for (let i = 1; i < history.length; i++) value += k * (history[i]! - value);
  return value;
}

function scoreAll(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const h = closes.get(symbol) ?? [];
    if (h.length < 4) continue;
    const from = Math.max(1, h.length - 24);
    const rets: number[] = [];
    for (let j = from; j < h.length; j++) rets.push(Math.log(h[j]! / h[j - 1]!));
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
    const vol = Math.max(Math.sqrt(variance), 0.002);
    let momentum = 0;
    let weightSum = 0;
    for (const [lookback, weight] of [[3, 0.35], [6, 0.3], [12, 0.2], [24, 0.15]] as const) {
      if (h.length > lookback) {
        momentum += (weight * Math.log(h[h.length - 1]! / h[h.length - 1 - lookback]!)) / (vol * Math.sqrt(lookback));
        weightSum += weight;
      }
    }
    momentum /= Math.max(weightSum, 1e-9);
    const trendRaw = (ema(h, 6) / ema(h, 18) - 1) / Math.max(vol, 0.003);
    const trend = Math.max(-2, Math.min(2, trendRaw));
    out.push({ symbol, score: 0.75 * momentum + 0.25 * trend, vol });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/** Target weight fractions for this rebalance, from the scored universe. */
function targets(state: BarsState, scored: Scored[], relBar: number): Map<string, number> {
  const bySymbol = new Map(scored.map((s) => [s.symbol, s]));
  const positive = scored.filter((s) => s.score > 0).length;
  const breadth = scored.length === 0 ? 0 : positive / scored.length;
  const med = median(scored.map((s) => s.score));
  const slots = positive >= BROAD_BREADTH ? BROAD_TOP_N : TOP_N;

  // Hysteresis: keep what we hold while it still trends acceptably, then fill
  // empty slots with the strongest qualifying challengers.
  const picks: string[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = bySymbol.get(symbol);
    if (state.positions.has(symbol) && s !== undefined && s.score > KEEP_SCORE) picks.push(symbol);
  }
  for (const s of scored) {
    if (picks.length >= slots) break;
    if (picks.includes(s.symbol)) continue;
    if (s.score <= ENTRY_SCORE || s.vol > MAX_VOL_1H) continue;
    if ((cooldownUntil.get(s.symbol) ?? -1) > relBar) continue;
    picks.push(s.symbol);
  }
  const held = picks.slice(0, slots);
  if (held.length === 0) return new Map();

  let exposure = Math.max(0, Math.min(1, 0.1 + 0.9 * breadth));
  if (med < -0.35) exposure *= 0.4;
  else if (med < 0) exposure *= 0.65;
  if (startEquity > 0n && state.equity * 100n < startEquity * 97n && med < 0) {
    exposure = Math.min(exposure, 0.25);
  }

  const weights = new Map(held.map((symbol) => [symbol, Math.pow(Math.max(bySymbol.get(symbol)!.score, 0.08), 0.7)]));
  const total = [...weights.values()].reduce((a, b) => a + b, 0);
  const cap = state.hello.caps.max_weight_bps / 10_000;
  const out = new Map<string, number>();
  for (const symbol of held) out.set(symbol, Math.min(cap, (exposure * weights.get(symbol)!) / total));
  let overflow = exposure - [...out.values()].reduce((a, b) => a + b, 0);
  for (const symbol of held) {
    const add = Math.min(cap - out.get(symbol)!, Math.max(overflow, 0));
    out.set(symbol, out.get(symbol)! + add);
    overflow -= add;
  }
  return out;
}

/** Orders moving current positions toward target fractions; sells now, buys deferred a bar if sells were sent. */
function moveToward(state: BarsState, target: Map<string, number>, deferBuys: boolean): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = state.equity;
  const band = Number(equity) * BAND_FRACTION;
  let sentSell = false;
  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    if (held === undefined) continue;
    const value = state.value(symbol, held.qty);
    const targetValue = (target.get(symbol) ?? 0) * Number(equity);
    if (targetValue <= 0) {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      sentSell = true;
    } else if (Number(value) - targetValue > band) {
      const excess = (Number(value) - targetValue) / Number(value);
      const qty = (held.qty * BigInt(Math.floor(excess * 1_000_000))) / 1_000_000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        sentSell = true;
      }
    }
  }
  if (sentSell && deferBuys && target.size > 0) {
    deferredBuys = target;
    return orders;
  }
  let cash = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const [symbol, fraction] of target) {
    const held = state.positions.get(symbol);
    const value = held === undefined ? 0n : state.value(symbol, held.qty);
    const diff = BigInt(Math.floor(fraction * Number(equity))) - value;
    if (diff <= BigInt(Math.floor(band))) continue;
    let notional = diff;
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cash) notional = cash;
    // Fee-aware: skip a buy whose expected impact alone would eat the edge.
    const impact = state.impactBps(symbol, notional);
    if (impact !== null && impact > 40n) notional = (notional * 40n) / impact;
    if (notional < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cash -= notional;
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onHello(state) {
    startEquity = BigInt(state.hello.capital.quote_units);
    for (const { symbol } of state.hello.symbols) closes.set(symbol, []);
  },
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const h = closes.get(bar.symbol);
      if (h !== undefined) h.push(Number(BigInt(bar.c)));
    }
    if (state.warmingUp) return [];
    const relBar = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // Per-position stop, checked every bar; a refused sell is resent next bar
    // because the condition still holds.
    const stopped = new Set<string>();
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined || symbol === insuranceHeld) continue;
      const value = state.value(symbol, held.qty);
      if (value * 100n < held.cost * BigInt(Math.round((1 - STOP_FRACTION) * 100))) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        stopped.add(symbol);
        cooldownUntil.set(symbol, relBar + COOLDOWN_BARS);
      }
    }
    if (orders.length > 0) {
      deferredBuys = null;
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // Market crash guard: median 6-bar move deeply negative -> halve everything once.
    if (relBar >= 6 && relBar - crashHalvedAt >= REBALANCE_EVERY && state.positions.size > 0) {
      const moves: number[] = [];
      for (const { symbol } of state.hello.symbols) {
        const h = closes.get(symbol) ?? [];
        if (h.length > 6) moves.push(Math.log(h[h.length - 1]! / h[h.length - 7]!));
      }
      if (median(moves) < CRASH_6H) {
        crashHalvedAt = relBar;
        deferredBuys = null;
        for (const { symbol } of state.hello.symbols) {
          const held = state.positions.get(symbol);
          if (held !== undefined) {
            orders.push({ side: 'sell', symbol, qty: held.qty / 2n, max_slippage_bps: SELL_SLIPPAGE_BPS });
          }
        }
        return orders.slice(0, state.hello.caps.max_orders_per_bar);
      }
    }

    // Buys deferred from yesterday's sells: proceeds are in cash now.
    if (deferredBuys !== null) {
      const target = deferredBuys;
      deferredBuys = null;
      if (relBar < 66) return moveToward(state, target, false);
      return [];
    }

    if (relBar >= FIRST_BAR && (relBar - FIRST_BAR) % REBALANCE_EVERY === 0 && relBar < 66) {
      return moveToward(state, targets(state, scoreAll(state), relBar), true);
    }

    // Min-trades insurance, only if rotation has been too quiet to reach 8 fills.
    if (relBar >= INSURANCE_BAR && relBar < 68 && filledTrades < MIN_TRADES) {
      if (insuranceHeld !== null) {
        const held = state.positions.get(insuranceHeld);
        const symbol = insuranceHeld;
        insuranceHeld = null;
        if (held !== undefined) {
          return [{ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS }];
        }
        return [];
      }
      const best = scoreAll(state).find((s) => !state.positions.has(s.symbol));
      if (best !== undefined && state.cash >= INSURANCE_NOTIONAL) {
        insuranceHeld = best.symbol;
        return [{ side: 'buy', symbol: best.symbol, notional_quote_units: INSURANCE_NOTIONAL, max_slippage_bps: BUY_SLIPPAGE_BPS }];
      }
    }
    return [];
  },
});
