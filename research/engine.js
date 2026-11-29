/**
 * Parameterised copy of the production pivot_cumulative_option_buying day simulation
 * (src/modules/backtest/backtest.service.js DaySim + pivotCumulative.service.js PivotCumDaySim).
 *
 * Every constant of the production strategy is a parameter here; DEFAULTS reproduce production exactly
 * (checked by research/parity.js against the production runner on the same cached days).
 * Production code is NOT modified. Keep this file in step with production if the strategy rules change.
 */

import { prevDayOhlc, calculatePivots, minutesBetween, round, LOTSIZE } from "../src/modules/backtest/backtest.service.js";

export const DEFAULTS = {
  tf: 1, // candle minutes for candle-close entry / stop loss (1, 3, 5, 15)
  daySl: 13000, // day MTM stop loss in Rs, null = off
  dayTarget: null, // day MTM profit target in Rs, null = off
  baseLot: 2,
  maxLot: 15,
  lotStep: 2, // +1 lot on every Nth stop loss in a row; Infinity = flat lots
  sideStart: 50, // first cumulative side target, option points x LOTSIZE
  sideStep: 50, // each reached target raises the side target by this many points
  tickEntry: 12, // enter on a tick at armed pivot + this; null = tick entry off
  candleEntry: true, // enter on a candle close above the armed pivot
  candleSl: true, // stop loss on a candle close below the entry pivot
  slBuffer: 8, // tick stop loss at entry pivot - this
  targetLtp: 180, // strike picked closest to this price at 09:16
  rollLower: 170, // strike change when LTP falls below
  rollUpper: 280, // strike change when LTP rises above (also the top of the pick range)
  entryStart: "09:17", // no entries before
  entryEnd: "15:14", // no entries from this time on
  pathMode: "prod", // price path inside a 1-min bar: "prod" = O-L-H-C green / O-H-L-C red; "pess" = always O-L-H-C (adverse move first, worst case for a long)
  cooldown: 0, // minutes after ANY exit before the same side may enter again (0 = none, as production)
  maxTrades: 999, // max entries per side per day
  trailAfter: null, // trailing exit: once the trade is this many points in profit ...
  trailGap: 10, // ... exit when price falls this many points from its high (a profit exit, lots unchanged)
  slip: 0, // option points lost on every fill (entry and exit); production backtest has none
};

const TRADE_START = "09:17";
const TRADE_END = "15:14";
const TICK_EPS = 0.05;
const MAX_ROLL_STEPS = 20;
const MAX_STRIKE_CANDIDATES = 6;

const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

export class Sim {
  constructor(day, today, prev, params = {}) {
    this.P = { ...DEFAULTS, ...params };
    this.pickMin = this.P.targetLtp;
    this.pickMax = this.P.rollUpper;
    this.day = day;
    this.data = today;
    this.prev = prev;
    this.legs = { CE: this.initLeg("CE"), PE: this.initLeg("PE") };
    this.dayClosed = false;
    this.closeReason = null;
    this.trades = [];
    this.now = null;
    this.dayMaxLoss = this.P.daySl === null ? null : -this.P.daySl;
    this.dayTarget = this.P.dayTarget;
  }

  initLeg(name) {
    return {
      name, strike: null, levels: [], armedPivot: null, prevLtp: null, skipFirstCandle: true,
      position: false, entryPrice: null, entryTime: null, entryPivot: null, entryKind: null,
      lot: this.P.baseLot, pnl: 0, targetPoints: this.P.sideStart, ltp: 0,
      tradingDisabled: false, rolling: false, pending: null, lastRollFail: null,
      strikesUsed: [], maxLot: this.P.baseLot, slStreak: 0, bucket: null,
      lastExitMin: -999, trades: 0, peak: 0,
    };
  }

  // ---------- selection ----------
  buildSelection(side, strike, ltp) {
    const ohlc = prevDayOhlc(this.prev[side].get(strike));
    if (!ohlc) return null;
    const { levels } = calculatePivots(ohlc);
    return { strike, ltp, levels };
  }

  chainRows(side, hhmm) {
    const rows = [];
    for (const [strike, bars] of this.data[side]) {
      const b = bars[hhmm];
      if (b && b[3] > 0) rows.push([strike, b[3]]);
    }
    return rows.sort((a, b) => a[0] - b[0]);
  }

  selectInitialStrike(side) {
    const t = this.P.targetLtp;
    const rows = this.chainRows(side, "09:16").sort((a, b) => Math.abs(a[1] - t) - Math.abs(b[1] - t));
    for (const [strike, ltp] of rows.slice(0, MAX_STRIKE_CANDIDATES)) {
      const sel = this.buildSelection(side, strike, ltp);
      if (sel) return sel;
    }
    return null;
  }

  rollTrigger(ltp) {
    if (ltp > this.P.rollUpper) return "HIGH";
    if (ltp < this.P.rollLower) return "LOW";
    return null;
  }

  static rollDirection(side, trigger) {
    if (side === "CE") return trigger === "LOW" ? -1 : +1;
    return trigger === "LOW" ? +1 : -1;
  }

  selectRollStrike(side, currentStrike, trigger, hhmm) {
    const rows = this.chainRows(side, hhmm);
    const direction = Sim.rollDirection(side, trigger);
    let idx;
    if (direction > 0) {
      idx = rows.findIndex((r) => r[0] > currentStrike);
      if (idx === -1) idx = rows.length;
    } else {
      idx = -1;
      rows.forEach((r, i) => { if (r[0] < currentStrike) idx = i; });
    }
    let steps = 0;
    while (idx >= 0 && idx < rows.length && steps < MAX_ROLL_STEPS) {
      const [strike, ltp] = rows[idx];
      steps += 1;
      if (this.pickMin < ltp && ltp < this.pickMax) {
        const sel = this.buildSelection(side, strike, ltp);
        if (sel) return sel;
      } else if (trigger === "LOW" && ltp >= this.pickMax) {
        break;
      } else if (trigger === "HIGH" && ltp <= this.pickMin) {
        break;
      }
      idx += direction;
    }
    return null;
  }

  applyContract(leg, sel) {
    leg.strike = sel.strike;
    leg.levels = sel.levels;
    leg.armedPivot = null;
    leg.prevLtp = null;
    leg.ltp = sel.ltp;
    leg.bucket = null;
    leg.strikesUsed.push(sel.strike);
  }

  // ---------- pnl / orders ----------
  static runningPnl(leg) {
    return leg.position ? (leg.ltp - leg.entryPrice) * LOTSIZE * leg.lot : 0;
  }

  realizedTotal() {
    return this.legs.CE.pnl + this.legs.PE.pnl;
  }

  enterPosition(leg, price, pivot, kind) {
    leg.position = true;
    leg.entryPrice = price;
    leg.entryTime = this.now;
    leg.entryPivot = pivot;
    leg.entryKind = kind;
    leg.maxLot = Math.max(leg.maxLot, leg.lot);
    leg.peak = price;
    leg.trades += 1;
  }

  canEnter(leg) {
    return leg.trades < this.P.maxTrades && toMin(this.now) - leg.lastExitMin >= this.P.cooldown;
  }

  exitPosition(leg, price, kind) {
    const tradePnl = (price - leg.entryPrice - 2 * this.P.slip) * LOTSIZE * leg.lot;
    leg.pnl += tradePnl;
    this.trades.push({
      side: leg.name, strike: leg.strike, lot: leg.lot, entryTime: leg.entryTime, entryPrice: leg.entryPrice,
      exitTime: this.now, exitPrice: price, pivot: leg.entryPivot[0], entryKind: leg.entryKind, exitType: kind, pnl: tradePnl,
    });
    leg.lastExitMin = toMin(this.now);
    leg.position = false;
    leg.entryPrice = null;
    leg.entryTime = null;
    leg.entryPivot = null;

    // fresh pivot touch required after a stop loss or a target
    if (kind === "SL" || kind === "TARGET" || kind === "TRAIL") leg.armedPivot = null;

    if (kind === "TARGET") {
      leg.lot = this.P.baseLot;
      leg.slStreak = 0;
      leg.targetPoints += this.P.sideStep;
      while (leg.targetPoints * LOTSIZE <= leg.pnl) leg.targetPoints += this.P.sideStep;
    } else if (kind === "SL") {
      leg.slStreak += 1;
      if (leg.slStreak % this.P.lotStep === 0) leg.lot = Math.min(leg.lot + 1, this.P.maxLot);
    }
  }

  squareOffAll(reason) {
    if (this.dayClosed) return;
    for (const leg of Object.values(this.legs)) {
      if (leg.position) this.exitPosition(leg, leg.ltp, "FORCE");
      leg.tradingDisabled = true;
    }
    this.dayClosed = true;
    this.closeReason = reason;
  }

  // ---------- strategy ----------
  inRollWindow() {
    return TRADE_START <= this.now && this.now < TRADE_END;
  }

  inEntryWindow() {
    return this.P.entryStart <= this.now && this.now < this.P.entryEnd && this.inRollWindow();
  }

  onCandleClose(leg, candle, ltp) {
    const [o, h, l, c] = candle;
    if (leg.position) {
      if (this.P.candleSl && c < leg.entryPivot[1]) {
        this.exitPosition(leg, ltp, "SL");
        return true;
      }
      return false;
    }
    if (leg.skipFirstCandle) {
      leg.skipFirstCandle = false;
      return false;
    }
    const pivot = leg.armedPivot;
    if (!pivot || !this.P.candleEntry || !this.inEntryWindow() || !this.canEnter(leg)) return false;
    const avg = (o + h + l + c) / 4;
    const level = pivot[1];
    if (c > level && avg > level && avg < c) this.enterPosition(leg, ltp, pivot, "candle");
    return false;
  }

  checkTickExits(leg, ltp) {
    const targetRs = leg.targetPoints * LOTSIZE;
    const sideTotal = leg.pnl + Sim.runningPnl(leg);
    if (sideTotal >= targetRs - 1e-6) {
      this.exitPosition(leg, ltp, "TARGET");
      return true;
    }
    if (this.P.trailAfter !== null) {
      if (ltp > leg.peak) leg.peak = ltp;
      if (leg.peak - leg.entryPrice >= this.P.trailAfter && ltp <= leg.peak - this.P.trailGap + 1e-9) {
        this.exitPosition(leg, ltp, "TRAIL");
        return true;
      }
    }
    if (ltp <= leg.entryPivot[1] - this.P.slBuffer + 1e-9) {
      this.exitPosition(leg, ltp, "SL");
      return true;
    }
    return false;
  }

  checkTickEntry(leg, ltp) {
    const pivot = leg.armedPivot;
    if (!pivot || this.P.tickEntry === null || !this.inEntryWindow() || !this.canEnter(leg)) return false;
    if (ltp >= pivot[1] + this.P.tickEntry - 1e-9) {
      this.enterPosition(leg, ltp, pivot, "tick");
      return true;
    }
    return false;
  }

  updateTouch(leg, ltp) {
    const prev = leg.prevLtp;
    if (prev === null) return;
    const lo = Math.min(prev, ltp);
    const hi = Math.max(prev, ltp);
    const crossed = leg.levels.filter((lv) => lo <= lv[1] && lv[1] <= hi);
    if (!crossed.length) return;
    const level = crossed.reduce((best, lv) => (Math.abs(lv[1] - ltp) < Math.abs(best[1] - ltp) ? lv : best), crossed[0]);
    if (!leg.armedPivot || leg.armedPivot[0] !== level[0] || leg.armedPivot[1] !== level[1]) leg.armedPivot = level;
  }

  checkMtm() {
    if (this.dayClosed) return;
    const total = this.realizedTotal() + Sim.runningPnl(this.legs.CE) + Sim.runningPnl(this.legs.PE);
    if (this.dayMaxLoss !== null && total <= this.dayMaxLoss + 0.1) {
      this.squareOffAll("MTM-SL");
    } else if (this.dayTarget !== null && total >= this.dayTarget - 0.1) {
      this.squareOffAll("MTM-TARGET");
    }
  }

  onTick(leg, ltp, candle = null) {
    leg.ltp = ltp;
    if (this.now >= TRADE_END) {
      this.squareOffAll("TIME");
      return;
    }
    if (leg.tradingDisabled || leg.rolling) {
      leg.prevLtp = ltp;
      return;
    }
    let exited = false;
    if (candle) exited = this.onCandleClose(leg, candle, ltp);
    if (leg.position) exited = this.checkTickExits(leg, ltp) || exited;
    if (!leg.position && !exited) this.updateTouch(leg, ltp);
    if (!leg.position && !exited) this.checkTickEntry(leg, ltp);
    leg.prevLtp = ltp;

    if (!leg.position && this.inRollWindow()) {
      const trigger = this.rollTrigger(ltp);
      if (trigger) this.startRoll(leg, trigger);
    }
    this.checkMtm();
  }

  startRoll(leg, trigger) {
    if (leg.rolling || leg.lastRollFail === this.now) return;
    const sel = this.selectRollStrike(leg.name, leg.strike, trigger, this.now);
    if (!sel) {
      leg.lastRollFail = this.now;
      return;
    }
    leg.rolling = true;
    leg.pending = sel;
  }

  finishRoll(leg) {
    const sel = leg.pending;
    leg.pending = null;
    leg.rolling = false;
    if (leg.position || leg.tradingDisabled || this.dayClosed) return;
    this.applyContract(leg, sel);
    leg.skipFirstCandle = false;
  }

  levelCandidates(leg) {
    const lv = leg.levels.map((x) => x[1]);
    if (leg.position) {
      lv.push(leg.entryPivot[1] - this.P.slBuffer);
      if (this.P.trailAfter !== null && leg.peak - leg.entryPrice >= this.P.trailAfter) lv.push(leg.peak - this.P.trailGap);
      const remaining = leg.targetPoints * LOTSIZE - leg.pnl;
      lv.push(leg.entryPrice + remaining / (LOTSIZE * leg.lot));
      const other = this.legs[leg.name === "CE" ? "PE" : "CE"];
      const rest = this.realizedTotal() + Sim.runningPnl(other);
      if (this.dayMaxLoss !== null) lv.push(leg.entryPrice + (this.dayMaxLoss - rest) / (LOTSIZE * leg.lot));
      if (this.dayTarget !== null) lv.push(leg.entryPrice + (this.dayTarget - rest) / (LOTSIZE * leg.lot));
    } else {
      if (leg.armedPivot && this.P.tickEntry !== null) lv.push(leg.armedPivot[1] + this.P.tickEntry);
      lv.push(this.P.rollUpper + TICK_EPS);
      lv.push(this.P.rollLower - TICK_EPS);
    }
    return lv;
  }

  walk(leg, a, b) {
    let cur = a;
    for (;;) {
      if (leg.tradingDisabled || leg.rolling || this.dayClosed) return;
      let step;
      if (b > cur) {
        const nxt = this.levelCandidates(leg).filter((x) => cur < x && x < b);
        step = nxt.length ? Math.min(...nxt) : b;
      } else if (b < cur) {
        const nxt = this.levelCandidates(leg).filter((x) => b < x && x < cur);
        step = nxt.length ? Math.max(...nxt) : b;
      } else {
        return;
      }
      this.onTick(leg, round(step, 4));
      cur = step;
      if (step === b) return;
    }
  }

  runBar(leg, bar) {
    const [o, h, l, c] = bar;
    const tf = this.P.tf;
    const k = Math.floor((toMin(this.now) - toMin("09:15")) / tf);
    let candle = null;
    const b = leg.bucket;
    if (b && b.k !== k) {
      candle = [b.o, b.h, b.l, b.c];
      leg.bucket = null;
    }
    leg.bucket = leg.bucket ? { k, o: leg.bucket.o, h: Math.max(leg.bucket.h, h), l: Math.min(leg.bucket.l, l), c } : { k, o, h, l, c };
    this.onTick(leg, o, candle);
    const p = this.P.pathMode === "pess" || c >= o ? [o, l, h, c] : [o, h, l, c];
    for (let i = 0; i < p.length - 1; i++) this.walk(leg, p[i], p[i + 1]);
  }

  /** returns an error string when the day cannot be traded (same cases as production), else null */
  run() {
    this.now = TRADE_START;
    for (const side of ["CE", "PE"]) {
      const sel = this.selectInitialStrike(side);
      if (!sel) return `no ${side} strike near ${this.P.targetLtp} with previous-day data`;
      this.applyContract(this.legs[side], sel);
    }
    for (const hhmm of minutesBetween(TRADE_START, "15:29")) {
      this.now = hhmm;
      for (const side of ["CE", "PE"]) {
        const leg = this.legs[side];
        if (leg.pending) this.finishRoll(leg);
        const bar = this.data[side].get(leg.strike)?.[hhmm];
        if (bar) this.runBar(leg, bar);
        else if (hhmm >= TRADE_END) this.onTick(leg, leg.ltp);
      }
      if (this.dayClosed) break;
    }
    if (!this.dayClosed) this.squareOffAll("TIME");
    return null;
  }
}
