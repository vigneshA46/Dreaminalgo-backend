/**
 * BACKTEST — Pivot_based_buying_strategy  (key: pivot_option_buying_cum, was pivot_cumulative_option_buying)
 *
 * Pivot touch / candle-close / tick entries on CE and PE options, with every setting switchable. With the default
 * settings the result is the same as the old cumulative pivot strategy.
 *
 * MODE
 *   option : each option (CE, PE) is traded on its OWN chart. Pivots S3..R3 come from that option's previous-day
 *            H / L / C (the close is the volume weighted close of 15:00-15:29). Entry = close above an armed pivot (average
 *            price rule) or a tick at pivot + buffer. The strike is picked at 09:16 (ATM / ITM / OTM or by LTP) and
 *            changed ("rolled") when its premium leaves the band (default 170-280).
 *   index  : the signals come from the NIFTY index chart (pivots from the index previous-day H / L / C, the close is the
 *            last 1-min close). CE leg: a close ABOVE an armed pivot (avg between pivot and close ... reversed) buys a CE;
 *            PE leg: a close BELOW an armed pivot buys a PE. The strike is chosen at the moment of entry (same strike
 *            settings). The stop loss is on the index chart; the traded option has its own optional point / money stop.
 *            Prices of the option at a tick inside a minute are read on its own 1-min path at the same time of the minute
 *            (every bar is a 4-point path O-L-H-C / O-H-L-C, each leg one third of the minute).
 *
 * PIVOT DAY   current  = the previous trading day's H / L / C (the usual pivot)
 *             previous = the day before that
 * ENTRY       candle close beyond an armed pivot (avg rule) -> fills at the next tick; and, if the buffer is on, a tick
 *             at pivot + buffer (CE side) / pivot - buffer (index PE side). Armed = the pivot touched last.
 *             Confirmation (optional): the last completed candle of the same chart closed above (below for the index PE leg)
 *             its EMA / VWAP (VWAP only on option charts).
 * EXIT        stop loss on the pivot: candle close back through it and / or a tick slBuffer beyond it; the per-trade stop
 *             in option points or money from the entry price; the target (cumulative side target, or a trade target fixed
 *             / recover-loss in points or money); trailing (points / money steps, or Heikin Ashi candle lows / highs, the
 *             trail replaces the pivot stop once it starts); day MTM target / SL; 15:14 square off.
 * LOTS        start lot, +N lots after every M-th stop loss in a row up to the max lot, back to the start lot after a target.
 * RE-ARM      on: after a target a fresh pivot touch is needed (a stop always needs one); off: after a target the next
 *             entry can follow straight away.
 */

import {
  BacktestError,
  round,
  minutesBetween,
  prevDayOhlc,
  calculatePivots,
  buildSummary,
  TICK_EPS,
} from "./backtest.service.js";
import { runDays, validateSkipWeekdays } from "./backtestRunner.js";
import { NIFTY_MARKET, money, spreadCost } from "./market.js";
import { indexChart, indexMarkers, optionTradeCharts, aggregateBars } from "./charts.js";
import { parseStrike, strikeLabel } from "./firstCandleLine.service.js";

// =========================
// CONFIG
// =========================

const TF_MINUTES = [1, 3, 5, 15];
const STEP = 50;
const SELECT_BAR = "09:16"; // the strike is picked on the close of this 1-min bar (as before)
const MAX_ROLL_STEPS = 20;
const MAX_STRIKE_CANDIDATES = 6;
const CUM_TARGET_START_POINTS = 50;
const CUM_TARGET_STEP_POINTS = 50;
const EPS_PT = 0.001; // injected level prices are rounded to 4 decimals

export const PIVOT_DEFAULTS = {
  mode: "option", // option | index
  timeframe: 1,
  pivotDay: "current", // current (previous day's H/L/C) | previous (the day before)
  strikeMode: "ltp", // ltp | offset
  strike: "ATM",
  ltpMode: "nearest", // nearest | above | below
  ltpValue: 180,
  strikeChange: { enabled: true, lower: 170, upper: 280 }, // option mode
  buffer: { enabled: true, value: 12 },
  slType: "both", // both | close | tick
  slBuffer: 8,
  tradeSl: { enabled: false, unit: "points", value: 20 },
  sideTarget: "cumulative", // cumulative | trade | none
  tradeTarget: { kind: "fixed", unit: "points", value: 30 },
  rearm: true,
  startLot: 2,
  maxLot: 15,
  lotIncrease: { enabled: true, value: 1 },
  lotIncreaseEvery: 2,
  trail: { mode: "off", start: 20, step: 10, haTimeframe: 5 }, // off | points | mtm | heikin
  confirm: { type: "off", period: 20 }, // off | ema | vwap
  noEntry: { enabled: false, ranges: [{ from: "12:00", to: "13:30" }] }, // no NEW entries inside these ranges (from <= time < to)
  dayTarget: { enabled: false, value: 5000 },
  daySl: { enabled: true, value: 13000 },
};

const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const pathOf = (bar) => {
  const [o, h, l, c] = bar;
  return c >= o ? [o, l, h, c] : [o, h, l, c];
};
/** price on a 4-point path at t in [0, 1] (each leg of the path is a third of the minute) */
const atPath = (p, t) => {
  const x = Math.min(Math.max(t, 0), 1) * 3;
  const i = Math.min(Math.floor(x), 2);
  return p[i] + (p[i + 1] - p[i]) * (x - i);
};

// =========================
// OPTIONS
// =========================

/** request body "options" -> rules; throws BacktestError(400) with a list of messages */
export function pivotRules(raw = {}, mk = null) {
  const gold = !!mk?.gold;
  const o = raw && typeof raw === "object" ? raw : {};
  const D = PIVOT_DEFAULTS;
  const errors = [];
  const pick = (name, allowed) => {
    const v = o[name] === undefined ? D[name] : String(o[name]).toLowerCase();
    if (!allowed.includes(v)) errors.push(`options.${name} must be ${allowed.join(", ")}`);
    return v;
  };
  const obj = (name) => {
    const v = o[name] === undefined ? {} : o[name];
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      errors.push(`options.${name} must be an object`);
      return { ...D[name] };
    }
    return { ...D[name], ...v };
  };
  const num = (v, label, { min = 0, max = Infinity, int = false, gt = false } = {}) => {
    const n = Number(v);
    const bad = !Number.isFinite(n) || (gt ? n <= min : n < min) || n > max || (int && !Number.isInteger(n));
    if (bad) errors.push(`${label} must be ${int ? "a whole number" : "a number"} ${gt ? "above" : "from"} ${min}${max === Infinity ? "" : ` to ${max}`}`);
    return n;
  };
  const toggled = (v, label) => {
    if (typeof v.enabled !== "boolean") errors.push(`${label}.enabled must be true or false`);
    return v.enabled === true;
  };

  const mode = pick("mode", ["option", "index"]);
  const timeframe = o.timeframe === undefined ? D.timeframe : Number(o.timeframe);
  if (!TF_MINUTES.includes(timeframe)) errors.push("options.timeframe must be 1, 3, 5 or 15 (minutes)");
  const pivotDay = pick("pivotDay", ["current", "previous"]);

  // strike
  const strikeMode = pick("strikeMode", ["ltp", "offset"]);
  const strikeOffset = parseStrike(o.strike === undefined ? D.strike : o.strike);
  if (strikeMode === "offset" && strikeOffset === null) errors.push("options.strike must be ATM, ITM1 ... ITM8 or OTM1 ... OTM5");
  const ltpMode = pick("ltpMode", ["nearest", "above", "below"]);
  const ltpValue = o.ltpValue === undefined ? D.ltpValue : Number(o.ltpValue);
  if (strikeMode === "ltp" && (!Number.isFinite(ltpValue) || ltpValue <= 0)) errors.push("options.ltpValue must be a price above 0");
  const sc = obj("strikeChange");
  let roll = null;
  if (toggled(sc, "options.strikeChange")) {
    const lower = num(sc.lower, "options.strikeChange.lower", { min: 0, gt: true });
    const upper = num(sc.upper, "options.strikeChange.upper", { min: 0, gt: true });
    if (Number.isFinite(lower) && Number.isFinite(upper) && lower + 10 >= upper) errors.push("options.strikeChange.upper must be at least 10 above lower");
    roll = { lower, upper };
  }

  // entry
  const bf = obj("buffer");
  const buffer = toggled(bf, "options.buffer") ? num(bf.value, "options.buffer.value", { min: 0, gt: true }) : null;
  const slType = pick("slType", ["both", "close", "tick"]);
  const slBuffer = num(o.slBuffer === undefined ? D.slBuffer : o.slBuffer, "options.slBuffer", { min: 0 });
  const rearm = o.rearm === undefined ? D.rearm : o.rearm;
  if (typeof rearm !== "boolean") errors.push("options.rearm must be true or false");

  // per-trade stop, target
  const ts = obj("tradeSl");
  let tradeSl = null;
  if (toggled(ts, "options.tradeSl")) {
    const unit = String(ts.unit).toLowerCase();
    if (!["points", "mtm"].includes(unit)) errors.push("options.tradeSl.unit must be points or mtm");
    tradeSl = { unit, value: num(ts.value, "options.tradeSl.value", { min: 0, gt: true }) };
  }
  const sideTarget = pick("sideTarget", ["cumulative", "trade", "none"]);
  const tt = obj("tradeTarget");
  let tradeTarget = null;
  if (sideTarget === "trade") {
    const kind = String(tt.kind).toLowerCase();
    const unit = String(tt.unit).toLowerCase();
    if (!["fixed", "recover"].includes(kind)) errors.push("options.tradeTarget.kind must be fixed or recover");
    if (!["points", "mtm"].includes(unit)) errors.push("options.tradeTarget.unit must be points or mtm");
    tradeTarget = { kind, unit, value: num(tt.value, "options.tradeTarget.value", { min: 0, gt: true }) };
  }

  // lots
  // gold: the ladder is in real lots (0.01, 0.02 ... 100); NIFTY: whole lots
  const lotNum = (v, label, hi) => {
    if (!gold) return num(v, label, { min: 1, max: hi, int: true });
    const n = num(v, label, { min: 0.01, max: hi });
    if (Number.isFinite(n) && Math.abs(n * 100 - Math.round(n * 100)) > 1e-9) errors.push(`${label} must be in steps of 0.01 lot`);
    return n;
  };
  const startLot = lotNum(o.startLot === undefined ? (gold ? mk.lots : D.startLot) : o.startLot, "options.startLot", 100);
  const maxLot = lotNum(o.maxLot === undefined ? (gold ? 100 : D.maxLot) : o.maxLot, "options.maxLot", gold ? 100 : 200);
  if (Number.isFinite(startLot) && Number.isFinite(maxLot) && maxLot < startLot) errors.push("options.maxLot must be at least the start lot");
  const li = obj("lotIncrease");
  const lotIncrease = toggled(li, "options.lotIncrease") ? lotNum(li.value, "options.lotIncrease.value", gold ? 100 : 50) : null;
  const lotEvery = num(o.lotIncreaseEvery === undefined ? D.lotIncreaseEvery : o.lotIncreaseEvery, "options.lotIncreaseEvery", { min: 1, max: 20, int: true });

  // trailing
  const tr = obj("trail");
  const trailMode = String(tr.mode).toLowerCase();
  if (!["off", "points", "mtm", "heikin"].includes(trailMode)) errors.push("options.trail.mode must be off, points, mtm or heikin");
  const trail = { mode: trailMode, start: null, step: null, haTf: null };
  if (trailMode === "points" || trailMode === "mtm") {
    trail.start = num(tr.start, "options.trail.start", { min: 0, gt: true });
    trail.step = num(tr.step, "options.trail.step", { min: 0, gt: true });
  } else if (trailMode === "heikin") {
    trail.haTf = Number(tr.haTimeframe);
    if (!TF_MINUTES.includes(trail.haTf)) errors.push("options.trail.haTimeframe must be 1, 3, 5 or 15 (minutes)");
  }

  // confirmation
  const cf = obj("confirm");
  const cType = String(cf.type).toLowerCase();
  if (!["off", "ema", "vwap"].includes(cType)) errors.push("options.confirm.type must be off, ema or vwap");
  if (cType === "vwap" && mode === "index") errors.push("options.confirm.type vwap needs option mode (the index has no volume)");
  const confirm = cType === "off" ? null : { type: cType, period: cType === "ema" ? num(cf.period, "options.confirm.period", { min: 1, max: 500, int: true }) : null };

  // time ranges without new entries
  const ne = obj("noEntry");
  let noEntry = [];
  if (toggled(ne, "options.noEntry")) {
    const list = Array.isArray(ne.ranges) ? ne.ranges : null;
    if (!list || !list.length || list.length > 10) errors.push("options.noEntry.ranges must be 1 to 10 ranges { from, to }");
    else {
      list.forEach((r, i) => {
        const ok = (x) => typeof x === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(x);
        if (!r || !ok(r.from) || !ok(r.to)) errors.push(`options.noEntry.ranges[${i}] needs from and to as HH:MM`);
        else if (r.from >= r.to) errors.push(`options.noEntry.ranges[${i}]: from must be before to`);
        else noEntry.push({ from: r.from, to: r.to });
      });
    }
  }

  // day limits (rupees)
  const limit = (name) => {
    const v = obj(name);
    if (!toggled(v, `options.${name}`)) return null;
    return num(v.value, `options.${name}.value`, { min: 0, gt: true });
  };
  const dayTarget = limit("dayTarget");
  const daySl = limit("daySl");

  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return {
    mode, timeframe, pivotDay, strikeMode, strikeOffset, ltpMode, ltpValue, roll, buffer, slType, slBuffer, rearm,
    tradeSl, sideTarget, tradeTarget, startLot, maxLot, lotIncrease, lotEvery, trail, confirm, noEntry,
    dayTarget, dayMaxLoss: daySl === null ? null : -daySl,
  };
}

export const validatePivotBasedOptions = (options, mk = null) => {
  validateSkipWeekdays(options);
  pivotRules(options, mk);
};

// =========================
// INDICATORS
// =========================

/** 1-min bars -> candles of tf minutes aligned to 09:15, with the cumulative VWAP at each candle's last minute */
function confirmCandles(bars, tf, open = "09:15", last = "15:29") {
  const out = [];
  let pv = 0;
  let vol = 0;
  const o = toMin(open);
  for (const hhmm of minutesBetween(open, last)) {
    const b = bars?.[hhmm];
    if (!b) continue;
    const v = b[4] > 0 ? b[4] : 0;
    pv += ((b[1] + b[2] + b[3]) / 3) * v;
    vol += v;
    const k = Math.floor((toMin(hhmm) - o) / tf);
    let c = out[out.length - 1];
    if (!c || c.k !== k) {
      c = { k, end: toHHMM(o + (k + 1) * tf), close: b[3] };
      out.push(c);
    }
    c.close = b[3];
    c.vwap = vol > 0 ? pv / vol : null;
  }
  return out;
}

/** index previous-day levels: H / L of the day, close = the last 1-min close */
function indexOhlc(bars, open = "09:15", last = "15:29") {
  const keys = Object.keys(bars || {}).filter((k) => k >= open && k <= last).sort();
  if (!keys.length) return null;
  const rows = keys.map((k) => bars[k]);
  return { high: Math.max(...rows.map((b) => b[1])), low: Math.min(...rows.map((b) => b[2])), close: round(bars[keys[keys.length - 1]][3], 2) };
}

// =========================
// ONE DAY SIMULATION
// =========================

export class PivotBasedDaySim {
  static needsIndex = true;
  static indexHistoryDays = 4;
  static gold = true; // reads its clock and contract from ctx.market, so it also runs on gold
  /** options -> rules (the range strategy swaps in its own) */
  static rulesFrom(options, mk) {
    return pivotRules(options, mk);
  }
  static wantsPrev(options) {
    try {
      return pivotRules(options).mode === "option";
    } catch {
      return true;
    }
  }
  static wantsPrev2(options) {
    try {
      const r = pivotRules(options);
      return r.mode === "option" && r.pivotDay === "previous";
    } catch {
      return false;
    }
  }

  constructor(day, todayData, prevData, index, ctx = {}) {
    this.day = day;
    this.data = todayData;
    this.prev = prevData;
    this.prev2 = ctx.prev2 || null;
    this.index = index || {};
    this.history = ctx.history || [];
    this.rules = this.constructor.rulesFrom(ctx.options, ctx.market);
    this.mk = ctx.market || NIFTY_MARKET;
    this.name = this.mk.gold ? "Gold" : "NIFTY";
    this.selectBar = this.mk.select; // the strike is picked on the close of this bar
    this.tradeStart = toHHMM(toMin(this.mk.select) + 1); // 09:17 on NIFTY
    // gold: one price series per side, so no strike choice / rolling; every "lot" of the ladder is your lot size
    this.lotUnit = 1; // gold: the ladder is already in real lots
    if (this.mk.gold) this.rules = { ...this.rules, roll: null, strikeMode: "offset" };
    this.legs = { CE: this.initLeg("CE"), PE: this.initLeg("PE") };
    this.dayClosed = false;
    this.closeReason = null;
    this.trades = [];
    this.events = [];
    this.now = null;
    this.t = 0; // time inside the current minute, 0 .. 1
    this.seq = 0; // tick counter
    this.confCache = new Map();
    this.indexPivot = null;
    this.contractLevels = new Map(); // `${side}-${strike}` -> pivot lines of every contract that was watched / traded
  }

  get isIndex() {
    return this.rules.mode === "index";
  }

  initLeg(name) {
    return {
      name, unitQty: this.mk.lotSize * this.lotUnit, sgn: this.rules.sell ? -1 : 1, // sgn: +1 the option is bought, -1 it is sold (short); dir: the way the signal chart must break
      dir: (this.rules.mode === "index" && name === "PE" ? -1 : 1) * (this.rules.sell ? -1 : 1),
      strike: null, levels: [], ohlc: null, firstLevels: null,
      armedPivot: null, prevSig: null, skipFirstCandle: true, sigLtp: null,
      position: false, entryPrice: null, entryTime: null, entryPivot: null, entryReason: null, entryType: null, entrySig: null, enteredSeq: -1,
      lot: this.rules.startLot, targetPoints: CUM_TARGET_START_POINTS, ltp: 0, carried: 0, slStreak: 0,
      targetPrice: null, trailOn: false, trailStop: null,
      tradingDisabled: false, rolling: false, pending: null,
      strikesUsed: [], maxLot: this.rules.startLot, lastRollFail: null,
      pnl: 0, bucket: null, hab: null, haPrev: null, optPath: null,
    };
  }

  log(type, msg, extra = {}) {
    this.events.push({ time: this.now, type, message: msg, ...extra });
  }

  // ---------- selection (option mode) ----------

  pivotSource() {
    return this.rules.pivotDay === "previous" ? this.prev2 : this.prev;
  }

  buildSelection(side, strike, ltp) {
    const src = this.pivotSource();
    const ohlc = prevDayOhlc(src?.[side]?.get(strike), this.mk);
    if (!ohlc) return null;
    const { pivots, levels } = calculatePivots(ohlc);
    return { strike, ltp, ohlc, pivots, levels };
  }

  chainRows(side, hhmm) {
    const rows = [];
    for (const [strike, bars] of this.data[side]) {
      const b = bars[hhmm];
      if (b && b[3] > 0) rows.push([strike, b[3]]);
    }
    return rows.sort((a, b) => a[0] - b[0]);
  }

  /** rows [strike, price] ordered by the LTP rule: nearest to / the closest at or above / the closest at or below the input */
  rankByLtp(rows) {
    const { ltpMode, ltpValue } = this.rules;
    const pool = ltpMode === "above" ? rows.filter((x) => x[1] >= ltpValue) : ltpMode === "below" ? rows.filter((x) => x[1] <= ltpValue) : rows;
    return [...pool].sort((a, b) => Math.abs(a[1] - ltpValue) - Math.abs(b[1] - ltpValue));
  }

  selectInitialStrike(side) {
    const rows = this.chainRows(side, this.selectBar);
    let cands;
    if (this.mk.gold) {
      cands = rows.slice(0, 1); // the one gold series
    } else if (this.rules.strikeMode === "offset") {
      const spot = this.index?.[this.selectBar]?.[3] ?? this.data.spot?.[this.selectBar];
      if (!(spot > 0)) return null;
      const atm = Math.round(spot / STEP) * STEP;
      const n = this.rules.strikeOffset;
      const strike = side === "CE" ? atm - n * STEP : atm + n * STEP;
      cands = rows.filter((r) => r[0] === strike);
    } else {
      cands = this.rankByLtp(rows).slice(0, MAX_STRIKE_CANDIDATES);
    }
    for (const [strike, ltp] of cands) {
      const sel = this.buildSelection(side, strike, ltp);
      if (sel) return sel;
    }
    return null;
  }

  rollTrigger(ltp) {
    const r = this.rules.roll;
    if (!r) return null;
    if (ltp > r.upper) return "HIGH";
    if (ltp < r.lower) return "LOW";
    return null;
  }

  /** +1 -> higher strikes, -1 -> lower strikes */
  static rollDirection(side, trigger) {
    if (side === "CE") return trigger === "LOW" ? -1 : +1;
    return trigger === "LOW" ? +1 : -1;
  }

  selectRollStrike(side, currentStrike, trigger, hhmm) {
    const rows = this.chainRows(side, hhmm);
    const direction = PivotBasedDaySim.rollDirection(side, trigger);
    const pickMin = this.rules.roll.lower + 10;
    const pickMax = this.rules.roll.upper;
    let idx;
    if (direction > 0) {
      idx = rows.findIndex((r) => r[0] > currentStrike);
      if (idx === -1) idx = rows.length;
    } else {
      idx = -1;
      rows.forEach((r, i) => {
        if (r[0] < currentStrike) idx = i;
      });
    }
    let steps = 0;
    while (idx >= 0 && idx < rows.length && steps < MAX_ROLL_STEPS) {
      const [strike, ltp] = rows[idx];
      steps += 1;
      if (pickMin < ltp && ltp < pickMax) {
        const sel = this.buildSelection(side, strike, ltp);
        if (sel) return sel;
      } else if (trigger === "LOW" && ltp >= pickMax) {
        break;
      } else if (trigger === "HIGH" && ltp <= pickMin) {
        break;
      }
      idx += direction;
    }
    return null;
  }

  applyContract(leg, sel) {
    leg.strike = sel.strike;
    leg.levels = sel.levels;
    leg.ohlc = sel.ohlc;
    leg.armedPivot = null;
    leg.prevSig = null;
    leg.ltp = sel.ltp;
    leg.sigLtp = sel.ltp;
    leg.bucket = null; // candle being built for the new contract
    this.seedHa(leg);
    leg.strikesUsed.push(sel.strike);
    this.contractLevels.set(`${leg.name}-${sel.strike}`, { levels: sel.levels, ohlc: sel.ohlc });
    if (!leg.firstLevels) leg.firstLevels = sel.levels;
    this.log("SELECT", `${leg.name} ${sel.strike} LTP ${sel.ltp}`, {
      side: leg.name, strike: sel.strike, ltp: sel.ltp, prevDay: sel.ohlc, pivots: Object.fromEntries(sel.levels),
    });
  }

  // ---------- strike at entry (index mode) ----------

  /** option price of a strike at the current time of the minute */
  optionNow(side, strike) {
    const bar = this.data[side].get(strike)?.[this.now];
    return bar ? atPath(pathOf(bar), this.t) : null;
  }

  pickStrikeForEntry(leg, sig) {
    const side = leg.name;
    if (this.mk.gold) {
      const strike = this.data[side].keys().next().value;
      const price = this.optionNow(side, strike);
      return price > 0 ? { strike, price: round(price, 4) } : null;
    }
    if (this.rules.strikeMode === "offset") {
      const atm = Math.round(sig / STEP) * STEP;
      const n = this.rules.strikeOffset;
      const strike = side === "CE" ? atm - n * STEP : atm + n * STEP;
      const price = this.optionNow(side, strike);
      return price > 0 ? { strike, price: round(price, 4) } : null;
    }
    const rows = [...this.data[side].keys()]
      .sort((a, b) => a - b)
      .map((strike) => [strike, this.optionNow(side, strike)])
      .filter((x) => x[1] > 0);
    const best = this.rankByLtp(rows)[0];
    return best ? { strike: best[0], price: round(best[1], 4) } : null;
  }

  // ---------- confirmation (EMA / VWAP) ----------

  confirmRows(leg) {
    const c = this.rules.confirm;
    const tf = this.rules.timeframe;
    const key = this.isIndex ? "idx" : `${leg.name}-${leg.strike}`;
    if (this.confCache.has(key)) return this.confCache.get(key);
    let todayBars;
    let prevBars;
    if (this.isIndex) {
      todayBars = this.index;
      prevBars = this.history.length ? this.history[this.history.length - 1].bars : null;
    } else {
      todayBars = this.data[leg.name].get(leg.strike);
      prevBars = this.prev?.[leg.name]?.get(leg.strike);
    }
    const today = confirmCandles(todayBars, tf, this.mk.open, this.mk.dataEnd);
    let rows;
    if (c.type === "vwap") {
      rows = today.map((x) => ({ end: x.end, close: x.close, value: x.vwap }));
    } else {
      const prev = prevBars ? confirmCandles(prevBars, tf, this.mk.open, this.mk.dataEnd) : [];
      const alpha = 2 / (c.period + 1);
      let ema = null;
      for (const x of prev) ema = ema === null ? x.close : alpha * x.close + (1 - alpha) * ema;
      rows = today.map((x) => {
        ema = ema === null ? x.close : alpha * x.close + (1 - alpha) * ema;
        return { end: x.end, close: x.close, value: ema };
      });
    }
    this.confCache.set(key, rows);
    return rows;
  }

  /** the last completed candle of the chart (its end is at or before now) is on the right side of the EMA / VWAP */
  confirmed(leg) {
    if (!this.rules.confirm) return true;
    const rows = this.confirmRows(leg);
    let row = null;
    for (const r of rows) {
      if (r.end <= this.now) row = r;
      else break;
    }
    if (!row || !(row.value > 0)) return false;
    return leg.dir > 0 ? row.close > row.value : row.close < row.value;
  }

  // ---------- pnl ----------

  static runningPnl(leg) {
    if (!leg.position) return 0;
    return (leg.ltp - leg.entryPrice) * leg.sgn * leg.unitQty * leg.lot;
  }

  realizedTotal() {
    return this.legs.CE.pnl + this.legs.PE.pnl;
  }

  // ---------- orders ----------

  /** buys the option: index mode picks the strike now; returns false when no option price exists */
  openTrade(leg, sig, opt, pivot, reason, type) {
    let price = opt;
    if (this.isIndex) {
      const pickd = this.pickStrikeForEntry(leg, sig);
      if (!pickd) {
        this.log("SKIP", `${leg.name} entry skipped: no option price for the strike at ${this.now}`, { side: leg.name });
        return false;
      }
      leg.strike = pickd.strike;
      if (!leg.strikesUsed.includes(pickd.strike)) leg.strikesUsed.push(pickd.strike);
      price = pickd.price;
      reason = `${reason} (${this.name} ${round(sig, 2)})`;
    }
    this.enterPosition(leg, price, sig, pivot, reason, type);
    return true;
  }

  enterPosition(leg, price, sig, pivot, reason, type) {
    const r = this.rules;
    leg.position = true;
    leg.entryPrice = price;
    leg.entryTime = this.now;
    leg.entryPivot = pivot;
    leg.entryReason = reason;
    leg.entryType = type;
    leg.entrySig = sig;
    leg.enteredSeq = this.seq;
    leg.ltp = price;
    leg.trailOn = false;
    leg.trailStop = null;
    leg.targetPrice = null;
    leg.optPath = null;
    leg.maxLot = Math.max(leg.maxLot, leg.lot);
    if (r.sideTarget === "trade") {
      const t = r.tradeTarget;
      const qty = leg.unitQty * leg.lot;
      const base = t.unit === "points" ? t.value : t.value / qty;
      leg.targetPrice = price + leg.sgn * (base + (t.kind === "recover" ? leg.carried / qty : 0));
    }
    this.log("ENTRY", `${leg.sgn > 0 ? "BUY" : "SELL"} ${leg.name} ${leg.strike} @ ${price.toFixed(2)} lot ${leg.lot} | ${reason}`, {
      side: leg.name, strike: leg.strike, price: round(price), lot: leg.lot,
    });
  }

  exitPosition(leg, price, reason, kind) {
    const r = this.rules;
    const cost = spreadCost(this.mk, leg.lot * this.lotUnit); // the broker's spread, once per trade (0 when off)
    const tradePnl = (price - leg.entryPrice) * leg.sgn * leg.unitQty * leg.lot - cost;
    leg.pnl += tradePnl;
    this.trades.push({
      side: leg.name,
      strike: leg.strike,
      lot: leg.lot,
      quantity: round(leg.lot * leg.unitQty, 2),
      entryTime: leg.entryTime,
      entryPrice: round(leg.entryPrice),
      exitTime: this.now,
      exitPrice: round(price),
      pivot: `${leg.entryPivot[0]} ${leg.entryPivot[1]}`,
      entryType: leg.entryType,
      direction: leg.dir > 0 ? "UP" : "DOWN",
      points: round((price - leg.entryPrice) * leg.sgn),
      ...(cost ? { cost: round(cost) } : {}),
      ...(this.isIndex ? { signalEntry: round(leg.entrySig, 2), signalExit: round(leg.sigLtp, 2) } : {}),
      entryReason: leg.entryReason,
      exitReason: reason,
      exitType: kind,
      pnl: round(tradePnl),
      sidePnlAfter: round(leg.pnl),
      ...this.tradeExtras(leg),
    });
    this.log("EXIT", `EXIT ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${reason} | ${tradePnl.toFixed(0)}`, {
      side: leg.name, strike: leg.strike, price: round(price), pnl: round(tradePnl), exitType: kind,
    });

    leg.carried = Math.max(0, leg.carried - tradePnl);
    leg.position = false;
    leg.entryPrice = null;
    leg.entryTime = null;
    leg.entryPivot = null;
    leg.targetPrice = null;
    leg.trailOn = false;
    leg.trailStop = null;
    leg.optPath = null;

    // fresh pivot touch required after exit (a stop always, a target only with re-arm)
    const stopKind = kind === "SL" || kind === "TRADE_SL" || kind === "TRAIL";
    if (stopKind || (kind === "TARGET" && r.rearm)) leg.armedPivot = null;

    this.updateLots(leg, kind, tradePnl, stopKind);
  }

  /** lot progression: a target (or a trail that closes in profit) back to the start lot; a stop counts towards the increase */
  updateLots(leg, kind, tradePnl, stopKind) {
    const r = this.rules;
    const win = kind === "TARGET" || (kind === "TRAIL" && tradePnl >= 0);
    if (win) {
      leg.lot = r.startLot;
      leg.slStreak = 0;
      if (kind === "TARGET") {
        leg.targetPoints += CUM_TARGET_STEP_POINTS;
        while (leg.targetPoints * leg.unitQty <= leg.pnl) leg.targetPoints += CUM_TARGET_STEP_POINTS;
      }
    } else if (stopKind) {
      leg.slStreak += 1;
      if (r.lotIncrease !== null && leg.slStreak % r.lotEvery === 0) leg.lot = round(Math.min(leg.lot + r.lotIncrease, r.maxLot), 2);
    }
  }

  squareOffAll(reason) {
    if (this.dayClosed) return;
    for (const leg of Object.values(this.legs)) {
      if (leg.position) this.exitPosition(leg, leg.ltp, reason, "FORCE");
      leg.tradingDisabled = true;
    }
    this.dayClosed = true;
    this.closeReason = reason;
  }

  // ---------- strategy ----------

  /** a new entry is allowed: inside the trade window and outside every no-entry range */
  canEnter(leg) { // eslint-disable-line no-unused-vars
    return this.inTradeWindow() && !this.rules.noEntry.some((r) => r.from <= this.now && this.now < r.to);
  }

  inTradeWindow() {
    return this.tradeStart <= this.now && this.now < this.mk.tradeEnd;
  }

  /** the level the stop loss sits on: the pivot of the entry (the range strategy can use another line) */
  slRef(leg) {
    return leg.entryPivot;
  }

  /** extra fields of a finished trade (the range strategy adds its lines) */
  tradeExtras() {
    return {};
  }

  /** how the line stop works for this trade: a trade entered on a tick can have its own (point entry stop: tick N points beyond the line + candle close) */
  /** the tick-entry stop is in force for the whole trade, or (scope "candle") only during the 1-minute candle of the entry */
  tickStopOn(leg) {
    const ps = this.rules.pointStop;
    return !!ps && leg.entryType === "TICK" && (ps.scope !== "candle" || this.now === leg.entryTime);
  }

  stopType(leg) {
    return this.tickStopOn(leg) ? "both" : this.rules.slType;
  }

  stopBuffer(leg) {
    return this.tickStopOn(leg) ? this.rules.pointStop.value : this.rules.slBuffer;
  }

  onCandleClose(leg, candle, sig, opt) {
    const [o, h, l, c] = candle;
    const d = leg.dir;

    // ---- candle close stop loss (index chart in index mode) ----
    if (leg.position) {
      if (this.stopType(leg) !== "tick" && !leg.trailOn) {
        const pv = this.slRef(leg);
        if (d > 0 ? c < pv[1] : c > pv[1]) {
          this.exitPosition(leg, opt, `Candle close ${c} ${d > 0 ? "<" : ">"} ${pv[0]} ${pv[1]}${this.isIndex ? ` (${this.name})` : ""}`, "SL");
          return true;
        }
      }
      return false;
    }

    // first candle after (re)selection is partial -> ignore for entry
    if (leg.skipFirstCandle) {
      leg.skipFirstCandle = false;
      return false;
    }
    if (this.rules.candleEntry === false) return false;
    const pivot = leg.armedPivot;
    if (!pivot || !this.canEnter(leg)) return false;
    const avg = (o + h + l + c) / 4;
    const level = pivot[1];
    const ok = d > 0 ? c > level && avg > level && avg < c : c < level && avg < level && avg > c;
    if (ok && this.confirmed(leg)) this.openTrade(leg, sig, opt, pivot, `Candle close ${d > 0 ? ">" : "<"} ${pivot[0]} ${pivot[1]}`, "CANDLE");
    return false;
  }

  /** option-price distance of a money amount for this leg's lots */
  perUnit(leg, unit, v) {
    return unit === "points" ? v : v / (leg.unitQty * leg.lot);
  }

  /** points / money trailing: moves the stop up one step each time the profit grows by a step beyond the start */
  updateTrail(leg, opt) {
    const t = this.rules.trail;
    const start = this.perUnit(leg, t.mode === "mtm" ? "mtm" : "points", t.start);
    const step = this.perUnit(leg, t.mode === "mtm" ? "mtm" : "points", t.step);
    const profit = (opt - leg.entryPrice) * leg.sgn;
    if (profit < start - EPS_PT) return;
    leg.trailOn = true;
    const steps = Math.floor((profit - start + EPS_PT) / step);
    const stop = leg.entryPrice + leg.sgn * steps * step;
    if (leg.trailStop === null || (leg.sgn > 0 ? stop > leg.trailStop : stop < leg.trailStop)) leg.trailStop = stop;
  }

  checkTickExits(leg, sig, opt) {
    const r = this.rules;
    const d = leg.dir;
    // ---- target ----
    if (r.sideTarget === "cumulative") {
      const targetRs = leg.targetPoints * leg.unitQty;
      const sideTotal = leg.pnl + PivotBasedDaySim.runningPnl(leg);
      if (sideTotal >= targetRs - 1e-6) {
        this.exitPosition(leg, opt, `Side target ${this.mk.symbol}${targetRs.toFixed(0)} (side pnl ${sideTotal.toFixed(0)})`, "TARGET");
        return true;
      }
    } else if (r.sideTarget === "trade" && leg.targetPrice !== null && (opt - leg.targetPrice) * leg.sgn >= -EPS_PT) {
      const t = r.tradeTarget;
      this.exitPosition(leg, opt, `Trade target ${leg.targetPrice.toFixed(2)} reached (${t.kind === "recover" ? "recover loss + " : ""}${t.value} ${t.unit === "points" ? "points" : this.mk.symbol})`, "TARGET");
      return true;
    }

    // ---- trailing stop ----
    if (r.trail.mode === "points" || r.trail.mode === "mtm") this.updateTrail(leg, opt);
    if (leg.trailOn && leg.trailStop !== null) {
      const heikin = r.trail.mode === "heikin";
      const hit = heikin ? (d > 0 ? sig <= leg.trailStop + EPS_PT : sig >= leg.trailStop - EPS_PT) : (opt - leg.trailStop) * leg.sgn <= EPS_PT;
      if (hit) {
        const what = heikin ? `Heikin Ashi trail ${round(leg.trailStop, 2)} (${r.trail.haTf}-min)` : `Trail ${round(leg.trailStop, 2)}`;
        this.exitPosition(leg, opt, `${what} touched at ${heikin ? `${round(sig, 2)}` : opt.toFixed(2)}`, "TRAIL");
        return true;
      }
    }

    // ---- per-trade stop from the entry price ----
    if (r.tradeSl) {
      const lvl = leg.entryPrice - leg.sgn * this.perUnit(leg, r.tradeSl.unit, r.tradeSl.value);
      if ((opt - lvl) * leg.sgn <= EPS_PT) {
        this.exitPosition(leg, opt, `Trade SL ${r.tradeSl.value} ${r.tradeSl.unit === "points" ? "points" : this.mk.symbol} from entry ${round(leg.entryPrice, 2)}`, "TRADE_SL");
        return true;
      }
    }

    // ---- pivot stop (tick), until a trail has started ----
    if (this.stopType(leg) !== "close" && !leg.trailOn) {
      const pv = this.slRef(leg);
      const sb = this.stopBuffer(leg);
      if (d > 0 ? sig <= pv[1] - sb + 1e-9 : sig >= pv[1] + sb - 1e-9) {
        this.exitPosition(leg, opt, `Tick ${sig.toFixed(2)} ${d > 0 ? "<=" : ">="} ${pv[0]} ${pv[1]} ${d > 0 ? "-" : "+"} ${sb}${this.isIndex ? ` (${this.name})` : ""}`, "SL");
        return true;
      }
    }
    return false;
  }

  checkTickEntry(leg, sig, opt) {
    const pivot = leg.armedPivot;
    const buf = this.rules.buffer;
    if (!pivot || buf === null || !this.canEnter(leg)) return false;
    const d = leg.dir;
    const trig = d > 0 ? pivot[1] + buf : pivot[1] - buf;
    if (d > 0 ? sig >= trig - 1e-9 : sig <= trig + 1e-9) {
      if (!this.confirmed(leg)) return false;
      return this.openTrade(leg, sig, opt, pivot, `Tick ${d > 0 ? ">=" : "<="} ${pivot[0]} ${pivot[1]} ${d > 0 ? "+" : "-"} ${buf}`, "TICK");
    }
    return false;
  }

  updateTouch(leg, sig) {
    const prev = leg.prevSig;
    if (prev === null) return;
    const lo = Math.min(prev, sig);
    const hi = Math.max(prev, sig);
    const crossed = leg.levels.filter((lv) => lo <= lv[1] && lv[1] <= hi);
    if (!crossed.length) return;
    const level = crossed.reduce((best, lv) => (Math.abs(lv[1] - sig) < Math.abs(best[1] - sig) ? lv : best), crossed[0]);
    if (!leg.armedPivot || leg.armedPivot[0] !== level[0] || leg.armedPivot[1] !== level[1]) leg.armedPivot = level;
  }

  checkMtm() {
    const total = this.realizedTotal() + PivotBasedDaySim.runningPnl(this.legs.CE) + PivotBasedDaySim.runningPnl(this.legs.PE);
    if (this.dayClosed) return;
    // the injected tick levels are rounded to 4 decimals: allow Rs 0.1 so a tick sitting on the limit counts as hitting it
    if (this.rules.dayMaxLoss !== null && total <= this.rules.dayMaxLoss + 0.1) {
      this.log("MTM", `MTM LIMIT HIT (${total.toFixed(0)})`);
      this.squareOffAll(`MTM ${this.rules.dayMaxLoss}`);
    } else if (this.rules.dayTarget !== null && total >= this.rules.dayTarget - 0.1) {
      this.log("MTM", `MTM TARGET HIT (${total.toFixed(0)})`);
      this.squareOffAll(`MTM +${this.rules.dayTarget}`);
    }
  }

  /** a Heikin Ashi candle completed: for an open trade the stop moves to its low (high for the index PE leg), never back */
  onHaClose(leg, ha) {
    if (!leg.position || leg.enteredSeq === this.seq) return;
    const cand = leg.dir > 0 ? ha.l : ha.h;
    leg.trailOn = true;
    if (leg.trailStop === null || (leg.dir > 0 ? cand > leg.trailStop : cand < leg.trailStop)) leg.trailStop = cand;
  }

  /**
   * One tick of one leg. sig = price of the signal chart (the option itself in option mode, the NIFTY in index mode),
   * opt = price of the traded option (null when the leg holds nothing in index mode).
   */
  onTick(leg, sig, opt, closed = null) {
    this.seq += 1;
    leg.sigLtp = sig;
    if (opt !== null) leg.ltp = opt;
    else if (leg.position) opt = leg.ltp; // no option print this minute: the last price

    // ---- TIME EXIT ----
    if (this.now >= this.mk.tradeEnd) {
      this.squareOffAll(`TIME EXIT ${this.mk.tradeEnd}`);
      return;
    }
    if (leg.tradingDisabled || leg.rolling) {
      leg.prevSig = sig;
      return;
    }

    let exited = false;
    if (closed?.candle) exited = this.onCandleClose(leg, closed.candle, sig, opt);
    if (closed?.ha) this.onHaClose(leg, closed.ha);
    if (leg.position && opt === null) opt = leg.ltp; // just entered on this tick (index mode): the option price of the entry
    if (leg.position) exited = this.checkTickExits(leg, sig, opt) || exited;
    if (!leg.position && !exited) this.updateTouch(leg, sig);
    if (!leg.position && !exited) this.checkTickEntry(leg, sig, opt);
    leg.prevSig = sig;

    // ---- STRIKE CHANGE (option mode, only when flat) ----
    if (!this.isIndex && !leg.position && this.inTradeWindow()) {
      const trigger = this.rollTrigger(opt);
      if (trigger) this.startRoll(leg, trigger);
    }
    this.checkMtm();
  }

  // ---------- strike change ----------

  startRoll(leg, trigger) {
    if (leg.rolling || leg.lastRollFail === this.now) return;
    const sel = this.selectRollStrike(leg.name, leg.strike, trigger, this.now);
    if (!sel) {
      leg.lastRollFail = this.now;
      this.log("ROLL_FAIL", `${leg.name} ${leg.strike} LTP ${leg.ltp.toFixed(2)} roll ${trigger}: no strike in range`, { side: leg.name });
      return;
    }
    leg.rolling = true;
    leg.pending = sel;
    this.log("ROLL", `${leg.name} ${leg.strike} LTP ${leg.ltp.toFixed(2)} -> ${sel.strike} (LTP ${sel.ltp})`, { side: leg.name, from: leg.strike, to: sel.strike, trigger });
  }

  finishRoll(leg) {
    const sel = leg.pending;
    leg.pending = null;
    leg.rolling = false;
    if (leg.position || leg.tradingDisabled || this.dayClosed) return;
    this.applyContract(leg, sel);
    leg.skipFirstCandle = false; // the first candle of the new contract is complete in 1-min data
  }

  // ---------- tick path ----------

  /** prices of the SIGNAL chart where something happens (pivots, entry trigger, pivot stop, Heikin Ashi stop, strike change) */
  sigLevels(leg) {
    const r = this.rules;
    const d = leg.dir;
    const lv = leg.levels.map((x) => x[1]);
    if (leg.position) {
      if (this.stopType(leg) !== "close" && !leg.trailOn) {
        const pv = this.slRef(leg);
        lv.push(d > 0 ? pv[1] - this.stopBuffer(leg) : pv[1] + this.stopBuffer(leg));
      }
      if (r.trail.mode === "heikin" && leg.trailOn && leg.trailStop !== null) lv.push(leg.trailStop);
    } else {
      if (leg.armedPivot && r.buffer !== null) lv.push(d > 0 ? leg.armedPivot[1] + r.buffer : leg.armedPivot[1] - r.buffer);
      if (!this.isIndex && r.roll) {
        lv.push(r.roll.upper + TICK_EPS);
        lv.push(r.roll.lower - TICK_EPS);
      }
    }
    return lv;
  }

  /** prices of the TRADED option where something happens (targets, trade stop, trail, day limits) */
  optLevels(leg) {
    if (!leg.position) return [];
    const r = this.rules;
    const qty = leg.unitQty * leg.lot;
    const lv = [];
    if (r.sideTarget === "cumulative") lv.push(leg.entryPrice + leg.sgn * (leg.targetPoints * leg.unitQty - leg.pnl) / qty);
    else if (r.sideTarget === "trade" && leg.targetPrice !== null) lv.push(leg.targetPrice);
    if (r.tradeSl) lv.push(leg.entryPrice - leg.sgn * this.perUnit(leg, r.tradeSl.unit, r.tradeSl.value));
    if (r.trail.mode === "points" || r.trail.mode === "mtm") {
      const unit = r.trail.mode === "mtm" ? "mtm" : "points";
      const start = this.perUnit(leg, unit, r.trail.start);
      const step = this.perUnit(leg, unit, r.trail.step);
      if (!leg.trailOn) lv.push(leg.entryPrice + leg.sgn * start);
      else {
        lv.push(leg.trailStop);
        lv.push(leg.trailStop + leg.sgn * (start + step));
      }
    }
    const other = this.legs[leg.name === "CE" ? "PE" : "CE"];
    const rest = this.realizedTotal() + PivotBasedDaySim.runningPnl(other);
    if (r.dayMaxLoss !== null) lv.push(leg.entryPrice + leg.sgn * (r.dayMaxLoss - rest) / qty);
    if (r.dayTarget !== null) lv.push(leg.entryPrice + leg.sgn * (r.dayTarget - rest) / qty);
    return lv;
  }

  /** the open trade's option path in this minute (index mode), cached */
  optPathOf(leg) {
    if (!leg.position) return null;
    if (leg.optPath && leg.optPath.now === this.now) return leg.optPath.path;
    const bar = this.data[leg.name].get(leg.strike)?.[this.now];
    leg.optPath = { now: this.now, path: bar ? pathOf(bar) : null };
    return leg.optPath.path;
  }

  /** Heikin Ashi candles of the signal chart: returns the candle that just completed (or null) */
  feedHa(leg, hhmm, bar) {
    const [o, h, l, c] = bar;
    const tf = this.rules.trail.haTf;
    const hk = Math.floor((toMin(hhmm) - toMin(this.mk.open)) / tf);
    const hb = leg.hab;
    let ha = null;
    if (hb && hb.k !== hk) {
      const haC = (hb.o + hb.h + hb.l + hb.c) / 4;
      const haO = leg.haPrev ? (leg.haPrev.o + leg.haPrev.c) / 2 : (hb.o + hb.c) / 2;
      ha = { o: haO, c: haC, h: Math.max(hb.h, haO, haC), l: Math.min(hb.l, haO, haC) };
      leg.haPrev = { o: haO, c: haC };
      leg.hab = null;
    }
    leg.hab = leg.hab ? { k: hk, o: leg.hab.o, h: Math.max(leg.hab.h, h), l: Math.min(leg.hab.l, l), c } : { k: hk, o, h, l, c };
    return ha;
  }

  /** a new contract's Heikin Ashi chart starts at 09:15 like on a chart, not at the moment it was picked */
  seedHa(leg) {
    leg.hab = null;
    leg.haPrev = null;
    if (this.rules.trail.mode !== "heikin" || this.isIndex) return;
    const bars = this.data[leg.name].get(leg.strike);
    for (const hhmm of minutesBetween(this.mk.open, this.mk.dataEnd)) {
      if (hhmm >= this.now) break;
      if (bars?.[hhmm]) this.feedHa(leg, hhmm, bars[hhmm]);
    }
  }

  /** feeds the leg's candle builders with the signal chart's 1-min bar; returns the candle(s) that just completed */
  feed(leg, bar) {
    const [o, h, l, c] = bar;
    const out = { candle: null, ha: null };
    const k = Math.floor((toMin(this.now) - toMin(this.mk.open)) / this.rules.timeframe);
    const b = leg.bucket;
    if (b && b.k !== k) {
      out.candle = [b.o, b.h, b.l, b.c];
      leg.bucket = null;
    }
    leg.bucket = leg.bucket ? { k, o: leg.bucket.o, h: Math.max(leg.bucket.h, h), l: Math.min(leg.bucket.l, l), c } : { k, o, h, l, c };

    if (this.rules.trail.mode === "heikin") out.ha = this.feedHa(leg, this.now, bar);
    return out.candle || out.ha ? out : null;
  }

  /** one 1-min bar of the signal chart: first tick, then ticks at every level the path crosses, in time order */
  runBar(leg, sigBar) {
    const closed = this.feed(leg, sigBar);
    const sp = pathOf(sigBar);
    const optMode = !this.isIndex;
    this.t = 0;
    this.onTick(leg, sp[0], optMode ? sp[0] : this.optPathOf(leg)?.[0] ?? null, closed);

    for (let i = 0; i < 3; i++) {
      const a = sp[i];
      const b = sp[i + 1];
      let curU = 0;
      for (;;) {
        if (leg.tradingDisabled || leg.rolling || this.dayClosed) return;
        const op = optMode ? sp : this.optPathOf(leg);
        const ao = op ? op[i] : null;
        const bo = op ? op[i + 1] : null;
        let bestU = Infinity;
        let bestOnOpt = false;
        let bestX = 0;
        const consider = (x, from, to, onOpt) => {
          if (from === to) return;
          const u = (x - from) / (to - from);
          if (u > curU + 1e-12 && u < 1 && u < bestU) {
            bestU = u;
            bestOnOpt = onOpt;
            bestX = x;
          }
        };
        for (const x of this.sigLevels(leg)) consider(x, a, b, false);
        if (optMode) {
          for (const x of this.optLevels(leg)) consider(x, a, b, false); // same price space
        } else if (op) {
          for (const x of this.optLevels(leg)) consider(x, ao, bo, true);
        }
        if (bestU === Infinity) break;
        const sigP = bestOnOpt ? round(a + (b - a) * bestU, 4) : round(bestX, 4);
        const optP = optMode ? sigP : op ? (bestOnOpt ? round(bestX, 4) : round(ao + (bo - ao) * bestU, 4)) : null;
        this.t = (i + bestU) / 3;
        this.onTick(leg, sigP, optP);
        curU = bestU;
      }
      if (leg.tradingDisabled || leg.rolling || this.dayClosed) return;
      const op = optMode ? sp : this.optPathOf(leg);
      if (a !== b || (op && op[i] !== op[i + 1])) {
        this.t = (i + 1) / 3;
        this.onTick(leg, b, optMode ? b : op ? op[i + 1] : null);
      }
    }
  }

  // ---------- day ----------

  /** prepares the lines / strikes of the day; returns { start } or { error } */
  setup() {
    const r = this.rules;
    let start = this.tradeStart;
    if (this.isIndex) {
      if (!Object.keys(this.index).length) return { error: `no ${this.name} index data for this day` };
      const need = r.pivotDay === "previous" ? 2 : 1;
      if (this.history.length < need) return { error: `no ${this.name} data for the ${need === 2 ? "day before the previous trading day" : "previous trading day"}` };
      const src = this.history[this.history.length - need];
      const ohlc = indexOhlc(src.bars, this.mk.open, this.mk.dataEnd);
      if (!ohlc) return { error: `no ${this.name} bars on ${src.date} for the pivots` };
      const { levels } = calculatePivots(ohlc);
      this.indexPivot = { date: src.date, ohlc, levels };
      for (const leg of Object.values(this.legs)) {
        leg.levels = levels;
        leg.firstLevels = levels;
        leg.ohlc = ohlc;
        leg.skipFirstCandle = false;
      }
      start = this.mk.open;
    } else {
      if (r.pivotDay === "previous" && !this.prev2) return { error: "no option data for the day before the previous trading day (needed for the previous-day pivots)" };
      this.now = this.tradeStart;
      for (const side of ["CE", "PE"]) {
        const sel = this.selectInitialStrike(side);
        if (!sel) return { error: `no ${side} strike for the ${r.strikeMode === "offset" ? "chosen strike" : `LTP rule near ${r.ltpValue}`} with ${r.pivotDay === "previous" ? "day-before-previous" : "previous-day"} data` };
        this.applyContract(this.legs[side], sel);
      }
    }
    return { start };
  }

  run() {
    const prep = this.setup();
    if (prep.error) return prep.error;
    const { start } = prep;

    for (const hhmm of minutesBetween(start, this.mk.dataEnd)) {
      this.now = hhmm;
      for (const side of ["CE", "PE"]) {
        const leg = this.legs[side];
        if (leg.pending) this.finishRoll(leg);
        const bar = this.isIndex ? this.index[hhmm] : this.data[side].get(leg.strike)?.[hhmm];
        if (bar) this.runBar(leg, bar);
        else if (hhmm >= this.mk.tradeEnd) {
          this.t = 0;
          this.onTick(leg, leg.sigLtp ?? leg.ltp, null);
        }
      }
      if (this.dayClosed) break;
    }
    if (!this.dayClosed) this.squareOffAll(`TIME EXIT ${this.mk.tradeEnd}`);
    return null;
  }

  dayExtras() {
    const tf = this.rules.timeframe;
    const pivotColor = (name) => (name === "P" ? "#1c7ed6" : name.startsWith("R") ? "#2f9e44" : "#e03131");
    if (!this.isIndex) {
      // each traded option's chart carries that option's own pivot lines (of the previous day or the day before)
      const charts = optionTradeCharts(this.data, this.trades, tf, this.mk);
      const day = this.rules.pivotDay === "previous" ? "day before the previous day" : "previous day";
      for (const c of charts) {
        const cl = this.contractLevels.get(c.id.replace(/^opt-/, ""));
        if (!cl) continue;
        c.subtitle = `traded option · pivots of its ${day} (H ${cl.ohlc.high} L ${cl.ohlc.low} C ${cl.ohlc.close})`;
        c.levels = cl.levels.map(([name, value]) => ({ name: `${name} ${value}`, value, color: pivotColor(name), dash: "4 4" }));
      }
      return { charts };
    }
    const rows = aggregateBars(this.index, tf);
    const p = this.indexPivot;
    return {
      indexPivots: p && { date: p.date, high: p.ohlc.high, low: p.ohlc.low, close: p.ohlc.close, levels: Object.fromEntries(p.levels) },
      charts: [
        indexChart({
          title: `${this.name} ${tf}-min · pivots of ${p?.date ?? "-"}`,
          subtitle: `pivot lines of the ${this.name} ${this.mk.gold ? "price" : "index"}; entries and exits are the traded ${this.mk.gold ? "positions" : "options"}`,
          tf,
          rows,
          levels: (p?.levels || []).map(([name, value]) => ({ name: `${name} ${value}`, value, color: name === "P" ? "#1c7ed6" : name.startsWith("R") ? "#2f9e44" : "#e03131", dash: "4 4" })),
          markers: indexMarkers(this.trades),
        }),
        ...optionTradeCharts(this.data, this.trades, tf, this.mk),
      ],
    };
  }
}

// =========================
// RUNNER
// =========================

const describe = (rules) => {
  const r = rules;
  const bits = [];
  bits.push(r.mode === "index" ? `NIFTY index signals (pivots of the index, ${r.pivotDay === "previous" ? "day before the previous day" : "previous day"}), option bought at entry` : `each option on its own chart (pivots of the option, ${r.pivotDay === "previous" ? "day before the previous day" : "previous day"})`);
  return bits.join("; ");
};

export async function runPivotBasedBacktest(input) {
  const rules = pivotRules(input.options, input.mk);
  const mk = input.mk || NIFTY_MARKET;
  const inr = (x) => money(x, mk);

  const assemble = (run) => {
    const { summary, analysis } = buildSummary(run.days, mk);
    const ok = run.days.filter((d) => d.status === "ok");
    for (const d of ok) {
      d.tickEntries = d.trades.filter((t) => t.entryType === "TICK").length;
      d.candleEntries = d.trades.filter((t) => t.entryType === "CANDLE").length;
      d.tradeStops = d.trades.filter((t) => t.exitType === "TRADE_SL").length;
      d.trailExits = d.trades.filter((t) => t.exitType === "TRAIL").length;
    }
    const lines = [...analysis];
    if (ok.length) {
      const trades = ok.flatMap((d) => d.trades);
      const by = (k) => trades.filter((t) => t.exitType === k);
      const net = (a) => inr(a.reduce((x, t) => x + t.pnl, 0));
      const tick = trades.filter((t) => t.entryType === "TICK");
      const candle = trades.filter((t) => t.entryType === "CANDLE");
      lines.push(`Entries: ${tick.length} on a tick (net ${net(tick)}), ${candle.length} on a candle close (net ${net(candle)}).`);
      lines.push(`Exits: ${by("TARGET").length} target (net ${net(by("TARGET"))}), ${by("SL").length} pivot stop (net ${net(by("SL"))})` +
        `${rules.tradeSl ? `, ${by("TRADE_SL").length} trade SL (net ${net(by("TRADE_SL"))})` : ""}` +
        `${rules.trail.mode !== "off" ? `, ${by("TRAIL").length} trailing (net ${net(by("TRAIL"))})` : ""}` +
        `, ${by("FORCE").length} time / day limit (net ${net(by("FORCE"))}).`);
    }
    return {
      success: run.success,
      strategy: "pivot_option_buying_cum",
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: mk.lotSize,
        ...(mk.gold ? { market: mk.label, currency: mk.currency, window: `${mk.open} - ${mk.tradeEnd} ${mk.tz || "UTC"}`, lotUnit: "the lot ladder is in real lots", spreadCost: mk.spread > 0 ? `${mk.spread} points per trade` : "off" } : {}),
        mode: rules.mode,
        description: describe(rules),
        pivotDay: rules.pivotDay === "previous" ? "day before the previous trading day" : "previous trading day",
        baseLot: rules.startLot,
        maxLot: rules.maxLot,
        lotStepEverySl: rules.lotIncrease === null ? "off" : `+${rules.lotIncrease} lot every ${rules.lotEvery} stop loss(es) in a row`,
        candleMinutes: rules.timeframe,
        strike: mk.gold ? "not used (gold has no strikes)" : rules.strikeMode === "offset" ? `${strikeLabel(rules.strikeOffset)} of the NIFTY ${rules.mode === "index" ? "at the entry" : SELECT_BAR}` : `LTP ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}`,
        strikeChange: rules.mode === "index" ? "not used (strike chosen at entry)" : rules.roll ? `${rules.roll.lower} - ${rules.roll.upper}` : "off",
        entryBuffer: rules.buffer === null ? "off (candle close only)" : `${rules.buffer} points beyond the armed pivot`,
        stopLoss: `${rules.slType === "both" ? "candle close and tick" : rules.slType === "close" ? "candle close" : "tick"} on the pivot (tick buffer ${rules.slBuffer})`,
        tradeSl: rules.tradeSl ? `${rules.tradeSl.value} ${rules.tradeSl.unit === "points" ? "points" : mk.symbol} from the entry` : false,
        sideTarget: rules.sideTarget === "cumulative" ? `cumulative side target (${CUM_TARGET_START_POINTS} points, +${CUM_TARGET_STEP_POINTS})` : rules.sideTarget === "none" ? "none" : `${rules.tradeTarget.kind === "recover" ? "recover loss + " : ""}${rules.tradeTarget.value} ${rules.tradeTarget.unit === "points" ? "points" : mk.symbol} per trade`,
        rearm: rules.rearm,
        trail: rules.trail.mode === "off" ? false : rules.trail.mode === "heikin" ? `Heikin Ashi ${rules.trail.haTf}-min` : `${rules.trail.mode}: start ${rules.trail.start}, step ${rules.trail.step}`,
        confirm: rules.confirm ? (rules.confirm.type === "ema" ? `EMA ${rules.confirm.period}` : "VWAP") : false,
        dayTarget: rules.dayTarget,
        dayMaxLoss: rules.dayMaxLoss,
        tradeWindow: [toHHMM(toMin(mk.select) + 1), mk.tradeEnd],
        noEntry: rules.noEntry.length ? rules.noEntry.map((r) => `${r.from}-${r.to}`).join(", ") : false,
      },
      summary: ok.length ? summary : null,
      analysis: ok.length ? lines : ["No traded days in this range."],
      days: run.days,
      errors: run.errors,
      logs: run.logs,
      meta: run.meta,
    };
  };

  const run = await runDays(input, PivotBasedDaySim, "pivot based", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
