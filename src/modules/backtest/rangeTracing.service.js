/**
 * BACKTEST — Range_tracing_strategy  (key: range_tracing_strategy)
 *
 * A range breakout on CE / PE options. The range is drawn once a day from one tracked candle or a time window
 * ([from, to) of 1-min bars); nothing is traded before the range is complete. It runs on the engine of the
 * Pivot_based_buying_strategy (pivotBased.service.js): the "pivots" are replaced by the range lines and everything else
 * (strike selection, lots, per-trade stop / target, trailing, EMA / VWAP confirmation, no-entry ranges, day limits,
 * the tick-path simulation) is the same code.
 *
 * RANGE      tracking  candle : one candle (start time + timeframe)   time : from - to
 *            basis     highlow   : upper = highest high, lower = lowest low of the window
 *                      openclose : upper = the larger of open (first bar) and close (last bar), lower = the smaller
 *                      close / open / high / low : ONE line at that value
 * MODE       option : every option (CE, PE) on its own chart with its own range, buying only: a break ABOVE the upper
 *                     line (the single line) buys that option; the lower line is the stop loss (or the broken line itself)
 *            index  : the range of the NIFTY chart. CE: a break above the upper line buys a CE; PE: a break below the
 *                     lower line buys a PE (one line: above = CE, below = PE). The strike is chosen at the entry; the stop
 *                     loss is on the index chart (lower line for the CE, upper line for the PE, or the broken line)
 * ENTRY      close : a candle close beyond the line (average price rule as in the pivot strategy) that starts after the
 *                    range is complete, filled at the next tick
 *            point : a tick `buffer` points beyond the line (buffer 0 = the line itself)
 *            whichever comes first; armed from the moment the range is complete for the day's first entry (no touch needed); after that a stop needs a fresh touch,
 *            a target only with re-arm on
 * EXIT       stop loss on the chosen line (candle close and / or tick), per-trade stop (points / money), trade target
 *            (fixed / recover loss + target, points or money), trailing (points / money / Heikin Ashi), day limits, 15:14
 * SELLING    tradeType "sell" is the mirror image: option mode sells an option that breaks BELOW its lower line (stop above the
 *            upper line / the broken line); index mode sells a PE on a break above and a CE on a break below. Profit is
 *            entry - exit, so a target is below the entry and a stop above it; trailing, per-trade stop, day limits and
 *            the EMA / VWAP side (sell below it) are mirrored the same way.
 * CANDLES    normal or Heikin Ashi (signal, stop, trailing and indicators read them; fills are always real prices).
 *            Heikin Ashi can also draw the range. Entry after 1 or 2 matching candles. entryLine "none": no range, the
 *            candle colour gives the entry and the signal candle's low / high is the stop (rangeSeries.js)
 * INDICATORS Supertrend, RSI, Hull MA, EMAs (above all, or in crossover order): every enabled one must agree
 * ALSO       re-arm by retest or by a colour change, candle trail (previous / second-previous low or high with a buffer),
 *            exit after N opposite candles, per-side trade limit, one position at a time, trade start / square-off time
 * LOTS       start lot, +N lots after every M-th stop in a row (or after every M-th target in a row), max lot
 */

import { BacktestError, round, minutesBetween, buildSummary, LOTSIZE, TRADE_END } from "./backtest.service.js";
import { runDays, inr, validateSkipWeekdays } from "./backtestRunner.js";
import { buildSeries, haRangeBars } from "./rangeSeries.js";
import { indexChart, indexMarkers, optionTradeCharts, aggregateBars } from "./charts.js";
import { strikeLabel } from "./firstCandleLine.service.js";
import { PivotBasedDaySim, pivotRules } from "./pivotBased.service.js";

// =========================
// CONFIG
// =========================

const TRACK_TF = [1, 3, 5, 15, 30, 60];
const BASES = ["highlow", "openclose", "close", "open", "high", "low"];
const RANGE_MIN_START = "09:15";
const RANGE_MAX_END = "15:00";
const SELECT_BAR = "09:16";

export const RANGE_DEFAULTS = {
  mode: "option", // option | index
  tradeType: "buy", // buy | sell (selling = the mirror image: the option is sold short)
  candleType: "normal", // normal | heikin (the candles the entry, stop, trailing and indicators read; fills stay real prices)
  rangeCandle: "normal", // Heikin Ashi type only: draw the range from normal | heikin candles
  entryLine: "range", // range | none (no range: the candle colour alone gives the entry)
  confirmCandles: 1, // candles in a row that must match before the entry: 1 single | 2 double
  rearmMode: "retest", // retest (touch of the line) | colour (an opposite candle, then the entry condition again)
  maxPerSide: { enabled: false, value: 3 }, // trades per side (CE / PE) per day
  onePosition: false, // true: CE and PE are never open together
  colourExit: { enabled: false, value: 2 }, // exit after N opposite candles in a row
  tradeStart: "09:17",
  squareOff: "15:14",
  supertrend: { enabled: false, period: 10, factor: 1.5 }, // the indicators: every enabled one must agree
  rsi: { enabled: false, length: 14, level: 50 }, // long above the level, short below it
  hull: { enabled: false, length: 20 },
  emas: { enabled: false, lengths: [9, 21], crossover: false },
  timeframe: 1, // candles that decide the close entry / confirmation
  tracking: { kind: "candle", start: "09:15", tf: 15, from: "09:15", to: "09:30" }, // candle: start + tf | time: from - to
  basis: "highlow", // highlow | openclose | close | open | high | low
  strikeMode: "offset",
  strike: "ATM",
  ltpMode: "nearest",
  ltpValue: 150,
  strikeChange: { enabled: false, lower: 100, upper: 250 }, // option mode: change the strike when its premium leaves this band
  closeEntry: true, // candle close beyond the line
  pointEntry: { enabled: false, value: 5 }, // tick `value` points beyond the line
  slType: "both", // both | close | tick
  slBuffer: 0, // tick stop: points beyond the stop line
  slLine: "opposite", // opposite (the other line of the range) | entry (the broken line)
  tradeSl: { enabled: false, unit: "points", value: 20 },
  sideTarget: "trade", // trade | none
  tradeTarget: { kind: "fixed", unit: "points", value: 30 },
  allowReentry: true, // false: after a target that side takes no more trades that day (re-arm then has no meaning)
  rearm: true,
  maxTrades: { enabled: false, value: 5 }, // trades per day (both sides together)
  startLot: 1,
  maxLot: 10,
  lotIncrease: { enabled: false, value: 1 },
  lotIncreaseEvery: 2,
  lotIncreaseOn: "sl", // sl: after every M-th stop in a row | target: after every M-th target in a row
  trail: { mode: "off", start: 20, step: 10, haTimeframe: 5, candle: "previous", buffer: 0 }, // mode candle: previous | previous2
  confirm: { type: "off", period: 20 },
  noEntry: { enabled: false, ranges: [{ from: "12:00", to: "13:30" }] },
  dayTarget: { enabled: false, value: 5000 },
  daySl: { enabled: true, value: 5000 },
};

const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const isTime = (x) => typeof x === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(x);

// =========================
// OPTIONS
// =========================

/** request body "options" -> rules; throws BacktestError(400) with the messages */
export function rangeRules(raw = {}) {
  const o = raw && typeof raw === "object" ? raw : {};
  const D = RANGE_DEFAULTS;
  const errors = [];

  // everything the pivot engine knows goes through its own checks, with the range defaults filled in
  const merged = {};
  for (const [k, def] of Object.entries(D)) {
    if (def && typeof def === "object" && !Array.isArray(def)) {
      merged[k] = o[k] && typeof o[k] === "object" && !Array.isArray(o[k]) ? { ...def, ...o[k] } : o[k] === undefined ? { ...def } : o[k];
    } else merged[k] = o[k] === undefined ? def : o[k];
  }
  const sideTarget = String(merged.sideTarget).toLowerCase();
  if (!["trade", "none"].includes(sideTarget)) errors.push("options.sideTarget must be trade or none");
  const candleTrailOn = String(merged.trail?.mode).toLowerCase() === "candle";
  const forPivot = {
    ...merged, sideTarget: sideTarget === "trade" ? "trade" : "none", buffer: { enabled: false, value: 1 }, pivotDay: "current",
    ...(candleTrailOn ? { trail: { mode: "off" }, slBuffer: 0 } : {}), // the candle trail has its own buffer
  };
  let pivot = null;
  try {
    pivot = pivotRules(forPivot);
  } catch (e) {
    errors.push(...(Array.isArray(e.details) ? e.details : [e.message]));
  }

  // the range
  const tr = merged.tracking;
  const kind = String(tr.kind).toLowerCase();
  let from = null;
  let to = null;
  if (!["candle", "time"].includes(kind)) errors.push("options.tracking.kind must be candle or time");
  else if (kind === "candle") {
    const tf = Number(tr.tf);
    if (!isTime(tr.start)) errors.push("options.tracking.start must be a time HH:MM");
    else if (!TRACK_TF.includes(tf)) errors.push(`options.tracking.tf must be ${TRACK_TF.join(", ")} (minutes)`);
    else {
      from = tr.start;
      to = toHHMM(toMin(tr.start) + tf);
    }
  } else if (!isTime(tr.from) || !isTime(tr.to)) errors.push("options.tracking.from and options.tracking.to must be times HH:MM");
  else if (tr.from >= tr.to) errors.push("options.tracking.from must be before options.tracking.to");
  else {
    from = tr.from;
    to = tr.to;
  }
  if (from !== null && (from < RANGE_MIN_START || to > RANGE_MAX_END)) errors.push(`the range must lie between ${RANGE_MIN_START} and ${RANGE_MAX_END}`);
  const basis = String(merged.basis).toLowerCase();
  if (!BASES.includes(basis)) errors.push(`options.basis must be ${BASES.join(", ")}`);

  // entry kinds
  const closeEntry = merged.closeEntry;
  if (typeof closeEntry !== "boolean") errors.push("options.closeEntry must be true or false");
  const pe = merged.pointEntry;
  let buffer = null;
  if (typeof pe.enabled !== "boolean") errors.push("options.pointEntry.enabled must be true or false");
  else if (pe.enabled) {
    const v = Number(pe.value);
    if (!Number.isFinite(v) || v < 0) errors.push("options.pointEntry.value must be 0 or more points");
    else buffer = v;
  }
  if (closeEntry === false && buffer === null) errors.push("options.closeEntry and options.pointEntry cannot both be off");

  const slLine = String(merged.slLine).toLowerCase();
  if (!["opposite", "entry"].includes(slLine)) errors.push("options.slLine must be opposite or entry");
  const lotIncreaseOn = String(merged.lotIncreaseOn).toLowerCase();
  if (!["sl", "target"].includes(lotIncreaseOn)) errors.push("options.lotIncreaseOn must be sl or target");

  const tradeType = String(merged.tradeType).toLowerCase();
  if (!["buy", "sell"].includes(tradeType)) errors.push("options.tradeType must be buy or sell");
  if (typeof merged.allowReentry !== "boolean") errors.push("options.allowReentry must be true or false");
  const mt = merged.maxTrades && typeof merged.maxTrades === "object" ? merged.maxTrades : {};
  let maxTrades = null;
  if (typeof mt.enabled !== "boolean") errors.push("options.maxTrades.enabled must be true or false");
  else if (mt.enabled) {
    const v = Number(mt.value);
    if (!Number.isInteger(v) || v < 1 || v > 100) errors.push("options.maxTrades.value must be a whole number from 1 to 100");
    else maxTrades = v;
  }

  const oneOf = (k, allowed) => {
    const v = String(merged[k]).toLowerCase();
    if (!allowed.includes(v)) errors.push(`options.${k} must be ${allowed.join(" or ")}`);
    return v;
  };
  const whole = (v, label, min, max) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) errors.push(`${label} must be a whole number from ${min} to ${max}`);
    return n;
  };
  const block = (k) => {
    const v = merged[k] && typeof merged[k] === "object" ? merged[k] : {};
    if (typeof v.enabled !== "boolean") errors.push(`options.${k}.enabled must be true or false`);
    return v.enabled === true ? v : null;
  };
  const candleType = oneOf("candleType", ["normal", "heikin"]);
  const rangeCandle = oneOf("rangeCandle", ["normal", "heikin"]);
  const entryMode = oneOf("entryLine", ["range", "none"]);
  const rearmMode = oneOf("rearmMode", ["retest", "colour"]);
  const confirmCandles = whole(merged.confirmCandles, "options.confirmCandles", 1, 2);
  const side = block("maxPerSide");
  const maxPerSide = side ? whole(side.value, "options.maxPerSide.value", 1, 100) : null;
  if (typeof merged.onePosition !== "boolean") errors.push("options.onePosition must be true or false");
  const ce = block("colourExit");
  const colourExit = ce ? whole(ce.value, "options.colourExit.value", 1, 20) : null;
  const { tradeStart, squareOff } = merged;
  if (!isTime(tradeStart) || tradeStart < "09:16") errors.push("options.tradeStart must be a time from 09:16 (HH:MM)");
  if (!isTime(squareOff) || squareOff > TRADE_END) errors.push(`options.squareOff must be a time up to ${TRADE_END} (HH:MM)`);
  if (isTime(tradeStart) && isTime(squareOff) && tradeStart >= squareOff) errors.push("options.tradeStart must be before options.squareOff");

  const st = block("supertrend");
  const supertrend = st ? { period: whole(st.period, "options.supertrend.period", 1, 100), factor: Number(st.factor) } : null;
  if (supertrend && !(supertrend.factor > 0 && supertrend.factor <= 20)) errors.push("options.supertrend.factor must be a number above 0 and up to 20");
  const rs = block("rsi");
  const rsi = rs ? { length: whole(rs.length, "options.rsi.length", 2, 200), level: Number(rs.level) } : null;
  if (rsi && !(rsi.level > 0 && rsi.level < 100)) errors.push("options.rsi.level must be between 0 and 100");
  const hu = block("hull");
  const hull = hu ? { length: whole(hu.length, "options.hull.length", 2, 500) } : null;
  const em = block("emas");
  let emas = null;
  if (em) {
    const list = Array.isArray(em.lengths) ? [...new Set(em.lengths.map(Number))].sort((a, b) => a - b) : [];
    if (!list.length || list.length > 5 || list.some((n) => !Number.isInteger(n) || n < 1 || n > 500)) errors.push("options.emas.lengths must be 1 to 5 different lengths from 1 to 500");
    if (typeof em.crossover !== "boolean") errors.push("options.emas.crossover must be true or false");
    else if (em.crossover && list.length < 2) errors.push("options.emas.crossover needs at least two lengths");
    emas = { lengths: list, crossover: em.crossover === true };
  }

  let candleTrail = null;
  if (candleTrailOn) {
    const which = String(merged.trail.candle).toLowerCase();
    if (!["previous", "previous2"].includes(which)) errors.push("options.trail.candle must be previous or previous2");
    const b = Number(merged.trail.buffer);
    if (!Number.isFinite(b) || b < 0) errors.push("options.trail.buffer must be 0 or more points");
    candleTrail = { back: which === "previous2" ? 2 : 1, buffer: b };
  }
  const noRange = entryMode === "none";
  if (noRange && closeEntry === false) errors.push("options.closeEntry must be on when there is no range line");

  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  const heikin = candleType === "heikin";
  const single = ["close", "open", "high", "low"].includes(basis);
  return {
    ...pivot, buffer: noRange ? null : buffer, candleEntry: closeEntry, closeEntry, sideTarget: pivot.sideTarget,
    heikin, rangeHeikin: heikin && rangeCandle === "heikin", noRange, confirmCandles, rearmMode, maxPerSide,
    onePosition: merged.onePosition, colourExit, tradeStart, squareOff, supertrend, rsi, hull, emas, candleTrail,
    range: { kind, from, to, basis, single },
    slLine: single ? "entry" : slLine, lotIncreaseOn,
    allowReentry: merged.allowReentry, maxTrades,
    sell: tradeType === "sell",
  };
}

export const validateRangeTracingOptions = (options) => {
  validateSkipWeekdays(options);
  rangeRules(options);
};

// =========================
// ONE DAY SIMULATION
// =========================

class RangeTracingDaySim extends PivotBasedDaySim {
  static rulesFrom(options) {
    return rangeRules(options);
  }
  static wantsPrev(options) {
    try {
      const r = rangeRules(options);
      // Heikin Ashi candles and the indicators are warmed up on the previous day's candles
      return r.mode === "option" && (r.confirm?.type === "ema" || r.heikin || !!(r.supertrend || r.rsi || r.hull || r.emas));
    } catch {
      return true;
    }
  }
  static wantsPrev2() {
    return false;
  }

  constructor(...args) {
    super(...args);
    this.ranges = new Map(); // `${side}-${strike}` -> range of the contract that was traded / watched
    this.indexRange = null;
    this.closedStart = null;
    this.series = new Map(); // "idx" or `${side}-${strike}` -> candles + indicators
    this.stopAt = new Map(); // same key -> Map(candle start -> stop in force), for the chart
  }

  // ---------- candles and indicators ----------

  keyOf(leg) {
    return this.isIndex ? "idx" : `${leg.name}-${leg.strike}`;
  }

  prevBarsOf(side, strike) {
    if (this.isIndex) return this.history.map((d) => d.bars);
    const bars = this.prev?.[side]?.get(strike);
    return bars ? [bars] : [];
  }

  seriesFor(side, strike) {
    const key = this.isIndex ? "idx" : `${side}-${strike}`;
    let s = this.series.get(key);
    if (!s) {
      const r = this.rules;
      const today = this.isIndex ? this.index : this.data[side].get(strike);
      s = buildSeries(this.prevBarsOf(side, strike), today, { tf: r.timeframe, heikin: r.heikin, supertrend: r.supertrend, rsi: r.rsi, hull: r.hull, emaLengths: r.emas?.lengths });
      this.series.set(key, s);
    }
    return s;
  }

  /** position of the last candle that is complete by now (-1 when there is none) */
  lastIndex(rows) {
    let i = rows.length - 1;
    while (i >= 0 && rows[i].today && rows[i].end > this.now) i--;
    return i;
  }

  /** every enabled indicator agrees with the trade direction on the last completed candle */
  indicatorsOk(leg) {
    const { supertrend, rsi, hull, emas } = this.rules;
    if (!supertrend && !rsi && !hull && !emas) return true;
    const { rows } = this.seriesFor(leg.name, leg.strike);
    const row = rows[this.lastIndex(rows)];
    if (!row) return false;
    const up = leg.dir > 0;
    const beyond = (v) => v !== null && v !== undefined && (up ? row.c > v : row.c < v);
    if (supertrend && !(row.st && row.st.dir === (up ? -1 : 1))) return false;
    if (rsi && !(row.rsi !== null && (up ? row.rsi > rsi.level : row.rsi < rsi.level))) return false;
    if (hull && !beyond(row.hull)) return false;
    if (emas) {
      const v = emas.lengths.map((n) => row.ema[n]);
      if (emas.crossover) return v.every((x, i) => i === 0 || (up ? v[i - 1] > x : v[i - 1] < x));
      return v.every(beyond);
    }
    return true;
  }

  confirmed(leg) {
    return super.confirmed(leg) && this.indicatorsOk(leg);
  }

  /** the candle-trail stop from the last completed candle(s): low - buffer for a long signal, high + buffer for a short one */
  candleLevel(leg) {
    const { rows } = this.seriesFor(leg.name, leg.strike);
    const { back, buffer } = this.rules.candleTrail;
    const row = rows[this.lastIndex(rows) - (back - 1)];
    if (!row) return null;
    return round(leg.dir > 0 ? row.l - buffer : row.h + buffer, 2);
  }

  markStop(leg, start) {
    const key = this.keyOf(leg);
    if (!this.stopAt.has(key)) this.stopAt.set(key, new Map());
    const sl = this.slRef(leg);
    if (sl) this.stopAt.get(key).set(start, sl[1]);
  }

  // ---------- the range ----------

  /** range of a chart from its 1-min bars (object hh:mm -> [o, h, l, c, v]) over [from, to); null when the window has no bars */
  makeRange(bars, prevBars = []) {
    const { from, to, basis, single, kind } = this.rules.range;
    if (this.rules.noRange) return { lines: [], single: true, readyAt: "09:15", from: "09:15", to: "09:15", info: {} };
    let rows = [];
    if (this.rules.rangeHeikin) {
      const tf = kind === "candle" ? toMin(to) - toMin(from) : this.rules.timeframe;
      rows = haRangeBars(prevBars, bars, { kind, from, to, tf });
    } else {
      for (const hhmm of minutesBetween(from, "15:29")) {
        if (hhmm >= to) break;
        const b = bars?.[hhmm];
        if (b) rows.push(b);
      }
    }
    if (!rows.length) return null;
    const open = rows[0][0];
    const close = rows[rows.length - 1][3];
    const high = Math.max(...rows.map((b) => b[1]));
    const low = Math.min(...rows.map((b) => b[2]));
    let lines;
    if (single) {
      const v = { close, open, high, low }[basis];
      lines = [["Line", round(v, 2)]];
    } else if (basis === "openclose") {
      lines = [["Range high", round(Math.max(open, close), 2)], ["Range low", round(Math.min(open, close), 2)]];
    } else {
      lines = [["Range high", round(high, 2)], ["Range low", round(low, 2)]];
    }
    const upper = lines[0];
    const lower = lines[lines.length - 1];
    return { lines, upper, lower, single, readyAt: to, from, to, info: { open: round(open, 2), high: round(high, 2), low: round(low, 2), close: round(close, 2), bars: rows.length } };
  }

  entryLine(leg) {
    const r = leg.range;
    if (!r || !r.lines.length) return null;
    return r.single ? r.lines[0] : leg.dir > 0 ? r.upper : r.lower;
  }

  buildSelection(side, strike, ltp) {
    const range = this.makeRange(this.data[side].get(strike), this.prevBarsOf(side, strike));
    if (!range) return null;
    return { strike, ltp, ohlc: range.info, levels: range.lines, range };
  }

  applyContract(leg, sel) {
    super.applyContract(leg, sel);
    leg.range = sel.range;
    leg.matchRun = 0;
    leg.needColour = false;
    this.ranges.set(`${leg.name}-${sel.strike}`, sel.range);
  }

  setup() {
    if (!this.isIndex) return super.setup();
    if (!Object.keys(this.index).length) return { error: "no NIFTY index data for this day" };
    const range = this.makeRange(this.index, this.history.map((d) => d.bars));
    if (!range) return { error: `no NIFTY bars between ${this.rules.range.from} and ${this.rules.range.to} for the range` };
    this.indexRange = range;
    for (const leg of Object.values(this.legs)) {
      leg.levels = range.lines;
      leg.firstLevels = range.lines;
      leg.ohlc = range.info;
      leg.range = range;
      leg.skipFirstCandle = false;
    }
    return { start: "09:15" };
  }

  // ---------- rules that differ from the pivot strategy ----------

  /** no new entry before the range is complete */
  inTradeWindow() {
    return this.rules.tradeStart <= this.now && this.now < this.rules.squareOff;
  }

  onTick(leg, sig, opt, closed = null) {
    if (this.now >= this.rules.squareOff) {
      this.seq += 1;
      leg.sigLtp = sig;
      if (opt !== null) leg.ltp = opt;
      this.squareOffAll(`TIME EXIT ${this.rules.squareOff}`);
      return;
    }
    super.onTick(leg, sig, opt, closed);
  }

  canEnter(leg) {
    if (!super.canEnter(leg) || !leg.range || this.now < leg.range.readyAt) return false;
    if (this.rules.onePosition && this.legs[leg.name === "CE" ? "PE" : "CE"].position) return false;
    const perSide = this.rules.maxPerSide;
    if (perSide !== null && this.trades.filter((t) => t.side === leg.name).length + (leg.position ? 1 : 0) >= perSide) return false;
    const max = this.rules.maxTrades;
    if (max !== null) {
      const open = Object.values(this.legs).filter((l) => l.position).length;
      if (this.trades.length + open >= max) return false; // the day's trades are used up
    }
    return true;
  }

  /** the stop an entry would start with must not already be broken */
  openTrade(leg, sig, opt, pivot, reason, type) {
    const trail = this.rules.candleTrail;
    let stop = null;
    if (trail) stop = this.candleLevel(leg);
    else if (this.rules.noRange) stop = pivot[1];
    if (trail && stop === null) return false;
    if (stop !== null && (leg.dir > 0 ? sig <= stop : sig >= stop)) {
      this.log("SKIP", `${leg.name} entry skipped: ${round(sig, 2)} is already beyond the stop ${stop}`, { side: leg.name });
      return false;
    }
    leg.candleStop = trail ? stop : null;
    return super.openTrade(leg, sig, opt, pivot, reason, type);
  }

  enterPosition(leg, ...args) {
    leg.hadTrade = true; // from now on a stop / target needs a fresh touch (re-arm rules)
    super.enterPosition(leg, ...args);
    leg.oppCount = 0;
    leg.matchRun = 0;
    leg.initialStop = this.slRef(leg)?.[1] ?? null;
  }

  exitPosition(leg, price, reason, kind) {
    const r = this.rules;
    const k = kind === "SL" && r.candleTrail ? "TRAIL" : kind; // the candle trail counts as trailing (a profit resets the lots)
    super.exitPosition(leg, price, reason, k);
    leg.matchRun = 0;
    leg.oppCount = 0;
    const stopped = ["SL", "TRADE_SL", "TRAIL", "COLOUR"].includes(k);
    if (k === "COLOUR") leg.armedPivot = null;
    if (r.rearmMode === "colour" && (stopped || (k === "TARGET" && r.rearm))) {
      leg.needColour = true; // an opposite candle has to be seen before the next entry
      leg.armedPivot = null;
    }
    if (k === "TARGET" && !r.allowReentry) leg.tradingDisabled = true; // no trade on this side after its target
  }

  /** the stop loss line: the candle trail, the signal candle (no range), the other line of the range or the broken line */
  slRef(leg) {
    if (this.rules.candleTrail && leg.candleStop !== null && leg.candleStop !== undefined) return ["Candle trail", leg.candleStop];
    const r = leg.range;
    if (!r || r.single || this.rules.slLine === "entry") return leg.entryPivot;
    return leg.dir > 0 ? r.lower : r.upper;
  }

  tradeExtras(leg) {
    const sl = this.slRef(leg);
    const r = leg.range;
    return {
      action: leg.sgn > 0 ? "BUY" : "SELL",
      initialStop: leg.initialStop,
      rangeHigh: r?.upper?.[1] ?? null,
      rangeLow: r?.single ? null : r?.lower?.[1] ?? null,
      slLine: sl ? `${sl[0]} ${sl[1]}` : null,
      slLinePrice: sl ? sl[1] : null,
    };
  }

  /** a touch of the entry line (after the range is complete) arms the entry */
  updateTouch(leg, sig) {
    if (this.rules.noRange) return;
    const prev = leg.prevSig;
    if (!leg.range || this.now < leg.range.readyAt || leg.armedPivot) return;
    const line = this.entryLine(leg);
    if (!line) return;
    if (!leg.hadTrade) { // the day's first entry needs no touch: the moment the range is complete the line is armed
      leg.armedPivot = line;
      return;
    }
    if (this.rules.rearmMode === "colour") { // no touch needed: armed again once the opposite candle has been seen
      if (!leg.needColour) leg.armedPivot = line;
      return;
    }
    if (prev === null) return;
    if (Math.min(prev, sig) <= line[1] && line[1] <= Math.max(prev, sig)) leg.armedPivot = line;
  }

  feed(leg, bar) {
    const kPrev = leg.bucket ? leg.bucket.k : null;
    const out = super.feed(leg, bar);
    this.closedStart = out?.candle && kPrev !== null ? 555 + kPrev * this.rules.timeframe : null;
    return out;
  }

  /** does this candle count towards the entry: colour (Heikin Ashi / no range) and a close beyond the line */
  matches(leg, [o, h, l, c], level) {
    const up = leg.dir > 0;
    const colour = up ? c > o : c < o;
    if (level === null) return colour;
    const beyond = up ? c > level : c < level;
    if (this.rules.heikin) return colour && beyond;
    const avg = (o + h + l + c) / 4; // the average price rule of the pivot strategy
    return beyond && (up ? avg > level && avg < c : avg < level && avg > c);
  }

  /** a completed candle: stop / colour exit / candle trail of an open trade, otherwise the entry */
  onCandleClose(leg, candle, sig, opt) {
    const r = this.rules;
    const start = this.closedStart === null ? null : toHHMM(this.closedStart);
    const row = r.heikin && start !== null ? this.seriesFor(leg.name, leg.strike).byStart.get(start) : null;
    const [o, h, l, c] = row ? [row.o, row.h, row.l, row.c] : candle;
    const up = leg.dir > 0;
    const opposite = up ? c < o : c > o;
    const name = r.heikin ? "Heikin Ashi candle" : "Candle";

    if (leg.position) {
      if (r.slType !== "tick" && !leg.trailOn) {
        const pv = this.slRef(leg);
        if (up ? c < pv[1] : c > pv[1]) {
          this.exitPosition(leg, opt, `${name} close ${round(c, 2)} ${up ? "<" : ">"} ${pv[0]} ${pv[1]}${this.isIndex ? " (NIFTY)" : ""}`, "SL");
          if (opposite) leg.needColour = false;
          return true;
        }
      }
      if (r.colourExit !== null) {
        leg.oppCount = opposite ? (leg.oppCount || 0) + 1 : 0;
        if (leg.oppCount >= r.colourExit) {
          this.exitPosition(leg, opt, `${r.colourExit} ${up ? "red" : "green"} ${r.heikin ? "Heikin Ashi " : ""}candle(s) in a row`, "COLOUR");
          leg.needColour = false; // the colour has just changed
          return true;
        }
      }
      if (r.candleTrail) {
        const level = this.candleLevel(leg); // never backwards
        if (level !== null && (up ? level > leg.candleStop : level < leg.candleStop)) leg.candleStop = level;
      }
      if (start !== null) this.markStop(leg, toHHMM(this.closedStart + r.timeframe));
      return false;
    }

    if (leg.range && this.closedStart !== null && this.closedStart < toMin(leg.range.readyAt)) {
      leg.skipFirstCandle = false; // a candle that began before the range was complete takes no entry
      return false;
    }
    if (opposite) leg.needColour = false;
    if (leg.skipFirstCandle) {
      leg.skipFirstCandle = false; // the first candle after a (re)selection is partial
      return false;
    }
    const pivot = r.noRange ? [up ? "Signal candle low" : "Signal candle high", round(up ? l : h, 2)] : leg.armedPivot;
    leg.matchRun = pivot && this.matches(leg, [o, h, l, c], r.noRange ? null : pivot[1]) ? (leg.matchRun || 0) + 1 : 0;
    if (!r.candleEntry || !pivot || leg.needColour || leg.matchRun < r.confirmCandles || !this.canEnter(leg) || !this.confirmed(leg)) return false;
    const run = r.confirmCandles > 1 ? `${r.confirmCandles} in a row, ` : "";
    const why = r.noRange
      ? `${name} ${up ? "green" : "red"} (${run}open ${round(o, 2)}, close ${round(c, 2)})`
      : `${name} close ${up ? ">" : "<"} ${pivot[0]} ${pivot[1]}${r.confirmCandles > 1 ? ` (${r.confirmCandles} in a row)` : ""}`;
    if (this.openTrade(leg, sig, opt, pivot, why, "CANDLE") && start !== null) this.markStop(leg, toHHMM(this.closedStart + r.timeframe));
    return false;
  }

  /** lots: after every M-th stop in a row (default, as the pivot strategy) or after every M-th target in a row */
  updateLots(leg, kind, tradePnl, stopKind) {
    if (kind === "COLOUR") return this.updateLots(leg, "TRAIL", tradePnl, tradePnl < 0); // a profit resets, a loss counts as a stop
    if (this.rules.lotIncreaseOn === "sl") return super.updateLots(leg, kind, tradePnl, stopKind);
    const r = this.rules;
    const win = kind === "TARGET" || (kind === "TRAIL" && tradePnl >= 0);
    if (win) {
      leg.winStreak = (leg.winStreak || 0) + 1;
      if (r.lotIncrease !== null && leg.winStreak % r.lotEvery === 0) leg.lot = Math.min(leg.lot + r.lotIncrease, r.maxLot);
    } else if (stopKind) {
      leg.winStreak = 0;
      leg.lot = r.startLot;
    }
    return undefined;
  }

  // ---------- day ----------

  run() {
    if (!this.rules.onePosition) return super.run();
    const prep = this.setup();
    if (prep.error) return prep.error;
    for (const hhmm of minutesBetween(prep.start, "15:29")) {
      this.now = hhmm;
      // the leg that holds the position goes first, so its exit frees the other side
      const order = this.legs.PE.position && !this.legs.CE.position ? ["PE", "CE"] : ["CE", "PE"];
      for (const side of order) {
        const leg = this.legs[side];
        if (leg.pending) this.finishRoll(leg);
        const bar = this.isIndex ? this.index[hhmm] : this.data[side].get(leg.strike)?.[hhmm];
        if (bar) this.runBar(leg, bar);
        else if (hhmm >= this.rules.squareOff) {
          this.t = 0;
          this.onTick(leg, leg.sigLtp ?? leg.ltp, null);
        }
      }
      if (this.dayClosed) break;
    }
    if (!this.dayClosed) this.squareOffAll(`TIME EXIT ${this.rules.squareOff}`);
    return null;
  }

  // ---------- report ----------

  /** the signal chart's candles (Heikin Ashi when chosen), the indicator lines and the stop */
  decorate(chart, side, strike) {
    const r = this.rules;
    const key = this.isIndex ? "idx" : `${side}-${strike}`;
    const stops = this.stopAt.get(key);
    if (!r.heikin && !r.supertrend && !r.rsi && !r.hull && !r.emas && !r.candleTrail && !r.noRange) return;
    const { byStart } = this.seriesFor(side, strike);
    const rows = chart.candles.map((x) => byStart.get(x.time));
    if (r.heikin) {
      chart.candles = chart.candles.map((x, i) => (rows[i] ? { time: x.time, end: x.end, open: round(rows[i].o, 2), high: round(rows[i].h, 2), low: round(rows[i].l, 2), close: round(rows[i].c, 2) } : x));
      chart.title = `${chart.title} · Heikin Ashi`;
    }
    const line = (name, color, pick) => ({ name, color, values: rows.map((row) => { const v = row ? pick(row) : null; return v === null || v === undefined ? null : round(v, 2); }) });
    const lines = [...(chart.lines || [])];
    if (r.supertrend) lines.push(line(`Supertrend (${r.supertrend.period}, ${r.supertrend.factor})`, "#2f9e44", (row) => row.st?.value ?? null));
    if (r.hull) lines.push(line(`Hull MA ${r.hull.length}`, "#1c7ed6", (row) => row.hull));
    (r.emas?.lengths || []).forEach((n, i) => lines.push(line(`EMA ${n}`, ["#212529", "#f08c00", "#ae3ec9", "#0c8599", "#e8590c"][i], (row) => row.ema[n])));
    if (stops) lines.push({ name: "Stop", color: "#7048e8", values: chart.candles.map((x) => stops.get(x.time) ?? null) });
    chart.lines = lines;
  }

  dayExtras() {
    const tf = this.rules.timeframe;
    const color = (name) => (name === "Range low" ? "#e03131" : name === "Range high" ? "#2f9e44" : "#1c7ed6");
    const lv = (range) => range.lines.map(([name, value]) => ({ name: `${name} ${value}`, value, color: color(name), dash: "4 4" }));
    const w = this.rules.range;
    const window = { from: w.from, to: w.to, basis: w.basis };
    if (!this.isIndex) {
      const charts = optionTradeCharts(this.data, this.trades, tf);
      for (const c of charts) {
        const [side, strike] = c.id.replace(/^opt-/, "").split("-");
        this.decorate(c, side, Number(strike));
        const range = this.ranges.get(c.id.replace(/^opt-/, ""));
        if (range && range.lines.length) {
          c.levels = lv(range);
          c.subtitle = `traded option · range ${w.from}-${w.to}`;
        }
      }
      const perSide = {};
      for (const side of ["CE", "PE"]) {
        const leg = this.legs[side];
        if (leg.range) perSide[side] = { strike: leg.strike, lines: Object.fromEntries(leg.range.lines), ...leg.range.info };
      }
      return { range: this.rules.noRange ? null : { ...window, CE: perSide.CE, PE: perSide.PE }, charts };
    }
    const p = this.indexRange;
    const chart = indexChart({
      title: this.rules.noRange ? `NIFTY ${tf}-min` : `NIFTY ${tf}-min · range ${w.from}-${w.to}`,
      subtitle: `${this.rules.noRange ? "candles" : "range lines"} of the NIFTY index; entries and exits are the traded options`,
      tf,
      rows: aggregateBars(this.index, tf),
      levels: p ? lv(p) : [],
      markers: indexMarkers(this.trades),
    });
    this.decorate(chart);
    return {
      range: this.rules.noRange ? null : { ...window, NIFTY: p && { lines: Object.fromEntries(p.lines), ...p.info } },
      charts: [chart, ...optionTradeCharts(this.data, this.trades, tf)],
    };
  }
}

// =========================
// RUNNER
// =========================

const BASIS_TEXT = {
  highlow: "highest high / lowest low",
  openclose: "open and close (the larger / the smaller)",
  close: "the close (one line)",
  open: "the open (one line)",
  high: "the high (one line)",
  low: "the low (one line)",
};

export async function runRangeTracingBacktest(input) {
  const rules = rangeRules(input.options);
  const rg = rules.range;

  const assemble = (run) => {
    const { summary, analysis } = buildSummary(run.days);
    const ok = run.days.filter((d) => d.status === "ok");
    for (const d of ok) {
      d.tickEntries = d.trades.filter((t) => t.entryType === "TICK").length;
      d.candleEntries = d.trades.filter((t) => t.entryType === "CANDLE").length;
      d.tradeStops = d.trades.filter((t) => t.exitType === "TRADE_SL").length;
      d.trailExits = d.trades.filter((t) => t.exitType === "TRAIL").length;
      d.colourExits = d.trades.filter((t) => t.exitType === "COLOUR").length;
    }
    const lines = [...analysis];
    if (ok.length) {
      const trades = ok.flatMap((d) => d.trades);
      const by = (k) => trades.filter((t) => t.exitType === k);
      const net = (a) => inr(a.reduce((x, t) => x + t.pnl, 0));
      const tick = trades.filter((t) => t.entryType === "TICK");
      const candle = trades.filter((t) => t.entryType === "CANDLE");
      lines.push(`Entries: ${tick.length} on a tick (net ${net(tick)}), ${candle.length} on a candle close (net ${net(candle)}).`);
      lines.push(`Exits: ${by("TARGET").length} target (net ${net(by("TARGET"))}), ${by("SL").length} range stop (net ${net(by("SL"))})` +
        `${rules.tradeSl ? `, ${by("TRADE_SL").length} trade SL (net ${net(by("TRADE_SL"))})` : ""}` +
        `${rules.trail.mode !== "off" ? `, ${by("TRAIL").length} trailing (net ${net(by("TRAIL"))})` : ""}` +
        `${rules.colourExit !== null ? `, ${by("COLOUR").length} colour change (net ${net(by("COLOUR"))})` : ""}` +
        `, ${by("FORCE").length} time / day limit (net ${net(by("FORCE"))}).`);
    }
    return {
      success: run.success,
      strategy: "range_tracing_strategy",
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: LOTSIZE,
        mode: rules.mode,
        tradeType: rules.sell ? "sell" : "buy",
        description: rules.noRange
          ? `${rules.heikin ? "Heikin Ashi" : "normal"} candle colour${rules.mode === "index" ? " of the NIFTY index" : " of each option's chart"}, no range line; ${rules.sell ? "selling" : "buying"}`
          : rules.mode === "index"
          ? (rules.sell
            ? "range of the NIFTY index chart: a break above sells a PE, a break below sells a CE (the strike is chosen at the entry)"
            : "range of the NIFTY index chart: a break above buys a CE, a break below buys a PE (the strike is chosen at the entry)")
          : (rules.sell
            ? "each option on its own chart with its own range, selling only: a break below the range sells the option"
            : "each option on its own chart with its own range, buying only"),
        candleType: rules.heikin ? "Heikin Ashi (fills at real prices)" : "normal",
        range: rules.noRange ? "no range line" : `${rules.rangeHeikin ? "Heikin Ashi " : ""}${rg.kind === "candle" ? `candle ${rg.from} (${toMin(rg.to) - toMin(rg.from)}-min)` : `time ${rg.from} - ${rg.to}`}: ${BASIS_TEXT[rg.basis]}; no entry before ${rg.to}`,
        baseLot: rules.startLot,
        maxLot: rules.maxLot,
        lotStepEverySl: rules.lotIncrease === null ? "off" : `+${rules.lotIncrease} lot after every ${rules.lotEvery} ${rules.lotIncreaseOn === "sl" ? "stop loss(es)" : "target(s)"} in a row`,
        candleMinutes: rules.timeframe,
        strike: rules.strikeMode === "offset" ? `${strikeLabel(rules.strikeOffset)} of the NIFTY ${rules.mode === "index" ? "at the entry" : SELECT_BAR}` : `LTP ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}`,
        strikeChange: rules.mode === "index" ? "not used (strike chosen at entry)" : rules.roll ? `${rules.roll.lower} - ${rules.roll.upper}` : "off",
        entry: [rules.closeEntry ? (rules.noRange ? `${rules.confirmCandles === 2 ? "2 candles in a row" : "a candle"} of the trade's colour` : `${rules.confirmCandles === 2 ? "2 candle closes in a row" : "candle close"} beyond the line`) : null, rules.buffer === null ? null : `tick ${rules.buffer} points beyond the line`].filter(Boolean).join(" or "),
        stopLoss: rules.candleTrail ? `${rules.candleTrail.back === 2 ? "the candle before the previous one" : "previous candle"} low / high${rules.candleTrail.buffer ? ` with a ${rules.candleTrail.buffer} point buffer` : ""}, never backwards` : rules.noRange ? "the signal candle's low / high" : `${rules.slType === "both" ? "candle close and tick" : rules.slType === "close" ? "candle close" : "tick"} on ${rules.slLine === "opposite" ? "the other line of the range" : "the broken line"} (tick buffer ${rules.slBuffer})`,
        tradeSl: rules.tradeSl ? `${rules.tradeSl.value} ${rules.tradeSl.unit === "points" ? "points" : "₹"} from the entry` : false,
        sideTarget: rules.sideTarget === "none" ? "none" : `${rules.tradeTarget.kind === "recover" ? "recover loss + " : ""}${rules.tradeTarget.value} ${rules.tradeTarget.unit === "points" ? "points" : "₹"} per trade`,
        allowReentry: rules.allowReentry,
        rearm: rules.allowReentry ? rules.rearm : "not used (no re-entry after a target)",
        maxTrades: rules.maxTrades === null ? false : rules.maxTrades,
        trail: rules.trail.mode === "off" ? false : rules.trail.mode === "heikin" ? `Heikin Ashi ${rules.trail.haTf}-min` : `${rules.trail.mode}: start ${rules.trail.start}, step ${rules.trail.step}`,
        confirm: [
          rules.confirm ? (rules.confirm.type === "ema" ? `EMA ${rules.confirm.period}` : "VWAP") : null,
          rules.supertrend ? `Supertrend (${rules.supertrend.period}, ${rules.supertrend.factor})` : null,
          rules.rsi ? `RSI ${rules.rsi.length} (level ${rules.rsi.level})` : null,
          rules.hull ? `Hull MA ${rules.hull.length}` : null,
          rules.emas ? `EMA ${rules.emas.lengths.join(" / ")}${rules.emas.crossover ? " crossover" : ""}` : null,
        ].filter(Boolean).join(" + ") || false,
        rearmMode: rules.rearmMode === "colour" ? "opposite candle, then the entry condition again" : "retest of the line",
        colourExit: rules.colourExit === null ? false : `${rules.colourExit} opposite candle(s) in a row`,
        maxPerSide: rules.maxPerSide === null ? false : rules.maxPerSide,
        onePosition: rules.onePosition,
        dayTarget: rules.dayTarget,
        dayMaxLoss: rules.dayMaxLoss,
        tradeWindow: [rules.tradeStart, rules.squareOff],
        noEntry: rules.noEntry.length ? rules.noEntry.map((r) => `${r.from}-${r.to}`).join(", ") : false,
        skipWeekdays: Array.isArray(input.options?.skipWeekdays) ? input.options.skipWeekdays : [],
      },
      summary: ok.length ? summary : null,
      analysis: ok.length ? lines : ["No traded days in this range."],
      days: run.days,
      errors: run.errors,
      logs: run.logs,
      meta: run.meta,
    };
  };

  const run = await runDays(input, RangeTracingDaySim, "range tracing", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
