// Trend-hold bot with a pace backstop, for the 4-hour bars-replay race.
//
// Design (chosen from dev-window backtests against the exact fill model —
// 4 bps fee, 2 bps slippage, constant-product impact vs the fill bar's open
// depth; see the strategy notes in the README):
//
// - The tape's 1-minute returns carry no exploitable linear edge: every
//   signal's conditional expectation sits below the ~15-25 bps round-trip
//   cost. What pays is exposure to drift; what kills is churn. So the bot
//   holds a large core position while a slow EMA spread is positive and
//   otherwise stays in cash, moving in slices so entries/exits are gradual.
// - The race guardrail needs >= 20 filled orders inside 240 bars. A pace
//   backstop therefore keeps a cadence of small $105 slice round-trips
//   (12 fills per trailing 100 bars) while the first 240 bars of any run
//   are active, then falls almost silent so the holding phase stops paying
//   rotation costs. On the 1,440-bar dev window that bounds the pace cost
//   to the opening phase plus a near-zero late cadence; on the 240-bar race
//   window the pace is active the whole way through, so the guardrail is
//   met even on a tape where the trend core never fires.
// - A 6% equity drawdown stop flattens the position and ends trading: it
//   keeps the run far inside the 25% max-drawdown guardrail.
//
// Deterministic: float64 EMA arithmetic only, no clock, no randomness.

import { runBars, type Batch, type Order, type State } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MICRO = 1_000_000; // quote units per USDC (capital quote_scale is 6)

// Locked parameters (dev-window plateau centre, robust to +-25% changes).
const FAST = 45; // fast EMA length, bars
const SLOW = 180; // slow EMA length, bars
const DEAD = 0.0004; // EMA spread deadband, 4 bps of price
const TARGET = 0.95; // core position target, fraction of equity
const SLICES = 7; // slices per entry/exit transition
const ACTIVE_BARS = 240; // pace phase length, bars (the race window's length)
const PACE_MIN = 12; // fills wanted per trailing 100 bars while active
const PACE_WINDOW = 100;
const LATE_PACE_MIN = 1; // fills wanted per trailing 200 bars afterwards
const LATE_PACE_WINDOW = 200;
const PACE_SLICE = 105; // USDC per pace rotation leg (minimum is 100)
const PACE_GAP = 2; // bars between a pace leg and its closing leg
const PACE_START = 30; // first bar the pace backstop may fire
const DD_STOP = 0.06; // equity drawdown stop, fraction of peak equity
const DUST = 5; // position value under this (USDC) counts as flat
const SLIPPAGE_BPS = 100; // per-order fill guard, measured from latest close

let barsSeen = 0;
let emaFast = 0;
let emaSlow = 0;
let seeded = false;
let mode = 0; // 0 = flat target, 1 = long target
let transLeft = 0; // transition slices still to send
let stopped = false;
let peakEquity = 0;
let paceState = 0; // 0 idle, 1 pace slice held (close it), 2 pace slice sold (rebuy it)
let paceBar = -1;
const fillBars: number[] = []; // bar index of each confirmed own fill
const pendingKind = new Map<string, 'pace' | 'core'>();

function dollars(units: bigint): number {
  return Number(units) / MICRO;
}

/** Quote value (USDC) of the current position at the latest close. */
function positionValue(state: State): number {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined || pos.qty === 0n) return 0;
  return dollars(state.value(SYMBOL, pos.qty));
}

/** Convert a USDC value at the latest close into a raw quantity (bigint). */
function qtyForValue(state: State, valueUsdc: number): bigint {
  const pos = state.positions.get(SYMBOL);
  const held = pos === undefined ? 0n : pos.qty;
  if (held === 0n) return 0n;
  const heldValue = state.value(SYMBOL, held);
  if (heldValue <= 0n) return 0n;
  const want = BigInt(Math.round(valueUsdc * MICRO));
  const qty = (want * held) / heldValue;
  return qty > held ? held : qty;
}

function recentFills(window: number): number {
  const cutoff = barsSeen - window;
  let n = 0;
  for (const b of fillBars) if (b > cutoff) n += 1;
  return n;
}

function buyOrder(state: State, usdc: number, kind: 'pace' | 'core'): Order {
  const id = state.clientId();
  pendingKind.set(id, kind);
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: BigInt(Math.round(usdc * MICRO)),
    max_slippage_bps: SLIPPAGE_BPS,
    client_id: id,
  };
}

function sellOrder(state: State, qty: bigint, kind: 'pace' | 'core'): Order {
  const id = state.clientId();
  pendingKind.set(id, kind);
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SLIPPAGE_BPS, client_id: id };
}

/** Fold this batch's fills into the pace ledger; a rejected pace leg frees the rotator. */
function reconcile(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) continue; // the replay's own flatten fills
    if (f.status === 'filled') {
      fillBars.push(barsSeen);
    } else if (f.status === 'rejected' && pendingKind.get(f.client_id) === 'pace') {
      paceState = 0;
    }
    pendingKind.delete(f.client_id);
  }
}

function onBatch(state: State, batch: Batch): Order[] {
  reconcile(batch);
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  barsSeen += 1;
  const close = Number(bar.c);
  if (!seeded) {
    emaFast = close;
    emaSlow = close;
    seeded = true;
  } else {
    emaFast += (2 / (FAST + 1)) * (close - emaFast);
    emaSlow += (2 / (SLOW + 1)) * (close - emaSlow);
  }
  if (state.warmingUp || stopped) return [];

  const equity = dollars(state.equity);
  const cash = dollars(state.cash);
  const posVal = positionValue(state);
  const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (equity > peakEquity) peakEquity = equity;
  const minNotional = dollars(BigInt(state.hello.fees.min_notional_quote_units));

  // Drawdown stop: flatten everything and stop trading for the run.
  if (heldQty > 0n && peakEquity > 0 && equity <= peakEquity * (1 - DD_STOP)) {
    stopped = true;
    mode = 0;
    transLeft = 0;
    paceState = 0;
    return [sellOrder(state, heldQty, 'core')];
  }

  // Pace rotator lifecycle (state-isolated: while a pace leg is open, only
  // its closing leg is considered).
  if (paceState === 1 && barsSeen - paceBar >= PACE_GAP && heldQty > 0n) {
    paceState = 0;
    if (posVal <= PACE_SLICE + minNotional) return [sellOrder(state, heldQty, 'pace')];
    return [sellOrder(state, qtyForValue(state, PACE_SLICE), 'pace')];
  }
  if (paceState === 2 && barsSeen - paceBar >= PACE_GAP) {
    paceState = 0;
    const n = Math.min(PACE_SLICE, cash);
    if (n >= minNotional) return [buyOrder(state, n, 'pace')];
    return [];
  }
  if (paceState !== 0) return [];

  // Trend state from the EMA spread, judged only once the slow EMA has a
  // full window of bars behind it.
  const spread = (emaFast - emaSlow) / close;
  if (barsSeen > SLOW) {
    if (mode === 0 && spread > DEAD) {
      mode = 1;
      transLeft = SLICES;
    } else if (mode === 1 && spread < -DEAD) {
      mode = 0;
      transLeft = SLICES;
    }
  }

  // Transitions move in slices toward the target exposure.
  if (transLeft > 0) {
    if (mode === 1) {
      const n = Math.min((TARGET * equity) / SLICES + 25, TARGET * equity - posVal, cash);
      if (n >= minNotional) {
        transLeft -= 1;
        return [buyOrder(state, n, 'core')];
      }
      transLeft = 0;
    } else if (heldQty > 0n) {
      transLeft -= 1;
      if (transLeft === 0) return [sellOrder(state, heldQty, 'core')];
      return [sellOrder(state, qtyForValue(state, posVal / (transLeft + 1)), 'core')];
    } else {
      transLeft = 0;
    }
  }

  // Pace backstop: keep the fill cadence the race guardrail needs. A dust
  // residue under DUST counts as flat.
  const active = barsSeen < ACTIVE_BARS;
  const paceMin = active ? PACE_MIN : LATE_PACE_MIN;
  const paceWindow = active ? PACE_WINDOW : LATE_PACE_WINDOW;
  if (barsSeen > PACE_START && recentFills(paceWindow) < paceMin) {
    if (posVal > PACE_SLICE) {
      paceState = 2;
      paceBar = barsSeen;
      return [sellOrder(state, qtyForValue(state, PACE_SLICE), 'pace')];
    }
    if (posVal < DUST && cash >= PACE_SLICE) {
      paceState = 1;
      paceBar = barsSeen;
      return [buyOrder(state, PACE_SLICE, 'pace')];
    }
  }
  return [];
}

await runBars({ onBatch });
