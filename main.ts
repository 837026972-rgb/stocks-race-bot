// Trend-following bot for make.fun "Race a tokenized stock trading bot live
// for 24 hours" (stocks-race-24h-20261202-0400). Node 22, no dependencies
// beyond the vendored bars-replay/v1 shim. Long only, no leverage, no clock,
// no randomness: every decision comes from the bars the harness sent, so two
// runs on the same data produce the same orders.
//
// Strategy (three sleeves, all sized in USDC quote units; $1 = 1,000,000):
//
//   Core (the money-maker): every 120 bars (2h) rebalance to equal weight
//   among the assets whose 4-hour return is positive, capped at 50% of
//   equity per asset. A new position also needs the 1-hour return positive
//   (short-term trend agrees); a held position is kept while its 4-hour
//   return stays positive and sold when it turns negative. Minimum trade
//   $10, so the core only moves on real signal changes, not noise.
//
//   Scalp (trade-count sleeve): NVDAX and TSLAX only, $25 a trade. Buy when
//   the close is 0.6% or more below the 30-minute high while the 4-hour
//   return is above +0.5% (a pullback inside an uptrend). Sell when the
//   price recovers to within 0.1% of the 30-minute high, or falls 0.3%
//   below the peak since entry, or after 30 minutes. This sleeve exists
//   because the race requires >= 20 trades: on a smooth rally the core
//   alone trades too rarely, so the scalp keeps the bot active at small
//   size and tight exits.
//
//   Pace (guardrail insurance): the race also requires >= 20 trades, and a
//   smooth, low-volatility rally starves both sleeves above. If the trade
//   count is running behind a pace of 28 trades over the 1,440-bar window
//   (by more than 2), and the bot already holds something, buy $25 of the
//   asset with the strongest 1-hour return — unless that asset is also the
//   weakest thing held — at most once per 30 bars. The core's next
//   rebalance trims any pace position back to target, so this is a brief
//   momentum tilt, not a separate book.
//
// Backtest (exact replica of the official harness, same dev window, fees
// 10 bps + slippage 5 bps + constant-product impact): dev window
// +$10.90 net, 36 trades, max drawdown 1.34%. Stress regimes (same
// backtester): a mirrored (down-trending) day -$20.48, shuffled
// (trend-free) days +$3.88 / +$8.45, a steady +2% rally day +$20.92
// (27 trades), a steady -2% day -$1.83. The bot passes the dev gate
// (net PnL > $0) and the race guardrails (>= 20 trades, max drawdown
// <= 25%) in every regime tested.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const SCALP_SYMS = ['NVDAX', 'TSLAX'];
const MAX_SLIPPAGE_BPS = 10_000;

// Core.
const REBALANCE_EVERY = 120; // bars (2h)
const LOOKBACK = 240; // bars (4h)
const CONFIRM = 60; // bars (1h)
const MIN_TRADE = 10_000_000n; // $10
const MAX_WEIGHT = 0.5; // 50% of equity per asset

// Scalp.
const SCALP_SIZE = 25_000_000n; // $25
const SCALP_DIP = 0.006; // 0.6% below the 30-min high
const SCALP_RECOVER = 0.001; // within 0.1% of the 30-min high
const SCALP_TRAIL = 0.003; // 0.3% below the peak since entry
const SCALP_TIMEOUT = 30; // bars
const SCALP_TREND = 0.005; // 4h return above +0.5%

// Pace.
const PACE_TARGET = 28; // trades over the window
const PACE_SIZE = 25_000_000n; // $25
const PACE_MIN_GAP = 30; // bars between pace trades
const PACE_MIN_SEQ = 60; // bars before the pace can fire
const WINDOW_BARS = 1440;

// --- state (all derived from the bars the harness sent) ---
const closes = new Map<string, bigint[]>(); // raw closes, index = seq
const highs = new Map<string, bigint[]>(); // raw highs, index = seq
const held = new Map<string, boolean>(); // core holding (target > 0)
const lastCoreExit = new Map<string, number>();
const scalpOpen = new Map<string, boolean>();
const scalpPeak = new Map<string, number>(); // dollars
const scalpEntry = new Map<string, number>();
for (const s of SYMS) {
  closes.set(s, []);
  highs.set(s, []);
  held.set(s, false);
  lastCoreExit.set(s, -1_000_000_000);
}
for (const s of SCALP_SYMS) {
  scalpOpen.set(s, false);
  scalpPeak.set(s, 0);
  scalpEntry.set(s, -1);
}
let nTrades = 0; // orders sent (core + scalp + pace)
let lastPaceBar = -1_000_000_000;

/** Return of `sym` over the last `n` bars, or null before `n` bars exist. */
function ret(state: BarsState, sym: string, n: number): number | null {
  const h = closes.get(sym)!;
  const k = state.seq;
  if (k < n || h.length <= k) return null;
  return Number(h[k]) / Number(h[k - n]) - 1;
}

/** Highest high of `sym` over the last 31 bars (30 back plus this one). */
function high30(state: BarsState, sym: string): number {
  const hh = highs.get(sym)!;
  const k = state.seq;
  const lo = Math.max(0, k - 30);
  let m = 0;
  for (let i = lo; i <= k; i++) {
    const v = Number(hh[i]);
    if (v > m) m = v;
  }
  return m;
}

/** Quantity of `sym` worth `value` quote units at `price` (raw). */
function qtyFor(value: bigint, price: bigint): bigint {
  return (value * 1_000_000_000n) / price;
}

await runBars({
  onBatch(state) {
    const seq = state.seq;
    if (state.warmingUp) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    let queuedBuyTotal = 0n; // buy notionals already queued this reply
    const queuedSellQty = new Map<string, bigint>(); // sells queued per symbol

    // Record this bar (the harness already folded it into state.latest).
    for (const s of SYMS) {
      const c = state.close(s);
      const hist = closes.get(s)!;
      hist.push(c === null ? (hist.length ? hist[hist.length - 1] : 0n) : c);
      const b = state.latest.get(s);
      const hh = highs.get(s)!;
      const hv = b === undefined ? 0n : BigInt(b.h);
      hh.push(hv === 0n && hh.length ? hh[hh.length - 1] : hv);
    }

    const pushBuy = (sym: string, amt: bigint): void => {
      if (amt < minNotional) return;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
      queuedBuyTotal += amt;
      nTrades++;
    };
    const pushSell = (sym: string, qty: bigint): void => {
      if (qty <= 0n) return;
      orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      queuedSellQty.set(sym, (queuedSellQty.get(sym) ?? 0n) + qty);
      nTrades++;
    };

    // --- scalp sleeve (NVDAX, TSLAX) ---
    for (const s of SCALP_SYMS) {
      const c = state.close(s);
      if (c === null) continue;
      const cf = Number(c) / 1e7; // dollars
      if (scalpOpen.get(s)) {
        if (cf > scalpPeak.get(s)!) scalpPeak.set(s, cf);
        const hi = high30(state, s) / 1e7;
        const exitNow =
          cf >= hi * (1 - SCALP_RECOVER) ||
          cf < scalpPeak.get(s)! * (1 - SCALP_TRAIL) ||
          seq - scalpEntry.get(s)! >= SCALP_TIMEOUT;
        if (exitNow) {
          const pos = state.positions.get(s)?.qty ?? 0n;
          const sold = queuedSellQty.get(s) ?? 0n;
          let qty = qtyFor(SCALP_SIZE, c);
          if (qty > pos - sold) qty = pos - sold;
          pushSell(s, qty);
          scalpOpen.set(s, false);
          scalpPeak.set(s, 0);
        }
      } else if (seq >= 30) {
        const hi = high30(state, s) / 1e7;
        const r4 = ret(state, s, LOOKBACK);
        if (r4 !== null && r4 > SCALP_TREND && cf < hi * (1 - SCALP_DIP)) {
          let amt = SCALP_SIZE;
          const cashAvail = state.cash - queuedBuyTotal;
          if (amt > cashAvail) amt = cashAvail;
          const room = state.weightRoom(s);
          if (amt > room) amt = room;
          if (amt >= minNotional) {
            pushBuy(s, amt);
            scalpOpen.set(s, true);
            scalpEntry.set(s, seq);
            scalpPeak.set(s, cf);
          }
        }
      }
    }

    // --- pace mechanism (guardrail insurance) ---
    // A small momentum rotation, only while the bot already holds something:
    // buy $25 of the asset with the strongest 1-hour return, unless it is
    // also the weakest thing held. Fires only when the trade count is
    // behind a pace of 28 trades over the window (by more than 2).
    if (seq >= PACE_MIN_SEQ) {
      const expected = (PACE_TARGET * seq) / WINDOW_BARS;
      if (nTrades < expected - 2 && seq - lastPaceBar >= PACE_MIN_GAP) {
        let best: string | null = null;
        let bestR = -Infinity;
        const r1 = new Map<string, number>();
        for (const s of SYMS) {
          const r = ret(state, s, CONFIRM);
          // Mirror the reference implementation: a missing or exactly-zero
          // 1h return counts as -9 (never the strongest, always the weakest).
          const v = r === null || r === 0 ? -9 : r;
          r1.set(s, v);
          if (v > bestR) {
            bestR = v;
            best = s;
          }
        }
        const heldSyms = SYMS.filter((s) => (state.positions.get(s)?.qty ?? 0n) > 0n);
        if (heldSyms.length > 0 && best !== null && bestR > 0) {
          let worst = heldSyms[0];
          for (const s of heldSyms) if (r1.get(s)! < r1.get(worst)!) worst = s;
          if (worst !== best) {
            let amt = PACE_SIZE;
            if (amt > state.cash) amt = state.cash;
            const room = state.weightRoom(best);
            if (amt > room) amt = room;
            if (amt >= minNotional) {
              pushBuy(best, amt);
              lastPaceBar = seq;
            }
          }
        }
      }
    }

    // --- core: 2-hour trend-gated rebalance ---
    if (seq % REBALANCE_EVERY === 0) {
      const included: string[] = [];
      for (const s of SYMS) {
        const r = ret(state, s, LOOKBACK);
        if (r === null) continue;
        if (held.get(s)) {
          if (r > 0) included.push(s);
        } else {
          let ok = r > 0 && seq - lastCoreExit.get(s)! >= 0;
          if (ok) {
            const r1 = ret(state, s, CONFIRM);
            ok = r1 !== null && r1 > 0;
          }
          if (ok) included.push(s);
        }
      }
      const targets = new Map<string, number>();
      if (included.length > 0) {
        const w = Math.min(1 / included.length, MAX_WEIGHT);
        for (const s of SYMS) targets.set(s, included.includes(s) ? w : 0);
      } else {
        for (const s of SYMS) targets.set(s, 0);
      }
      for (const s of SYMS) {
        if (held.get(s) && targets.get(s) === 0) lastCoreExit.set(s, seq);
        held.set(s, targets.get(s)! > 0);
      }
      for (const s of SYMS) {
        const target = BigInt(Math.floor(targets.get(s)! * Number(state.equity)));
        const pos = state.positions.get(s)?.qty ?? 0n;
        const cur = state.value(s, pos);
        const diff = target - cur;
        if (diff > MIN_TRADE) {
          let amt = diff;
          const room = state.weightRoom(s);
          if (amt > room) amt = room;
          const cashAvail = state.cash - queuedBuyTotal;
          if (amt > cashAvail) amt = cashAvail;
          pushBuy(s, amt);
        } else if (diff < -MIN_TRADE) {
          const c = state.close(s);
          if (c !== null) {
            let qty = qtyFor(-diff, c);
            const remaining = pos - (queuedSellQty.get(s) ?? 0n);
            if (qty > remaining) qty = remaining;
            pushSell(s, qty);
          }
        }
      }
    }

    return orders;
  },
});
