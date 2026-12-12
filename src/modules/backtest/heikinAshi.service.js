/**
 * BACKTEST — Heikin_ashi_strategy  (key: nifty_heikin_ashi_option_buying)
 *
 * Intraday. Signals come from the Heikin Ashi candles of the NIFTY index, NIFTY options are bought (1 lot, one position
 * at a time). It runs on the engine of the Pivot_based_buying_strategy (pivotBased.service.js): strike choice, day
 * limits and the tick-path simulation are the same code.
 *
 * CANDLES  Heikin Ashi of 1 / 3 / 5 / 15-min NIFTY candles (aligned to 09:15), running over the previous trading days
 *          + today without a break (like a chart): close = (O+H+L+C)/4, open = (previous HA open + close)/2
 * ENTRY    a candle completes while flat: green (close above open) -> buy CE, red -> buy PE; filled at the next tick.
 *          Only between the trade start time and the square-off time.
 * STOP     CE: the low of the signal candle; PE: its high (Heikin Ashi values, on the NIFTY chart). Every candle that
 *          completes after it moves the stop to its low (CE) / high (PE), never backwards. Hit on a tick.
 * EXIT     that stop, the day MTM target / SL, or the square-off time.
 */

import { BacktestError, round, minutesBetween, buildSummary, LOTSIZE } from "./backtest.service.js";
import { runDays, inr, validateSkipWeekdays } from "./backtestRunner.js";
import { indexChart, indexMarkers, optionTradeCharts } from "./charts.js";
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

/** Heikin Ashi candle of a normal candle; prev = the previous Heikin Ashi candle (null for the very first) */
export function haCandle(c, prev) {
  const close = (c.open + c.high + c.low + c.close) / 4;
  const open = prev ? (prev.open + prev.close) / 2 : (c.open + c.close) / 2;
  return { open, close, high: Math.max(c.high, open, close), low: Math.min(c.low, open, close) };
}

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
      mode: "index",
      timeframe: pick("timeframe"),
      strikeMode: pick("strikeMode"),
      strike: pick("strike"),
      ltpMode: pick("ltpMode"),
      ltpValue: pick("ltpValue"),
      dayTarget: pick("dayTarget"),
      daySl: pick("daySl"),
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
  static rulesFrom(options) {
    return haRules(options);
  }
  static wantsPrev() {
    return false; // only the index is used
  }
  static wantsPrev2() {
    return false;
  }

  constructor(...args) {
    super(...args);
    this.haBy = new Map(); // candle start "HH:MM" -> Heikin Ashi candle of today
    this.stopAt = new Map(); // candle start "HH:MM" -> stop in force during that candle (chart)
    this.cur = null; // the last completed Heikin Ashi candle
  }

  setup() {
    if (!Object.keys(this.index).length) return { error: "no NIFTY index data for this day" };
    const tf = this.rules.timeframe;
    let prev = null;
    for (const d of this.history) for (const c of buildCandles(d.bars, tf)) prev = haCandle(c, prev);
    for (const c of buildCandles(this.index, tf)) {
      prev = haCandle(c, prev);
      this.haBy.set(c.start, { ...prev, start: c.start, end: c.end });
    }
    for (const leg of Object.values(this.legs)) {
      leg.levels = [];
      leg.firstLevels = [];
      leg.skipFirstCandle = false;
    }
    return { start: "09:15" };
  }

  /** remembers which candle just completed */
  feed(leg, bar) {
    const kPrev = leg.bucket ? leg.bucket.k : null;
    const out = super.feed(leg, bar);
    if (out?.candle && kPrev !== null) {
      const m = 555 + kPrev * this.rules.timeframe;
      this.cur = this.haBy.get(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`) || null;
    }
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

  // ---------- entry and stop ----------

  canEnter(leg) {
    return super.canEnter(leg) && !this.legs[leg.name === "CE" ? "PE" : "CE"].position; // one position at a time
  }

  onCandleClose(leg, candle, sig, opt) {
    const ha = this.cur;
    if (!ha) return false;
    const ce = leg.name === "CE";
    if (leg.position) {
      // the stop moves to this candle's low / high, never backwards
      const level = ce ? ha.low : ha.high;
      if (ce ? level > leg.haStop : level < leg.haStop) leg.haStop = level;
      this.stopAt.set(ha.end, leg.haStop);
      return false;
    }
    const match = ce ? ha.close > ha.open : ha.close < ha.open;
    if (!match || !this.canEnter(leg)) return false;
    const stop = ce ? ha.low : ha.high;
    if (ce ? sig <= stop : sig >= stop) {
      this.log("SKIP", `${leg.name} entry skipped: NIFTY ${round(sig, 2)} is already beyond the stop ${round(stop, 2)}`, { side: leg.name });
      return false;
    }
    leg.haStop = stop;
    const why = `${ha.start}-${ha.end} Heikin Ashi candle ${ce ? "green" : "red"} (open ${round(ha.open, 2)}, close ${round(ha.close, 2)}); stop = its ${ce ? "low" : "high"} ${round(stop, 2)}`;
    if (this.openTrade(leg, sig, opt, ["Signal candle", round(stop, 2)], why, "CANDLE")) {
      leg.initialStop = stop;
      this.stopAt.set(ha.end, stop);
    }
    return false;
  }

  /** the engine's tick stop reads the trailing Heikin Ashi level */
  slRef(leg) {
    return ["Heikin Ashi stop", round(leg.haStop, 2)];
  }

  updateTouch() {} // no pivots to touch

  checkTickEntry() {
    return false; // entries are on candle close only
  }

  tradeExtras(leg) {
    return { action: "BUY", initialStop: round(leg.initialStop ?? leg.haStop, 2), stopAtExit: round(leg.haStop, 2) };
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
        const bar = this.index[hhmm];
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

  dayExtras() {
    const tf = this.rules.timeframe;
    const rows = [...this.haBy.values()].map((h) => ({
      time: h.start, end: h.end, open: round(h.open, 2), high: round(h.high, 2), low: round(h.low, 2), close: round(h.close, 2),
      stop: this.stopAt.has(h.start) ? round(this.stopAt.get(h.start), 2) : null,
    }));
    return {
      charts: [
        indexChart({
          title: `NIFTY ${tf}-min Heikin Ashi`,
          subtitle: "Heikin Ashi candles of the NIFTY index with the trailing stop; entries and exits are the traded options",
          tf,
          rows,
          lines: [{ name: "Stop (candle low / high)", color: "#7048e8", key: "stop", width: 1.6 }],
          markers: indexMarkers(this.trades),
        }),
        ...optionTradeCharts(this.data, this.trades, tf),
      ],
    };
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
      lines.push(`Exits: ${by("SL").length} candle stop (net ${net(by("SL"))}), ${by("FORCE").length} square off / day limit (net ${net(by("FORCE"))}).`);
    }
    return {
      success: run.success,
      strategy: "nifty_heikin_ashi_option_buying",
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: LOTSIZE,
        lots: 1,
        description: "Heikin Ashi of the NIFTY index: a green candle buys a CE, a red candle buys a PE; the strike is chosen at the entry",
        candleMinutes: rules.timeframe,
        strike: rules.strikeMode === "offset" ? `${strikeLabel(rules.strikeOffset)} of the NIFTY at the entry` : `LTP ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}`,
        stopLoss: "signal candle low (CE) / high (PE), then each completed candle's low / high, never backwards; hit on a tick of the NIFTY",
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
