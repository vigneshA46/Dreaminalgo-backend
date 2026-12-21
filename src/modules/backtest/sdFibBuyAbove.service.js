/**
 * BACKTEST — nifty_sd_fib_buy_above_st  (NIFTY_SD_FIB_BUY_ABOVE_ST)
 *
 * NIFTY ATM CE + ATM PE of the day, each traded on its own, one fixed strike all day.
 *   - option volatility (sheet method): the last 361 completed NIFTY daily closes before the day -> 360 values of
 *     LN(older close / newer close); daily volatility = average + 1 x sample standard deviation; option volatility
 *     = daily volatility x 100
 *   - strike: ATM from the NIFTY 09:15 one-minute close (nearest 50), CE and PE of that strike, nearest expiry
 *   - per option: base price = its own 09:15 candle open; 1SD range = base x option volatility rounded UP to 2 decimals;
 *     level = base + factor x 1SD range (fib range rounded to 2 decimals); only BUY ABOVE (factor 0.2611) trades,
 *     the other 14 levels are reference lines; the tick trigger is BUY ABOVE + 8
 *   - Supertrend (10, 3) of the option's own 5-minute chart (hl2, Wilder ATR), warmed up on the previous trading
 *     day's candles of the same strike; no entries until 10 candles exist
 *   - entry (1 lot, one trade at a time per option): Supertrend bullish and BUY ABOVE armed (price traded below it
 *     since the last exit; armed at the start of the day; after an exit only if the exit price is below it) and
 *       tick entry:   a tick crosses up through BUY ABOVE + 8 (previous tick below it)
 *       candle entry: a 5-min candle closes above BUY ABOVE and came from below (previous candle closed at or below
 *                     it, or its own low went below it); filled at the first tick after the close
 *     never on the candle close of an exit
 *   - exits: the Supertrend turning bearish (or already bearish) on a 5-min close, filled at the first tick after the
 *     close; square off 15:14. No stop loss unless the buffer exit is on (options.bufferExit: a tick that many points
 *     below the entry level closes the trade). Optional no-new-entry time ranges (from <= time < to). Optional max trades per day, CE and PE together. Optional target level (one of the fib levels above the entry level): a tick
 *     at or above it closes the trade and that option is not traded again that day.
 *   - entry kinds: candle close and tick (level + 8) can each be switched off (not both); the tick entry is not used with
 *     the retest. Optional weekday filter (options.skipWeekdays): no trades on those weekdays.
 *   - optional day MTM target / day SL (combined CE + PE, points or rupees), off by default; optional gap shift: every
 *     level (and the tick trigger) moves by the option's gap (09:15 open minus the previous close of the same strike)
 */

import { round, minutesBetween, BacktestError } from "./backtest.service.js";
import { runDays, summarize, validateSkipWeekdays } from "./backtestRunner.js";
import { NIFTY_MARKET, money, spreadCost } from "./market.js";
import { cleanCandles, optionMarkers } from "./charts.js";
import { newSt, stStep } from "./supertrend.js";
import { parseDayLimits, limitHit, limitLevels, limitParams } from "./dayLimits.js";
import { parseStrike, strikeLabel } from "./firstCandleLine.service.js";

// =========================
// CONFIG
// =========================

const TF_MINUTES = [1, 3, 5, 15];
const STRIKE_STEP = 50;
const SELECT_TIME = "09:15";
const LOTS = 1;
const TICK_BUFFER = 8; // tick trigger = BUY ABOVE + 8
const DAILY_CLOSES = 361;
const MIN_DAILY_CLOSES = 60; // fewer completed daily closes than this and the day is skipped

const FIB_LEVELS = [
  ["BUY ABOVE", 0.2611, true],
  ["TGT-1", 0.382],
  ["TGT-2", 0.5],
  ["REV.ZONE 1", 0.618],
  ["REV.ZONE 2", 0.786],
  ["TGT-3", 1.0],
  ["TGT-4", 1.382],
  ["TGT-5", 1.618],
  ["TGT-6", 1.786],
  ["TGT-7", 2.0],
  ["TGT-8", 2.5],
  ["TGT-9", 3.0],
  ["TGT-10", 3.5],
  ["TGT-11", 4.0],
  ["TGT-12", 4.5],
];

const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const bucketOf = (hhmm, tf, open = "09:15") => Math.floor((toMin(hhmm) - toMin(open)) / tf);
const r2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
const ceil2 = (x) => Math.ceil(x * 100 - 1e-9) / 100;

export const SDFIB_DEFAULTS = {
  entryTf: 5, // candles that decide the entry
  exitTf: 5, // candles of the Supertrend / exit
  stPeriod: 10,
  stFactor: 3,
  strikeMode: "offset", // offset (ATM / ITM / OTM) | ltp
  strike: "ATM",
  ltpMode: "nearest", // nearest | above | below
  ltpValue: 100,
  entryLevel: "BUY ABOVE",
  candleEntry: true, // enter on an entry-timeframe candle close above the level
  tickEntry: null, // enter on a tick through level + 8; null = on for BUY ABOVE only (the old behaviour), off for other levels
  targetLevel: "off", // off | a fib level above the entry level: reached = trade closed, that option done for the day
  retest: false, // after the close above the level, enter when the price comes back to it
};

/** options -> day limits + the strategy settings; throws BacktestError(400) with the messages */
export function sdFibRules(raw = {}) {
  const o = raw && typeof raw === "object" ? raw : {};
  const errors = [];
  const day = parseDayLimits(o, errors);
  const tf = (name) => {
    const v = o[name] === undefined ? SDFIB_DEFAULTS[name] : Number(o[name]);
    if (!TF_MINUTES.includes(v)) errors.push(`options.${name} must be 1, 3, 5 or 15 (minutes)`);
    return v;
  };
  const entryTf = tf("entryTf");
  const exitTf = tf("exitTf");
  const stPeriod = o.stPeriod === undefined ? SDFIB_DEFAULTS.stPeriod : Number(o.stPeriod);
  if (!Number.isInteger(stPeriod) || stPeriod < 1 || stPeriod > 100) errors.push("options.stPeriod must be a whole number from 1 to 100");
  const stFactor = o.stFactor === undefined ? SDFIB_DEFAULTS.stFactor : Number(o.stFactor);
  if (!Number.isFinite(stFactor) || stFactor <= 0 || stFactor > 20) errors.push("options.stFactor must be a number above 0 (up to 20)");
  const strikeMode = o.strikeMode === undefined ? SDFIB_DEFAULTS.strikeMode : String(o.strikeMode).toLowerCase();
  if (!["offset", "ltp"].includes(strikeMode)) errors.push("options.strikeMode must be offset or ltp");
  const strikeIn = o.strike === undefined ? SDFIB_DEFAULTS.strike : o.strike;
  const strikeOffset = parseStrike(strikeIn);
  if (strikeMode === "offset" && strikeOffset === null) errors.push("options.strike must be ATM, ITM1 ... ITM8 or OTM1 ... OTM5");
  const ltpMode = o.ltpMode === undefined ? SDFIB_DEFAULTS.ltpMode : String(o.ltpMode).toLowerCase();
  const ltpValue = o.ltpValue === undefined ? SDFIB_DEFAULTS.ltpValue : Number(o.ltpValue);
  if (strikeMode === "ltp") {
    if (!["nearest", "above", "below"].includes(ltpMode)) errors.push("options.ltpMode must be nearest, above or below");
    if (!Number.isFinite(ltpValue) || ltpValue <= 0) errors.push("options.ltpValue must be a price above 0");
  }
  const entryLevel = o.entryLevel === undefined ? SDFIB_DEFAULTS.entryLevel : String(o.entryLevel);
  const levelIdx = FIB_LEVELS.findIndex(([n]) => n.toLowerCase() === entryLevel.toLowerCase());
  if (levelIdx < 0) errors.push(`options.entryLevel must be one of ${FIB_LEVELS.map((l) => l[0]).join(", ")}`);
  const bool = (name) => {
    const v = o[name] === undefined ? SDFIB_DEFAULTS[name] : o[name];
    if (typeof v !== "boolean") errors.push(`options.${name} must be true or false`);
    return v;
  };
  const retest = bool("retest");
  const candleEntry = bool("candleEntry");
  let tickEntry = o.tickEntry === undefined || o.tickEntry === null ? levelIdx === 0 : o.tickEntry;
  if (typeof tickEntry !== "boolean") {
    errors.push("options.tickEntry must be true or false");
    tickEntry = false;
  }
  if (retest) tickEntry = false; // the retest follows a candle close: no tick entry with it
  if (retest && !candleEntry) errors.push("options.candleEntry must stay on while retest is on (the retest starts after a candle close)");
  if (!retest && !candleEntry && !tickEntry) errors.push("options.candleEntry and options.tickEntry cannot both be off");
  let targetIdx = -1;
  const tl = o.targetLevel === undefined || o.targetLevel === null ? "off" : String(o.targetLevel);
  if (tl !== "" && tl.toLowerCase() !== "off") {
    targetIdx = FIB_LEVELS.findIndex(([n]) => n.toLowerCase() === tl.toLowerCase());
    if (targetIdx < 0) errors.push(`options.targetLevel must be off or one of ${FIB_LEVELS.map((l) => l[0]).join(", ")}`);
    else if (levelIdx >= 0 && targetIdx <= levelIdx) errors.push("options.targetLevel must be a level above the entry level");
  }
  // buffer exit: a tick this many points below the entry level closes the trade
  const be = o.bufferExit === undefined ? { enabled: false } : o.bufferExit;
  let bufferExit = null;
  if (!be || typeof be !== "object" || typeof be.enabled !== "boolean") errors.push("options.bufferExit.enabled must be true or false");
  else if (be.enabled) {
    bufferExit = Number(be.value);
    if (!Number.isFinite(bufferExit) || bufferExit <= 0) errors.push("options.bufferExit.value must be above 0 points");
  }
  const mt = o.maxTrades === undefined ? { enabled: false } : o.maxTrades;
  let maxTrades = null; // trades per day, CE and PE together
  if (!mt || typeof mt !== "object" || typeof mt.enabled !== "boolean") errors.push("options.maxTrades.enabled must be true or false");
  else if (mt.enabled) {
    maxTrades = Number(mt.value);
    if (!Number.isInteger(maxTrades) || maxTrades < 1 || maxTrades > 100) errors.push("options.maxTrades.value must be a whole number from 1 to 100");
  }
  const ne = o.noEntry === undefined ? { enabled: false } : o.noEntry;
  const noEntry = []; // no NEW entries while from <= time < to
  if (!ne || typeof ne !== "object" || typeof ne.enabled !== "boolean") errors.push("options.noEntry.enabled must be true or false");
  else if (ne.enabled) {
    const list = ne.ranges;
    const ok = (x) => typeof x === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(x);
    if (!Array.isArray(list) || !list.length || list.length > 10) errors.push("options.noEntry.ranges must be 1 to 10 ranges { from, to }");
    else {
      list.forEach((r, i) => {
        if (!r || !ok(r.from) || !ok(r.to)) errors.push(`options.noEntry.ranges[${i}] needs from and to as HH:MM`);
        else if (r.from >= r.to) errors.push(`options.noEntry.ranges[${i}]: from must be before to`);
        else noEntry.push({ from: r.from, to: r.to });
      });
    }
  }
  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return {
    ...day, entryTf, exitTf, stPeriod, stFactor, strikeMode, strikeOffset, ltpMode, ltpValue,
    levelIdx, levelName: FIB_LEVELS[levelIdx][0], retest, candleEntry, tickEntry,
    noEntry, maxTrades, bufferExit, targetIdx, targetName: targetIdx >= 0 ? FIB_LEVELS[targetIdx][0] : null,
  };
}

/** the sheet's volatility from completed daily closes (oldest first): { avg, sd, dailyVol, optionVol, closes } */
export function sheetVolatility(closesAsc) {
  const newestFirst = [...closesAsc].reverse();
  const logs = [];
  for (let i = 0; i + 1 < newestFirst.length; i++) logs.push(Math.log(newestFirst[i + 1] / newestFirst[i])); // LN(older / newer)
  const n = logs.length;
  const avg = logs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(logs.reduce((a, b) => a + (b - avg) ** 2, 0) / (n - 1)); // Excel STDEV (sample)
  const dailyVol = avg + sd;
  return { closes: closesAsc.length, values: n, avg, sd, dailyVol, optionVol: dailyVol * 100 };
}

/** the 15 levels of one option from its base price and the option volatility */
export function fibLevels(base, optionVol, gap = 0, levelIdx = 0, targetIdx = -1) {
  const oneSd = ceil2(base * optionVol);
  const rows = FIB_LEVELS.map(([name, factor, traded]) => {
    const fibRange = r2(factor * oneSd);
    return { name, factor, fibRange, price: r2(base + fibRange + gap), traded: !!traded }; // gap: signed points, moves every level
  });
  rows.forEach((r, i) => { r.traded = i === levelIdx; });
  const buyAbove = rows[0].price;
  const entry = rows[levelIdx];
  const target = targetIdx >= 0 ? rows[targetIdx] : null;
  return {
    base: round(base), gap: round(gap), oneSd, rows, buyAbove, entryName: entry.name, entryPrice: entry.price, trigger: r2(entry.price + TICK_BUFFER),
    targetName: target ? target.name : null, targetPrice: target ? target.price : null,
  };
}

/** 5-min candles of one day's 1-min bars (09:15-15:29), aligned to 09:15 */
function dayCandles(bars, tf, open = "09:15", last = "15:29") {
  const out = [];
  for (const hhmm of minutesBetween(open, last)) {
    const b = bars[hhmm];
    if (!b) continue;
    const k = bucketOf(hhmm, tf, open);
    const c = out[out.length - 1];
    if (!c || c.k !== k) out.push({ k, open: b[0], high: b[1], low: b[2], close: b[3] });
    else {
      c.high = Math.max(c.high, b[1]);
      c.low = Math.min(c.low, b[2]);
      c.close = b[3];
    }
  }
  return out;
}

// =========================
// ONE DAY SIMULATION
// =========================

class SdFibDaySim {
  static needsIndex = true;
  static needsDaily = true;
  static dailyCloses = DAILY_CLOSES;
  static gold = true; // reads its clock and contract from ctx.market, so it also runs on gold

  constructor(day, todayData, prevData, indexBars, ctx) {
    this.day = day;
    this.rules = sdFibRules(ctx?.options);
    this.mk = ctx?.market || NIFTY_MARKET;
    this.name = this.mk.gold ? "Gold" : "NIFTY";
    this.open = this.mk.open;
    this.tradeEnd = this.mk.tradeEnd;
    this.lots = this.mk.gold ? this.mk.lots : LOTS;
    this.rules.lotSize = this.mk.lotSize; // the day limits turn money into points with it
    if (this.mk.gold) this.rules = { ...this.rules, moneySymbol: "$", strikeMode: "offset" };
    this.index = indexBars || {};
    this.data = todayData;
    this.prev = prevData;
    this.daily = ctx?.daily || [];
    this.legs = { CE: this.initLeg("CE"), PE: this.initLeg("PE") };
    this.dayClosed = false;
    this.closeReason = null;
    this.trades = [];
    this.events = [];
    this.now = null;
    this.atm = null;
    this.spotAtSelect = null;
    this.vol = null;
  }

  initLeg(name) {
    return {
      name, strike: null, strikesUsed: [], levels: null, firstLevels: null,
      pnl: 0, pts: 0, ltp: 0, lot: this.lots,
      position: false, entryPrice: null, entryTime: null, entryType: null, entryReason: null, entrySt: null,
      st: newSt(), stRows: [], stWarm: null,
      armed: true,           // price has traded below the entry level since the last exit (true at the start of the day)
      prevTick: null,
      prevCandleClose: null, // close of the last completed entry-timeframe candle (history first)
      en: { bucket: null, candle: null }, // entry-timeframe candle in progress
      ex: { bucket: null, candle: null }, // Supertrend / exit-timeframe candle in progress
      retest: null,          // { since, close }: broke out on a candle close, waiting for the price to come back to the level
      tradingDisabled: false,
    };
  }

  log(type, msg, extra = {}) {
    this.events.push({ time: this.now, type, message: msg, ...extra });
  }

  dayExtras() {
    const v = this.vol;
    return {
      atmStrike: this.atm,
      strikes: { CE: this.legs.CE.strike, PE: this.legs.PE.strike },
      niftyAtSelect: this.spotAtSelect,
      volatility: v && {
        dailyCloses: v.closes,
        values: v.values,
        average: round(v.avg, 6),
        stdev: round(v.sd, 6),
        dailyVolPct: round(v.dailyVol * 100, 4),
        optionVol: round(v.optionVol, 4),
      },
      levels: { CE: this.legs.CE.levels, PE: this.legs.PE.levels },
      supertrend: {
        params: { period: this.rules.stPeriod, factor: this.rules.stFactor, tf: this.rules.exitTf },
        warmup: { CE: this.legs.CE.stWarm, PE: this.legs.PE.stWarm },
        CE: this.legs.CE.stRows,
        PE: this.legs.PE.stRows,
      },
      charts: this.buildCharts(),
    };
  }

  /** per option: 5-min candles with the Supertrend, BUY ABOVE and its tick trigger, TGT-1 / TGT-2, entries / exits */
  buildCharts() {
    const charts = [];
    for (const side of ["CE", "PE"]) {
      const leg = this.legs[side];
      if (!leg.strike || !leg.levels) continue;
      const L = leg.levels;
      const rows = leg.stRows;
      const { exitTf, stPeriod, stFactor, tickEntry } = this.rules;
      charts.push({
        id: `${side}-sd`,
        title: `${side} ${leg.strike} · ${exitTf}-min · Supertrend (${stPeriod}, ${stFactor})`,
        subtitle: `blue = ${L.entryName} ${L.entryPrice}${tickEntry ? ` and its tick trigger ${L.trigger}` : ""} (entry on ${this.rules.entryTf}-min closes), grey dashed = TGT-1 / TGT-2`,
        tf: exitTf,
        candles: cleanCandles(rows),
        lines: [{
          name: "Supertrend", color: "#2f9e44", width: 1.8,
          values: rows.map((r) => r.supertrend),
          colors: rows.map((r) => (r.trend === "buy" ? "#2f9e44" : r.trend === "sell" ? "#e03131" : null)),
        }],
        levels: [
          { name: `${L.entryName} ${L.entryPrice}`, value: L.entryPrice, color: "#1c7ed6" },
          ...(tickEntry ? [{ name: `trigger ${L.trigger}`, value: L.trigger, color: "#1c7ed6", dash: "2 3" }] : []),
          ...(this.rules.bufferExit !== null ? [{ name: `buffer exit ${this.bufferLevel(leg)}`, value: this.bufferLevel(leg), color: "#e03131", dash: "2 3" }] : []),
          ...(L.targetName ? [{ name: `target ${L.targetName} ${L.targetPrice}`, value: L.targetPrice, color: "#2f9e44" }] : []),
          { name: `TGT-1 ${L.rows[1].price}`, value: L.rows[1].price, color: "#868e96", dash: "4 4" },
          { name: `TGT-2 ${L.rows[2].price}`, value: L.rows[2].price, color: "#868e96", dash: "4 4" },
        ],
        markers: optionMarkers(this.trades.filter((t) => t.side === side)),
      });
    }
    return charts;
  }

  // ---------- setup ----------

  select() {
    if (this.daily.length < MIN_DAILY_CLOSES) return `only ${this.daily.length} completed NIFTY daily closes before this day, the volatility needs ${DAILY_CLOSES}`;
    this.vol = sheetVolatility(this.daily.map((r) => r.close));
    // NIFTY: the sheet scales an OPTION's premium by (daily index volatility x 100). Gold has no premium: its 1SD is the price
    // times the daily volatility itself (a 1SD daily move of gold), so the levels stay a sensible distance from the price.
    if (this.mk.gold) this.vol.optionVol = this.vol.dailyVol;
    if (this.daily.length < DAILY_CLOSES) {
      this.log("WARN", `only ${this.daily.length} daily closes (${DAILY_CLOSES} wanted), volatility from what exists`);
    }
    if (!(this.vol.optionVol > 0)) return `option volatility ${round(this.vol.optionVol, 4)} is not above 0`;

    let spot = null;
    if (this.mk.gold) {
      spot = this.index?.[this.open]?.[3] ?? this.data.spot?.[this.open] ?? 1; // gold has no strikes: only the one series is used
    } else {
      spot = this.index?.[SELECT_TIME]?.[3];
      if (!spot) {
        spot = this.data.spot?.[SELECT_TIME];
        if (spot) this.log("WARN", `NIFTY index ${SELECT_TIME} candle missing, ATM taken from the options feed spot`);
      }
      if (!spot) return `no NIFTY price at ${SELECT_TIME} to pick the ATM strike`;
    }
    this.spotAtSelect = round(spot);
    this.atm = this.mk.gold ? null : Math.round(spot / STRIKE_STEP) * STRIKE_STEP;

    for (const side of ["CE", "PE"]) {
      const leg = this.legs[side];
      let strike;
      if (this.mk.gold) {
        strike = this.data[side].keys().next().value; // the one gold series
      } else if (this.rules.strikeMode === "ltp") {
        strike = this.pickByLtp(side);
        if (strike === null) return `no ${side} strike with a premium ${this.rules.ltpMode === "nearest" ? "near" : this.rules.ltpMode} ${this.rules.ltpValue} at ${SELECT_TIME}`;
      } else {
        const n = this.rules.strikeOffset; // ITM: CE below ATM, PE above
        strike = side === "CE" ? this.atm - n * STRIKE_STEP : this.atm + n * STRIKE_STEP;
      }
      const bars = this.data[side].get(strike);
      if (!bars) return `no ${side} ${strike} data today`;
      if (!bars[this.open]) return `no ${side} ${strike} candle at ${this.open}, the base price is unknown`;
      leg.strike = strike;
      leg.strikesUsed.push(strike);
      let gap = 0;
      if (this.rules.gapShift) {
        const pb = this.prev?.[side]?.get(strike);
        const keys = pb ? Object.keys(pb).filter((k) => k >= this.open && k <= (this.mk.gold ? this.mk.dataEnd : "15:39")).sort() : [];
        const prevClose = keys.length ? pb[keys[keys.length - 1]][3] : null;
        if (!(prevClose > 0)) return `no previous-day close of ${side} ${strike} to measure the gap`;
        gap = bars[this.open][0] - prevClose;
      }
      leg.levels = fibLevels(bars[this.open][0], this.vol.optionVol, gap, this.rules.levelIdx, this.rules.targetIdx);
      leg.firstLevels = leg.levels.rows.map((r) => [r.name, r.price]);
      this.warmSupertrend(leg, this.prev?.[side]?.get(strike));
      const L = leg.levels;
      this.log("SELECT", `${side} ${strike} | base ${L.base}${this.rules.gapShift ? ` gap ${L.gap >= 0 ? "+" : ""}${L.gap}` : ""} | option vol ${round(this.vol.optionVol, 4)} | 1SD ${L.oneSd} | ${L.entryName} ${L.entryPrice}${this.rules.tickEntry ? ` (tick ${L.trigger})` : ""}${L.targetName ? ` | target ${L.targetName} ${L.targetPrice}` : ""}`, {
        side, strike, levels: L.rows,
      });
      this.log("LEVELS", `${side} levels: ` + L.rows.slice(1).map((r) => `${r.name} ${r.price}`).join(" | "), { side });
    }
    return null;
  }

  /** the strike whose premium (close of its 09:15 candle, i.e. the price at 09:16) is nearest to / just above / just below the LTP input */
  pickByLtp(side) {
    const { ltpMode, ltpValue } = this.rules;
    const rows = [];
    for (const [strike, bars] of this.data[side]) {
      const c = bars?.[SELECT_TIME]?.[3];
      if (c > 0) rows.push([strike, c]);
    }
    const pool = ltpMode === "above" ? rows.filter((x) => x[1] >= ltpValue) : ltpMode === "below" ? rows.filter((x) => x[1] <= ltpValue) : rows;
    pool.sort((a, b) => a[0] - b[0]);
    pool.sort((a, b) => Math.abs(a[1] - ltpValue) - Math.abs(b[1] - ltpValue));
    return pool.length ? pool[0][0] : null;
  }

  /** the previous trading day's exit-timeframe candles of the same strike go through the Supertrend, so today starts like a chart */
  warmSupertrend(leg, prevBars) {
    const { stPeriod, stFactor, exitTf, entryTf } = this.rules;
    const candles = prevBars ? dayCandles(prevBars, exitTf, this.open, this.mk.dataEnd) : [];
    for (const c of candles) stStep(leg.st, c, stPeriod, stFactor);
    const entryCandles = prevBars ? (entryTf === exitTf ? candles : dayCandles(prevBars, entryTf, this.open, this.mk.dataEnd)) : [];
    if (entryCandles.length) leg.prevCandleClose = entryCandles[entryCandles.length - 1].close;
    leg.stWarm = { candles: candles.length, ready: leg.st.atr !== null };
    this.now = this.open;
    if (!candles.length) {
      this.log("WARN", `${leg.name} ${leg.strike}: no previous-day candles for the Supertrend, no entries until it has ${stPeriod} candles of today`, { side: leg.name });
    } else if (candles.length < stPeriod) {
      this.log("WARN", `${leg.name} ${leg.strike}: only ${candles.length} previous-day candles, no entries until the Supertrend has ${stPeriod}`, { side: leg.name });
    }
  }

  /** the price of the buffer exit (entry level - buffer), null when it is off */
  bufferLevel(leg) {
    return this.rules.bufferExit === null ? null : round(leg.levels.entryPrice - this.rules.bufferExit, 2);
  }

  // ---------- orders ----------

  stNow(leg) {
    return leg.st.dir === null ? null : { trend: leg.st.dir === -1 ? "buy" : "sell", value: round(leg.st.value) };
  }

  enter(leg, price, how, why) {
    if (this.rules.noEntry.some((r) => r.from <= this.now && this.now < r.to)) return false; // inside a no-entry range
    const max = this.rules.maxTrades;
    if (max !== null && this.trades.length + Object.values(this.legs).filter((l) => l.position).length >= max) {
      if (!this.maxLogged) this.log("SKIP", `${leg.name} entry skipped: the day's ${max} trade(s) are used up`, { side: leg.name });
      this.maxLogged = true;
      return false;
    }
    const floor = this.bufferLevel(leg);
    if (floor !== null && price <= floor + 1e-9) {
      this.log("SKIP", `${leg.name} entry skipped: ${price.toFixed(2)} is already at or below the buffer exit ${floor}`, { side: leg.name });
      return false;
    }
    leg.position = true;
    leg.entryPrice = price;
    leg.entryTime = this.now;
    leg.entryType = how;
    leg.armed = false;
    leg.entryReason = why;
    leg.entrySt = this.stNow(leg);
    this.log("ENTRY", `BUY ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${why} | Supertrend ${leg.entrySt ? leg.entrySt.trend + " " + leg.entrySt.value : "not ready"}`, {
      side: leg.name, strike: leg.strike, price: round(price), entryType: how,
    });
    return true;
  }

  exit(leg, price, reason, kind) {
    const cost = spreadCost(this.mk, leg.lot); // the broker's spread, once per trade (0 when off)
    const tradePnl = (price - leg.entryPrice) * this.mk.lotSize * leg.lot - cost;
    leg.pnl += tradePnl;
    leg.pts += price - leg.entryPrice;
    const L = leg.levels;
    this.trades.push({
      side: leg.name,
      strike: leg.strike,
      lot: leg.lot,
      quantity: leg.lot * this.mk.lotSize,
      entryTime: leg.entryTime,
      entryPrice: round(leg.entryPrice),
      exitTime: this.now,
      exitPrice: round(price),
      pivot: `${L.entryName.replace(" ", "_")} ${L.entryPrice}`,
      buyAbove: L.buyAbove,
      levelName: L.entryName,
      levelPrice: L.entryPrice,
      targetName: L.targetName,
      targetPrice: L.targetPrice,
      entryType: leg.entryType,
      supertrendAtEntry: leg.entrySt,
      supertrendAtExit: this.stNow(leg),
      entryReason: leg.entryReason,
      exitReason: reason,
      exitType: kind,
      points: round(price - leg.entryPrice),
      ...(cost ? { cost: round(cost) } : {}),
      pnl: round(tradePnl),
      sidePnlAfter: round(leg.pnl),
    });
    this.log("EXIT", `EXIT ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${reason} | ${tradePnl.toFixed(0)}`, {
      side: leg.name, strike: leg.strike, price: round(price), pnl: round(tradePnl), exitType: kind,
    });
    leg.position = false;
    leg.entryPrice = null;
    leg.entryTime = null;
    leg.entryType = null;
    leg.entrySt = null;
    leg.retest = null;
    // re-entry only after price has traded below the entry level: right away when the exit itself is below it
    leg.armed = price < L.entryPrice;
  }

  /** 15:14: each option closes at its own price of that minute and is disabled for the day */
  squareOffLeg(leg, price, reason, kind = "FORCE") {
    if (leg.position) this.exit(leg, price, reason, kind);
    leg.tradingDisabled = true;
    if (Object.values(this.legs).every((l) => l.tradingDisabled)) {
      this.dayClosed = true;
      this.closeReason = reason;
    }
  }

  squareOffAll(reason, kind = "FORCE") {
    for (const leg of Object.values(this.legs)) if (!leg.tradingDisabled) this.squareOffLeg(leg, leg.ltp, reason, kind);
  }

  /** day MTM target / day SL on the combined CE + PE result: everything closes, no more trades */
  checkDayLimits() {
    if (this.dayClosed) return;
    const hit = limitHit(this.rules, this.legs);
    if (!hit) return;
    this.log("MTM", `${hit.kind === "DAY_SL" ? "DAY SL" : "DAY TARGET"} HIT (${hit.total.toFixed(2)})`);
    this.squareOffAll(hit.reason, hit.kind);
  }

  // ---------- strategy ----------

  /** an exit-timeframe candle completed: the Supertrend and its exit; true when the position was closed */
  onExitCandle(leg, candle, ltp) {
    const { stPeriod, stFactor, exitTf } = this.rules;
    const ref = stStep(leg.st, candle, stPeriod, stFactor);
    leg.stRows.push({
      time: candle.start, end: toHHMM(toMin(candle.start) + exitTf),
      open: round(candle.open), high: round(candle.high), low: round(candle.low), close: round(candle.close),
      supertrend: ref.value === null ? null : round(ref.value, 3), trend: ref.dir === null ? null : ref.dir === -1 ? "buy" : "sell",
      flip: ref.prevDir !== null && ref.dir !== ref.prevDir ? (ref.dir === 1 ? "to sell" : "to buy") : null,
    });
    if (leg.position && ref.dir === 1) {
      this.exit(leg, ltp, `Supertrend (${stPeriod}, ${stFactor}) bearish on the ${exitTf}-min close ${round(candle.close)} (band ${round(ref.value)})`, "SUPERTREND");
      return true;
    }
    if (!leg.position && leg.retest && ref.dir !== -1) {
      this.log("RETEST", `${leg.name} retest cancelled: Supertrend is no longer bullish`, { side: leg.name });
      leg.retest = null;
    }
    return false;
  }

  /** an entry-timeframe candle completed: the candle entry (never on the candle close of an exit), or the retest watch */
  onEntryCandle(leg, candle, ltp, exitedNow) {
    const L = leg.levels;
    const P = L.entryPrice;
    const tf = this.rules.entryTf;
    const prevClose = leg.prevCandleClose;
    leg.prevCandleClose = candle.close;
    if (leg.position || exitedNow || this.now >= this.tradeEnd) return;

    if (leg.retest && candle.close <= P) {
      this.log("RETEST", `${leg.name} retest cancelled: ${tf}-min close ${round(candle.close)} is back at or below ${L.entryName} ${P}`, { side: leg.name });
      leg.retest = null;
    }
    if (leg.retest || leg.st.dir !== -1 || !leg.armed) return;
    const cameFromBelow = prevClose === null ? candle.low < P : prevClose <= P || candle.low < P;
    if (candle.close > P && cameFromBelow) {
      const why = `${tf}-min close ${round(candle.close)} > ${L.entryName} ${P}, came from below`;
      if (!this.rules.candleEntry) return;
      if (this.rules.retest) {
        leg.retest = { since: this.now, close: round(candle.close) };
        this.log("RETEST", `${leg.name} ${why}; waiting for a retest of ${P}`, { side: leg.name });
      } else {
        this.enter(leg, ltp, "CANDLE", why);
      }
    }
  }

  onTick(leg, ltp, closed = null) {
    leg.ltp = ltp;
    if (this.now >= this.tradeEnd) {
      if (!leg.tradingDisabled) this.squareOffLeg(leg, ltp, `TIME EXIT ${this.tradeEnd}`);
      return;
    }
    if (leg.tradingDisabled) return;
    const L = leg.levels;
    const P = L.entryPrice;

    const exitedNow = closed?.exit ? this.onExitCandle(leg, closed.exit, ltp) : false;
    if (closed?.entry) this.onEntryCandle(leg, closed.entry, ltp, exitedNow);

    if (ltp < P) leg.armed = true; // price has traded below the entry level
    if (!leg.position && !exitedNow && leg.retest && leg.st.dir === -1 && ltp <= P + 1e-9) {
      if (this.enter(leg, ltp, "RETEST", `retest: price ${ltp.toFixed(2)} came back to ${L.entryName} ${P} after the ${this.rules.entryTf}-min close above it (${leg.retest.close})`)) leg.retest = null;
    }
    if (this.rules.tickEntry && !exitedNow && !leg.position && leg.armed && leg.st.dir === -1 && leg.prevTick !== null && leg.prevTick < L.trigger && ltp >= L.trigger) {
      this.enter(leg, ltp, "TICK", `tick ${ltp.toFixed(2)} crossed up through ${L.entryName} ${P} + ${TICK_BUFFER} = ${L.trigger}`);
    }
    // buffer exit: the price fell this far below the entry level
    const floor = this.bufferLevel(leg);
    if (leg.position && floor !== null && ltp <= floor + 1e-9) {
      this.exit(leg, ltp, `buffer exit: tick ${ltp.toFixed(2)} <= ${L.entryName} ${P} - ${this.rules.bufferExit} = ${floor}`, "BUFFER");
    }
    // target level: the trade closes there and this option is done for the day
    if (leg.position && L.targetPrice !== null && ltp >= L.targetPrice - 1e-9) {
      this.squareOffLeg(leg, ltp, `target ${L.targetName} ${L.targetPrice} reached (tick ${ltp.toFixed(2)}), no more trades in ${leg.name} today`, "TARGET");
    }
    leg.prevTick = ltp;
    this.checkDayLimits();
  }

  // ---------- tick path ----------

  levelCandidates(leg) {
    const floor = this.bufferLevel(leg);
    if (leg.position) return [...(floor === null ? [] : [floor]), ...limitLevels(this.rules, this.legs, leg), ...(leg.levels.targetPrice !== null ? [leg.levels.targetPrice] : [])];
    const out = [];
    if (this.rules.tickEntry) out.push(leg.levels.trigger);
    if (leg.retest) out.push(leg.levels.entryPrice); // the retest fills at the level itself
    return out;
  }

  walk(leg, a, b) {
    let cur = a;
    for (;;) {
      if (leg.tradingDisabled || this.dayClosed) return;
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

  /** feeds one candle track (leg.en / leg.ex) of the leg; returns the candle that just completed (first tick of a new slot) or null */
  feedCandle(track, tf, hhmm, bar) {
    const [o, h, l, c] = bar;
    const bucket = bucketOf(hhmm, tf, this.open);
    if (track.bucket !== bucket) {
      const closed = track.candle;
      track.bucket = bucket;
      track.candle = { start: hhmm, open: o, high: h, low: l, close: c };
      return closed;
    }
    track.candle.high = Math.max(track.candle.high, h);
    track.candle.low = Math.min(track.candle.low, l);
    track.candle.close = c;
    return null;
  }

  feedBar(leg, hhmm, bar) {
    const entry = this.feedCandle(leg.en, this.rules.entryTf, hhmm, bar);
    const exit = this.feedCandle(leg.ex, this.rules.exitTf, hhmm, bar);
    return entry || exit ? { entry, exit } : null;
  }

  runBar(leg, hhmm, bar) {
    const [o, h, l, c] = bar;
    const closed = this.feedBar(leg, hhmm, bar);
    this.onTick(leg, o, closed);
    const p = c >= o ? [o, l, h, c] : [o, h, l, c];
    for (let i = 0; i < p.length - 1; i++) this.walk(leg, p[i], p[i + 1]);
  }

  run() {
    this.now = this.mk.select;
    const err = this.select();
    if (err) return err;

    for (const hhmm of minutesBetween(this.open, this.mk.dataEnd)) {
      this.now = hhmm;
      for (const side of ["CE", "PE"]) {
        const leg = this.legs[side];
        const bar = this.data[side].get(leg.strike)?.[hhmm];
        if (hhmm === this.open) {
          // the 09:15 candle is closed before the strategy starts (09:16:05): it only feeds the 5-min candle
          if (bar) {
            this.feedBar(leg, hhmm, bar);
            leg.prevTick = bar[3];
            leg.ltp = bar[3];
          }
          continue;
        }
        if (bar) this.runBar(leg, hhmm, bar);
        else if (hhmm >= this.tradeEnd) this.onTick(leg, leg.ltp);
      }
      if (this.dayClosed) break;
    }
    if (!this.dayClosed) this.squareOffAll(`TIME EXIT ${this.tradeEnd}`);
    return null;
  }
}

// =========================
// RUNNER
// =========================

/** settings: day MTM target / day SL (points or rupees) and the gap shift; 400 before any data is loaded */
export const validateSdFibOptions = (options) => {
  validateSkipWeekdays(options);
  sdFibRules(options);
};

export async function runNiftySdFibBuyAboveStBacktest(input) {
  const rules = sdFibRules(input.options);
  const mk = input.mk || NIFTY_MARKET;
  const inr = (x) => money(x, mk);
  const assemble = (run) => {
    for (const d of run.days.filter((x) => x.status === "ok")) {
      d.supertrendExits = d.trades.filter((t) => t.exitType === "SUPERTREND").length;
      d.tickEntries = d.trades.filter((t) => t.entryType === "TICK").length;
      d.candleEntries = d.trades.filter((t) => t.entryType === "CANDLE").length;
      d.retestEntries = d.trades.filter((t) => t.entryType === "RETEST").length;
      d.bufferExits = d.trades.filter((t) => t.exitType === "BUFFER").length;
      if (input.slim) delete d.supertrend;
    }
    const sum = summarize(run.days, mk.gold ? mk.lots : LOTS, mk);
    let analysis = ["No traded days in this range."];
    let summary = null;
    if (sum) {
      const { trades, head, tail } = sum;
      summary = { ...sum.summary };
      delete summary.byPivot;
      const okDays = run.days.filter((d) => d.status === "ok");
      summary.dayLimits = {
        target: okDays.filter((d) => /^MTM \+/.test(d.closeReason)).length,
        loss: okDays.filter((d) => /^MTM -/.test(d.closeReason)).length,
      };
      analysis = [...head];
      if (trades.length) {
        const net = (a) => inr(a.reduce((x, t) => x + t.pnl, 0));
        const by = (k) => trades.filter((t) => t.exitType === k);
        const tick = trades.filter((t) => t.entryType === "TICK");
        const candle = trades.filter((t) => t.entryType === "CANDLE");
        const retest = trades.filter((t) => t.entryType === "RETEST");
        analysis.push(`${trades.length} trades: ${by("SUPERTREND").length} closed by the Supertrend turning bearish (net ${net(by("SUPERTREND"))}), ` +
          `${by("FORCE").length} squared off at ${mk.tradeEnd} (net ${net(by("FORCE"))}). Avg win ${inr(summary.avgWin)} vs avg loss ${inr(summary.avgLoss)}.`);
        if (rules.dayTarget !== null || rules.daySl !== null) {
          const dl = (k) => trades.filter((t) => t.exitType === k);
          analysis.push(`Day limits (${rules.limitUnit}): ${summary.dayLimits.target} day(s) ended on the day target (net ${net(dl("DAY_TARGET"))}), ${summary.dayLimits.loss} on the day SL (net ${net(dl("DAY_SL"))}).`);
        }
        if (rules.bufferExit !== null) analysis.push(`${by("BUFFER").length} trades closed by the ${rules.bufferExit}-point buffer exit below ${rules.levelName} (net ${net(by("BUFFER"))}).`);
        if (rules.targetName) analysis.push(`${by("TARGET").length} trades hit the ${rules.targetName} target (net ${net(by("TARGET"))}); each ended trading in that option for the day.`);
        analysis.push(`${tick.length} tick entries (net ${net(tick)}), ${candle.length} candle-close entries (net ${net(candle)})${rules.retest ? ` and ${retest.length} retest entries (net ${net(retest)})` : ""}.`);
      }
      analysis.push(...tail.filter((x) => !x.startsWith("Best pivot")));
    }
    return {
      success: run.success,
      strategy: "nifty_sd_fib_buy_above_st",
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: mk.lotSize,
        lots: mk.gold ? mk.lots : LOTS,
        ...(mk.gold ? { market: mk.label, currency: mk.currency, window: `${mk.open} - ${mk.tradeEnd} ${mk.tz || "UTC"}`, spreadCost: mk.spread > 0 ? `${mk.spread} points per trade` : "off" } : {}),
        entryCandleMinutes: rules.entryTf,
        exitCandleMinutes: rules.exitTf,
        candleMinutes: rules.exitTf,
        supertrend: `(${rules.stPeriod}, ${rules.stFactor})`,
        entryLevel: rules.levelName,
        retest: rules.retest,
        targetLevel: rules.targetName || "off",
        noEntry: rules.noEntry.length ? rules.noEntry.map((r) => `${r.from}-${r.to}`).join(", ") : false,
        maxTrades: rules.maxTrades === null ? "no limit" : rules.maxTrades,
        bufferExit: rules.bufferExit === null ? "off" : `${rules.bufferExit} points below the entry level`,
        candleEntry: rules.candleEntry,
        tickEntry: rules.tickEntry,
        skipWeekdays: Array.isArray(input.options?.skipWeekdays) ? input.options.skipWeekdays : [],
        strike: mk.gold ? "not used (gold has no strikes)" : rules.strikeMode === "ltp"
          ? `strike whose premium at ${SELECT_TIME} is ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}, fixed all day`
          : `${strikeLabel(rules.strikeOffset)} from the NIFTY ${SELECT_TIME} 1-min close (nearest ${STRIKE_STEP}): CE and PE, fixed all day`,
        volatility: `average + 1 x sample stdev of LN(older / newer) over the last ${DAILY_CLOSES - 1} daily returns (${DAILY_CLOSES} completed daily closes before the day), x 100`,
        levels: `base = option 09:15 open; 1SD = base x option volatility (rounded up); level = base + factor x 1SD; the entry level is ${rules.levelName}${rules.tickEntry ? " (tick trigger = level + 8)" : ""}; the other levels are reference only`,
        entry: `Supertrend (${rules.stPeriod}, ${rules.stFactor}) bullish and armed: ${rules.tickEntry ? `a tick crossing up through ${rules.levelName} + ${TICK_BUFFER}, or ` : ""}${rules.candleEntry ? `a ${rules.entryTf}-min close above ${rules.levelName} that came from below${rules.retest ? `, then the entry at the retest of ${rules.levelName}` : ""}` : "(candle-close entry off)"}`,
        exit: `Supertrend (${rules.stPeriod}, ${rules.stFactor}) bearish on a ${rules.exitTf}-min close (filled at the next tick), or ${mk.tradeEnd} square-off; ${rules.bufferExit === null ? "no stop loss" : `a tick ${rules.bufferExit} points below ${rules.levelName}`}${rules.targetName ? `; target ${rules.targetName} (the option is not traded again that day)` : ", no target"}${rules.dayTarget !== null || rules.daySl !== null ? "; day limits as set" : ""}`,
        ...limitParams(mk.gold ? { ...rules, moneySymbol: "$" } : rules),
        tradeEnd: mk.tradeEnd,
      },
      summary,
      analysis,
      days: run.days,
      errors: run.errors,
      logs: run.logs,
      meta: run.meta,
    };
  };

  const run = await runDays(input, SdFibDaySim, "sd fib buy above", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
