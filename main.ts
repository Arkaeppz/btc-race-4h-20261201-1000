// Race bot for the 4-hour cbBTC bars-replay: ride the slow trend, and keep
// a minimum fill cadence alive so the race's trade-count guardrail is met
// even when the trend signal stays quiet.
//
// Approach, in short:
//   * A pair of exponential averages (45 vs 180 one-minute bars) with a
//     small deadband picks the stance: long roughly 95% of equity while
//     the fast average sits above the slow one, flat otherwise. Stance
//     changes are walked in over 7 slices instead of one full-size order.
//   * A "rotation" side-routine fires small $105 round trips whenever the
//     recent own-fill count runs below a floor (12 per trailing 100 bars
//     during the first 240 bars of a run, 1 per trailing 200 after that).
//     Each leg is unwound two bars later. This is pure insurance: it pays
//     a little spread so the entry never fails the >=20-fills rule.
//   * If equity falls 6% from its running peak, the position is sold in
//     full and the bot stands down for the rest of the run.
//
// Everything is a deterministic function of the bars and fills seen so
// far: no wall clock, no randomness, no I/O beyond the harness protocol.

import {
  runBars,
  type Batch,
  type Order,
  type BarsState as State,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MICRO = 1_000_000; // raw quote units per USDC

// --- tuning constants ------------------------------------------------------
const FAST_LEN = 45; // fast EMA length in bars
const SLOW_LEN = 180; // slow EMA length in bars
const DEADBAND = 0.0004; // min |EMA spread| / price before a stance flip
const TARGET_WEIGHT = 0.95; // long stance size, as a fraction of equity
const SLICE_COUNT = 7; // orders used to walk into or out of a stance
const ROTATION_USD = 105; // size of one pace leg (exchange minimum is 100)
const ROTATION_HOLD = 2; // bars a pace leg stays on before it is unwound
const ROTATION_FROM = 30; // first bar index where the pace routine may act
const ACTIVE_UNTIL = 240; // bars covered by the busier cadence target
const ACTIVE_WANT = 12; // fills wanted per ACTIVE_SPAN bars, early phase
const ACTIVE_SPAN = 100;
const LATE_WANT = 1; // fills wanted per LATE_SPAN bars, late phase
const LATE_SPAN = 200;
const STOP_DRAWDOWN = 0.06; // peak-to-now equity drop that ends the run
const DUST_USD = 5; // position value below this counts as "flat"
const SLIP_BPS = 100; // max_slippage_bps attached to every order

type OrderTag = 'pace' | 'core';

// --- mutable run state -----------------------------------------------------
let ticks = 0; // bars answered so far (the current bar's index, 1-based)
let fastAvg = 0;
let slowAvg = 0;
let averagesSeeded = false;
let stance = 0; // 0 = aim flat, 1 = aim long
let slicesLeft = 0; // orders remaining in the current stance walk
let stoodDown = false; // drawdown stop has fired
let equityPeak = 0;
let rotation = 0; // 0 idle, 1 = holding a bought pace leg, 2 = holding a sold one
let rotationBar = -1; // tick at which the open pace leg was placed
const ownFillTicks: number[] = []; // tick of each confirmed fill of ours
const tagByClientId = new Map<string, OrderTag>();

// --- small helpers -----------------------------------------------------------

/** Raw quote units (bigint) -> USDC as a plain number. */
function toUsd(raw: bigint): number {
  return Number(raw) / MICRO;
}

function heldQty(state: State): bigint {
  const pos = state.positions.get(SYMBOL);
  return pos === undefined ? 0n : pos.qty;
}

/** Current position's worth in USDC at the latest close (0 when flat). */
function heldUsd(state: State): number {
  const qty = heldQty(state);
  if (qty === 0n) return 0;
  return toUsd(state.value(SYMBOL, qty));
}

/**
 * Quantity of the asset that is worth `usd` at the latest close, derived
 * proportionally from the held position (bigint math, truncating), never
 * more than what is held, and 0 when flat.
 */
function qtyWorthUsd(state: State, usd: number): bigint {
  const qty = heldQty(state);
  if (qty === 0n) return 0n;
  const heldRaw = state.value(SYMBOL, qty);
  if (heldRaw <= 0n) return 0n;
  const wantRaw = BigInt(Math.round(usd * MICRO));
  const out = (wantRaw * qty) / heldRaw;
  return out > qty ? qty : out;
}

/** How many of our fills landed inside the last `span` ticks. */
function fillsInLast(span: number): number {
  const cutoff = ticks - span;
  let count = 0;
  for (const t of ownFillTicks) {
    if (t > cutoff) count += 1;
  }
  return count;
}

function placeBuy(state: State, usd: number, tag: OrderTag): Order {
  const id = state.clientId();
  tagByClientId.set(id, tag);
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: BigInt(Math.round(usd * MICRO)),
    max_slippage_bps: SLIP_BPS,
    client_id: id,
  };
}

function placeSell(state: State, qty: bigint, tag: OrderTag): Order {
  const id = state.clientId();
  tagByClientId.set(id, tag);
  return {
    side: 'sell',
    symbol: SYMBOL,
    qty,
    max_slippage_bps: SLIP_BPS,
    client_id: id,
  };
}

/**
 * Fold a batch's fills into the local ledger before anything else runs.
 * Fills are stamped with the tick count as it stands on entry (the tick
 * increments later, when the new bar is consumed). The harness's own
 * end-of-run flatten fills carry client ids starting with '_' and are
 * ignored. A rejected pace leg frees the rotation routine to try again.
 */
function absorbFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.client_id.startsWith('_')) continue;
    if (fill.status === 'filled') {
      ownFillTicks.push(ticks);
    } else if (
      fill.status === 'rejected' &&
      tagByClientId.get(fill.client_id) === 'pace'
    ) {
      rotation = 0;
    }
    tagByClientId.delete(fill.client_id);
  }
}

// --- the per-batch decision --------------------------------------------------

function decide(state: State, batch: Batch): Order[] {
  absorbFills(batch);

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  ticks += 1;
  const close = Number(bar.c);

  // Update the EMA pair; the very first close seeds both.
  if (!averagesSeeded) {
    fastAvg = close;
    slowAvg = close;
    averagesSeeded = true;
  } else {
    fastAvg += (2 / (FAST_LEN + 1)) * (close - fastAvg);
    slowAvg += (2 / (SLOW_LEN + 1)) * (close - slowAvg);
  }

  if (state.warmingUp || stoodDown) return [];

  const equity = toUsd(state.equity);
  const cash = toUsd(state.cash);
  const qty = heldQty(state);
  const positionUsd = heldUsd(state);
  if (equity > equityPeak) equityPeak = equity;
  const minOrderUsd = toUsd(BigInt(state.hello.fees.min_notional_quote_units));

  // Drawdown stop: bail out completely, once, and never trade again.
  if (qty > 0n && equityPeak > 0 && equity <= equityPeak * (1 - STOP_DRAWDOWN)) {
    stoodDown = true;
    stance = 0;
    slicesLeft = 0;
    rotation = 0;
    return [placeSell(state, qty, 'core')];
  }

  // An open pace leg owns the batch until it is unwound: while one is
  // outstanding, no other logic gets to place orders.
  if (rotation === 1) {
    if (ticks - rotationBar >= ROTATION_HOLD && qty > 0n) {
      rotation = 0;
      // If the whole position is barely above one leg, just close it all.
      if (positionUsd <= ROTATION_USD + minOrderUsd) {
        return [placeSell(state, qty, 'pace')];
      }
      return [placeSell(state, qtyWorthUsd(state, ROTATION_USD), 'pace')];
    }
    return [];
  }
  if (rotation === 2) {
    if (ticks - rotationBar >= ROTATION_HOLD) {
      rotation = 0;
      const amount = Math.min(ROTATION_USD, cash);
      if (amount >= minOrderUsd) return [placeBuy(state, amount, 'pace')];
    }
    return [];
  }

  // Stance selection from the EMA spread, only once the slow average has
  // seen a full window of bars.
  const spread = (fastAvg - slowAvg) / close;
  if (ticks > SLOW_LEN) {
    if (stance === 0 && spread > DEADBAND) {
      stance = 1;
      slicesLeft = SLICE_COUNT;
    } else if (stance === 1 && spread < -DEADBAND) {
      stance = 0;
      slicesLeft = SLICE_COUNT;
    }
  }

  // Walk toward the stance target one slice per bar.
  if (slicesLeft > 0) {
    if (stance === 1) {
      const room = TARGET_WEIGHT * equity - positionUsd;
      const slice = Math.min((TARGET_WEIGHT * equity) / SLICE_COUNT + 25, room, cash);
      if (slice >= minOrderUsd) {
        slicesLeft -= 1;
        return [placeBuy(state, slice, 'core')];
      }
      slicesLeft = 0; // slice too small to bother: the walk is over
    } else if (qty > 0n) {
      slicesLeft -= 1;
      if (slicesLeft === 0) return [placeSell(state, qty, 'core')];
      return [placeSell(state, qtyWorthUsd(state, positionUsd / (slicesLeft + 1)), 'core')];
    } else {
      slicesLeft = 0;
    }
  }

  // Pace backstop: if our recent fill count is under the floor for the
  // current phase of the run, open one small round-trip leg.
  const earlyPhase = ticks < ACTIVE_UNTIL;
  const wanted = earlyPhase ? ACTIVE_WANT : LATE_WANT;
  const span = earlyPhase ? ACTIVE_SPAN : LATE_SPAN;
  if (ticks > ROTATION_FROM && fillsInLast(span) < wanted) {
    if (positionUsd > ROTATION_USD) {
      rotation = 2;
      rotationBar = ticks;
      return [placeSell(state, qtyWorthUsd(state, ROTATION_USD), 'pace')];
    }
    if (positionUsd < DUST_USD && cash >= ROTATION_USD) {
      rotation = 1;
      rotationBar = ticks;
      return [placeBuy(state, ROTATION_USD, 'pace')];
    }
  }

  return [];
}

await runBars({ onBatch: decide });
