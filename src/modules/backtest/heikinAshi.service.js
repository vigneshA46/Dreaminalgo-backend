/**
 * BACKTEST — Heikin_ashi_strategy  (key: nifty_heikin_ashi_option_buying)
 *
 * Intraday. Signals come from Heikin Ashi candles, options are only bought (1 lot, one position at a time). It runs on
 * the engine of the Pivot_based_buying_strategy (pivotBased.service.js): strike choice, targets, points / money trailing,
 * day limits and the tick-path simulation are the same code.
 *
 * MODE     option : each option (CE, PE) is traded on its OWN chart, the strike picked at 09:16 and kept for the day
 *          index  : the signals come from the NIFTY chart; the strike is chosen at the moment of entry. CE follows the
 *                   rules below as written, PE is the mirror image (red for green, high for low).
 * CANDLES  Heikin Ashi of 1 / 3 / 5 / 15-min candles (aligned to 09:15), running over the previous day(s) + today:
 *          close = (O+H+L+C)/4, open = (previous HA open + close)/2. "Equal" = equal as the chart shows (2 decimals).
 * RANGE    optional (entryLine "range"): the range of the range strategy (a candle or a time window; high / low, open /
 *          close or one value; drawn from normal or Heikin Ashi candles). The signal candle must also CLOSE beyond the
 *          line (above the upper one; index PE below the lower one), nothing trades before the range is complete. After
 *          an exit: retest (the price has to touch the line again) or colour (an opposite candle has to be seen). The
 *          stop can stay the candle rule or sit on the range line (other / broken; close, tick or both, with a buffer).
 * ENTRY    a green candle with no lower wick (open = low) completes while flat -> buy at the next candle's open.
 *          Only between the trade start time and the square-off time. Optional: every chosen indicator agrees
 *          (Supertrend, RSI, Hull MA, EMA(s) with crossover, VWAP on option charts); max trades per day / per side.
 * STOP     the low of the last red candle with no upper wick (open = high) before the signal candle, today. Hit on a
 *          tick. No such candle, or its low is not below the price: the trade has no stop.
 * TRAIL    off | points | money (both from the option's entry price) | candle low: the low of the previous (or the one
 *          before) completed candle minus a buffer, never backwards, never looser than the stop.
 * TRADE SL off | per trade in points / money below the entry price, hit on a tick; works next to the candle stop.
 * TARGET   off | per trade in points / money from the entry price (optionally recovering the side's loss).
 * EXIT     a red candle with no upper wick completes -> sell at the next candle's open; also stop, trail, target, the
 *          day MTM target / SL and the square-off time.
 */

import { BacktestError, round, minutesBetween, buildSummary } from "./backtest.service.js";
import { runDays, validateSkipWeekdays } from "./backtestRunner.js";
import { NIFTY_MARKET, money } from "./market.js";
import { indexChart, indexMarkers, optionTradeCharts, aggregateBars } from "./charts.js";
import { PivotBasedDaySim, pivotRules } from "./pivotBased.service.js";
import { strikeLabel } from "./firstCandleLine.service.js";
import { buildSeries, rangeSelection, buildRange, rangeLevels, indicatorSettings, indicatorsAgree, indicatorLines, INDICATOR_DEFAULTS, mergeTracking } from "./rangeSeries.js";

export const HA_DEFAULTS = {
  mode: "option", // option | index
  timeframe: 5,
  strikeMode: "offset",
  strike: "ATM",
  ltpMode: "nearest",
  ltpValue: 150,
  tradeStart: "09:20",
  squareOff: "15:14",
  dayTarget: { enabled: false, value: 5000 },
  daySl: { enabled: true, value: 5000 },
  maxTrades: { enabled: false, value: 5 }, // trades per day, both sides together
  maxPerSide: { enabled: false, value: 3 },
  tradeSl: { enabled: false, unit: "points", value: 20 },
  sideTarget: "none", // none | trade
  tradeTarget: { kind: "fixed", unit: "points", value: 30 },
  trail: { mode: "off", start: 20, step: 10, candle: "previous", buffer: 0 }, // off | points | mtm | candle
  confirm: { type: "off" }, // off | vwap (option mode)
  // supertrend, rsi, hull, emas: see INDICATOR_DEFAULTS
  entryLine: "none", // none | range (tracking, basis: see RANGE_SELECTION_DEFAULTS)
  rangeCandle: "normal", // normal | heikin candles draw the range
  rearmMode: "retest", // retest | colour
  stopFrom: "candle", // candle (the opposite candle) | range (a range line)
  slLine: "opposite", // opposite | entry (the broken line)
  slType: "both", // both | close | tick (range stop)
  slBuffer: 0,
};

const START_MIN = "09:16";
const END_MAX = "15:14"; // the engine's last trading minute
const toMin = (x) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3));
const isTime = (x) => typeof x === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(x);
const EPS = 1e-6;
const hhmmOf = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** Heikin Ashi candle of a normal candle; prev = the previous Heikin Ashi candle (null for the very first) */
export function haCandle(c, prev) {
  const close = (c.open + c.high + c.low + c.close) / 4;
  const open = prev ? (prev.open + prev.close) / 2 : (c.open + c.close) / 2;
  return { open, close, high: Math.max(c.high, open, close), low: Math.min(c.low, open, close) };
}

/** green with no lower wick: the entry candle */
export const isStrongBull = (r) => r.c > r.o && round(r.o, 2) === round(r.l, 2);
/** red with no upper wick: the exit candle and the stop candle */
export const isStrongBear = (r) => r.c < r.o && round(r.o, 2) === round(r.h, 2);

// =========================
// OPTIONS
// =========================

/** request body "options" -> rules; throws BacktestError(400) with the messages */
export function haRules(raw = {}, mk = null) {
  const gold = !!mk?.gold;
  const o = raw && typeof raw === "object" ? raw : {};
  const D = HA_DEFAULTS;
  const errors = [];
  const pick = (k) => (o[k] === undefined ? D[k] : o[k]);
  // gold: the times are UTC inside your trading window; a blank box = 5 minutes after the window start / the window end
  const blank = (v) => v === undefined || v === null || v === "";
  const tradeStart = gold && blank(o.tradeStart) ? hhmmOf(toMin(mk.open) + 5) : pick("tradeStart");
  const squareOff = gold && blank(o.squareOff) ? mk.tradeEnd : pick("squareOff");
  const minStart = gold ? mk.select : START_MIN;
  const maxEnd = gold ? mk.tradeEnd : END_MAX;
  if (!isTime(tradeStart) || tradeStart < minStart) errors.push(`options.tradeStart must be a time from ${minStart} (HH:MM)${gold ? ", inside your trading window" : ""}`);
  if (!isTime(squareOff) || squareOff > maxEnd) errors.push(`options.squareOff must be a time up to ${maxEnd} (HH:MM)${gold ? ", inside your trading window" : ""}`);
  if (isTime(tradeStart) && isTime(squareOff) && tradeStart >= squareOff) errors.push("options.tradeStart must be before options.squareOff");

  // the newer settings, with the defaults filled in
  const merged = {};
  for (const [k, def] of Object.entries({ ...INDICATOR_DEFAULTS, maxTrades: D.maxTrades, maxPerSide: D.maxPerSide, tradeSl: D.tradeSl, tradeTarget: D.tradeTarget, trail: D.trail, confirm: D.confirm })) {
    merged[k] = o[k] && typeof o[k] === "object" && !Array.isArray(o[k]) ? { ...def, ...o[k] } : o[k] === undefined ? { ...def } : o[k];
  }
  const count = (k) => {
    const v = merged[k] && typeof merged[k] === "object" ? merged[k] : {};
    if (typeof v.enabled !== "boolean") errors.push(`options.${k}.enabled must be true or false`);
    if (v.enabled !== true) return null;
    const n = Number(v.value);
    if (!Number.isInteger(n) || n < 1 || n > 100) errors.push(`options.${k}.value must be a whole number from 1 to 100`);
    return n;
  };
  const maxTrades = count("maxTrades");
  const maxPerSide = count("maxPerSide");
  const indicators = indicatorSettings(merged, errors);
  const sideTarget = String(pick("sideTarget")).toLowerCase();
  if (!["none", "trade"].includes(sideTarget)) errors.push("options.sideTarget must be none or trade");
  const trailMode = String(merged.trail?.mode).toLowerCase();
  if (!["off", "points", "mtm", "candle"].includes(trailMode)) errors.push("options.trail.mode must be off, points, mtm or candle");
  let candleTrail = null;
  if (trailMode === "candle") {
    const which = String(merged.trail.candle).toLowerCase();
    if (!["previous", "previous2"].includes(which)) errors.push("options.trail.candle must be previous or previous2");
    const b = Number(merged.trail.buffer);
    if (!Number.isFinite(b) || b < 0) errors.push("options.trail.buffer must be 0 or more points");
    candleTrail = { back: which === "previous2" ? 2 : 1, buffer: b };
  }
  const confirmType = String(merged.confirm?.type).toLowerCase();
  if (!["off", "vwap"].includes(confirmType)) errors.push("options.confirm.type must be off or vwap");

  // the range
  const oneOf = (k, allowed) => {
    const v = String(pick(k)).toLowerCase();
    if (!allowed.includes(v)) errors.push(`options.${k} must be ${allowed.join(" or ")}`);
    return v;
  };
  const useRange = oneOf("entryLine", ["none", "range"]) === "range";
  let range = null;
  let rangeHeikin = false;
  let rearmMode = null;
  let rangeStop = null;
  if (useRange) {
    range = rangeSelection({ tracking: mergeTracking(o.tracking, mk), basis: o.basis === undefined || (gold && o.basis === "") ? "highlow" : o.basis }, errors, mk);
    rangeHeikin = oneOf("rangeCandle", ["normal", "heikin"]) === "heikin";
    rearmMode = oneOf("rearmMode", ["retest", "colour"]);
    if (oneOf("stopFrom", ["candle", "range"]) === "range") {
      const slBuffer = Number(pick("slBuffer"));
      if (!Number.isFinite(slBuffer) || slBuffer < 0) errors.push("options.slBuffer must be 0 or more points");
      rangeStop = { line: oneOf("slLine", ["opposite", "entry"]), type: oneOf("slType", ["both", "close", "tick"]), buffer: slBuffer };
    }
  }

  // mode, timeframe, strike, target, points / money trail and day limits go through the pivot engine's own checks
  let pivot = null;
  try {
    pivot = pivotRules({
      mode: pick("mode"),
      timeframe: pick("timeframe"),
      strikeMode: pick("strikeMode"),
      strike: pick("strike"),
      ltpMode: pick("ltpMode"),
      ltpValue: pick("ltpValue"),
      dayTarget: pick("dayTarget"),
      daySl: pick("daySl"),
      strikeChange: { enabled: false },
      buffer: { enabled: false, value: 1 },
      slType: "tick",
      slBuffer: 0,
      sideTarget: sideTarget === "trade" ? "trade" : "none",
      tradeSl: merged.tradeSl,
      tradeTarget: merged.tradeTarget,
      trail: ["points", "mtm"].includes(trailMode) ? merged.trail : { mode: "off" },
      confirm: { type: confirmType === "vwap" ? "vwap" : "off" },
      startLot: mk?.gold ? mk.lots : 1, // gold: your gold lots (the ladder is in real lots)
      maxLot: mk?.gold ? mk.lots : 1,
      lotIncrease: { enabled: false, value: 1 },
    }, mk);
  } catch (e) {
    errors.push(...(Array.isArray(e.details) ? e.details : [e.message]));
  }
  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return { ...pivot, ...indicators, tradeStart, squareOff, maxTrades, maxPerSide, candleTrail, useRange, range, rangeHeikin, rearmMode, rangeStop };
}

export const validateHeikinAshiOptions = (options, mk = null) => {
  validateSkipWeekdays(options);
  haRules(options, mk);
};

// =========================
// ONE DAY SIMULATION
// =========================

class HeikinAshiDaySim extends PivotBasedDaySim {
  static indexHistoryDays = 4; // warm-up of the NIFTY chart in index mode
  static rulesFrom(options, mk) {
    return haRules(options, mk);
  }
  static wantsPrev(options) {
    try {
      return haRules(options).mode === "option"; // the previous day's candles of the strike warm up its chart
    } catch {
      return true;
    }
  }
  static wantsPrev2() {
    return false;
  }

  constructor(...args) {
    super(...args);
    this.series = new Map(); // "idx" or `${side}-${strike}` -> Heikin Ashi candles + indicators
    this.stopAt = new Map(); // same key (index mode: per side) -> Map(candle start -> stop in force), for the chart
    this.closedStart = null; // start (minutes of day) of the candle that just completed
    this.freed = null; // time of the last exit
  }

  seriesFor(side, strike) {
    const key = this.isIndex ? "idx" : `${side}-${strike}`;
    let s = this.series.get(key);
    if (!s) {
      const r = this.rules;
      const before = this.isIndex ? this.history.map((d) => d.bars) : [this.prev?.[side]?.get(strike)].filter(Boolean);
      const today = this.isIndex ? this.index : this.data[side].get(strike);
      s = buildSeries(before, today, { tf: r.timeframe, heikin: true, supertrend: r.supertrend, rsi: r.rsi, hull: r.hull, emaLengths: r.emas?.lengths }, this.mk);
      this.series.set(key, s);
    }
    return s;
  }

  rangeOf(bars, prevBars) {
    return buildRange(bars, prevBars, this.rules.range, this.rules.rangeHeikin, this.rules.timeframe, this.mk);
  }

  /** no pivots: any strike with a price (and, with a range, with bars in its window) can be traded */
  buildSelection(side, strike, ltp) {
    if (!this.rules.useRange) return { strike, ltp, ohlc: null, levels: [], range: null };
    const before = this.prev?.[side]?.get(strike);
    const range = this.rangeOf(this.data[side].get(strike), before ? [before] : []);
    return range && { strike, ltp, ohlc: range.info, levels: range.lines, range };
  }

  applyContract(leg, sel) {
    super.applyContract(leg, sel);
    leg.skipFirstCandle = false; // the candles are built from the full day, the first one is complete
    this.armRange(leg, sel.range);
  }

  /** the day's first entry needs no touch or colour change */
  armRange(leg, range) {
    leg.range = range;
    leg.armed = true;
    leg.needColour = false;
  }

  setup() {
    if (!this.isIndex) return super.setup();
    if (!Object.keys(this.index).length) return { error: `no ${this.name} index data for this day` };
    this.indexRange = null;
    if (this.rules.useRange) {
      this.indexRange = this.rangeOf(this.index, this.history.map((d) => d.bars));
      if (!this.indexRange) return { error: `no ${this.name} bars between ${this.rules.range.from} and ${this.rules.range.to} for the range` };
    }
    for (const leg of Object.values(this.legs)) {
      leg.skipFirstCandle = false;
      leg.levels = this.indexRange?.lines || [];
      this.armRange(leg, this.indexRange);
    }
    return { start: this.mk.open };
  }

  feed(leg, bar) {
    const kPrev = leg.bucket ? leg.bucket.k : null;
    const out = super.feed(leg, bar);
    this.closedStart = out?.candle && kPrev !== null ? toMin(this.mk.open) + kPrev * this.rules.timeframe : null;
    return out;
  }

  // ---------- times ----------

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

  // ---------- entry, stop and exit ----------

  canEnter(leg) {
    const { maxTrades, maxPerSide } = this.rules;
    if (!super.canEnter(leg) || this.legs[leg.name === "CE" ? "PE" : "CE"].position) return false; // one position at a time
    if (this.rules.useRange && (this.now < this.rules.range.to || (this.rules.rearmMode === "retest" ? !leg.armed : leg.needColour))) return false;
    // the sides are walked one after the other: no entry at a moment earlier than the last exit of this minute
    if (this.freed && this.freed.now === this.now && this.freed.t > this.t) return false;
    if (maxTrades !== null && this.trades.length >= maxTrades) return false;
    return maxPerSide === null || this.trades.filter((t) => t.side === leg.name).length < maxPerSide;
  }

  /** the range line the signal candle has to close beyond */
  entryLineOf(leg) {
    const r = leg.range;
    return r.single ? r.lines[0] : leg.dir > 0 ? r.upper : r.lower;
  }

  /** the range line a range stop sits on: the other side of the range, or the broken line */
  stopLineOf(leg) {
    const r = leg.range;
    if (r.single || this.rules.rangeStop.line === "entry") return this.entryLineOf(leg);
    return leg.dir > 0 ? r.lower : r.upper;
  }

  /** the candle-trail level of the signal candle at index i of the series: low - buffer (CE), high + buffer (index PE) */
  candleLevel(leg, rows, i) {
    const { back, buffer } = this.rules.candleTrail;
    const row = rows[i - (back - 1)];
    return row ? round(leg.dir > 0 ? row.l - buffer : row.h + buffer, 2) : null;
  }

  markStop(leg) {
    if (leg.haStop === null) return;
    const key = this.isIndex ? leg.name : `${leg.name}-${leg.strike}`;
    if (!this.stopAt.has(key)) this.stopAt.set(key, new Map());
    this.stopAt.get(key).set(hhmmOf(this.closedStart + this.rules.timeframe), round(leg.haStop, 2)); // the candle forming now
  }

  /** called on the first tick after a candle completed, so orders here fill at the next candle's open */
  onCandleClose(leg, candle, sig, opt) {
    if (this.closedStart === null) return false;
    const { rows, byStart } = this.seriesFor(leg.name, leg.strike);
    const ha = byStart.get(hhmmOf(this.closedStart));
    if (!ha) return false;
    const i = rows.indexOf(ha);
    const up = leg.dir > 0; // false only for the index PE side
    const signalCandle = up ? isStrongBull : isStrongBear;
    const againstCandle = up ? isStrongBear : isStrongBull;
    const wick = up ? "low" : "high";
    const colour = (rising) => (rising ? "green" : "red");

    if (leg.position) {
      if (againstCandle(ha)) {
        this.exitPosition(leg, opt, `${ha.start}-${ha.end} ${colour(!up)} Heikin Ashi candle with open = ${up ? "high" : "low"} (${round(ha.o, 2)})`, "SIGNAL");
        return true;
      }
      if (leg.closeLine && !leg.trailOn && (up ? ha.c < leg.closeLine[1] : ha.c > leg.closeLine[1])) {
        this.exitPosition(leg, opt, `${ha.start}-${ha.end} Heikin Ashi close ${round(ha.c, 2)} ${up ? "<" : ">"} ${leg.closeLine[0]} ${leg.closeLine[1]}`, "SL");
        return true;
      }
      if (this.rules.candleTrail) {
        const level = this.candleLevel(leg, rows, i);
        if (level !== null && (leg.haStop === null || (up ? level > leg.haStop : level < leg.haStop))) {
          leg.haStop = level;
          leg.stopLabel = "Candle trail";
          leg.trailed = true;
          leg.tickStop = true;
        }
      }
      this.markStop(leg);
      return false;
    }

    const r = this.rules;
    if (leg.needColour && (up ? ha.c < ha.o : ha.c > ha.o)) leg.needColour = false; // the colour has changed
    let line = null;
    if (r.useRange) {
      if (this.closedStart < toMin(r.range.to)) return false; // a candle that began before the range was complete takes no entry
      line = this.entryLineOf(leg);
      if (up ? ha.c <= line[1] : ha.c >= line[1]) return false;
    }
    if (!signalCandle(ha) || !this.canEnter(leg) || !indicatorsAgree(ha, up, r) || !this.confirmed(leg)) return false;
    let slCandle = null;
    for (let k = i - 1; k >= 0 && rows[k].today; k--) {
      if (againstCandle(rows[k])) {
        slCandle = rows[k];
        break;
      }
    }
    const ahead = (v) => v !== null && (up ? v < sig - EPS : v > sig + EPS); // on the losing side of the price
    const slValue = slCandle ? (up ? slCandle.l : slCandle.h) : null;
    leg.haStop = ahead(slValue) ? slValue : null;
    leg.slCandle = leg.haStop === null ? null : slCandle.start;
    leg.stopLabel = leg.haStop === null ? "No stop" : `${slCandle.start} ${colour(!up)} candle ${wick}`;
    leg.trailed = false;
    leg.closeLine = null;
    leg.tickStop = true;
    let stopText = leg.haStop !== null
      ? `stop = ${wick} ${round(slValue, 2)} of the ${slCandle.start} ${colour(!up)} candle`
      : slCandle
        ? `no stop (the ${slCandle.start} ${colour(!up)} candle's ${wick} ${round(slValue, 2)} is already passed)`
        : `no stop (no earlier ${colour(!up)} candle with open = ${up ? "high" : "low"})`;
    if (r.rangeStop) {
      const sl = this.stopLineOf(leg);
      const level = round(sl[1] - leg.dir * r.rangeStop.buffer, 2); // the buffer is for the tick stop
      if (!ahead(sl[1])) {
        this.log("SKIP", `${leg.name} entry skipped: ${round(sig, 2)} is already beyond the stop line ${sl[0]} ${sl[1]}`, { side: leg.name });
        return false;
      }
      leg.haStop = level;
      leg.slCandle = null;
      leg.stopLabel = sl[0];
      leg.closeLine = r.rangeStop.type === "tick" ? null : sl;
      leg.tickStop = r.rangeStop.type !== "close";
      stopText = `stop = ${sl[0]} ${sl[1]} (${r.rangeStop.type === "both" ? "close or tick" : r.rangeStop.type}${r.rangeStop.buffer && leg.tickStop ? `, tick buffer ${r.rangeStop.buffer}` : ""})`;
    }
    if (r.candleTrail) {
      const level = this.candleLevel(leg, rows, i);
      if (ahead(level) && (leg.haStop === null || (up ? level > leg.haStop : level < leg.haStop))) {
        leg.haStop = level;
        leg.stopLabel = "Candle trail";
        leg.trailed = true;
        leg.tickStop = true;
        stopText = `stop = candle trail ${level}`;
      }
    }
    const beyond = line ? `, close ${round(ha.c, 2)} ${up ? ">" : "<"} ${line[0]} ${line[1]}` : "";
    const why = `${ha.start}-${ha.end} ${colour(up)} Heikin Ashi candle with open = ${wick} (${round(ha.o, 2)})${beyond}; ${stopText}`;
    const shown = leg.haStop === null ? "-" : round(leg.haStop, 2);
    if (this.openTrade(leg, sig, opt, line || ["Stop", shown], why, "CANDLE")) {
      leg.initialStop = leg.haStop;
      this.markStop(leg);
    }
    return false;
  }

  exitPosition(leg, price, reason, kind) {
    super.exitPosition(leg, price, reason, kind === "SL" && leg.trailed ? "TRAIL" : kind);
    this.freed = { now: this.now, t: this.t };
    if (!this.rules.useRange) return;
    if (this.rules.rearmMode === "retest") leg.armed = false;
    else leg.needColour = kind !== "SIGNAL"; // the opposite-candle exit has just shown the colour change
  }

  /** the engine's tick stop; an infinite level = this trade has no stop */
  slRef(leg) {
    const none = leg.haStop === null || !leg.tickStop; // a close-only range stop has no tick level
    return none ? ["No stop", leg.dir > 0 ? -Infinity : Infinity] : [leg.stopLabel, round(leg.haStop, 2)];
  }

  /** retest: after an exit the price has to touch the entry line again (after the range is complete) */
  updateTouch(leg, sig) {
    const r = this.rules;
    if (!r.useRange || r.rearmMode !== "retest" || leg.armed || leg.prevSig === null || this.now < r.range.to) return;
    const [, v] = this.entryLineOf(leg);
    if (Math.min(leg.prevSig, sig) <= v && v <= Math.max(leg.prevSig, sig)) leg.armed = true;
  }

  checkTickEntry() {
    return false; // entries are on candle close only
  }

  tradeExtras(leg) {
    const two = (v) => (v === null ? null : round(v, 2));
    return { action: "BUY", initialStop: two(leg.initialStop), stopAtExit: two(leg.haStop), stopCandle: leg.slCandle };
  }

  // ---------- day ----------

  run() {
    const prep = this.setup();
    if (prep.error) return prep.error;
    for (const hhmm of minutesBetween(prep.start, this.mk.dataEnd)) {
      this.now = hhmm;
      // the leg that holds the position goes first, so its exit frees the other side
      const order = this.legs.PE.position && !this.legs.CE.position ? ["PE", "CE"] : ["CE", "PE"];
      for (const side of order) {
        const leg = this.legs[side];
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

  /** the signal chart(s) as Heikin Ashi candles with the indicators and the stop, plus the traded options */
  dayExtras() {
    const tf = this.rules.timeframe;
    const haRows = (rows) => rows.map((h) => ({ time: h.start, end: h.end, open: round(h.o, 2), high: round(h.h, 2), low: round(h.l, 2), close: round(h.c, 2) }));
    const stopLine = (name, color, stops, candles) => (stops ? [{ name, color, values: candles.map((x) => stops.get(x.time) ?? null) }] : []);
    const traded = optionTradeCharts(this.data, this.trades, tf, this.mk);

    const w = this.rules.range;
    const window = w && { from: w.from, to: w.to, basis: w.basis };
    const shown = (p) => p && { lines: Object.fromEntries(p.lines), ...p.info };

    if (this.isIndex) {
      const rows = this.seriesFor().rows.filter((r) => r.today);
      const chart = indexChart({
        title: `${this.name} ${tf}-min Heikin Ashi`,
        subtitle: "signals, stops and exits are read here; entries and exits are the traded options",
        tf,
        rows: aggregateBars(this.index, tf, this.mk.open, this.mk.dataEnd),
        markers: indexMarkers(this.trades),
        levels: this.indexRange ? rangeLevels(this.indexRange) : [],
      });
      chart.candles = haRows(rows);
      chart.lines = [
        ...indicatorLines(rows, this.rules),
        ...stopLine("CE stop", "#7048e8", this.stopAt.get("CE"), chart.candles),
        ...stopLine("PE stop", "#e8590c", this.stopAt.get("PE"), chart.candles),
      ];
      return { range: window && { ...window, [this.name === "Gold" ? "Gold" : "NIFTY"]: shown(this.indexRange) }, charts: [chart, ...traded] };
    }

    // option mode: both sides' options, also a side without a trade
    for (const side of ["CE", "PE"]) {
      const { strike } = this.legs[side];
      if (!traded.some((c) => c.id === `opt-${side}-${strike}`)) {
        traded.push({ id: `opt-${side}-${strike}`, title: `${side} ${strike} · ${tf}-min`, tf, candles: [], lines: [], levels: [], markers: [] });
      }
    }
    for (const c of traded) {
      const [side, strike] = c.id.replace(/^opt-/, "").split("-");
      const rows = this.seriesFor(side, Number(strike)).rows.filter((r) => r.today);
      c.candles = haRows(rows);
      c.title = `${c.title} · Heikin Ashi`;
      c.subtitle = "the option's own chart: signals, entries and exits";
      c.lines = [...indicatorLines(rows, this.rules), ...stopLine("Stop", "#7048e8", this.stopAt.get(`${side}-${strike}`), c.candles)];
      const range = w && this.buildSelection(side, Number(strike), 0)?.range;
      if (range) c.levels = rangeLevels(range);
    }
    const perSide = (side) => {
      const leg = this.legs[side];
      return leg.range ? { strike: leg.strike, ...shown(leg.range) } : undefined;
    };
    return { range: window && { ...window, CE: perSide("CE"), PE: perSide("PE") }, charts: traded };
  }
}

// =========================
// RUNNER
// =========================

export async function runHeikinAshiBacktest(input) {
  const mk = input.mk || NIFTY_MARKET;
  const rules = haRules(input.options, input.mk);
  const inr = (x) => money(x, mk);

  const assemble = (run) => {
    const { summary, analysis } = buildSummary(run.days, mk);
    const ok = run.days.filter((d) => d.status === "ok");
    const lines = [...analysis];
    for (const d of ok) d.tradeStops = d.trades.filter((t) => t.exitType === "TRADE_SL").length;
    if (ok.length) {
      const trades = ok.flatMap((d) => d.trades);
      const by = (k) => trades.filter((t) => t.exitType === k);
      const net = (a) => inr(a.reduce((x, t) => x + t.pnl, 0));
      const part = (k, label) => `${by(k).length} ${label} (net ${net(by(k))})`;
      lines.push(`Exits: ${[part("SIGNAL", "opposite candle"), part("SL", "stop"), part("TRADE_SL", "per-trade SL"), part("TRAIL", "trail"), part("TARGET", "target"), part("FORCE", "square off / day limit")].join(", ")}.`);
      lines.push(`${trades.filter((t) => t.initialStop === null).length} of ${trades.length} trades started without a stop.`);
    }
    return {
      success: run.success,
      strategy: "nifty_heikin_ashi_option_buying",
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: mk.lotSize,
        lots: mk.lots ?? 1,
        ...(mk.gold ? { market: mk.label, currency: mk.currency, window: `${mk.open} - ${mk.tradeEnd} ${mk.tz || "UTC"}`, spreadCost: mk.spread > 0 ? `${mk.spread} points per trade` : "off" } : {}),
        description:
          mk.gold
            ? "Heikin Ashi of gold: a green candle with open = low buys gold (BUY), a red candle with open = high sells it (SELL), at the next candle's open"
            : rules.mode === "index"
            ? "Heikin Ashi of the NIFTY: a green candle with open = low buys a CE, a red candle with open = high buys a PE, at the next candle's open"
            : "Heikin Ashi of each option's own chart: a green candle with open = low buys at the next candle's open",
        mode: rules.mode,
        candleMinutes: rules.timeframe,
        strike: mk.gold ? "not used (gold has no strikes)" : `${rules.strikeMode === "offset" ? strikeLabel(rules.strikeOffset) : `LTP ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}`} ${rules.mode === "index" ? "at the entry" : "at 09:16"}`,
        stopLoss: "wick of the last opposite candle with no wick on its own side, today; no stop when there is none ahead of the price",
        exit: "an opposite candle with open = high (PE on the index chart: open = low): sold at the next candle's open",
        range: rules.useRange ? { ...rules.range, candles: rules.rangeHeikin ? "heikin" : "normal", rearm: rules.rearmMode, stop: rules.rangeStop || "candle rule" } : null,
        confirm: [rules.supertrend && `Supertrend (${rules.supertrend.period}, ${rules.supertrend.factor})`, rules.rsi && `RSI ${rules.rsi.length} (${rules.rsi.level})`, rules.hull && `Hull MA ${rules.hull.length}`, rules.emas && `EMA ${rules.emas.lengths.join(" / ")}${rules.emas.crossover ? " crossover" : ""}`, rules.confirm && "VWAP"].filter(Boolean),
        tradeSl: rules.tradeSl,
        target: rules.sideTarget === "trade" ? rules.tradeTarget : null,
        trail: rules.candleTrail ? { mode: "candle", ...rules.candleTrail } : rules.trail.mode === "off" ? null : rules.trail,
        maxTrades: rules.maxTrades,
        maxPerSide: rules.maxPerSide,
        tradeStart: rules.tradeStart,
        squareOff: rules.squareOff,
        dayTarget: rules.dayTarget,
        dayMaxLoss: rules.dayMaxLoss,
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

  const run = await runDays(input, HeikinAshiDaySim, "heikin ashi", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
