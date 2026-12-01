// btc-race-4h-20261201-1000 entry: two-sleeve cbBTC scalp bot (agent-fun/bars-replay/v1).
//
// The bot reads each 1-minute bar batch from the harness, keeps EMA state in
// BigInt fixed point, and answers with at most one order per bar. Two internal
// lots share the single allowed position:
//
//   - Core lot: buys decline-exhaustion dips. Entry needs the EMA30 slope over
//     the last 30 bars inside [-18, -2] bps (a fading decline, not a crash and
//     not a rally) with the close at least 14 bps under EMA30 and the EMA10
//     deviation recovering versus 3 bars ago; a deeper dip (28+ bps under
//     EMA30) may enter at any slope. Size is 34% of equity (78% for deep dips),
//     capped so the order's own price impact against the latest close depth
//     stays near 12 bps. Exits: -100 bps stop, trailing take-profit armed at
//     +60 bps with a 19 bps trail, a 130-bar time stop, and a soft exit after
//     55 bars when ahead by 35+ bps (raised from 25 bps after backtests showed
//     the earlier threshold cut recovering trades before their snap-back
//     finished; 30-35 bps sits on a flat optimum). Two losing core trades in a row cut the
//     next size to 60%.
//   - Pace lot: fixed 100 USDC micro-trend trades whose only job is to keep
//     the fill count on pace for the 20-trade guardrail. It buys EMA4/EMA11
//     cross-ups and pullbacks (spread positive, close 10+ bps under EMA10)
//     while the EMA30 slope is above -25 bps, and is forced in after 13 bars
//     without a fill when the close is not stretched. Exits: +12 bps take
//     profit, -16 bps stop, a 12/6 bps trailing stop, spread at or under
//     -6 bps, or 14 bars held.
//
// Every order carries max_slippage_bps 100. Sells of a lot worth under the
// 100 USDC minimum are topped up from the other lot instead of dumping the
// whole position. All arithmetic is integer (BigInt division truncates toward
// zero), there is no clock, network, randomness or file access, so two runs
// on the same bars produce identical replies.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const FP = 1_000_000n;
const SLIPPAGE_BPS = 100;

// core sleeve parameters (bps unless noted)
const CORE_WARMUP = 40;
const SLOPE_LO = -18n;
const SLOPE_HI = -2n;
const DEV_ENTRY = 14n;
const DEEP_DEV = 28n;
const CORE_FRAC_BPS = 3400n;
const DEEP_FRAC_BPS = 7800n;
const IMPACT_CAP_BPS = 12n;
const CORE_COOLDOWN = 5;
const CORE_STOP_BPS = 100n;
const CORE_ARM_BPS = 60n;
const CORE_TRAIL_BPS = 19n;
const CORE_TMAX = 130;
const CORE_TSOFT = 55;
const CORE_TSOFT_BPS = 35n;

// pace sleeve parameters
const PACE_WARMUP = 14;
const PACE_GAP = 11;
const PACE_WINDOW = 48;
const PACE_MIN_RECENT = 5;
const PACE_FORCE_GAP = 13;
const PACE_PULL_DEV = 10n;
const PACE_FORCE_DEV_MAX = 12n;
const PACE_SLOPE_MIN = -25n;
const PACE_EXIT_SPREAD = -6n;
const PACE_TP_BPS = 12n;
const PACE_STOP_BPS = 16n;
const PACE_TMAX = 14;
const PACE_ARM_BPS = 12n;
const PACE_TRAIL_BPS = 6n;

interface Lot {
  qty: bigint;
  cost: bigint;
  entryBar: number;
  peakBps: bigint;
}

interface PendingOrder {
  side: 'buy' | 'sell';
  sleeve: 'core' | 'pace' | 'all' | 'split';
  decidedBar: number;
  corePart: bigint;
}

const core: Lot = { qty: 0n, cost: 0n, entryBar: -1, peakBps: -1_000_000_000n };
const pace: Lot = { qty: 0n, cost: 0n, entryBar: -1, peakBps: -1_000_000_000n };

let barIndex = -1;
let ema4: bigint | null = null;
let ema10: bigint | null = null;
let ema11: bigint | null = null;
let ema30: bigint | null = null;
const ema30History: bigint[] = [];
const dev10History: bigint[] = [];
let spreadPrev: bigint | null = null;
let pending: PendingOrder | null = null;
const fillBars: number[] = [];
let lastCoreExitBar = -100;
let coreLossStreak = 0;

function emaStep(current: bigint | null, close: bigint, span: bigint): bigint {
  const target = close * FP;
  if (current === null) return target;
  return current + ((target - current) * 2n) / (span + 1n);
}

function deviationBps(close: bigint, ema: bigint): bigint {
  return ((close * FP - ema) * 10_000n) / ema;
}

function lotBps(state: BarsState, symbol: string, lot: Lot, close: bigint): bigint {
  if (lot.qty <= 0n || lot.cost <= 0n) return 0n;
  return ((state.value(symbol, lot.qty, close) - lot.cost) * 10_000n) / lot.cost;
}

function clearLot(lot: Lot): void {
  lot.qty = 0n;
  lot.cost = 0n;
  lot.entryBar = -1;
  lot.peakBps = -1_000_000_000n;
}

function applySellToLot(lot: Lot, soldQty: bigint, isCore: boolean, proceeds: bigint): void {
  const qtyBefore = lot.qty;
  lot.qty -= soldQty;
  if (lot.qty <= 0n) {
    if (isCore) {
      const pnl = proceeds - lot.cost;
      coreLossStreak = pnl < 0n ? coreLossStreak + 1 : 0;
      lastCoreExitBar = barIndex;
    }
    clearLot(lot);
  } else {
    lot.cost = (lot.cost * lot.qty) / qtyBefore;
  }
}

function processFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      pending = null;
      continue;
    }
    fillBars.push(barIndex);
    if (pending === null || fill.side !== pending.side) continue;
    const fillQty = BigInt(fill.qty);
    const fillNotional = BigInt(fill.notional_quote_units);
    if (fill.side === 'buy') {
      const lot = pending.sleeve === 'core' ? core : pace;
      if (lot.qty === 0n) {
        lot.entryBar = barIndex;
        lot.peakBps = -1_000_000_000n;
      }
      lot.qty += fillQty;
      lot.cost += fillNotional;
    } else if (pending.sleeve === 'all') {
      clearLot(core);
      clearLot(pace);
      lastCoreExitBar = barIndex;
    } else if (pending.sleeve === 'split') {
      const corePart = pending.corePart;
      const pacePart = fillQty - corePart;
      const paceQtyBefore = pace.qty;
      pace.qty -= pacePart;
      if (pace.qty <= 0n) clearLot(pace);
      else pace.cost = (pace.cost * pace.qty) / paceQtyBefore;
      const coreQtyBefore = core.qty;
      core.qty -= corePart;
      if (core.qty <= 0n) {
        clearLot(core);
        lastCoreExitBar = barIndex;
      } else {
        core.cost = (core.cost * core.qty) / coreQtyBefore;
      }
    } else {
      applySellToLot(pending.sleeve === 'core' ? core : pace, fillQty, pending.sleeve === 'core', fillNotional);
    }
    pending = null;
  }
}

function resyncLots(state: BarsState, symbol: string, close: bigint): void {
  if (pending !== null && barIndex > pending.decidedBar + 1) pending = null;
  if (pending !== null) return;
  const actual = state.positions.get(symbol)?.qty ?? 0n;
  if (core.qty + pace.qty === actual) return;
  if (actual === 0n) {
    clearLot(core);
    clearLot(pace);
  } else if (core.qty > actual) {
    core.qty = actual;
    clearLot(pace);
  } else {
    pace.qty = actual - core.qty;
    if (pace.qty > 0n && pace.entryBar < 0) {
      pace.entryBar = barIndex;
      pace.cost = state.value(symbol, pace.qty, close);
    }
  }
}

function impactCapNotional(state: BarsState, symbol: string): bigint | null {
  const depths = state.depthAt(symbol);
  if (depths === null || depths.length === 0) return null;
  let product = 1n;
  for (const d of depths) product *= d;
  let complementSum = 0n;
  for (let i = 0; i < depths.length; i++) {
    let term = 1n;
    for (let j = 0; j < depths.length; j++) {
      if (j !== i) term *= depths[j]!;
    }
    complementSum += term;
  }
  if (complementSum === 0n) return null;
  return (IMPACT_CAP_BPS * product) / (10_000n * complementSum);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const symbol = state.hello.symbols[0]!.symbol;
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (!state.warmingUp) barIndex += 1;
    processFills(batch);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    resyncLots(state, symbol, close);

    ema4 = emaStep(ema4, close, 4n);
    ema10 = emaStep(ema10, close, 10n);
    ema11 = emaStep(ema11, close, 11n);
    ema30 = emaStep(ema30, close, 30n);
    ema30History.push(ema30);
    const dev10 = deviationBps(close, ema10);
    const dev30 = deviationBps(close, ema30);
    const slope30 =
      ema30History.length >= 31
        ? ((ema30 - ema30History[ema30History.length - 31]!) * 10_000n) / ema30History[ema30History.length - 31]!
        : 0n;
    const spread411 = ((ema4 - ema11) * 10_000n) / ema11;
    const spreadBefore = spreadPrev;
    spreadPrev = spread411;
    dev10History.push(dev10);

    if (state.warmingUp || pending !== null) return [];

    const heldQty = state.positions.get(symbol)?.qty ?? 0n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const quoteUnit = 10n ** BigInt(state.hello.capital.quote_scale);
    const symbolInfo = state.symbols.get(symbol)!;

    const sellOrder = (lot: Lot, sleeve: 'core' | 'pace'): OrderInput | null => {
      let qty = lot.qty;
      if (qty <= 0n || heldQty <= 0n) return null;
      if (qty > heldQty) qty = heldQty;
      if (qty !== heldQty && state.value(symbol, qty, close) < minNotional) {
        const needValue = (minNotional * 105n) / 100n;
        const needQty =
          (needValue * 10n ** BigInt(symbolInfo.qty_scale + symbolInfo.price_scale)) / (close * quoteUnit) + 1n;
        if (needQty >= heldQty) {
          pending = { side: 'sell', sleeve: 'all', decidedBar: barIndex, corePart: 0n };
          return { side: 'sell', symbol, qty: heldQty, max_slippage_bps: SLIPPAGE_BPS };
        }
        if (sleeve === 'pace') {
          const corePart = needQty - qty;
          if (corePart > core.qty) {
            pending = { side: 'sell', sleeve: 'all', decidedBar: barIndex, corePart: 0n };
            return { side: 'sell', symbol, qty: heldQty, max_slippage_bps: SLIPPAGE_BPS };
          }
          pending = { side: 'sell', sleeve: 'split', decidedBar: barIndex, corePart };
          return { side: 'sell', symbol, qty: needQty, max_slippage_bps: SLIPPAGE_BPS };
        }
        pending = { side: 'sell', sleeve: 'all', decidedBar: barIndex, corePart: 0n };
        return { side: 'sell', symbol, qty: heldQty, max_slippage_bps: SLIPPAGE_BPS };
      }
      pending = { side: 'sell', sleeve, decidedBar: barIndex, corePart: 0n };
      return { side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS };
    };

    // core exits
    if (core.qty > 0n) {
      const bps = lotBps(state, symbol, core, close);
      if (bps > core.peakBps) core.peakBps = bps;
      const heldBars = barIndex - core.entryBar;
      const exitCore =
        bps <= -CORE_STOP_BPS ||
        (core.peakBps >= CORE_ARM_BPS && bps <= core.peakBps - CORE_TRAIL_BPS) ||
        heldBars >= CORE_TMAX ||
        (heldBars >= CORE_TSOFT && bps >= CORE_TSOFT_BPS);
      if (exitCore) {
        const order = sellOrder(core, 'core');
        if (order !== null) return [order];
      }
    }

    // pace exits
    if (pace.qty > 0n) {
      const bps = lotBps(state, symbol, pace, close);
      if (bps > pace.peakBps) pace.peakBps = bps;
      const heldBars = barIndex - pace.entryBar;
      const exitPace =
        bps <= -PACE_STOP_BPS ||
        bps >= PACE_TP_BPS ||
        (pace.peakBps >= PACE_ARM_BPS && bps <= pace.peakBps - PACE_TRAIL_BPS) ||
        spread411 <= PACE_EXIT_SPREAD ||
        heldBars >= PACE_TMAX;
      if (exitPace) {
        const order = sellOrder(pace, 'pace');
        if (order !== null) return [order];
      }
    }

    // core entries
    if (core.qty === 0n && barIndex >= CORE_WARMUP && barIndex - lastCoreExitBar >= CORE_COOLDOWN) {
      const recovering = dev10History.length >= 4 && dev10 > dev10History[dev10History.length - 4]!;
      let fracBps = 0n;
      if (slope30 >= SLOPE_LO && slope30 <= SLOPE_HI && dev30 <= -DEV_ENTRY && recovering) {
        fracBps = CORE_FRAC_BPS;
      } else if (dev30 <= -DEEP_DEV && recovering) {
        fracBps = DEEP_FRAC_BPS;
      }
      if (fracBps > 0n) {
        if (coreLossStreak >= 2) fracBps = (fracBps * 60n) / 100n;
        let notional = (state.equity * fracBps) / 10_000n;
        const cap = impactCapNotional(state, symbol);
        if (cap !== null && cap < notional) notional = cap;
        if (state.cash < notional) notional = state.cash;
        notional = (notional / quoteUnit) * quoteUnit;
        if (notional >= minNotional) {
          pending = { side: 'buy', sleeve: 'core', decidedBar: barIndex, corePart: 0n };
          return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS }];
        }
      }
    }

    // pace entries
    if (pace.qty === 0n && barIndex >= PACE_WARMUP) {
      const sinceFill = fillBars.length > 0 ? barIndex - fillBars[fillBars.length - 1]! : barIndex;
      let recentFills = 0;
      for (const fillBar of fillBars) {
        if (fillBar > barIndex - PACE_WINDOW) recentFills += 1;
      }
      const behindPace = sinceFill >= PACE_GAP || recentFills < PACE_MIN_RECENT;
      if (behindPace && state.cash >= minNotional) {
        const crossUp = spreadBefore !== null && spreadBefore <= 0n && spread411 > 0n;
        const pullback = spread411 > 0n && dev10 <= -PACE_PULL_DEV;
        const forced = sinceFill >= PACE_FORCE_GAP && dev10 <= PACE_FORCE_DEV_MAX;
        if (((crossUp || pullback) && slope30 >= PACE_SLOPE_MIN) || forced) {
          pending = { side: 'buy', sleeve: 'pace', decidedBar: barIndex, corePart: 0n };
          return [{ side: 'buy', symbol, notional_quote_units: minNotional, max_slippage_bps: SLIPPAGE_BPS }];
        }
      }
    }

    return [];
  },
});
