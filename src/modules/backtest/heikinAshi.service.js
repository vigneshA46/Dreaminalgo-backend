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
 * ENTRY    a green candle with no lower wick (open = low) completes while flat -> buy at the next candle's open.
 *          Only between the trade start time and the square-off time. Optional: every chosen indicator agrees
 *          (Supertrend, RSI, Hull MA, EMA(s) with crossover, VWAP on option charts); max trades per day / per side.
 * STOP     the low of the last red candle with no upper wick (open = high) before the signal candle, today. Hit on a
 *          tick. No such candle, or its low is not below the price: the trade has no stop.
 * TRAIL    off | points | money (both from the option's entry price) | candle low: the low of the previous (or the one
 *          before) completed candle minus a buffer, never backwards, never looser than the stop.
 * TARGET   off | per trade in points / money from the entry price (optionally recovering the side's loss).
 * EXIT     a red candle with no upper wick completes -> sell at the next candle's open; also stop, trail, target, the
 *          day MTM target / SL and the square-off time.
 */

import { BacktestError, round, minutesBetween, buildSummary, LOTSIZE } from "./backtest.service.js";
import { runDays, inr, validateSkipWeekdays } from "./backtestRunner.js";
import { indexChart, indexMarkers, optionTradeCharts, aggregateBars } from "./charts.js";
import { PivotBasedDaySim, pivotRules } from "./pivotBased.service.js";
import { strikeLabel } from "./firstCandleLine.service.js";
import { buildSeries, indicatorSettings, indicatorsAgree, indicatorLines, INDICATOR_DEFAULTS } from "./rangeSeries.js";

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
  sideTarget: "none", // none | trade
  tradeTarget: { kind: "fixed", unit: "points", value: 30 },
  trail: { mode: "off", start: 20, step: 10, candle: "previous", buffer: 0 }, // off | points | mtm | candle
  confirm: { type: "off" }, // off | vwap (option mode)
  // supertrend, rsi, hull, emas: see INDICATOR_DEFAULTS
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
export const isStrongBull = (r) => r.c > r.o && round(r.o, 2) === round(r.l, 2);
/** red with no upper wick: the exit candle and the stop candle */
export const isStrongBear = (r) => r.c < r.o && round(r.o, 2) === round(r.h, 2);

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

  // the newer settings, with the defaults filled in
  const merged = {};
  for (const [k, def] of Object.entries({ ...INDICATOR_DEFAULTS, maxTrades: D.maxTrades, maxPerSide: D.maxPerSide, tradeTarget: D.tradeTarget, trail: D.trail, confirm: D.confirm })) {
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
      tradeTarget: merged.tradeTarget,
      trail: ["points", "mtm"].includes(trailMode) ? merged.trail : { mode: "off" },
      confirm: { type: confirmType === "vwap" ? "vwap" : "off" },
      startLot: 1,
      maxLot: 1,
      lotIncrease: { enabled: false, value: 1 },
    });
  } catch (e) {
    errors.push(...(Array.isArray(e.details) ? e.details : [e.message]));
  }
  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return { ...pivot, ...indicators, tradeStart, squareOff, maxTrades, maxPerSide, candleTrail };
}

export const validateHeikinAshiOptions = (options) => {
  validateSkipWeekdays(options);
  haRules(options);
};

// =========================
// ONE DAY SIMULATION
// =========================

class HeikinAshiDaySim extends PivotBasedDaySim {
  static indexHistoryDays = 4; // warm-up of the NIFTY chart in index mode
  static rulesFrom(options) {
    return haRules(options);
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
      s = buildSeries(before, today, { tf: r.timeframe, heikin: true, supertrend: r.supertrend, rsi: r.rsi, hull: r.hull, emaLengths: r.emas?.lengths });
      this.series.set(key, s);
    }
    return s;
  }

  /** no pivots: any strike with a price can be traded */
  buildSelection(side, strike, ltp) {
    return { strike, ltp, ohlc: null, levels: [] };
  }

  applyContract(leg, sel) {
    super.applyContract(leg, sel);
    leg.skipFirstCandle = false; // the candles are built from the full day, the first one is complete
  }

  setup() {
    if (!this.isIndex) return super.setup();
    if (!Object.keys(this.index).length) return { error: "no NIFTY index data for this day" };
    for (const leg of Object.values(this.legs)) leg.skipFirstCandle = false;
    return { start: "09:15" };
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
    const { maxTrades, maxPerSide } = this.rules;
    if (!super.canEnter(leg) || this.legs[leg.name === "CE" ? "PE" : "CE"].position) return false; // one position at a time
    // the sides are walked one after the other: no entry at a moment earlier than the last exit of this minute
    if (this.freed && this.freed.now === this.now && this.freed.t > this.t) return false;
    if (maxTrades !== null && this.trades.length >= maxTrades) return false;
    return maxPerSide === null || this.trades.filter((t) => t.side === leg.name).length < maxPerSide;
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
      if (this.rules.candleTrail) {
        const level = this.candleLevel(leg, rows, i);
        if (level !== null && (leg.haStop === null || (up ? level > leg.haStop : level < leg.haStop))) {
          leg.haStop = level;
          leg.stopLabel = "Candle trail";
          leg.trailed = true;
        }
      }
      this.markStop(leg);
      return false;
    }

    if (!signalCandle(ha) || !this.canEnter(leg) || !indicatorsAgree(ha, up, this.rules) || !this.confirmed(leg)) return false;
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
    let stopText = leg.haStop !== null
      ? `stop = ${wick} ${round(slValue, 2)} of the ${slCandle.start} ${colour(!up)} candle`
      : slCandle
        ? `no stop (the ${slCandle.start} ${colour(!up)} candle's ${wick} ${round(slValue, 2)} is already passed)`
        : `no stop (no earlier ${colour(!up)} candle with open = ${up ? "high" : "low"})`;
    if (this.rules.candleTrail) {
      const level = this.candleLevel(leg, rows, i);
      if (ahead(level) && (leg.haStop === null || (up ? level > leg.haStop : level < leg.haStop))) {
        leg.haStop = level;
        leg.stopLabel = "Candle trail";
        leg.trailed = true;
        stopText = `stop = candle trail ${level}`;
      }
    }
    const why = `${ha.start}-${ha.end} ${colour(up)} Heikin Ashi candle with open = ${wick} (${round(ha.o, 2)}); ${stopText}`;
    const shown = leg.haStop === null ? "-" : round(leg.haStop, 2);
    if (this.openTrade(leg, sig, opt, ["Stop", shown], why, "CANDLE")) {
      leg.initialStop = leg.haStop;
      this.markStop(leg);
    }
    return false;
  }

  exitPosition(leg, price, reason, kind) {
    super.exitPosition(leg, price, reason, kind === "SL" && leg.trailed ? "TRAIL" : kind);
    this.freed = { now: this.now, t: this.t };
  }

  /** the engine's tick stop; an infinite level = this trade has no stop */
  slRef(leg) {
    return leg.haStop === null ? ["No stop", leg.dir > 0 ? -Infinity : Infinity] : [leg.stopLabel, round(leg.haStop, 2)];
  }

  updateTouch() {} // no pivots to touch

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
    for (const hhmm of minutesBetween(prep.start, "15:29")) {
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
    const traded = optionTradeCharts(this.data, this.trades, tf);

    if (this.isIndex) {
      const rows = this.seriesFor().rows.filter((r) => r.today);
      const chart = indexChart({
        title: `NIFTY ${tf}-min Heikin Ashi`,
        subtitle: "signals, stops and exits are read here; entries and exits are the traded options",
        tf,
        rows: aggregateBars(this.index, tf),
        markers: indexMarkers(this.trades),
      });
      chart.candles = haRows(rows);
      chart.lines = [
        ...indicatorLines(rows, this.rules),
        ...stopLine("CE stop", "#7048e8", this.stopAt.get("CE"), chart.candles),
        ...stopLine("PE stop", "#e8590c", this.stopAt.get("PE"), chart.candles),
      ];
      return { charts: [chart, ...traded] };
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
    }
    return { charts: traded };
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
      const part = (k, label) => `${by(k).length} ${label} (net ${net(by(k))})`;
      lines.push(`Exits: ${[part("SIGNAL", "opposite candle"), part("SL", "stop"), part("TRAIL", "trail"), part("TARGET", "target"), part("FORCE", "square off / day limit")].join(", ")}.`);
      lines.push(`${trades.filter((t) => t.initialStop === null).length} of ${trades.length} trades started without a stop.`);
    }
    return {
      success: run.success,
      strategy: "nifty_heikin_ashi_option_buying",
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: LOTSIZE,
        lots: 1,
        description:
          rules.mode === "index"
            ? "Heikin Ashi of the NIFTY: a green candle with open = low buys a CE, a red candle with open = high buys a PE, at the next candle's open"
            : "Heikin Ashi of each option's own chart: a green candle with open = low buys at the next candle's open",
        mode: rules.mode,
        candleMinutes: rules.timeframe,
        strike: `${rules.strikeMode === "offset" ? strikeLabel(rules.strikeOffset) : `LTP ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}`} ${rules.mode === "index" ? "at the entry" : "at 09:16"}`,
        stopLoss: "wick of the last opposite candle with no wick on its own side, today; no stop when there is none ahead of the price",
        exit: "an opposite candle with open = high (PE on the index chart: open = low): sold at the next candle's open",
        confirm: [rules.supertrend && `Supertrend (${rules.supertrend.period}, ${rules.supertrend.factor})`, rules.rsi && `RSI ${rules.rsi.length} (${rules.rsi.level})`, rules.hull && `Hull MA ${rules.hull.length}`, rules.emas && `EMA ${rules.emas.lengths.join(" / ")}${rules.emas.crossover ? " crossover" : ""}`, rules.confirm && "VWAP"].filter(Boolean),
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
