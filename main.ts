// Ridge Rider — a risk-controlled cbBTC bot for the make.fun 24h BTC race.
//
// Two engines share one book:
//  1. Dip lots: buy $125 slices when the close sits at least 22 bps under its
//     60-bar average, spaced 8 bars apart, at most 5 open. Each lot arms a
//     trailing exit after +50 bps (sells on an 80 bps retrace from its peak),
//     takes profit outright at +160 bps, stops at -200 bps, and times out
//     after 260 bars. In a confirmed downtrend (below the 240-bar average
//     with a 240-bar return under -100 bps) lots pause entirely, except a
//     single $50 deep-dip lot at -120 bps or deeper.
//  2. Trend leg: when the 240-bar return is at least +90 bps and price holds
//     above its 240-bar average, buy a $300 leg and ride it with a 140 bps
//     trailing stop, a -90 bps hard stop, and a 360-bar time stop.
//
// Guards: if equity falls 2.5% below its peak while under the $1,000 start,
// flatten and stop for the rest of the window. A bounded $100 probe late in
// the window guarantees at least one trade. No entries after bar 1380.
// All decisions use integer basis-point math on closes already received:
// no clock, no randomness, no network — two runs on the same bars agree.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MICRO = 1_000_000n; // quote units per USDC

// Dip-lot engine
const LOT_USD = 125n;
const DEEP_LOT_USD = 50n;
const MAX_LOTS = 5;
const BUY_GAP = 8;
const DIP_DEV_BPS = 22n;
const DEEP_DEV_BPS = 80n;
const SLOPE_FLOOR_BPS = 5n;
const ARM_BPS = 50n;
const LOT_TRAIL_BPS = 80n;
const TP_CAP_BPS = 160n;
const LOT_STOP_BPS = 200n;
const LOT_TTL = 260;

// Trend-leg engine
const LEG_USD = 300n;
const LEG_R240_BPS = 90n;
const LEG_TRAIL_BPS = 140n;
const LEG_STOP_BPS = 90n;
const LEG_TTL = 360;

// Guards and pacing
const DD_GUARD_BPS = 250n;
const LAST_ENTRY_BAR = 1380;
const PROBE_BAR = 1100;
const FORCED_BAR = 1300;
const SLIP_BPS = 150;
const HALT_SLIP_BPS = 300;

interface Lot {
  id: number;
  qty: bigint;
  entry: bigint;
  bar: number;
  peak: bigint;
  armed: boolean;
}

interface Leg {
  qty: bigint;
  entry: bigint;
  bar: number;
  peak: bigint;
}

const closes: bigint[] = [];
let lots: Lot[] = [];
let leg: Leg | null = null;
let nextLotId = 1;
let lastBuyBar = -100;
let traded = false;
let halted = false;
let peakEquity = 0n;
let startEquity = 0n;
// client_id -> what a fill of it means
const pending = new Map<string, { kind: 'lot' | 'leg' | 'sell-lot' | 'sell-leg' | 'halt'; lotId?: number }>();

function sma(n: number): bigint | null {
  if (closes.length < n) return null;
  let s = 0n;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i]!;
  return s / BigInt(n);
}

function bpsChange(now: bigint, then: bigint): bigint {
  return ((now - then) * 10_000n) / then;
}

await runBars({
  onHello(state) {
    startEquity = state.equity;
    peakEquity = state.equity;
  },
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    const k = batch.seq - state.warmupBars;

    // Fold in fills from the previous reply.
    for (const f of batch.fills) {
      const tag = pending.get(f.client_id);
      if (!tag) continue;
      pending.delete(f.client_id);
      if (f.status !== 'filled') continue;
      traded = true;
      if (f.side === 'buy' && tag.kind === 'leg') {
        leg = { qty: BigInt(f.qty), entry: BigInt(f.price), bar: k, peak: close };
      } else if (f.side === 'buy' && tag.kind === 'lot') {
        lots.push({ id: nextLotId++, qty: BigInt(f.qty), entry: BigInt(f.price), bar: k, peak: close, armed: false });
      } else if (f.side === 'sell' && tag.kind === 'sell-leg') {
        leg = null;
      } else if (f.side === 'sell' && tag.kind === 'sell-lot') {
        lots = lots.filter((l) => l.id !== tag.lotId);
      }
    }

    if (state.warmingUp) return [];

    const equity = state.equity;
    if (equity > peakEquity) peakEquity = equity;
    const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;

    // Drawdown guard: preserve capital once the window has turned against us.
    if (!halted && equity < startEquity && equity * 10_000n < peakEquity * (10_000n - DD_GUARD_BPS)) {
      halted = true;
    }
    if (halted) {
      lots = [];
      leg = null;
      if (heldQty > 0n) {
        const id = state.clientId();
        pending.set(id, { kind: 'halt' });
        return [{ side: 'sell', client_id: id, symbol: SYMBOL, qty: heldQty, max_slippage_bps: HALT_SLIP_BPS }];
      }
      return [];
    }

    const s60 = sma(60);
    const s240 = sma(240);

    // Exits first: one side per bar keeps the book simple and avoids a sell
    // being asked to fund a buy in the same reply.
    for (const lot of lots) {
      if (close > lot.peak) lot.peak = close;
      const chg = bpsChange(close, lot.entry);
      if (chg >= ARM_BPS) lot.armed = true;
      const trail = bpsChange(close, lot.peak);
      if (chg <= -LOT_STOP_BPS || chg >= TP_CAP_BPS || (lot.armed && trail <= -LOT_TRAIL_BPS) || k - lot.bar >= LOT_TTL) {
        const id = state.clientId();
        pending.set(id, { kind: 'sell-lot', lotId: lot.id });
        return [{ side: 'sell', client_id: id, symbol: SYMBOL, qty: lot.qty, max_slippage_bps: SLIP_BPS }];
      }
    }
    if (leg) {
      if (close > leg.peak) leg.peak = close;
      const chg = bpsChange(close, leg.entry);
      const trail = bpsChange(close, leg.peak);
      if (chg <= -LEG_STOP_BPS || trail <= -LEG_TRAIL_BPS || k - leg.bar >= LEG_TTL) {
        const id = state.clientId();
        pending.set(id, { kind: 'sell-leg' });
        return [{ side: 'sell', client_id: id, symbol: SYMBOL, qty: leg.qty, max_slippage_bps: SLIP_BPS }];
      }
    }

    if (k >= LAST_ENTRY_BAR) return [];

    // Trend leg entry: a confirmed 4-hour uptrend still holding its average.
    if (!leg && s240 !== null && closes.length > 240) {
      const r240 = bpsChange(close, closes[closes.length - 241]!);
      if (r240 >= LEG_R240_BPS && close > s240 && state.cash >= LEG_USD * MICRO) {
        const id = state.clientId();
        pending.set(id, { kind: 'leg' });
        return [{ side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: LEG_USD * MICRO, max_slippage_bps: SLIP_BPS }];
      }
    }

    // Dip lots against the 60-bar average.
    if (s60 !== null && lots.length < MAX_LOTS && k - lastBuyBar >= BUY_GAP) {
      const dev = bpsChange(close, s60);
      let slopeOk = true;
      if (closes.length >= 90) {
        let prev = 0n;
        for (let i = closes.length - 90; i < closes.length - 30; i++) prev += closes[i]!;
        const s60Prev = prev / 60n;
        const slope = bpsChange(s60, s60Prev);
        slopeOk = slope >= -SLOPE_FLOOR_BPS || dev <= -DEEP_DEV_BPS;
      }
      if (dev <= -DIP_DEV_BPS && slopeOk) {
        let usd = LOT_USD;
        // Confirmed downtrend: stand aside, except one small deep-dip lot.
        if (s240 !== null && closes.length > 240) {
          const r240 = bpsChange(close, closes[closes.length - 241]!);
          if (close < s240 && r240 <= -100n) {
            if (dev > -120n) usd = 0n;
            else usd = DEEP_LOT_USD;
          } else if (close * 1000n < s240 * 998n && dev > -DEEP_DEV_BPS) {
            usd = LOT_USD / 2n;
          }
        }
        if (usd > 0n && state.cash >= usd * MICRO) {
          lastBuyBar = k;
          const id = state.clientId();
          pending.set(id, { kind: 'lot' });
          return [{ side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: usd * MICRO, max_slippage_bps: SLIP_BPS }];
        }
      }
    }

    // Pace keeper: guarantee the at-least-one-trade guardrail at bounded cost.
    if (!traded && k >= PROBE_BAR && s60 !== null) {
      const dev = bpsChange(close, s60);
      if (dev <= -10n || k >= FORCED_BAR) {
        lastBuyBar = k;
        const id = state.clientId();
        pending.set(id, { kind: 'lot' });
        return [{ side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: 100n * MICRO, max_slippage_bps: 200 }];
      }
    }
    return [];
  },
});
