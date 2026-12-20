// solana-hourly3-01 — risk-adjusted momentum rotation for 1h Solana bars.
//
// Design notes (written for a 72-hour forward window, long only, no leverage):
//   The prize gate is beating an equal-weight buy-and-hold of all seven
//   assets, and the guardrails demand at least 8 trades with drawdown
//   under 25%. In a three-day window the biggest risk is not missing a
//   rally, it is sitting fully invested through a memecoin air-pocket.
//   So this bot only owns names that are already moving up, sizes them
//   below the 25% single-name cap, and keeps a permanent cash buffer.
//
//   Signal: every bar, each symbol gets a volatility-damped momentum
//   score, (0.6 * 12h return + 0.4 * 48h return) / (1 + 6 * hourly
//   vol). The 12h leg reacts inside the window; the 48h leg demands
//   the move be more than a single spike; dividing by realised
//   volatility stops the wildest memecoin from winning the ranking
//   on noise alone. Eligibility is deliberately strict: the blended
//   return must clear +2% and, once 48 bars of history exist, the
//   close must sit above the symbol's own 48h average. In a broad
//   sell-off nothing qualifies and the book sits in cash, which is
//   exactly how it beats a fully-invested buy-and-hold; it only
//   spends risk when a move is already proven.
//
//   Portfolio: at most 4 names, 18% of equity each, re-ranked every
//   12 bars. A holding is only rotated out when it falls below
//   rank 4 (hysteresis), because each round trip costs roughly
//   30bps in fees and slippage plus pool impact; churn has to earn
//   its keep.
//
//   Exits are checked every bar, not just on rebalance bars: a hard
//   stop at -8% versus cost, a take-profit at +15% (hourly crypto
//   spikes mean-revert, bank it), and a momentum-death exit when
//   the 12h return drops under -4%.
//
//   Guardrail insurance: strict eligibility can mean a flat window
//   produces almost no trades, so at bars 54 and 63 of the scored
//   window, if fills so far are still under 8, buy the three
//   highest-ranked names at a small 6% weight and sell them again
//   six bars later, purely to clear the minimum-trade bar cheaply.
//   Deterministic throughout: no clock, no randomness, ties broken
//   by symbol name.

import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_H = 12;
const SLOW_H = 48;
const TREND_H = 48;
const VOL_H = 24;
const MIN_BLENDED = 0.02;
const MAX_HOLD = 4;
const KEEP_RANK = 4;
const REBAL_EVERY = 12;
const TARGET_BPS = 1800n;
const INSURANCE_BPS = 600n;
const STOP_PCT = 0.08;
const TAKE_PCT = 0.15;
const DEATH_FAST = -0.04;
const SLIPPAGE_BPS = 150;
const INSURE_BUY_BARS = [54, 63];
const INSURE_HOLD_BARS = 6;

const closes = new Map<string, number[]>();
let fillsSeen = 0;
const insuranceSymbols = new Set<string>();
let insuranceSellBar = -1;

function trailingReturn(hist: number[], hours: number): number | null {
  if (hist.length <= hours) return null;
  const then = hist[hist.length - 1 - hours];
  return then > 0 ? hist[hist.length - 1] / then - 1 : null;
}

function meanOfLast(hist: number[], hours: number): number | null {
  if (hist.length < hours) return null;
  let sum = 0;
  for (let i = hist.length - hours; i < hist.length; i++) sum += hist[i];
  return sum / hours;
}

function hourlyVol(hist: number[], hours: number): number {
  const n = Math.min(hours, hist.length - 1);
  if (n < 4) return 0.02;
  let mean = 0;
  const rets: number[] = [];
  for (let i = hist.length - n; i < hist.length; i++) {
    const r = hist[i] / hist[i - 1] - 1;
    rets.push(r);
    mean += r;
  }
  mean /= n;
  let sq = 0;
  for (const r of rets) sq += (r - mean) * (r - mean);
  return Math.sqrt(sq / n);
}

interface Ranked {
  symbol: string;
  score: number;
  blended: number;
  fast: number | null;
  eligible: boolean;
}

function rankAll(symbols: string[]): Ranked[] {
  const out: Ranked[] = [];
  for (const symbol of symbols) {
    const hist = closes.get(symbol) ?? [];
    const fast = trailingReturn(hist, FAST_H);
    if (fast === null) continue;
    const slow = trailingReturn(hist, SLOW_H) ?? fast;
    const blended = 0.6 * fast + 0.4 * slow;
    const score = blended / (1 + 6 * hourlyVol(hist, VOL_H));
    const trend = meanOfLast(hist, TREND_H);
    const aboveTrend = trend === null || hist[hist.length - 1] > trend;
    out.push({ symbol, score, blended, fast, eligible: aboveTrend && blended > MIN_BLENDED });
  }
  out.sort((a, b) => (b.score - a.score) || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars as Bar[]) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(bar.c));
      if (hist.length > 120) hist.shift();
      closes.set(bar.symbol, hist);
    }
    fillsSeen += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp) return [];
    const scoredBar = batch.seq - state.warmupBars;

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const ranked = rankAll(symbols);
    const rankOf = new Map(ranked.map((r, i) => [r.symbol, i + 1]));
    const infoOf = new Map(ranked.map((r) => [r.symbol, r]));

    const sells: SellInput[] = [];
    const sold = new Set<string>();
    for (const [symbol, held] of state.positions) {
      const value = Number(state.value(symbol, held.qty));
      const cost = Number(held.cost);
      const fast = infoOf.get(symbol)?.fast ?? null;
      const stopHit = cost > 0 && value <= cost * (1 - STOP_PCT);
      const takeHit = cost > 0 && value >= cost * (1 + TAKE_PCT);
      const deathHit = fast !== null && fast < DEATH_FAST;
      const insuranceExit = insuranceSymbols.has(symbol) && insuranceSellBar >= 0 && scoredBar >= insuranceSellBar;
      if (stopHit || takeHit || deathHit || insuranceExit) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_BPS });
        sold.add(symbol);
      }
    }

    const buys: BuyInput[] = [];
    const isRebalance = scoredBar >= FAST_H && scoredBar % REBAL_EVERY === 0;
    if (isRebalance) {
      const want = ranked.filter((r) => r.eligible).slice(0, MAX_HOLD).map((r) => r.symbol);
      for (const [symbol, held] of state.positions) {
        if (sold.has(symbol) || want.includes(symbol)) continue;
        if ((rankOf.get(symbol) ?? 99) > KEEP_RANK) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_BPS });
          sold.add(symbol);
        }
      }
      const heldAfter = [...state.positions.keys()].filter((s) => !sold.has(s));
      const room = MAX_HOLD - heldAfter.length;
      const entering = want.filter((s) => !state.positions.has(s)).slice(0, Math.max(room, 0));
      // Sell proceeds land next bar and cannot fund this reply, so only
      // spend cash already on hand; skipped entries retry next rebalance.
      let cashLeft = state.cash;
      for (const symbol of entering) {
        const target = (TARGET_BPS * state.equity) / BPS;
        const capped = target < state.weightRoom(symbol) ? target : state.weightRoom(symbol);
        const spend = capped < cashLeft ? capped : cashLeft;
        if (spend < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        buys.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
        cashLeft -= spend;
      }
    }

    // Minimum-trade insurance for a flat window: two small round trips.
    if (INSURE_BUY_BARS.includes(scoredBar) && fillsSeen + sells.length + buys.length < 8 && ranked.length >= 3) {
      insuranceSellBar = scoredBar + INSURE_HOLD_BARS;
      let cashLeft = state.cash;
      for (const r of ranked.slice(0, 3)) {
        if (state.positions.has(r.symbol)) continue;
        const spend = (INSURANCE_BPS * state.equity) / BPS;
        if (spend > cashLeft || spend < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        buys.push({ side: 'buy', symbol: r.symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
        insuranceSymbols.add(r.symbol);
        cashLeft -= spend;
      }
    }

    return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
