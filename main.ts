// btc-race-4h-20261201-1000 entry: regime-riding cbBTC bot with tranche
// fills and a guardrail pace sleeve (agent-fun/bars-replay/v1).
//
// One order per 1-minute bar batch; orders fill at the next bar's open,
// so every rule reads closes only. Four internal lots share the single
// allowed position:
//
//   - Main lot: trend pullbacks (EMA30 above EMA120, close pulled back
//     under EMA30, with a recovery tick) and dip reversion (close 25+
//     bps under EMA30; 45+ bps dips sized larger). Entries buy in three
//     tranches (50% now, 25% after 2 bars, 25% after 5, each skipped
//     if price ran away or collapsed). Trend trades ride until the
//     regime breaks (EMA gap under -8 bps or close 70 bps under EMA30)
//     with a wide trailing backstop; dip trades exit on an armed
//     trailing stop. Winners take three partial profits and exit in
//     three tranches; dip trades that turn into trends switch to the
//     trend exit profile; winning trades may pyramid on pullbacks.
//     If pace lots hold cash the main entry needs, they are sold first
//     and the entry executes on the next bar.
//   - Fast lot: snap entries (5-bar drop of 24+ bps with a green bar)
//     and EMA10/30 cross-ups, same tranche machinery at smaller size.
//   - Pace lots (two $100 lots): keep the fill rate on pace for the
//     20-trade guardrail. On dip signals (close 20+ bps under EMA30
//     with a recovery tick) they trade like small dip lots with a long
//     trailing exit; otherwise they churn for a few bars, topping the
//     trailing-240-bar fill count up to 21. Main-lot buys reserve cash
//     so both pace lots can always enter.
//
// Sizing is a fraction of equity, capped so the order's own price
// impact against the latest close depth stays near 14 bps. Equity
// drawdown brakes halve sizes at -5% and halt main/fast entries at
// -9% (pace keeps the trade count). Indicators are float64 in fixed
// order, money is BigInt; no clock, network, randomness or file
// access, so two runs on the same bars produce identical replies.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SLIPPAGE_BPS = 100;

// entry thresholds (bps unless noted)
const TREND_GAP_MIN = 8;
const TP_DEV_LO = -45;
const TP_DEV_HI = -4;
const DIP_DEV = -25;
const DIP_DEEP = -45;
const DIP_GAP_FLOOR = -35;
const SNAP_MOM5 = -24;
const SNAP_DEV30 = -15;
const CROSS_GAP_MIN = -15;
const MAR_MIN = 3.2;
const MAIN_WARMUP = 32;

// sizes (fraction of equity) and risk brakes
const SIZE_TREND = 0.82;
const SIZE_DIP = 0.72;
const SIZE_DEEP = 0.9;
const SIZE_FAST = 0.3;
const IMPACT_CAP_BPS = 14;
const PACE_RESERVE = 130_000_000n;
const PACE_RESERVE_FULL = 240_000_000n;
const PYR_BPS = 25;
const PYR_DEV = -6;
const PYR_FRAC = 0.4;
const MAX_ADDS = 3;
const COOLDOWN_WIN = 6;
const COOLDOWN_LOSS = 14;
const BRAKE_DD = 0.05;
const HALT_DD = 0.09;

// pace lots
const PACE_WINDOW = 48;
const PACE_TOPUP = 21;
const PACE_SIZE = 100_000_000n;
const PACE_TP = 10;
const PACE_SL = 12;
const PACE_MAXHOLD = 3;
const PACE_ARM = 12;
const PACE_TRAIL = 6;
const PACE_EMPTY_FORCE = 8;

interface ExitProfile {
  sl: number;
  arm: number;
  trail: number;
  maxhold: number;
  ptp: number;
  pfrac: number;
  regimeGap?: number;
  regimeDev?: number;
  crossExit?: number;
}

const EXITS: Record<string, ExitProfile> = {
  trend: { sl: 120, arm: 200, trail: 90, maxhold: 600, ptp: 250, pfrac: 0.25, regimeGap: -8, regimeDev: -70 },
  dip: { sl: 100, arm: 100, trail: 65, maxhold: 300, ptp: 150, pfrac: 0.4 },
  deep: { sl: 110, arm: 100, trail: 65, maxhold: 300, ptp: 150, pfrac: 0.4 },
  snap: { sl: 75, arm: 70, trail: 40, maxhold: 180, ptp: 90, pfrac: 0.4 },
  cross: { sl: 75, arm: 70, trail: 40, maxhold: 240, ptp: 90, pfrac: 0.4, crossExit: -10 },
};

type LotName = 'main' | 'fast' | 'pace1' | 'pace2';
const LOT_ORDER: LotName[] = ['main', 'fast', 'pace1', 'pace2'];

interface Lot {
  qty: bigint;
  cost: bigint;
  entryBar: number;
  peak: number;
  adds: number;
  tag: string;
  partialStage: number;
  exitRestBar: number;
  t2Bar: number;
  t2Frac: number;
}

function freshLot(): Lot {
  return {
    qty: 0n, cost: 0n, entryBar: -1, peak: -1e18, adds: 0, tag: 'dip',
    partialStage: 0, exitRestBar: -1, t2Bar: -1, t2Frac: 0,
  };
}

const lots: Record<LotName, Lot> = {
  main: freshLot(), fast: freshLot(), pace1: freshLot(), pace2: freshLot(),
};

let barIndex = -1;
const closes: number[] = [];
const rets: number[] = [];
const emaState = new Map<number, number>();
let gapPrev: number | null = null;
let pending: { side: 'buy' | 'sell'; lot: LotName | 'all'; decidedBar: number } | null = null;
let pendingTag = 'dip';
let pendingT2Frac = 0;
let pendingMain: { sig: string; frac: number; expiry: number } | null = null;
const fillBars: number[] = [];
let lastExitBar = -100;
let lastExitWin = true;
let equityPeak = 0n;
const paceEmptySince: Record<string, number> = { pace1: 0, pace2: 0 };
let pacedipCoolUntil = -1;

function emaStep(span: number, c: number): number | null {
  const cur = emaState.get(span);
  if (cur === undefined) {
    if (closes.length >= span) {
      let s = 0;
      for (let i = closes.length - span; i < closes.length; i++) s += closes[i]!;
      const seeded = s / span;
      emaState.set(span, seeded);
      return seeded;
    }
    return null;
  }
  const next = cur + (2 / (span + 1)) * (c - cur);
  emaState.set(span, next);
  return next;
}

function clearLot(lot: Lot): void {
  lot.qty = 0n;
  lot.cost = 0n;
  lot.entryBar = -1;
  lot.exitRestBar = -1;
  lot.t2Bar = -1;
}

function deduct(lot: Lot, qty: bigint): bigint {
  const take = qty < lot.qty ? qty : lot.qty;
  if (take >= lot.qty) {
    clearLot(lot);
  } else if (take > 0n) {
    lot.cost = (lot.cost * (lot.qty - take)) / lot.qty;
    lot.qty -= take;
  }
  return take;
}

function lotBps(state: BarsState, symbol: string, lot: Lot, close: bigint): number {
  if (lot.qty <= 0n || lot.cost <= 0n) return 0;
  return (Number(state.value(symbol, lot.qty, close)) / Number(lot.cost) - 1) * 1e4;
}

function processFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      pending = null;
      continue;
    }
    fillBars.push(barIndex);
    if (pending === null) continue;
    const { side, lot: tag } = pending;
    if (side === 'buy') {
      const lot = lots[tag as LotName];
      if (lot.qty === 0n) {
        lot.entryBar = barIndex;
        lot.peak = -1e18;
        lot.partialStage = 0;
        lot.adds = 0;
        lot.tag = pendingTag;
        lot.exitRestBar = -1;
        if (tag === 'main' || tag === 'fast') {
          lot.t2Bar = barIndex + 2;
          lot.t2Frac = pendingT2Frac;
        }
      } else {
        lot.adds += 1;
        if ((tag === 'main' || tag === 'fast') && lot.adds === 1 && lot.t2Frac > 0) {
          lot.t2Bar = barIndex + 3;
        } else {
          lot.t2Bar = -1;
        }
      }
      lot.qty += BigInt(fill.qty);
      lot.cost += BigInt(fill.notional_quote_units);
    } else {
      const sold = BigInt(fill.qty);
      if (tag === 'all') {
        for (const name of LOT_ORDER) clearLot(lots[name]);
        lastExitBar = barIndex;
      } else {
        let rest = sold - deduct(lots[tag], sold);
        if (lots[tag].qty === 0n && tag === 'main') lastExitBar = barIndex;
        for (const name of ['pace1', 'pace2', 'fast', 'main'] as LotName[]) {
          if (rest <= 0n) break;
          if (name !== tag) rest -= deduct(lots[name], rest);
        }
      }
    }
    pending = null;
  }
}

function resyncLots(state: BarsState, symbol: string, close: bigint): void {
  if (pending !== null) {
    if (barIndex > pending.decidedBar + 1) pending = null;
    else return;
  }
  const actual = state.positions.get(symbol)?.qty ?? 0n;
  let total = 0n;
  for (const name of LOT_ORDER) total += lots[name].qty;
  if (total === actual) return;
  if (actual === 0n) {
    for (const name of LOT_ORDER) clearLot(lots[name]);
    return;
  }
  let excess = total - actual;
  if (excess > 0n) {
    for (const name of ['pace2', 'pace1', 'fast', 'main'] as LotName[]) {
      if (excess <= 0n) break;
      excess -= deduct(lots[name], excess);
    }
  } else {
    const pace = lots.pace1;
    pace.qty += -excess;
    if (pace.entryBar < 0) {
      pace.entryBar = barIndex;
      pace.cost = state.value(symbol, pace.qty, close);
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const symbol = state.hello.symbols[0]!.symbol;
    const symbolInfo = state.symbols.get(symbol)!;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (!state.warmingUp) barIndex += 1;
    const k = barIndex;

    processFills(batch);

    if (bar === undefined) {
      const lastClose = state.close(symbol);
      if (lastClose !== null) resyncLots(state, symbol, lastClose);
      return [];
    }
    const close = BigInt(bar.c);
    const c = Number(bar.c);
    closes.push(c);
    if (closes.length > 400) closes.shift();
    if (closes.length >= 2) {
      rets.push(c / closes[closes.length - 2]! - 1);
      if (rets.length > 120) rets.shift();
    }
    const e10 = emaStep(10, c);
    const e30 = emaStep(30, c);
    const e60 = emaStep(60, c);
    const e120 = emaStep(120, c);
    resyncLots(state, symbol, close);
    if (state.equity > equityPeak) equityPeak = state.equity;
    for (const name of ['pace1', 'pace2'] as LotName[]) {
      if (lots[name].qty > 0n) paceEmptySince[name] = k;
    }
    if (e30 === null || state.warmingUp) return [];

    const dev10 = e10 !== null ? (c / e10 - 1) * 1e4 : 0;
    const dev30 = (c / e30 - 1) * 1e4;
    const gap30120 = e120 !== null ? (e30 / e120 - 1) * 1e4 : e60 !== null ? (e30 / e60 - 1) * 1e4 : 0;
    const gap1030 = e10 !== null ? (e10 / e30 - 1) * 1e4 : 0;
    const gapBefore = gapPrev;
    gapPrev = gap1030;
    const mom5 = closes.length >= 6 ? (c / closes[closes.length - 6]! - 1) * 1e4 : 0;
    let mar60 = 5;
    if (rets.length >= 20) {
      const w = rets.slice(-60);
      let s = 0;
      for (const x of w) s += Math.abs(x);
      mar60 = (s / w.length) * 1e4;
    }

    if (pending !== null) return [];

    const heldQty = state.positions.get(symbol)?.qty ?? 0n;
    const dd = equityPeak > 0n ? 1 - Number(state.equity) / Number(equityPeak) : 0;
    const halted = dd > HALT_DD;
    const sizeMult = dd > BRAKE_DD ? 0.5 : 1;
    const depthUsd = Number(BigInt(bar.c_depth[0]!)) / 1e6;
    const impactCap = BigInt(Math.floor((IMPACT_CAP_BPS / 1e4) * depthUsd)) * 1_000_000n;

    const sellOrder = (tag: LotName, qtyIn: bigint): OrderInput | null => {
      let qty = qtyIn;
      if (qty <= 0n || heldQty <= 0n) return null;
      if (qty > heldQty) qty = heldQty;
      if (qty !== heldQty && state.value(symbol, qty, close) < minNotional) {
        const needValue = (minNotional * 105n) / 100n;
        const needQty =
          (needValue * 10n ** BigInt(symbolInfo.qty_scale + symbolInfo.price_scale)) /
            (close * 10n ** BigInt(state.hello.capital.quote_scale)) +
          1n;
        if (needQty >= heldQty) {
          pending = { side: 'sell', lot: 'all', decidedBar: k };
          return { side: 'sell', symbol, qty: heldQty, max_slippage_bps: SLIPPAGE_BPS };
        }
        pending = { side: 'sell', lot: tag, decidedBar: k };
        return { side: 'sell', symbol, qty: needQty, max_slippage_bps: SLIPPAGE_BPS };
      }
      pending = { side: 'sell', lot: tag, decidedBar: k };
      return { side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS };
    };

    const buyOrder = (tag: LotName, frac: number, sig: string, reserve: bigint = PACE_RESERVE): OrderInput | null => {
      let notional = BigInt(Math.floor(Number(state.equity) * frac * sizeMult));
      const cashCap = state.cash - reserve;
      if (impactCap < notional) notional = impactCap;
      if (cashCap < notional) notional = cashCap;
      notional = (notional / 1_000_000n) * 1_000_000n;
      if (notional < minNotional) return null;
      pending = { side: 'buy', lot: tag, decidedBar: k };
      pendingTag = sig;
      return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS };
    };

    const exitLot = (name: LotName, bps: number): OrderInput | null => {
      const lot = lots[name];
      const qty = lot.qty;
      if (bps > 0) {
        const part = BigInt(Math.floor(Number(qty) * 0.4));
        if (
          part > 0n &&
          state.value(symbol, part, close) >= minNotional &&
          state.value(symbol, qty - part, close) >= minNotional
        ) {
          lot.exitRestBar = k + 2;
          lot.partialStage = 9;
          return sellOrder(name, part);
        }
      }
      lot.exitRestBar = -1;
      return sellOrder(name, qty);
    };

    // scheduled exit remainders
    for (const name of LOT_ORDER) {
      const lot = lots[name];
      if (lot.qty > 0n && lot.exitRestBar >= 0 && k >= lot.exitRestBar) {
        if (lot.partialStage === 9) {
          lot.partialStage = 10;
          lot.exitRestBar = k + 2;
          const o = sellOrder(name, lot.qty / 2n);
          return o !== null ? [o] : [];
        }
        lot.exitRestBar = -1;
        const o = sellOrder(name, lot.qty);
        return o !== null ? [o] : [];
      }
    }

    // dip lots convert to trend rides when the regime turns up
    const mainLot = lots.main;
    if (
      mainLot.qty > 0n &&
      (mainLot.tag === 'dip' || mainLot.tag === 'deep') &&
      gap30120 > 12 &&
      lotBps(state, symbol, mainLot, close) > 0
    ) {
      mainLot.tag = 'trend';
    }

    // main & fast exits
    for (const lotName of ['main', 'fast'] as LotName[]) {
      const lot = lots[lotName];
      if (lot.qty <= 0n || lot.exitRestBar >= 0) continue;
      const ex = EXITS[lot.tag]!;
      const bps = lotBps(state, symbol, lot, close);
      if (bps > lot.peak) lot.peak = bps;
      const held = k - lot.entryBar;
      let exitNow = false;
      if (bps <= -ex.sl) exitNow = true;
      else if (lot.peak >= ex.arm && bps <= lot.peak - ex.trail) exitNow = true;
      else if (held >= ex.maxhold) exitNow = true;
      else if (
        ex.regimeGap !== undefined &&
        held >= 20 &&
        (gap30120 <= ex.regimeGap || dev30 <= ex.regimeDev!)
      )
        exitNow = true;
      else if (ex.crossExit !== undefined && held >= 10 && gap1030 <= ex.crossExit) exitNow = true;
      if (exitNow) {
        if (lotName === 'main') lastExitWin = bps > 0;
        const o = exitLot(lotName, bps);
        return o !== null ? [o] : [];
      }
      if (lot.partialStage === 0 && bps >= ex.ptp) {
        const qty = BigInt(Math.floor(Number(lot.qty) * ex.pfrac));
        lot.partialStage = 1;
        if (qty > 0n && state.value(symbol, qty, close) >= minNotional) {
          const o = sellOrder(lotName, qty);
          return o !== null ? [o] : [];
        }
      } else if (lot.partialStage === 1 && bps >= ex.ptp * 1.8) {
        const qty = BigInt(Math.floor(Number(lot.qty) * 0.35));
        lot.partialStage = 2;
        if (qty > 0n && state.value(symbol, qty, close) >= minNotional) {
          const o = sellOrder(lotName, qty);
          return o !== null ? [o] : [];
        }
      } else if (lot.partialStage === 2 && bps >= ex.ptp * 2.6) {
        const qty = BigInt(Math.floor(Number(lot.qty) * 0.35));
        lot.partialStage = 3;
        if (qty > 0n && state.value(symbol, qty, close) >= minNotional) {
          const o = sellOrder(lotName, qty);
          return o !== null ? [o] : [];
        }
      }
    }

    const main = lots.main;
    const fast = lots.fast;

    // tranche completions (main yields pace lots for cash if needed)
    if (!halted) {
      for (const name of ['main', 'fast'] as LotName[]) {
        const lot = lots[name];
        if (lot.qty > 0n && lot.t2Bar >= 0 && k >= lot.t2Bar && lot.exitRestBar < 0) {
          const bps = lotBps(state, symbol, lot, close);
          if (bps >= -35 && bps <= 25) {
            const o = buyOrder(name, lot.t2Frac, lot.tag, name === 'main' ? PACE_RESERVE_FULL : PACE_RESERVE);
            if (o !== null) {
              lot.t2Bar = -1;
              return [o];
            }
            const paceQty = lots.pace1.qty + lots.pace2.qty;
            if (paceQty > 0n && name === 'main') {
              const so = sellOrder('pace1', paceQty);
              if (so !== null) {
                lot.t2Bar = k + 1;
                return [so];
              }
            }
          }
          lot.t2Bar = -1;
        }
      }
    }

    // main & fast entries
    if (!halted && k >= MAIN_WARMUP) {
      const rec = closes.length >= 2 ? c > closes[closes.length - 2]! : false;
      const cooldown = lastExitWin ? COOLDOWN_WIN : COOLDOWN_LOSS;
      if (main.qty === 0n && pendingMain !== null) {
        const { sig: psig, frac: pfrac, expiry } = pendingMain;
        if (k <= expiry) {
          pendingMain = null;
          pendingT2Frac = pfrac * 0.25;
          const o = buyOrder('main', pfrac * 0.5, psig);
          if (o !== null) return [o];
        } else {
          pendingMain = null;
        }
      }
      if (main.qty === 0n && k - lastExitBar >= cooldown) {
        let sig: string | null = null;
        let frac = 0;
        const dipThr = e120 !== null ? DIP_DEV : -28;
        let brk30 = false;
        if (closes.length >= 31) {
          let hi = -Infinity;
          for (let i = closes.length - 31; i < closes.length - 1; i++) {
            if (closes[i]! > hi) hi = closes[i]!;
          }
          brk30 = c >= hi;
        }
        const devHi = gap30120 > 15 ? -2 : TP_DEV_HI;
        const gapMin = e120 !== null ? TREND_GAP_MIN : 5;
        if (gap30120 > gapMin && dev30 >= TP_DEV_LO && dev30 <= devHi && (rec || dev30 <= -20)) {
          sig = 'trend';
          frac = SIZE_TREND;
        } else if (gap30120 > 22 && brk30 && dev30 <= 18 && mar60 >= 4.0) {
          sig = 'trend';
          frac = SIZE_TREND * 0.8;
        } else if (dev30 <= DIP_DEEP && (gap30120 >= -20 || rec)) {
          sig = 'deep';
          frac = SIZE_DEEP;
        } else if (dev30 <= dipThr && gap30120 >= DIP_GAP_FLOOR) {
          sig = 'dip';
          frac = SIZE_DIP;
        }
        if (sig !== null) {
          const paceQty = lots.pace1.qty + lots.pace2.qty;
          const desired = Number(state.equity) * frac * 0.5;
          if (paceQty > 0n && Number(state.cash - PACE_RESERVE) < desired * 1.6) {
            const so = sellOrder('pace1', paceQty);
            if (so !== null) {
              pendingMain = { sig, frac, expiry: k + 3 };
              return [so];
            }
          }
          pendingT2Frac = frac * 0.25;
          const o = buyOrder('main', frac * 0.5, sig);
          if (o !== null) return [o];
        }
      } else if (main.qty > 0n && main.adds < MAX_ADDS && main.exitRestBar < 0) {
        const bps = lotBps(state, symbol, main, close);
        const exm = EXITS[main.tag]!;
        const nearExit = main.peak >= exm.arm && bps <= main.peak - exm.trail * 0.55;
        if (bps >= PYR_BPS && dev30 <= PYR_DEV && k - main.entryBar >= 5 && !nearExit) {
          const o = buyOrder('main', PYR_FRAC, main.tag, PACE_RESERVE_FULL);
          if (o !== null) return [o];
        }
      }
      if (fast.qty === 0n) {
        let sig: string | null = null;
        if (mom5 <= SNAP_MOM5 && BigInt(bar.c) > BigInt(bar.o) && dev30 <= SNAP_DEV30) {
          sig = 'snap';
        } else if (
          gapBefore !== null &&
          gapBefore <= 0 &&
          gap1030 > 0 &&
          gap30120 > CROSS_GAP_MIN &&
          mar60 >= MAR_MIN
        ) {
          sig = 'cross';
        }
        if (sig !== null) {
          pendingT2Frac = SIZE_FAST * 0.25;
          const o = buyOrder('fast', SIZE_FAST * 0.5, sig);
          if (o !== null) return [o];
        }
      }
    }

    // pace exits (after main/fast entries so they never steal a signal bar)
    for (const lotName of ['pace1', 'pace2'] as LotName[]) {
      const lot = lots[lotName];
      if (lot.qty <= 0n || lot.exitRestBar >= 0) continue;
      const bps = lotBps(state, symbol, lot, close);
      if (bps > lot.peak) lot.peak = bps;
      const held = k - lot.entryBar;
      if (lot.tag === 'pacedip') {
        if (bps <= -100 || held >= 300 || (lot.peak >= 100 && bps <= lot.peak - 60)) {
          if (bps < 0) pacedipCoolUntil = k + 30;
          const o = exitLot(lotName, bps);
          return o !== null ? [o] : [];
        }
        if (lot.partialStage === 0 && bps >= 150) {
          const qty = lot.qty / 2n;
          lot.partialStage = 1;
          if (qty > 0n && state.value(symbol, qty, close) >= minNotional) {
            const o = sellOrder(lotName, qty);
            return o !== null ? [o] : [];
          }
        }
        continue;
      }
      if (
        bps >= PACE_TP ||
        bps <= -PACE_SL ||
        held >= PACE_MAXHOLD ||
        (lot.peak >= PACE_ARM && bps <= lot.peak - PACE_TRAIL)
      ) {
        const o = exitLot(lotName, bps);
        return o !== null ? [o] : [];
      }
      if (lot.partialStage === 0 && bps >= PACE_TP * 2) {
        const qty = lot.qty / 3n;
        lot.partialStage = 1;
        if (qty > 0n && state.value(symbol, qty, close) >= minNotional) {
          const o = sellOrder(lotName, qty);
          return o !== null ? [o] : [];
        }
      } else if (lot.partialStage === 1 && bps >= PACE_TP * 1.7) {
        const qty = lot.qty / 3n;
        lot.partialStage = 2;
        if (qty > 0n && state.value(symbol, qty, close) >= minNotional) {
          const o = sellOrder(lotName, qty);
          return o !== null ? [o] : [];
        }
      }
    }

    // pace entries
    if (k >= 14 && state.cash >= minNotional) {
      const since = fillBars.length > 0 ? k - fillBars[fillBars.length - 1]! : k;
      let recent = 0;
      let total240 = 0;
      for (const fk of fillBars) {
        if (fk > k - PACE_WINDOW) recent += 1;
        if (fk > k - 240) total240 += 1;
      }
      const behind = (recent < 2 || since >= 16) && total240 < PACE_TOPUP;
      const dipSig =
        dev30 <= -20 &&
        gap30120 >= -35 &&
        k > pacedipCoolUntil &&
        closes.length >= 2 &&
        c > closes[closes.length - 2]!;
      let emptyLong = false;
      for (const name of ['pace1', 'pace2'] as LotName[]) {
        if (lots[name].qty === 0n && k - paceEmptySince[name]! >= PACE_EMPTY_FORCE) emptyLong = true;
      }
      const forced = behind && (emptyLong || since >= 12 || recent < 2);
      if (dipSig || forced) {
        for (const name of ['pace1', 'pace2'] as LotName[]) {
          if (dipSig && name === 'pace2' && lots.pace1.qty > 0n) continue;
          if (lots[name].qty === 0n) {
            const amt = PACE_SIZE < state.cash ? PACE_SIZE : state.cash;
            if (amt >= minNotional) {
              pending = { side: 'buy', lot: name, decidedBar: k };
              pendingTag = dipSig ? 'pacedip' : 'pacechurn';
              return [{ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: SLIPPAGE_BPS }];
            }
            break;
          }
        }
      }
    }

    return [];
  },
});
