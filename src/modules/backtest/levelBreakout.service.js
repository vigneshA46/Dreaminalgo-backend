/**
 * BACKTEST — nifty_option_level_breakout (range levels, 5-min)
 *
 * NIFTY CE + PE option buying, two independent legs, one fixed strike all day.
 *   - strike: NIFTY 09:15 one-minute close rounded to the nearest 50 (ATM),
 *     same strike for CE and PE, no strike change
 *   - levels per option, from its own previous-day high / low and today's open:
 *       range        = (prev high - prev low) * 26.11%
 *       buy above    = open + range,   buy target n  = buy above + n * range  (n = 1..11)
 *       sell below   = open - range,   sell target n = sell below - n * range (reference only)
 *   - 5-minute candles built from the 1-min bars (09:15, 09:20, ...)
 *   - entry: 5-min candle closes above buy above -> buy 1 lot at the next tick
 *   - the ONLY exit (besides the 15:14 square-off): Supertrend (10, 3) of the option's own 5-min chart
 *     turns to sell, read on the candle close and filled at the next tick. No point stop, no target exit;
 *     the targets are reference lines (the trade only records how many were touched).
 *   - Supertrend is recursive (RMA of the true range, band carry-over), so it is warmed up on the same
 *     strike's previous trading day and continues into today, like a chart does.
 *   - after an exit, a 5-min candle must close below buy above before a new entry
 *   - settings (defaults = the behaviour above): entry / exit candle timeframes, Supertrend scale, strike (ATM / ITM / OTM
 *     or by premium, picked at 09:16), the entry level (buy above or T1..T11), candle-close entry and / or a tick entry at
 *     level + 8 (not with the retest), a retest of the level after the close above it, a target level (T1..T11 above the
 *     entry level: reached = the trade closes and that option is done for the day), and weekdays with no trading
 *   - optional day MTM target / day SL (combined CE + PE, in points or rupees), off by default; optional gap shift:
 *     every level moves by the option's gap (today's 09:15 open minus the previous close of the same strike)
 *   - optional buffer exit (options.bufferExit): a tick that many points below the entry level closes the trade; the
 *     re-arm rule after it is the usual one
 *   - optional no-new-entry time ranges (options.noEntry, from <= time < to; open trades run on)
 *   - optional max trades per day (CE and PE together)
 *   - everything closed at 15:14
 */

import { round, minutesBetween, BacktestError } from "./backtest.service.js";
import { runDays, summarize, validateSkipWeekdays } from "./backtestRunner.js";
import { NIFTY_MARKET, money, spreadCost } from "./market.js";
import { cleanCandles, optionMarkers } from "./charts.js";
import { parseDayLimits, limitHit, limitLevels, limitParams } from "./dayLimits.js";
import { newSt, stStep } from "./supertrend.js";
import { parseStrike, strikeLabel } from "./firstCandleLine.service.js";

// =========================
// CONFIG
// =========================

const RANGE_PCT = 0.2611;      // range = previous-day (high - low) * 26.11%
const TARGET_COUNT = 11;
const TF_MINUTES = [1, 3, 5, 15];
const TICK_BUFFER = 8;         // tick trigger = entry level + 8
const STRIKE_STEP = 50;
const SELECT_TIME = "09:15";   // NIFTY 1-min candle whose close picks the ATM (known at 09:16)
const LOTS = 1;
const MIN_PREV_BARS = 300;   // a previous day with fewer 1-min bars than this is treated as missing data

const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const bucketOf = (hhmm, tf, open = "09:15") => Math.floor((toMin(hhmm) - toMin(open)) / tf);

/** the levels a trade can use as entry / target: buy above, then T1 ... T11 */
const LEVEL_NAMES = ["BUY ABOVE", ...Array.from({ length: TARGET_COUNT }, (_, i) => `T${i + 1}`)];

export const LEVEL_DEFAULTS = {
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
  tickEntry: false, // enter on a tick through level + 8
  retest: false, // after the close above the level, enter when the price comes back to it
  targetLevel: "off", // off | T1 ... T11 above the entry level: reached = trade closed, that option done for the day
};

/** options -> day limits + the strategy settings; throws BacktestError(400) with the messages */
export function levelRules(raw = {}) {
  const o = raw && typeof raw === "object" ? raw : {};
  const errors = [];
  const day = parseDayLimits(o, errors);
  const tf = (name) => {
    const v = o[name] === undefined ? LEVEL_DEFAULTS[name] : Number(o[name]);
    if (!TF_MINUTES.includes(v)) errors.push(`options.${name} must be 1, 3, 5 or 15 (minutes)`);
    return v;
  };
  const entryTf = tf("entryTf");
  const exitTf = tf("exitTf");
  const stPeriod = o.stPeriod === undefined ? LEVEL_DEFAULTS.stPeriod : Number(o.stPeriod);
  if (!Number.isInteger(stPeriod) || stPeriod < 1 || stPeriod > 100) errors.push("options.stPeriod must be a whole number from 1 to 100");
  const stFactor = o.stFactor === undefined ? LEVEL_DEFAULTS.stFactor : Number(o.stFactor);
  if (!Number.isFinite(stFactor) || stFactor <= 0 || stFactor > 20) errors.push("options.stFactor must be a number above 0 (up to 20)");
  const strikeMode = o.strikeMode === undefined ? LEVEL_DEFAULTS.strikeMode : String(o.strikeMode).toLowerCase();
  if (!["offset", "ltp"].includes(strikeMode)) errors.push("options.strikeMode must be offset or ltp");
  const strikeOffset = parseStrike(o.strike === undefined ? LEVEL_DEFAULTS.strike : o.strike);
  if (strikeMode === "offset" && strikeOffset === null) errors.push("options.strike must be ATM, ITM1 ... ITM8 or OTM1 ... OTM5");
  const ltpMode = o.ltpMode === undefined ? LEVEL_DEFAULTS.ltpMode : String(o.ltpMode).toLowerCase();
  const ltpValue = o.ltpValue === undefined ? LEVEL_DEFAULTS.ltpValue : Number(o.ltpValue);
  if (strikeMode === "ltp") {
    if (!["nearest", "above", "below"].includes(ltpMode)) errors.push("options.ltpMode must be nearest, above or below");
    if (!Number.isFinite(ltpValue) || ltpValue <= 0) errors.push("options.ltpValue must be a price above 0");
  }
  const entryLevel = o.entryLevel === undefined ? LEVEL_DEFAULTS.entryLevel : String(o.entryLevel);
  const levelIdx = LEVEL_NAMES.findIndex((n) => n.toLowerCase() === entryLevel.toLowerCase());
  if (levelIdx < 0) errors.push(`options.entryLevel must be one of ${LEVEL_NAMES.join(", ")}`);
  const bool = (name) => {
    const v = o[name] === undefined ? LEVEL_DEFAULTS[name] : o[name];
    if (typeof v !== "boolean") errors.push(`options.${name} must be true or false`);
    return v;
  };
  const retest = bool("retest");
  const candleEntry = bool("candleEntry");
  const tickEntry = bool("tickEntry") && !retest; // the retest follows a candle close: no tick entry with it
  if (retest && !candleEntry) errors.push("options.candleEntry must stay on while retest is on (the retest starts after a candle close)");
  if (!retest && !candleEntry && !tickEntry) errors.push("options.candleEntry and options.tickEntry cannot both be off");
  let targetIdx = -1;
  const tl = o.targetLevel === undefined || o.targetLevel === null ? "off" : String(o.targetLevel);
  if (tl !== "" && tl.toLowerCase() !== "off") {
    targetIdx = LEVEL_NAMES.findIndex((n) => n.toLowerCase() === tl.toLowerCase());
    if (targetIdx < 0) errors.push(`options.targetLevel must be off or one of ${LEVEL_NAMES.join(", ")}`);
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
    levelIdx, levelName: LEVEL_NAMES[levelIdx], retest, candleEntry, tickEntry,
    noEntry, maxTrades, bufferExit, targetIdx, targetName: targetIdx >= 0 ? LEVEL_NAMES[targetIdx] : null,
  };
}

function calculateLevels(prevHigh, prevLow, open, gap = 0, levelIdx = 0, targetIdx = -1) {
  const range = (prevHigh - prevLow) * RANGE_PCT;
  const anchor = open + gap; // the gap (signed points) moves every level
  const buyAbove = anchor + range;
  const sellBelow = anchor - range;
  const ladder = [round(buyAbove), ...Array.from({ length: TARGET_COUNT }, (_, i) => round(buyAbove + (i + 1) * range))];
  return {
    prevHigh: round(prevHigh),
    prevLow: round(prevLow),
    open: round(open),
    gap: round(gap),
    range: round(range),
    buyAbove: round(buyAbove),
    buyTargets: Array.from({ length: TARGET_COUNT }, (_, i) => round(buyAbove + (i + 1) * range)),
    sellBelow: round(sellBelow),
    sellTargets: Array.from({ length: TARGET_COUNT }, (_, i) => round(sellBelow - (i + 1) * range)),
    entryName: LEVEL_NAMES[levelIdx],
    entryPrice: ladder[levelIdx],
    trigger: round(ladder[levelIdx] + TICK_BUFFER),
    targetName: targetIdx >= 0 ? LEVEL_NAMES[targetIdx] : null,
    targetPrice: targetIdx >= 0 ? ladder[targetIdx] : null,
  };
}

/** candles of tf minutes of one day's 1-min bars (09:15-15:29), aligned to 09:15 */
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

class LevelBreakoutDaySim {
  static needsIndex = true;
  static gold = true; // reads its clock and contract from ctx.market, so it also runs on gold
  constructor(day, todayData, prevData, indexBars, ctx = {}) {
    this.day = day;
    this.rules = levelRules(ctx.options);
    this.mk = ctx.market || NIFTY_MARKET;
    this.name = this.mk.gold ? "Gold" : "NIFTY";
    this.open = this.mk.open;
    this.tradeEnd = this.mk.tradeEnd;
    this.lots = this.mk.gold ? this.mk.lots : LOTS;
    this.rules.lotSize = this.mk.lotSize; // the day limits turn money into points with it
    if (this.mk.gold) this.rules = { ...this.rules, moneySymbol: "$", strikeMode: "offset" };
    // a previous day shorter than this many 1-min bars counts as missing data (gold: 80% of your window)
    this.minPrevBars = this.mk.gold ? Math.floor((toMin(this.mk.dataEnd) - toMin(this.mk.open) + 1) * 0.8) : MIN_PREV_BARS;
    this.index = indexBars;  // real NIFTY 1-min candles of today (from the index chart, 09:15 included)
    this.data = todayData;  // nearest expiry, today
    this.prev = prevData;   // SAME contracts, previous trading day
    this.legs = { CE: this.initLeg("CE"), PE: this.initLeg("PE") };
    this.dayClosed = false;
    this.closeReason = null;
    this.trades = [];
    this.events = [];
    this.now = null;
    this.atm = null;
    this.spotAtSelect = null;
  }

  initLeg(name) {
    return {
      name, strike: null, strikesUsed: [], firstLevels: null, levels: null,
      pnl: 0, pts: 0, ltp: 0, lot: this.lots,
      position: false, entryPrice: null, entryTime: null, entryReason: null,
      entryType: null,
      targetIdx: -1,          // highest buy target touched in the open trade (-1 = none)
      st: newSt(), stRows: [], entrySt: null,   // Supertrend state, its candle rows (report), state at the entry
      armed: true,            // a new entry is allowed (needs an entry-timeframe close below the entry level after an exit)
      prevTick: null,
      en: { bucket: null, candle: null }, // entry-timeframe candle in progress
      ex: { bucket: null, candle: null }, // Supertrend / exit-timeframe candle in progress
      retest: null,           // { since, close }: closed above the level, waiting for the price to come back to it
      tradingDisabled: false,
    };
  }

  log(type, msg, extra = {}) {
    this.events.push({ time: this.now, type, message: msg, ...extra });
  }

  dayExtras() {
    return {
      atmStrike: this.atm,
      strikes: { CE: this.legs.CE.strike, PE: this.legs.PE.strike },
      niftyAtSelect: this.spotAtSelect,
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

  /** per option: 5-min candles with the Supertrend, the buy-above level and the first two targets, entries / exits */
  buildCharts() {
    const charts = [];
    for (const side of ["CE", "PE"]) {
      const leg = this.legs[side];
      if (!leg.strike || !leg.levels) continue;
      const L = leg.levels;
      const rows = leg.stRows;
      const { exitTf, stPeriod, stFactor, tickEntry } = this.rules;
      const refs = [1, 2].filter((n) => L.buyTargets[n - 1] !== L.entryPrice && L.buyTargets[n - 1] !== L.targetPrice);
      charts.push({
        id: `${side}-st`,
        title: `${side} ${leg.strike} · ${exitTf}-min · Supertrend (${stPeriod}, ${stFactor})`,
        subtitle: `blue = ${L.entryName} ${L.entryPrice}${tickEntry ? ` and its tick trigger ${L.trigger}` : ""} (entry on ${this.rules.entryTf}-min closes)${L.targetName ? `, green = target ${L.targetName}` : ""}, grey dashed = T1 / T2`,
        tf: exitTf,
        candles: cleanCandles(rows),
        lines: [{
          name: "Supertrend", color: "#2f9e44", width: 1.8,
          values: rows.map((r) => r.supertrend),
          colors: rows.map((r) => (r.trend === "buy" ? "#2f9e44" : r.trend === "sell" ? "#e03131" : null)),
        }],
        levels: [
          { name: `${L.entryName.toLowerCase()} ${L.entryPrice}`, value: L.entryPrice, color: "#1c7ed6" },
          ...(tickEntry ? [{ name: `trigger ${L.trigger}`, value: L.trigger, color: "#1c7ed6", dash: "2 3" }] : []),
          ...(this.rules.bufferExit !== null ? [{ name: `buffer exit ${this.bufferLevel(leg)}`, value: this.bufferLevel(leg), color: "#e03131", dash: "2 3" }] : []),
          ...(L.targetName ? [{ name: `target ${L.targetName} ${L.targetPrice}`, value: L.targetPrice, color: "#2f9e44" }] : []),
          ...refs.map((n) => ({ name: `T${n} ${L.buyTargets[n - 1]}`, value: L.buyTargets[n - 1], color: "#868e96", dash: "4 4" })),
        ],
        markers: optionMarkers(this.trades.filter((t) => t.side === side)),
      });
    }
    return charts;
  }

  // ---------- selection ----------

  select() {
    // ATM from the real NIFTY 09:15 candle close; the options feed's spot is only a logged fallback
    let spot = null;
    if (this.mk.gold) {
      spot = this.index?.[this.open]?.[3] ?? this.data.spot?.[this.open] ?? 1; // gold has no strikes: only the one series is used
    } else {
      spot = this.index?.[SELECT_TIME]?.[3];
      if (!spot) {
        spot = this.data.spot[SELECT_TIME];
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
      const prevBars = this.prev[side].get(strike);
      if (!prevBars) return `no previous-day data for ${side} ${strike} (Dhan serves only a narrow strike window for the next expiry on the previous day)`;
      // previous session only incl. the closing session (09:15-15:39, ends 15:40)
      const pb = Object.entries(prevBars).filter(([k]) => k >= this.open && k <= (this.mk.gold ? this.mk.dataEnd : "15:39")).map(([, b]) => b);
      if (pb.length < this.minPrevBars) {
        return `previous-day data for ${side} ${strike} is incomplete (${pb.length} bars), levels would be wrong`;
      }
      if (!bars[this.open]) return `no ${side} ${strike} bar at ${this.open}, today's open is unknown`;
      const open = bars[this.open][0];
      let gap = 0;
      if (this.rules.gapShift) {
        const keys = Object.keys(prevBars).filter((k) => k >= this.open && k <= (this.mk.gold ? this.mk.dataEnd : "15:39")).sort();
        const prevClose = keys.length ? prevBars[keys[keys.length - 1]][3] : null;
        if (!(prevClose > 0)) return `no previous-day close of ${side} ${strike} to measure the gap`;
        gap = open - prevClose;
      }

      leg.strike = strike;
      leg.strikesUsed.push(strike);
      this.warmSupertrend(leg, prevBars);
      leg.levels = calculateLevels(Math.max(...pb.map((b) => b[1])), Math.min(...pb.map((b) => b[2])), open, gap, this.rules.levelIdx, this.rules.targetIdx);
      const L = leg.levels;
      this.log("SELECT", `${side} ${strike} | prev H ${L.prevHigh} L ${L.prevLow} | open ${L.open}${this.rules.gapShift ? ` gap ${L.gap >= 0 ? "+" : ""}${L.gap}` : ""} | range ${L.range} | ` +
        `buy above ${L.buyAbove} | T1 ${L.buyTargets[0]} … T11 ${L.buyTargets[TARGET_COUNT - 1]} | entry ${L.entryName} ${L.entryPrice}${this.rules.tickEntry ? ` (tick ${L.trigger})` : ""}${L.targetName ? ` | target ${L.targetName} ${L.targetPrice}` : ""}`, {
        side, strike, levels: L,
      });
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

  // ---------- Supertrend warm-up ----------

  /** run the previous day's exit-timeframe candles of the same strike through the indicator, so today starts like a chart does */
  warmSupertrend(leg, prevBars) {
    const { stPeriod, stFactor, exitTf } = this.rules;
    const candles = prevBars ? dayCandles(prevBars, exitTf, this.open, this.mk.dataEnd) : [];
    for (const c of candles) stStep(leg.st, c, stPeriod, stFactor);
    leg.stWarm = { candles: candles.length, ready: leg.st.atr !== null };
    if (candles.length < 2 * stPeriod) {
      this.now = this.open;
      this.log("WARN", `${leg.name} ${leg.strike}: only ${candles.length} previous-day ${exitTf}-min candles for the Supertrend, its first values of the day can differ from a chart`, { side: leg.name });
    }
  }

  /** the price of the buffer exit (entry level - buffer), null when it is off */
  bufferLevel(leg) {
    return this.rules.bufferExit === null ? null : round(leg.levels.entryPrice - this.rules.bufferExit, 2);
  }

  // ---------- orders ----------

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
    leg.targetIdx = -1;
    leg.armed = false;
    leg.retest = null;
    leg.entryReason = why;
    leg.entrySt = leg.st.dir === null ? null : { trend: leg.st.dir === -1 ? "buy" : "sell", value: round(leg.st.value) };
    this.log("ENTRY", `BUY ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${leg.entryReason} | Supertrend is ${leg.entrySt ? leg.entrySt.trend + " " + leg.entrySt.value : "not ready"}`, {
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
      supertrendAtExit: leg.st.dir === null ? null : { trend: leg.st.dir === -1 ? "buy" : "sell", value: round(leg.st.value) },
      targetsHit: leg.targetIdx + 1,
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
    leg.targetIdx = -1;
    leg.retest = null;
  }

  /** one option closes and is not traded again today (its target level was reached) */
  squareOffLeg(leg, price, reason, kind) {
    if (leg.position) this.exit(leg, price, reason, kind);
    leg.tradingDisabled = true;
    if (Object.values(this.legs).every((l) => l.tradingDisabled)) {
      this.dayClosed = true;
      this.closeReason = reason;
    }
  }

  squareOffAll(reason, kind = "FORCE") {
    if (this.dayClosed) return;
    for (const leg of Object.values(this.legs)) {
      if (leg.position) this.exit(leg, leg.ltp, reason, kind);
      leg.tradingDisabled = true;
    }
    this.dayClosed = true;
    this.closeReason = reason;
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
    if (leg.position && ref.prevDir === -1 && ref.dir === 1) {
      // the only exit: the Supertrend turns from buy to sell on this candle's close
      this.exit(leg, ltp, `Supertrend (${stPeriod}, ${stFactor}) turned sell: ${exitTf}-min close ${round(candle.close)} < band ${round(ref.value)}`, "SUPERTREND");
      return true;
    }
    return false;
  }

  /** an entry-timeframe candle completed: re-arm, the candle entry, or the retest watch */
  onEntryCandle(leg, candle, ltp, exitedNow) {
    if (leg.position || exitedNow) return;
    const L = leg.levels;
    const P = L.entryPrice;
    const c = candle.close;
    const tf = this.rules.entryTf;

    if (leg.retest && c <= P) {
      this.log("RETEST", `${leg.name} retest cancelled: ${tf}-min close ${round(c)} is back at or below ${L.entryName} ${P}`, { side: leg.name });
      leg.retest = null;
    }
    if (!leg.armed && c < P) {
      leg.armed = true;
      this.log("REARM", `${leg.name} ${tf}-min close ${c} < ${L.entryName.toLowerCase()} ${P} -> re-armed`, { side: leg.name });
      return;
    }
    if (leg.retest || !leg.armed || !this.rules.candleEntry || !(c > P) || this.now >= this.tradeEnd) return;
    const why = `${tf}-min close ${round(c)} > ${L.entryName.toLowerCase()} ${P}`;
    if (this.rules.retest) {
      leg.retest = { since: this.now, close: round(c) };
      this.log("RETEST", `${leg.name} ${why}; waiting for a retest of ${P}`, { side: leg.name });
    } else {
      this.enter(leg, ltp, "CANDLE", why);
    }
  }

  onTicks(leg, ltp) {
    if (!leg.position) return;
    const L = leg.levels;
    // target touches are recorded for the report
    while (leg.targetIdx + 1 < TARGET_COUNT && ltp >= L.buyTargets[leg.targetIdx + 1] - 1e-9) {
      leg.targetIdx += 1;
      this.log("TARGET", `${leg.name} touched T${leg.targetIdx + 1} ${L.buyTargets[leg.targetIdx]}`, { side: leg.name, target: leg.targetIdx + 1 });
    }
  }

  onTick(leg, ltp, closed = null) {
    leg.ltp = ltp;
    if (this.now >= this.tradeEnd) {
      this.squareOffAll(`TIME EXIT ${this.tradeEnd}`);
      return;
    }
    if (leg.tradingDisabled) return;
    const L = leg.levels;
    const P = L.entryPrice;
    const exitedNow = closed?.exit ? this.onExitCandle(leg, closed.exit, ltp) : false;
    if (closed?.entry) this.onEntryCandle(leg, closed.entry, ltp, exitedNow);

    // tick entries (not on the 09:15 candle: the strategy starts after the strike is picked)
    if (!leg.position && !exitedNow && this.now > SELECT_TIME) {
      if (leg.retest && leg.armed && ltp <= P + 1e-9) {
        this.enter(leg, ltp, "RETEST", `retest: price ${ltp.toFixed(2)} came back to ${L.entryName.toLowerCase()} ${P} after the ${this.rules.entryTf}-min close above it (${leg.retest.close})`);
      } else if (this.rules.tickEntry && leg.armed && leg.prevTick !== null && leg.prevTick < L.trigger && ltp >= L.trigger) {
        this.enter(leg, ltp, "TICK", `tick ${ltp.toFixed(2)} crossed up through ${L.entryName.toLowerCase()} ${P} + ${TICK_BUFFER} = ${L.trigger}`);
      }
    }
    this.onTicks(leg, ltp);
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
    const hit = limitHit(this.rules, this.legs);
    if (hit) {
      this.log("MTM", `${hit.kind === "DAY_SL" ? "DAY SL" : "DAY TARGET"} HIT (${hit.total.toFixed(2)})`);
      this.squareOffAll(hit.reason, hit.kind);
    }
  }

  // ---------- tick path ----------

  levelCandidates(leg) {
    const floor = this.bufferLevel(leg);
    if (leg.position) return [...(floor === null ? [] : [floor]), ...leg.levels.buyTargets, ...limitLevels(this.rules, this.legs, leg)];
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

  /** feeds one candle track (leg.en / leg.ex); returns the candle that just completed (first tick of a new slot) or null */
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

  runBar(leg, hhmm, bar) {
    const [o, h, l, c] = bar;
    const entry = this.feedCandle(leg.en, this.rules.entryTf, hhmm, bar);
    const exit = this.feedCandle(leg.ex, this.rules.exitTf, hhmm, bar);
    this.onTick(leg, o, entry || exit ? { entry, exit } : null);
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
export const validateLevelBreakoutOptions = (options) => {
  validateSkipWeekdays(options);
  levelRules(options);
};

export async function runNiftyOptionLevelBreakoutBacktest(input) {
  const rules = levelRules(input.options);
  const mk = input.mk || NIFTY_MARKET;
  const inr = (x) => money(x, mk);
  const assemble = (run) => {
    // Supertrend exits per leg / day
    for (const d of run.days.filter((x) => x.status === "ok")) {
      for (const side of ["CE", "PE"]) {
        d[side.toLowerCase()].trails = d.trades.filter((t) => t.side === side && t.exitType === "SUPERTREND").length;
      }
      d.trails = d.ce.trails + d.pe.trails;
      d.bufferExits = d.trades.filter((t) => t.exitType === "BUFFER").length;
      if (input.slim) delete d.supertrend; // range runs: the day dropdowns do not show the candle table
    }

    const sum = summarize(run.days, mk.gold ? mk.lots : LOTS, mk);
    let analysis = ["No traded days in this range."];
    let summary = null;
    if (sum) {
      const { trades, head, tail } = sum;
      summary = { ...sum.summary };
      delete summary.byPivot;
      const byTargets = {};
      for (const t of trades) {
        const k = `T${t.targetsHit}`;
        byTargets[k] = byTargets[k] || { trades: 0, pnl: 0 };
        byTargets[k].trades += 1;
        byTargets[k].pnl = round(byTargets[k].pnl + t.pnl);
      }
      summary.byTargetsHit = byTargets;

      const okDays = run.days.filter((d) => d.status === "ok");
      summary.dayLimits = {
        target: okDays.filter((d) => /^MTM \+/.test(d.closeReason)).length,
        loss: okDays.filter((d) => /^MTM -/.test(d.closeReason)).length,
      };
      analysis = [...head];
      if (trades.length) {
        const st = trades.filter((t) => t.exitType === "SUPERTREND");
        const tg = trades.filter((t) => t.exitType === "TARGET");
        const fo = trades.filter((t) => t.exitType === "FORCE");
        const net = (a) => inr(a.reduce((x, t) => x + t.pnl, 0));
        const reached = trades.filter((t) => t.targetsHit > 0).length;
        const best = Math.max(...trades.map((t) => t.targetsHit));
        const dl = (k) => trades.filter((t) => t.exitType === k);
        if (rules.dayTarget !== null || rules.daySl !== null) {
          analysis.push(`Day limits (${rules.limitUnit}): ${summary.dayLimits.target} day(s) ended on the day target (net ${net(dl("DAY_TARGET"))}), ${summary.dayLimits.loss} on the day SL (net ${net(dl("DAY_SL"))}).`);
        }
        analysis.push(`${trades.length} trades: ${st.length} closed when the Supertrend (${rules.stPeriod}, ${rules.stFactor}) turned sell (net ${net(st)}), ` +
          `${rules.targetName ? `${tg.length} hit the ${rules.targetName} target (net ${net(tg)}; each ended trading in that option for the day), ` : ""}${fo.length} squared off at ${mk.tradeEnd} (net ${net(fo)}). ${reached} reached at least T1 (best run: T${best}). Avg win ${inr(summary.avgWin)} vs avg loss ${inr(summary.avgLoss)}.`);
        if (rules.bufferExit !== null) analysis.push(`${dl("BUFFER").length} trades closed by the ${rules.bufferExit}-point buffer exit below ${rules.levelName.toLowerCase()} (net ${net(dl("BUFFER"))}).`);
        const kinds = ["CANDLE", "TICK", "RETEST"].map((k) => [k, trades.filter((t) => t.entryType === k)]).filter(([, a]) => a.length);
        if (rules.tickEntry || rules.retest) analysis.push(`Entries: ${kinds.map(([k, a]) => `${a.length} ${k.toLowerCase()} (net ${net(a)})`).join(", ")}.`);
        const sell = trades.filter((t) => t.supertrendAtEntry?.trend === "sell").length;
        if (sell) analysis.push(`${sell} trade(s) were entered while the Supertrend was already in sell, so they only exit after it turns buy and then sell again, or at ${mk.tradeEnd}.`);
      }
      analysis.push(...tail.filter((x) => !x.startsWith("Best pivot")));
    }

    return {
      success: run.success,
      strategy: "nifty_option_level_breakout",
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: mk.lotSize,
        lots: mk.gold ? mk.lots : LOTS,
        ...(mk.gold ? { market: mk.label, currency: mk.currency, window: `${mk.open} - ${mk.tradeEnd} ${mk.tz || "UTC"}`, spreadCost: mk.spread > 0 ? `${mk.spread} points per trade` : "off" } : {}),
        strike: mk.gold ? "not used (gold has no strikes)" : rules.strikeMode === "ltp"
          ? `strike whose premium at ${SELECT_TIME} is ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}, fixed all day`
          : `${strikeLabel(rules.strikeOffset)} from the NIFTY ${SELECT_TIME} 1-min close (nearest ${STRIKE_STEP}), fixed all day`,
        entryCandleMinutes: rules.entryTf,
        exitCandleMinutes: rules.exitTf,
        supertrend: `(${rules.stPeriod}, ${rules.stFactor})`,
        entryLevel: rules.levelName,
        targetLevel: rules.targetName || "off",
        noEntry: rules.noEntry.length ? rules.noEntry.map((r) => `${r.from}-${r.to}`).join(", ") : false,
        maxTrades: rules.maxTrades === null ? "no limit" : rules.maxTrades,
        bufferExit: rules.bufferExit === null ? "off" : `${rules.bufferExit} points below the entry level`,
        candleEntry: rules.candleEntry,
        tickEntry: rules.tickEntry,
        retest: rules.retest,
        skipWeekdays: Array.isArray(input.options?.skipWeekdays) ? input.options.skipWeekdays : [],
        rangePct: RANGE_PCT * 100,
        targets: TARGET_COUNT,
        candleMinutes: rules.exitTf,
        exit: `Supertrend (${rules.stPeriod}, ${rules.stFactor}) on the option's ${rules.exitTf}-min chart turning sell (read on the candle close), warmed up on the previous trading day; ${rules.bufferExit === null ? "no point stop" : `buffer exit on a tick ${rules.bufferExit} points below the entry level`}${rules.targetName ? `; target ${rules.targetName} (the option is not traded again that day)` : ", no target exit"}${rules.dayTarget !== null || rules.daySl !== null ? "; day limits as set" : ""}`,
        rearm: `${rules.entryTf}-min close below ${rules.levelName.toLowerCase()} after an exit`,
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

  const run = await runDays(input, LevelBreakoutDaySim, "level breakout", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
