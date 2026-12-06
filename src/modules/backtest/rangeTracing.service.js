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
 * LOTS       start lot, +N lots after every M-th stop in a row (or after every M-th target in a row), max lot
 */

import { BacktestError, round, minutesBetween, buildSummary, LOTSIZE, TRADE_START, TRADE_END } from "./backtest.service.js";
import { runDays, inr, validateSkipWeekdays } from "./backtestRunner.js";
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
  trail: { mode: "off", start: 20, step: 10, haTimeframe: 5 },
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
  const forPivot = { ...merged, sideTarget: sideTarget === "trade" ? "trade" : "none", buffer: { enabled: false, value: 1 }, pivotDay: "current" };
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

  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  const single = ["close", "open", "high", "low"].includes(basis);
  return {
    ...pivot, buffer, candleEntry: closeEntry, closeEntry, sideTarget: pivot.sideTarget,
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
      return r.mode === "option" && r.confirm?.type === "ema"; // the EMA is warmed up on the previous day's candles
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
  }

  // ---------- the range ----------

  /** range of a chart from its 1-min bars (object hh:mm -> [o, h, l, c, v]) over [from, to); null when the window has no bars */
  makeRange(bars) {
    const { from, to, basis, single } = this.rules.range;
    const rows = [];
    for (const hhmm of minutesBetween(from, "15:29")) {
      if (hhmm >= to) break;
      const b = bars?.[hhmm];
      if (b) rows.push(b);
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
    if (!r) return null;
    return r.single ? r.lines[0] : leg.dir > 0 ? r.upper : r.lower;
  }

  buildSelection(side, strike, ltp) {
    const range = this.makeRange(this.data[side].get(strike));
    if (!range) return null;
    return { strike, ltp, ohlc: range.info, levels: range.lines, range };
  }

  applyContract(leg, sel) {
    super.applyContract(leg, sel);
    leg.range = sel.range;
    this.ranges.set(`${leg.name}-${sel.strike}`, sel.range);
  }

  setup() {
    if (!this.isIndex) return super.setup();
    if (!Object.keys(this.index).length) return { error: "no NIFTY index data for this day" };
    const range = this.makeRange(this.index);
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
  canEnter(leg) {
    if (!super.canEnter(leg) || !leg.range || this.now < leg.range.readyAt) return false;
    const max = this.rules.maxTrades;
    if (max !== null) {
      const open = Object.values(this.legs).filter((l) => l.position).length;
      if (this.trades.length + open >= max) return false; // the day's trades are used up
    }
    return true;
  }

  enterPosition(leg, ...args) {
    leg.hadTrade = true; // from now on a stop / target needs a fresh touch (re-arm rules)
    super.enterPosition(leg, ...args);
  }

  exitPosition(leg, price, reason, kind) {
    super.exitPosition(leg, price, reason, kind);
    if (kind === "TARGET" && !this.rules.allowReentry) leg.tradingDisabled = true; // no trade on this side after its target
  }

  /** the stop loss line: the other line of the range, or the broken line itself */
  slRef(leg) {
    const r = leg.range;
    if (!r || r.single || this.rules.slLine === "entry") return leg.entryPivot;
    return leg.dir > 0 ? r.lower : r.upper;
  }

  tradeExtras(leg) {
    const sl = this.slRef(leg);
    const r = leg.range;
    return {
      action: leg.sgn > 0 ? "BUY" : "SELL",
      rangeHigh: r?.upper?.[1] ?? null,
      rangeLow: r?.single ? null : r?.lower?.[1] ?? null,
      slLine: sl ? `${sl[0]} ${sl[1]}` : null,
      slLinePrice: sl ? sl[1] : null,
    };
  }

  /** a touch of the entry line (after the range is complete) arms the entry */
  updateTouch(leg, sig) {
    const prev = leg.prevSig;
    if (!leg.range || this.now < leg.range.readyAt || leg.armedPivot) return;
    const line = this.entryLine(leg);
    if (!line) return;
    if (!leg.hadTrade) { // the day's first entry needs no touch: the moment the range is complete the line is armed
      leg.armedPivot = line;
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

  /** a candle that began before the range was complete takes no entry (its stop is still checked) */
  onCandleClose(leg, candle, sig, opt) {
    if (!leg.position && leg.range && this.closedStart !== null && this.closedStart < toMin(leg.range.readyAt)) {
      leg.skipFirstCandle = false;
      return false;
    }
    return super.onCandleClose(leg, candle, sig, opt);
  }

  /** lots: after every M-th stop in a row (default, as the pivot strategy) or after every M-th target in a row */
  updateLots(leg, kind, tradePnl, stopKind) {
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

  // ---------- report ----------

  dayExtras() {
    const tf = this.rules.timeframe;
    const color = (name) => (name === "Range low" ? "#e03131" : name === "Range high" ? "#2f9e44" : "#1c7ed6");
    const lv = (range) => range.lines.map(([name, value]) => ({ name: `${name} ${value}`, value, color: color(name), dash: "4 4" }));
    const w = this.rules.range;
    const window = { from: w.from, to: w.to, basis: w.basis };
    if (!this.isIndex) {
      const charts = optionTradeCharts(this.data, this.trades, tf);
      for (const c of charts) {
        const range = this.ranges.get(c.id.replace(/^opt-/, ""));
        if (range) {
          c.levels = lv(range);
          c.subtitle = `traded option · range ${w.from}-${w.to}`;
        }
      }
      const perSide = {};
      for (const side of ["CE", "PE"]) {
        const leg = this.legs[side];
        if (leg.range) perSide[side] = { strike: leg.strike, lines: Object.fromEntries(leg.range.lines), ...leg.range.info };
      }
      return { range: { ...window, CE: perSide.CE, PE: perSide.PE }, charts };
    }
    const p = this.indexRange;
    return {
      range: { ...window, NIFTY: p && { lines: Object.fromEntries(p.lines), ...p.info } },
      charts: [
        indexChart({
          title: `NIFTY ${tf}-min · range ${w.from}-${w.to}`,
          subtitle: "range lines of the NIFTY index; entries and exits are the traded options",
          tf,
          rows: aggregateBars(this.index, tf),
          levels: p ? lv(p) : [],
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
        description: rules.mode === "index"
          ? (rules.sell
            ? "range of the NIFTY index chart: a break above sells a PE, a break below sells a CE (the strike is chosen at the entry)"
            : "range of the NIFTY index chart: a break above buys a CE, a break below buys a PE (the strike is chosen at the entry)")
          : (rules.sell
            ? "each option on its own chart with its own range, selling only: a break below the range sells the option"
            : "each option on its own chart with its own range, buying only"),
        range: `${rg.kind === "candle" ? `candle ${rg.from} (${toMin(rg.to) - toMin(rg.from)}-min)` : `time ${rg.from} - ${rg.to}`}: ${BASIS_TEXT[rg.basis]}; no entry before ${rg.to}`,
        baseLot: rules.startLot,
        maxLot: rules.maxLot,
        lotStepEverySl: rules.lotIncrease === null ? "off" : `+${rules.lotIncrease} lot after every ${rules.lotEvery} ${rules.lotIncreaseOn === "sl" ? "stop loss(es)" : "target(s)"} in a row`,
        candleMinutes: rules.timeframe,
        strike: rules.strikeMode === "offset" ? `${strikeLabel(rules.strikeOffset)} of the NIFTY ${rules.mode === "index" ? "at the entry" : SELECT_BAR}` : `LTP ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}`,
        strikeChange: rules.mode === "index" ? "not used (strike chosen at entry)" : rules.roll ? `${rules.roll.lower} - ${rules.roll.upper}` : "off",
        entry: [rules.closeEntry ? "candle close beyond the line" : null, rules.buffer === null ? null : `tick ${rules.buffer} points beyond the line`].filter(Boolean).join(" or "),
        stopLoss: `${rules.slType === "both" ? "candle close and tick" : rules.slType === "close" ? "candle close" : "tick"} on ${rules.slLine === "opposite" ? "the other line of the range" : "the broken line"} (tick buffer ${rules.slBuffer})`,
        tradeSl: rules.tradeSl ? `${rules.tradeSl.value} ${rules.tradeSl.unit === "points" ? "points" : "₹"} from the entry` : false,
        sideTarget: rules.sideTarget === "none" ? "none" : `${rules.tradeTarget.kind === "recover" ? "recover loss + " : ""}${rules.tradeTarget.value} ${rules.tradeTarget.unit === "points" ? "points" : "₹"} per trade`,
        allowReentry: rules.allowReentry,
        rearm: rules.allowReentry ? rules.rearm : "not used (no re-entry after a target)",
        maxTrades: rules.maxTrades === null ? false : rules.maxTrades,
        trail: rules.trail.mode === "off" ? false : rules.trail.mode === "heikin" ? `Heikin Ashi ${rules.trail.haTf}-min` : `${rules.trail.mode}: start ${rules.trail.start}, step ${rules.trail.step}`,
        confirm: rules.confirm ? (rules.confirm.type === "ema" ? `EMA ${rules.confirm.period}` : "VWAP") : false,
        dayTarget: rules.dayTarget,
        dayMaxLoss: rules.dayMaxLoss,
        tradeWindow: [TRADE_START, TRADE_END],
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
