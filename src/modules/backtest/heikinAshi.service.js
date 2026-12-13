/**
 * BACKTEST — Heikin_ashi_strategy  (key: nifty_heikin_ashi_option_buying)
 *
 * Intraday. Signals come from the Heikin Ashi candles of each option's OWN chart (CE and PE), options are only bought
 * (1 lot, one position at a time). It runs on the engine of the Pivot_based_buying_strategy (pivotBased.service.js):
 * strike choice, day limits and the tick-path simulation are the same code. The strike of each side is picked at 09:16
 * and kept for the day.
 *
 * CANDLES  Heikin Ashi of 1 / 3 / 5 / 15-min option candles (aligned to 09:15), running over the previous trading day
 *          + today of that strike: close = (O+H+L+C)/4, open = (previous HA open + close)/2
 *          "Equal" below means equal as the chart shows the prices (2 decimals).
 * ENTRY    a green candle with no lower wick (open = low) completes while flat -> buy at the next candle's open.
 *          Only between the trade start time and the square-off time.
 * STOP     the low of the last red candle with no upper wick (open = high) before the signal candle, today. Fixed, hit
 *          on a tick. No such candle, or its low is not below the entry price: the trade has no stop.
 * EXIT     a red candle with no upper wick completes -> sell at the next candle's open; also the stop, the day MTM
 *          target / SL and the square-off time.
 */

import { BacktestError, round, minutesBetween, buildSummary, LOTSIZE } from "./backtest.service.js";
import { runDays, inr, validateSkipWeekdays } from "./backtestRunner.js";
import { optionTradeCharts } from "./charts.js";
import { PivotBasedDaySim, pivotRules } from "./pivotBased.service.js";
import { strikeLabel } from "./firstCandleLine.service.js";
import { buildCandles } from "./emaRetest.service.js";

export const HA_DEFAULTS = {
  timeframe: 5,
  strikeMode: "offset",
  strike: "ATM",
  ltpMode: "nearest",
  ltpValue: 150,
  tradeStart: "09:20",
  squareOff: "15:14",
  dayTarget: { enabled: false, value: 5000 },
  daySl: { enabled: true, value: 5000 },
};

const START_MIN = "09:16";
const END_MAX = "15:14"; // the engine's last trading minute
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
export const isStrongBull = (h) => h.close > h.open && round(h.open, 2) === round(h.low, 2);
/** red with no upper wick: the exit candle and the stop candle */
export const isStrongBear = (h) => h.close < h.open && round(h.open, 2) === round(h.high, 2);

// =========================
// OPTIONS
// =========================

/** request body "options" -> rules; throws BacktestError(400) with the messages */
export function haRules(raw = {}) {
  const o = raw && typeof raw === "object" ? raw : {};
  const D = HA_DEFAULTS;
  const errors = [];
  const pick = (k) => (o[k] === undefined ? D[k] : o[k]);
  const tradeStart = pick("tradeStart");
  const squareOff = pick("squareOff");
  if (!isTime(tradeStart) || tradeStart < START_MIN) errors.push(`options.tradeStart must be a time from ${START_MIN} (HH:MM)`);
  if (!isTime(squareOff) || squareOff > END_MAX) errors.push(`options.squareOff must be a time up to ${END_MAX} (HH:MM)`);
  if (isTime(tradeStart) && isTime(squareOff) && tradeStart >= squareOff) errors.push("options.tradeStart must be before options.squareOff");

  // timeframe, strike and day limits go through the pivot engine's own checks
  let pivot = null;
  try {
    pivot = pivotRules({
      mode: "option",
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
      sideTarget: "none",
      startLot: 1,
      maxLot: 1,
      lotIncrease: { enabled: false, value: 1 },
    });
  } catch (e) {
    errors.push(...(Array.isArray(e.details) ? e.details : [e.message]));
  }
  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return { ...pivot, tradeStart, squareOff };
}

export const validateHeikinAshiOptions = (options) => {
  validateSkipWeekdays(options);
  haRules(options);
};

// =========================
// ONE DAY SIMULATION
// =========================

class HeikinAshiDaySim extends PivotBasedDaySim {
  static indexHistoryDays = 0;
  static rulesFrom(options) {
    return haRules(options);
  }
  static wantsPrev() {
    return true; // the previous day's candles of the strike warm up its Heikin Ashi
  }
  static wantsPrev2() {
    return false;
  }

  constructor(...args) {
    super(...args);
    this.series = new Map(); // `${side}-${strike}` -> today's Heikin Ashi candles of that contract
    this.stopAt = new Map(); // `${side}-${strike}` -> Map(candle start -> stop in force), for the chart
    this.closedStart = null; // start (minutes of day) of the candle that just completed
  }

  seriesFor(side, strike) {
    const key = `${side}-${strike}`;
    let rows = this.series.get(key);
    if (!rows) {
      const tf = this.rules.timeframe;
      let prev = null;
      const before = this.prev?.[side]?.get(strike);
      if (before) for (const c of buildCandles(before, tf)) prev = haCandle(c, prev);
      rows = buildCandles(this.data[side].get(strike) || {}, tf).map((c) => {
        prev = haCandle(c, prev);
        return { ...prev, start: c.start, end: c.end };
      });
      this.series.set(key, rows);
    }
    return rows;
  }

  /** no pivots: any strike with a price can be traded */
  buildSelection(side, strike, ltp) {
    return { strike, ltp, ohlc: null, levels: [] };
  }

  applyContract(leg, sel) {
    super.applyContract(leg, sel);
    leg.skipFirstCandle = false; // the candles are built from the full day, the first one is complete
    leg.haStop = null;
    leg.slCandle = null;
  }

  feed(leg, bar) {
    const kPrev = leg.bucket ? leg.bucket.k : null;
    const out = super.feed(leg, bar);
    this.closedStart = out?.candle && kPrev !== null ? 555 + kPrev * this.rules.timeframe : null;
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
    return super.canEnter(leg) && !this.legs[leg.name === "CE" ? "PE" : "CE"].position; // one position at a time
  }

  markStop(leg) {
    if (leg.haStop === null) return;
    const key = `${leg.name}-${leg.strike}`;
    if (!this.stopAt.has(key)) this.stopAt.set(key, new Map());
    this.stopAt.get(key).set(hhmmOf(this.closedStart + this.rules.timeframe), round(leg.haStop, 2)); // the candle forming now
  }

  /** called on the first tick after a candle completed, so orders here fill at the next candle's open */
  onCandleClose(leg, candle, sig, opt) {
    if (this.closedStart === null) return false;
    const rows = this.seriesFor(leg.name, leg.strike);
    const start = hhmmOf(this.closedStart);
    const i = rows.findIndex((r) => r.start === start);
    if (i < 0) return false;
    const ha = rows[i];

    if (leg.position) {
      if (isStrongBear(ha)) {
        this.exitPosition(leg, opt, `${ha.start}-${ha.end} red Heikin Ashi candle with open = high (${round(ha.open, 2)})`, "SIGNAL");
        return true;
      }
      this.markStop(leg);
      return false;
    }

    if (!isStrongBull(ha) || !this.canEnter(leg)) return false;
    let slCandle = null;
    for (let k = i - 1; k >= 0; k--) {
      if (isStrongBear(rows[k])) {
        slCandle = rows[k];
        break;
      }
    }
    const usable = slCandle !== null && slCandle.low < sig - EPS;
    leg.haStop = usable ? slCandle.low : null;
    leg.slCandle = usable ? slCandle.start : null;
    const stopText = usable
      ? `stop = low ${round(slCandle.low, 2)} of the ${slCandle.start} red candle`
      : slCandle
        ? `no stop (the ${slCandle.start} red candle's low ${round(slCandle.low, 2)} is not below the price)`
        : "no stop (no earlier red candle with open = high)";
    const why = `${ha.start}-${ha.end} green Heikin Ashi candle with open = low (${round(ha.open, 2)}); ${stopText}`;
    if (this.openTrade(leg, sig, opt, ["SL candle low", usable ? round(slCandle.low, 2) : "-"], why, "CANDLE")) this.markStop(leg);
    return false;
  }

  /** the engine's tick stop; -Infinity = this trade has no stop */
  slRef(leg) {
    return leg.haStop === null ? ["No stop", -Infinity] : [`${leg.slCandle} red candle low`, round(leg.haStop, 2)];
  }

  updateTouch() {} // no pivots to touch

  checkTickEntry() {
    return false; // entries are on candle close only
  }

  tradeExtras(leg) {
    return { action: "BUY", initialStop: leg.haStop === null ? null : round(leg.haStop, 2), stopCandle: leg.slCandle };
  }

  // ---------- day ----------

  run() {
    const prep = this.setup();
    if (prep.error) return prep.error;
    for (const hhmm of minutesBetween(prep.start, "15:29")) {
      this.now = hhmm;
      // the leg that holds the position goes first
      const order = this.legs.PE.position && !this.legs.CE.position ? ["PE", "CE"] : ["CE", "PE"];
      for (const side of order) {
        const leg = this.legs[side];
        const bar = this.data[side].get(leg.strike)?.[hhmm];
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

  /** Heikin Ashi charts of both sides' options (also a side without a trade), with the stop */
  dayExtras() {
    const tf = this.rules.timeframe;
    const charts = optionTradeCharts(this.data, this.trades, tf);
    for (const side of ["CE", "PE"]) {
      const { strike } = this.legs[side];
      if (!charts.some((c) => c.id === `opt-${side}-${strike}`)) {
        charts.push({ id: `opt-${side}-${strike}`, title: `${side} ${strike} · ${tf}-min`, tf, candles: [], lines: [], levels: [], markers: [] });
      }
    }
    for (const c of charts) {
      const [side, strike] = c.id.replace(/^opt-/, "").split("-");
      const stops = this.stopAt.get(`${side}-${strike}`);
      c.candles = this.seriesFor(side, Number(strike)).map((h) => ({ time: h.start, end: h.end, open: round(h.open, 2), high: round(h.high, 2), low: round(h.low, 2), close: round(h.close, 2) }));
      c.title = `${c.title} · Heikin Ashi`;
      c.subtitle = "the option's own chart: signals, entries and exits";
      if (stops) c.lines = [{ name: "Stop (red candle low)", color: "#7048e8", values: c.candles.map((x) => stops.get(x.time) ?? null) }];
    }
    return { charts };
  }
}

// =========================
// RUNNER
// =========================

export async function runHeikinAshiBacktest(input) {
  const rules = haRules(input.options);

  const assemble = (run) => {
    const { summary, analysis } = buildSummary(run.days);
    const ok = run.days.filter((d) => d.status === "ok");
    const lines = [...analysis];
    if (ok.length) {
      const trades = ok.flatMap((d) => d.trades);
      const by = (k) => trades.filter((t) => t.exitType === k);
      const net = (a) => inr(a.reduce((x, t) => x + t.pnl, 0));
      lines.push(`Exits: ${by("SIGNAL").length} red candle (net ${net(by("SIGNAL"))}), ${by("SL").length} stop (net ${net(by("SL"))}), ${by("FORCE").length} square off / day limit (net ${net(by("FORCE"))}).`);
      lines.push(`${trades.filter((t) => t.initialStop === null).length} of ${trades.length} trades had no stop (no usable earlier red candle).`);
    }
    return {
      success: run.success,
      strategy: "nifty_heikin_ashi_option_buying",
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: LOTSIZE,
        lots: 1,
        description: "Heikin Ashi of each option's own chart: a green candle with open = low buys at the next candle's open",
        candleMinutes: rules.timeframe,
        strike: rules.strikeMode === "offset" ? `${strikeLabel(rules.strikeOffset)} picked at 09:16` : `LTP ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue} at 09:16`,
        stopLoss: "low of the last red candle with open = high before the signal candle (today); no stop when there is none below the price",
        exit: "a red candle with open = high: sold at the next candle's open",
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
