/**
 * BACKTEST — Supertrend_strategy  (key: nifty_supertrend_option_buying)
 *
 * A Supertrend strategy on the NIFTY index (like nifty_supertrend_ema_buying_1min, without the EMAs) with the trade
 * management of the Range_tracing_strategy. Signals come from the NIFTY chart, NIFTY options are bought at the entry
 * (CE when the Supertrend is bullish, PE when it is bearish), one position at a time. It runs on the engine of the
 * Pivot_based_buying_strategy (pivotBased.service.js): strike choice, lots, per-trade stop / target, trailing, no-entry
 * ranges, day limits and the tick-path simulation are the same code.
 *
 * SUPERTREND  period + factor ("scale", default 10 / 1.5) on NIFTY candles of 1 / 3 / 5 / 15 min (aligned to 09:15),
 *             running over the previous trading days + today without a break (like TradingView ta.supertrend)
 * ENTRY       close : a candle closes while flat and the Supertrend agrees (bullish -> CE, bearish -> PE); filled at the
 *                     next tick. The first entry of the day can need (switch) the candle to close beyond the close of the
 *                     first 1-min candle (09:15, known at 09:16): CE above it, PE below it.
 *             tick  : while flat, a tick that crosses the Supertrend line against its trend (the line is the last
 *                     completed candle's value) enters before the candle closes (CE through the upper line while the
 *                     trend is bearish, PE through the lower line while it is bullish); the first entry of the day also
 *                     has to be beyond the first-candle line
 *             both can be on, whichever comes first
 * EXIT        the Supertrend against the trade on a candle close (filled at the next tick) - replaced by the trailing
 *             stop once that has started; per-trade stop / target (points or money), trailing (points / money / Heikin Ashi),
 *             day MTM target / SL, 15:14
 * RE-ENTRY    after a stop (a losing exit) and after a target there is a switch each: off = that side takes no more trades
 *             that day. A profitable Supertrend / trailing exit never blocks the side.
 * MAX TRADES  a limit on the entries of the day (both sides together)
 * LOTS        start lot, +N lots after every M-th stop (or target) in a row, up to the max lot (as the range strategy)
 */

import { BacktestError, round, minutesBetween, buildSummary } from "./backtest.service.js";
import { runDays, validateSkipWeekdays } from "./backtestRunner.js";
import { NIFTY_MARKET, money } from "./market.js";
import { indexChart, indexMarkers, optionTradeCharts, aggregateBars } from "./charts.js";
import { PivotBasedDaySim, pivotRules } from "./pivotBased.service.js";
import { strikeLabel } from "./firstCandleLine.service.js";
import { buildCandles } from "./emaRetest.service.js";
import { newSt, stStep } from "./supertrend.js";

export const ST_DEFAULTS = {
  timeframe: 1,
  stPeriod: 10,
  stFactor: 1.5,
  firstCandle: true, // the first entry of the day needs a close beyond the first 1-min candle's close
  closeEntry: true,
  tickEntry: false,
  strikeMode: "offset",
  strike: "ITM4",
  ltpMode: "nearest",
  ltpValue: 150,
  slType: "close",
  tradeSl: { enabled: false, unit: "points", value: 20 },
  sideTarget: "none", // trade | none
  tradeTarget: { kind: "fixed", unit: "points", value: 30 },
  reentrySl: true,
  reentryTarget: true,
  maxTrades: { enabled: false, value: 5 },
  startLot: 1,
  maxLot: 10,
  lotIncrease: { enabled: false, value: 1 },
  lotIncreaseEvery: 2,
  lotIncreaseOn: "sl", // sl | target
  trail: { mode: "off", start: 20, step: 10, haTimeframe: 5 },
  noEntry: { enabled: false, ranges: [{ from: "12:00", to: "13:30" }] },
  dayTarget: { enabled: true, value: 10000 },
  daySl: { enabled: true, value: 10000 },
};

const toMinutes = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const trendOf = (dir) => (dir === null || dir === undefined ? null : dir === -1 ? "buy" : "sell");

// =========================
// OPTIONS
// =========================

/** request body "options" -> rules; throws BacktestError(400) with the messages */
export function stRules(raw = {}, mk = null) {
  const o = raw && typeof raw === "object" ? raw : {};
  const D = ST_DEFAULTS;
  const errors = [];
  const merged = {};
  for (const [k, def] of Object.entries(D)) {
    if (def && typeof def === "object" && !Array.isArray(def)) {
      merged[k] = o[k] && typeof o[k] === "object" && !Array.isArray(o[k]) ? { ...def, ...o[k] } : o[k] === undefined ? { ...def } : o[k];
    } else merged[k] = o[k] === undefined ? def : o[k];
  }

  const period = Number(merged.stPeriod);
  if (!Number.isInteger(period) || period < 1 || period > 100) errors.push("options.stPeriod must be a whole number from 1 to 100");
  const factor = Number(merged.stFactor);
  if (!Number.isFinite(factor) || factor <= 0 || factor > 20) errors.push("options.stFactor must be a number above 0 and up to 20");
  for (const k of ["firstCandle", "closeEntry", "tickEntry", "reentrySl", "reentryTarget"]) {
    if (typeof merged[k] !== "boolean") errors.push(`options.${k} must be true or false`);
  }
  if (merged.closeEntry === false && merged.tickEntry === false) errors.push("options.closeEntry and options.tickEntry cannot both be off");
  const sideTarget = String(merged.sideTarget).toLowerCase();
  if (!["trade", "none"].includes(sideTarget)) errors.push("options.sideTarget must be trade or none");
  const lotIncreaseOn = String(merged.lotIncreaseOn).toLowerCase();
  if (!["sl", "target"].includes(lotIncreaseOn)) errors.push("options.lotIncreaseOn must be sl or target");
  const mt = merged.maxTrades && typeof merged.maxTrades === "object" ? merged.maxTrades : {};
  let maxTrades = null;
  if (typeof mt.enabled !== "boolean") errors.push("options.maxTrades.enabled must be true or false");
  else if (mt.enabled) {
    const v = Number(mt.value);
    if (!Number.isInteger(v) || v < 1 || v > 100) errors.push("options.maxTrades.value must be a whole number from 1 to 100");
    else maxTrades = v;
  }

  // everything the pivot engine knows goes through its own checks
  const forPivot = {
    ...merged, mode: "index", pivotDay: "current", sideTarget: sideTarget === "trade" ? "trade" : "none",
    buffer: { enabled: false, value: 1 }, slType: "close", slBuffer: 0, rearm: true, confirm: { type: "off", period: 20 },
  };
  let pivot = null;
  try {
    pivot = pivotRules(forPivot, mk);
  } catch (e) {
    errors.push(...(Array.isArray(e.details) ? e.details : [e.message]));
  }

  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return {
    ...pivot, stPeriod: period, stFactor: factor, firstCandle: merged.firstCandle, closeEntry: merged.closeEntry,
    tickEntry: merged.tickEntry, reentrySl: merged.reentrySl, reentryTarget: merged.reentryTarget, maxTrades, lotIncreaseOn,
    candleEntry: merged.closeEntry,
  };
}

export const validateSupertrendOptions = (options, mk = null) => {
  validateSkipWeekdays(options);
  stRules(options, mk);
};

// =========================
// ONE DAY SIMULATION
// =========================

class SupertrendDaySim extends PivotBasedDaySim {
  static rulesFrom(options, mk) {
    return stRules(options, mk);
  }
  static wantsPrev() {
    return false; // only the index is used
  }
  static wantsPrev2() {
    return false;
  }

  constructor(...args) {
    super(...args);
    this.stBy = new Map(); // candle start "HH:MM" -> { dir, prevDir, value, end }
    this.cur = null; // the Supertrend of the last completed candle
    this.refLine = null;
    this.rows = [];
  }

  // ---------- indicator ----------

  setup() {
    if (!Object.keys(this.index).length) return { error: `no ${this.name} index data for this day` };
    const r = this.rules;
    const tf = r.timeframe;
    const st = newSt();
    for (const d of this.history) for (const c of buildCandles(d.bars, tf, this.mk.open, this.mk.dataEnd)) stStep(st, c, r.stPeriod, r.stFactor);
    const today = buildCandles(this.index, tf, this.mk.open, this.mk.dataEnd);
    for (const c of today) {
      const x = stStep(st, c, r.stPeriod, r.stFactor);
      this.stBy.set(c.start, { dir: x.dir, prevDir: x.prevDir, value: x.value, end: c.end });
    }
    this.refLine = this.index[this.mk.open] ? this.index[this.mk.open][3] : null;
    for (const leg of Object.values(this.legs)) {
      leg.levels = [];
      leg.firstLevels = [];
      leg.skipFirstCandle = false;
    }
    return { start: this.mk.open };
  }

  /** remembers which candle just completed (its start minute) and the Supertrend after it */
  feed(leg, bar) {
    const kPrev = leg.bucket ? leg.bucket.k : null;
    const out = super.feed(leg, bar);
    if (out?.candle && kPrev !== null) {
      this.closedStart = toHHMM(toMinutes(this.mk.open) + kPrev * this.rules.timeframe);
      this.cur = this.stBy.get(this.closedStart) || null;
    } else this.closedStart = null;
    return out;
  }

  // ---------- helpers ----------

  /** the Supertrend direction this side wants: CE needs a bullish trend (dir -1), PE a bearish one (dir +1) */
  wanted(leg) {
    return leg.name === "CE" ? -1 : 1;
  }

  /** the day's first entry (switch on) must also be beyond the first candle's close; null = not allowed yet */
  beyondRef(leg, price) {
    if (!this.rules.firstCandle || this.trades.length > 0 || this.everEntered) return true;
    if (this.refLine === null || this.now < this.mk.select) return false;
    return leg.name === "CE" ? price > this.refLine : price < this.refLine;
  }

  canEnter(leg) {
    if (!super.canEnter(leg)) return false;
    if (this.legs[leg.name === "CE" ? "PE" : "CE"].position) return false; // one position at a time
    const max = this.rules.maxTrades;
    if (max !== null && this.trades.length >= max) return false;
    return true;
  }

  // ---------- entries / exits ----------

  onCandleClose(leg, candle, sig, opt) {
    const st = this.cur;
    const c = candle[3];
    if (leg.position) {
      if (this.rules.trail.mode !== "off" && leg.trailOn) return false; // the trailing stop replaces the Supertrend exit
      if (st && st.dir !== null && st.dir !== this.wanted(leg)) {
        this.exitPosition(leg, opt, `Supertrend (${this.rules.stPeriod}, ${this.rules.stFactor}) turned ${st.dir === 1 ? "bearish" : "bullish"}: ${round(st.value, 2)}`, "SUPERTREND");
        return true;
      }
      return false;
    }
    if (!this.rules.closeEntry || !st || st.dir === null || st.dir !== this.wanted(leg)) return false;
    if (!this.canEnter(leg) || !this.beyondRef(leg, c)) return false;
    const first = !this.everEntered;
    const why = `${this.closedStart}-${st.end} candle closed ${round(c, 2)}${first && this.rules.firstCandle ? ` ${leg.name === "CE" ? "above" : "below"} the first candle close ${round(this.refLine, 2)}` : ""}, Supertrend ${leg.name === "CE" ? "BUY" : "SELL"} ${round(st.value, 2)}`;
    this.openTrade(leg, sig, opt, ["Supertrend", round(st.value, 2)], why, "CANDLE");
    return false;
  }

  /** the price a tick entry waits for: through the Supertrend line against its trend (and beyond the first-candle line for the first entry) */
  tickTrigger(leg) {
    const st = this.cur;
    if (!this.rules.tickEntry || !st || st.dir === null || st.dir === this.wanted(leg)) return null;
    let v = st.value;
    if (this.rules.firstCandle && !this.everEntered) {
      if (this.refLine === null) return null;
      v = leg.name === "CE" ? Math.max(v, this.refLine) : Math.min(v, this.refLine);
    }
    return v;
  }

  checkTickEntry(leg, sig, opt) {
    const v = this.tickTrigger(leg);
    if (v === null || leg.prevSig === null || !this.canEnter(leg)) return false;
    const ce = leg.name === "CE";
    const crossed = ce ? leg.prevSig < v - 1e-9 && sig >= v - 1e-9 : leg.prevSig > v + 1e-9 && sig <= v + 1e-9;
    if (!crossed) return false;
    const st = this.cur;
    return this.openTrade(leg, sig, opt, ["Supertrend", round(st.value, 2)], `Tick ${round(sig, 2)} ${ce ? ">=" : "<="} ${round(v, 2)} (${st.dir === 1 ? "bearish" : "bullish"} Supertrend line ${round(st.value, 2)}${this.rules.firstCandle && !this.everEntered ? " / first candle close" : ""})`, "TICK");
  }

  updateTouch() {} // no pivots to touch

  sigLevels(leg) {
    const lv = super.sigLevels(leg);
    if (!leg.position && !this.dayClosed) {
      const v = this.tickTrigger(leg);
      if (v !== null) lv.push(v);
    }
    return lv;
  }

  enterPosition(leg, ...args) {
    this.everEntered = true;
    super.enterPosition(leg, ...args);
  }

  exitPosition(leg, price, reason, kind) {
    super.exitPosition(leg, price, reason, kind);
    const pnl = this.trades[this.trades.length - 1].pnl;
    const stopLike = pnl < 0 && ["SL", "TRADE_SL", "TRAIL", "SUPERTREND"].includes(kind);
    if ((stopLike && !this.rules.reentrySl) || (kind === "TARGET" && !this.rules.reentryTarget)) leg.tradingDisabled = true;
  }

  /** lots: a profit exit goes back to the start lot; a losing exit counts as a stop (or, in target mode, a target counts) */
  updateLots(leg, kind, tradePnl, stopKind) {
    let k = kind;
    let stop = stopKind;
    if (kind === "SUPERTREND") {
      k = "TRAIL";
      stop = tradePnl < 0;
    }
    const r = this.rules;
    if (r.lotIncreaseOn === "sl") return super.updateLots(leg, k, tradePnl, stop);
    const win = k === "TARGET" || (k === "TRAIL" && tradePnl >= 0);
    if (win) {
      leg.winStreak = (leg.winStreak || 0) + 1;
      if (r.lotIncrease !== null && leg.winStreak % r.lotEvery === 0) leg.lot = Math.min(leg.lot + r.lotIncrease, r.maxLot);
    } else if (stop) {
      leg.winStreak = 0;
      leg.lot = r.startLot;
    }
    return undefined;
  }

  tradeExtras() {
    return { action: "BUY", supertrend: this.cur ? { trend: trendOf(this.cur.dir), value: round(this.cur.value, 2) } : null };
  }

  // ---------- day ----------

  run() {
    const prep = this.setup();
    if (prep.error) return prep.error;
    for (const hhmm of minutesBetween(prep.start, this.mk.dataEnd)) {
      this.now = hhmm;
      // the leg that holds the position goes first, so an exit on a candle close frees the entry of the other side
      const order = this.legs.PE.position && !this.legs.CE.position ? ["PE", "CE"] : ["CE", "PE"];
      for (const side of order) {
        const leg = this.legs[side];
        const bar = this.index[hhmm];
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
    const rows = aggregateBars(this.index, tf, this.mk.open, this.mk.dataEnd).map((c) => {
      const s = this.stBy.get(c.time);
      return { ...c, supertrend: s && s.value !== null ? round(s.value, 3) : null, trend: s ? trendOf(s.dir) : null };
    });
    const levels = this.refLine === null ? [] : [{ name: `first candle close ${round(this.refLine, 2)}`, value: round(this.refLine, 2), color: "#7048e8", dash: "4 4" }];
    return {
      referenceLine: this.refLine === null ? null : round(this.refLine, 2),
      charts: [
        indexChart({
          title: `${this.name} ${tf}-min · Supertrend (${this.rules.stPeriod}, ${this.rules.stFactor})`,
          subtitle: `Supertrend of the ${this.name} ${this.mk.gold ? "price" : "index"}; entries and exits are the traded ${this.mk.gold ? "positions" : "options"}`,
          tf,
          rows,
          lines: [{ name: `Supertrend (${this.rules.stPeriod}, ${this.rules.stFactor})`, color: "#2f9e44", key: "supertrend", colorKey: "trend", colorMap: { buy: "#2f9e44", sell: "#e03131" }, width: 1.8 }],
          levels,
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

export async function runSupertrendStrategyBacktest(input) {
  const rules = stRules(input.options, input.mk);
  const mk = input.mk || NIFTY_MARKET;
  const inr = (x) => money(x, mk);

  const assemble = (run) => {
    const { summary, analysis } = buildSummary(run.days, mk);
    const ok = run.days.filter((d) => d.status === "ok");
    for (const d of ok) {
      d.tickEntries = d.trades.filter((t) => t.entryType === "TICK").length;
      d.candleEntries = d.trades.filter((t) => t.entryType === "CANDLE").length;
      d.supertrendExits = d.trades.filter((t) => t.exitType === "SUPERTREND").length;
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
      lines.push(`Exits: ${by("SUPERTREND").length} Supertrend turn (net ${net(by("SUPERTREND"))})` +
        `${rules.sideTarget === "trade" ? `, ${by("TARGET").length} target (net ${net(by("TARGET"))})` : ""}` +
        `${rules.tradeSl ? `, ${by("TRADE_SL").length} trade SL (net ${net(by("TRADE_SL"))})` : ""}` +
        `${rules.trail.mode !== "off" ? `, ${by("TRAIL").length} trailing (net ${net(by("TRAIL"))})` : ""}` +
        `, ${by("FORCE").length} time / day limit (net ${net(by("FORCE"))}).`);
    }
    return {
      success: run.success,
      strategy: "nifty_supertrend_option_buying",
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: mk.lotSize,
        ...(mk.gold ? { market: mk.label, currency: mk.currency, window: `${mk.open} - ${mk.tradeEnd} ${mk.tz || "UTC"}`, lotUnit: "the lot ladder is in real lots", spreadCost: mk.spread > 0 ? `${mk.spread} points per trade` : "off" } : {}),
        description: mk.gold ? "Supertrend of the gold price: bullish buys gold (BUY), bearish sells it (SELL)" : "Supertrend of the NIFTY index: bullish buys a CE, bearish buys a PE; the strike is chosen at the entry",
        supertrend: `Supertrend (${rules.stPeriod}, ${rules.stFactor}) on ${mk.gold ? "gold" : "NIFTY"} ${rules.timeframe}-min candles, previous days loaded so it is warmed up`,
        candleMinutes: rules.timeframe,
        strike: mk.gold ? "not used (gold has no strikes)" : rules.strikeMode === "offset" ? `${strikeLabel(rules.strikeOffset)} of the NIFTY at the entry` : `LTP ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}`,
        entry: [rules.closeEntry ? "candle close with the Supertrend on the trade's side" : null, rules.tickEntry ? "tick through the Supertrend line" : null].filter(Boolean).join(" or "),
        firstCandle: rules.firstCandle ? `the first entry of the day needs a close beyond the close of the first 1-min candle (${mk.open})` : false,
        exit: "Supertrend turning against the trade on a candle close" + (rules.trail.mode !== "off" ? " (replaced by the trailing stop once it has started)" : ""),
        tradeSl: rules.tradeSl ? `${rules.tradeSl.value} ${rules.tradeSl.unit === "points" ? "points" : mk.symbol} from the entry` : false,
        sideTarget: rules.sideTarget === "none" ? "none" : `${rules.tradeTarget.kind === "recover" ? "recover loss + " : ""}${rules.tradeTarget.value} ${rules.tradeTarget.unit === "points" ? "points" : mk.symbol} per trade`,
        reentryAfterSl: rules.reentrySl,
        reentryAfterTarget: rules.reentryTarget,
        maxTrades: rules.maxTrades === null ? false : rules.maxTrades,
        baseLot: rules.startLot,
        maxLot: rules.maxLot,
        lotStepEverySl: rules.lotIncrease === null ? "off" : `+${rules.lotIncrease} lot after every ${rules.lotEvery} ${rules.lotIncreaseOn === "sl" ? "stop loss(es)" : "target(s)"} in a row`,
        trail: rules.trail.mode === "off" ? false : rules.trail.mode === "heikin" ? `Heikin Ashi ${rules.trail.haTf}-min` : `${rules.trail.mode}: start ${rules.trail.start}, step ${rules.trail.step}`,
        dayTarget: rules.dayTarget,
        dayMaxLoss: rules.dayMaxLoss,
        tradeWindow: [toHHMM(toMinutes(mk.select) + 1), mk.tradeEnd],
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

  const run = await runDays(input, SupertrendDaySim, "supertrend strategy", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
