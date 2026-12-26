/**
 * BACKTEST — nifty_vas_levels_strategy  (VAS_levels_strategy)
 *
 * From the "VAS NIFTY BLACK-SCHOLES CE PE" TradingView indicator. Its Black-Scholes step is circular (the volatility is solved so
 * that the formula returns the market price), so the ENTRY line is simply the close of the first 5-minute candle (09:15-09:20) of
 * the chart, rounded to a whole number. TGT = ENTRY + target points, SL = ENTRY - SL points (25 / 25 in the indicator). The lines
 * stay fixed for the day.
 *   option mode: at 09:16 the CE and PE strikes are picked and fixed. Each option has its own lines (from its own 09:15-09:20
 *                close). After 09:20 an ENTRY-timeframe candle of the option closing ABOVE its ENTRY line buys it (1 lot,
 *                filled at the open of the next minute).
 *   index mode:  the lines come from the NIFTY chart: a NIFTY candle closing above ENTRY buys a CE, closing below ENTRY buys a
 *                PE (mirrored: target ENTRY - points, SL ENTRY + points). The strike is picked at the entry, one position at a
 *                time. Target and SL are NIFTY points.
 * Exit: target = a tick at the target line. SL = a candle of the EXIT timeframe closing beyond the SL line (filled at the open of
 *       the next minute) or, tick based, a tick at the SL line. Day MTM target / day SL (CE + PE together, points or money),
 *       trades per side, max trades per day, square off at the trade end.
 * Re-entry: after an exit a side enters again only once a candle has closed back at or behind its ENTRY line first.
 * Optional entry confirmations (Supertrend, EMA single / multiple) on the entry-timeframe candles of the deciding chart and the
 * "second entry above the day open" rule: same as Gann_levels_strategy (see gannLevels.service.js). A tick entry (point entry)
 * uses the indicator state of the last closed entry candle. Option mode also draws the NIFTY (gold) chart with its own lines.
 * Optional:
 *   trailing SL  : once the profit from the entry reaches `start` points the SL is at entry + start - `points`, and it moves up
 *                  another `points` for every further full `points` of profit. It is checked like the SL (close or tick based).
 *   point entry  : buy on the tick when price is N points beyond the ENTRY line (instead of waiting for a candle close).
 *   point exit   : exit on the tick when price is N points back across the ENTRY line (on top of the SL).
 *   retest entry : only without point entry. After a candle closes beyond the ENTRY line, buy on the tick when price comes back
 *                  to the line; dropped if a candle closes back behind it first.
 */

import { round, minutesBetween, BacktestError } from "./backtest.service.js";
import { NIFTY_MARKET, money, spreadCost } from "./market.js";
import { runDays, summarize } from "./backtestRunner.js";
import { aggregateBars, indexChart, indexMarkers, optionMarkers, optionTradeCharts, cleanCandles } from "./charts.js";
import { parseDayLimits, limitHit, limitLevels, limitParams } from "./dayLimits.js";
import { parseStrike, strikeLabel } from "./firstCandleLine.service.js";
import { buildCandles } from "./emaRetest.service.js";
import { Confirm, HISTORY_DAYS, CONFIRM_DEFAULTS, parseConfirm, confirmLines } from "./gannLevels.service.js";

const TF_MINUTES = [1, 3, 5, 15];
const STRIKE_STEP = 50;
const LOTS = 1;
const REF_BARS = 5; // the first 5-minute candle of the day draws the lines

const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const toHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const bucketOf = (hhmm, tf, open) => Math.floor((toMin(hhmm) - toMin(open)) / tf);

export const VAS_DEFAULTS = {
  entryTimeframe: 5,
  exitTimeframe: 5,
  mode: "option", // option | index
  strikeMode: "offset", // offset (ATM / ITM / OTM) | ltp
  strike: "ATM",
  ltpMode: "nearest", // nearest | above | below
  ltpValue: 100,
  tradeTarget: { enabled: true, value: 25 }, // points above the entry line (option points, NIFTY points in index mode)
  tradeSl: { enabled: true, value: 25 }, // points below the entry line
  slType: "close", // close | tick
  tradesPerSide: { enabled: false, value: 2 },
  maxTrades: { enabled: false, value: 4 },
  trailing: { enabled: false, start: 25, points: 25 },
  pointEntry: { enabled: false, value: 8 }, // points beyond the ENTRY line
  pointExit: { enabled: false, value: 8 }, // points back across the ENTRY line
  retest: false,
  ...CONFIRM_DEFAULTS,
};

/** options -> day limits + the strategy settings; throws BacktestError(400) with the messages */
export function vasRules(raw = {}) {
  const o = raw && typeof raw === "object" ? raw : {};
  const errors = [];
  const day = parseDayLimits(o, errors);
  const pick = (k) => (o[k] === undefined ? VAS_DEFAULTS[k] : o[k]);
  const entryTimeframe = Number(pick("entryTimeframe"));
  if (!TF_MINUTES.includes(entryTimeframe)) errors.push("options.entryTimeframe must be 1, 3, 5 or 15 (minutes)");
  const exitTimeframe = Number(pick("exitTimeframe"));
  if (!TF_MINUTES.includes(exitTimeframe)) errors.push("options.exitTimeframe must be 1, 3, 5 or 15 (minutes)");
  const mode = String(pick("mode")).toLowerCase();
  if (!["option", "index"].includes(mode)) errors.push("options.mode must be option or index");
  const slType = String(pick("slType")).toLowerCase();
  if (!["close", "tick"].includes(slType)) errors.push("options.slType must be close or tick");
  const strikeMode = String(pick("strikeMode")).toLowerCase();
  if (!["offset", "ltp"].includes(strikeMode)) errors.push("options.strikeMode must be offset or ltp");
  const strikeOffset = parseStrike(pick("strike"));
  if (strikeMode === "offset" && strikeOffset === null) errors.push("options.strike must be ATM, ITM1 ... ITM8 or OTM1 ... OTM5");
  const ltpMode = String(pick("ltpMode")).toLowerCase();
  const ltpValue = Number(pick("ltpValue"));
  if (strikeMode === "ltp") {
    if (!["nearest", "above", "below"].includes(ltpMode)) errors.push("options.ltpMode must be nearest, above or below");
    if (!(ltpValue > 0)) errors.push("options.ltpValue must be a price above 0");
  }
  const toggled = (k, label, check) => {
    const v = pick(k);
    if (!v || typeof v !== "object" || typeof v.enabled !== "boolean") {
      errors.push(`options.${k}.enabled must be true or false`);
      return null;
    }
    if (!v.enabled) return null;
    const n = Number(v.value);
    if (!check(n)) {
      errors.push(`options.${k}.value must be ${label}`);
      return null;
    }
    return n;
  };
  const tradeTarget = toggled("tradeTarget", "points above 0", (n) => Number.isFinite(n) && n > 0);
  const tradeSl = toggled("tradeSl", "points above 0", (n) => Number.isFinite(n) && n > 0);
  const tradesPerSide = toggled("tradesPerSide", "a whole number from 1 to 100", (n) => Number.isInteger(n) && n >= 1 && n <= 100);
  const maxTrades = toggled("maxTrades", "a whole number from 1 to 100", (n) => Number.isInteger(n) && n >= 1 && n <= 100);
  const positive = (n) => Number.isFinite(n) && n > 0;
  const pointEntry = toggled("pointEntry", "points above 0", positive);
  const pointExit = toggled("pointExit", "points above 0", positive);
  let trailing = null;
  const t = pick("trailing");
  if (!t || typeof t !== "object" || typeof t.enabled !== "boolean") errors.push("options.trailing.enabled must be true or false");
  else if (t.enabled) {
    trailing = { start: Number(t.start), points: Number(t.points) };
    if (!positive(trailing.start)) errors.push("options.trailing.start must be points above 0");
    if (!positive(trailing.points)) errors.push("options.trailing.points must be points above 0");
  }
  if (typeof pick("retest") !== "boolean") errors.push("options.retest must be true or false");
  const retest = pick("retest") === true && pointEntry === null; // point entry replaces the retest
  const { supertrend, ema, secondEntryAboveOpen } = parseConfirm(pick, errors);
  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return { ...day, supertrend, ema, secondEntryAboveOpen, pointEntry, pointExit, trailing, retest, entryTimeframe, exitTimeframe, mode, slType, strikeMode, strikeOffset, ltpMode, ltpValue, tradeTarget, tradeSl, tradesPerSide, maxTrades };
}

export const validateVasOptions = (options) => {
  vasRules(options);
};

// =========================
// ONE DAY SIMULATION
// =========================

class VasDaySim {
  static needsIndex = true;
  static needsPrev = false;
  static gold = true; // reads its clock and contract from ctx.market, so it also runs on gold

  constructor(day, todayData, prevData, indexBars, ctx) {
    this.day = day;
    this.mk = ctx?.market || NIFTY_MARKET;
    this.rules = vasRules(ctx?.options);
    this.rules.lotSize = this.mk.lotSize; // day limits in money use the contract size
    if (this.mk.gold) {
      this.rules.strikeMode = "offset"; // gold has no strikes: the one series answers to any
      this.rules.moneySymbol = this.mk.symbol;
    }
    this.lots = this.mk.lots ?? LOTS;
    this.name = this.mk.gold ? "Gold" : "NIFTY";
    this.refTime = toHHMM(toMin(this.mk.open) + REF_BARS - 1); // last minute of the first 5-minute candle
    this.firstFill = toHHMM(toMin(this.mk.open) + REF_BARS + 1); // earliest entry fill (a candle must close after the lines exist)
    this.firstTick = toHHMM(toMin(this.mk.open) + REF_BARS); // earliest tick entry (the lines exist from here)
    this.data = todayData;
    this.index = indexBars || {};
    this.confirming = this.rules.supertrend !== null || this.rules.ema !== null;
    this.history = ctx?.history || [];
    this.conf = null; // index mode: the confirmations of the index chart
    this.dayOpenIdx = this.index[this.mk.open]?.[0];
    if (this.confirming && this.rules.mode === "index") {
      this.conf = new Confirm(this.rules);
      for (const d of this.history) for (const c of buildCandles(d.bars, this.rules.entryTimeframe, this.mk.open, this.mk.dataEnd)) this.conf.push(c);
    }
    this.legs = { CE: this.initLeg("CE"), PE: this.initLeg("PE") };
    this.dayClosed = false;
    this.closeReason = null;
    this.trades = [];
    this.events = [];
    this.now = null;
    this.atm = null;
    this.spotAtSelect = null;
    this.entries = 0;
    this.sideEntries = { CE: 0, PE: 0 };
    this.logged = new Set();
    this.lines = null; // index mode: lines of the NIFTY
    this.ix = { bucket: null, candle: null };
    this.ixx = { bucket: null, candle: null };
  }

  initLeg(name) {
    return {
      name, strike: null, strikesUsed: [], levels: null, firstLevels: null, bars: null,
      track: { bucket: null, candle: null }, xtrack: { bucket: null, candle: null },
      pnl: 0, pts: 0, ltp: 0, lot: this.lots, position: false, entryPrice: null, entryTime: null, entryReason: null,
      targetLevel: null, slLevel: null, entryLevel: null,
      armed: true, // a candle close beyond the line is allowed to enter (after an exit: needs a close back behind the line first)
      entries: 0,
      dayOpen: null, // option mode: the option's open of the day
      conf: this.confirming && this.rules.mode === "option" ? new Confirm(this.rules) : null,
      waiting: false, // retest: a candle closed beyond the line, waiting for price to come back to it
      ref: null, // price of the deciding chart at the entry (option price, or NIFTY in index mode)
      best: 0, // most points of profit seen on that chart since the entry
      tradingDisabled: false,
    };
  }

  log(type, msg, extra = {}) {
    this.events.push({ time: this.now, type, message: msg, ...extra });
  }

  once(key, type, msg, extra) {
    if (this.logged.has(key)) return;
    this.logged.add(key);
    this.log(type, msg, extra);
  }

  // ---------- setup ----------

  /** the lines of a chart: ENTRY = rounded close of the first 5-minute candle; null when the candle is missing */
  linesOf(bars, closeIdx) {
    let row = bars?.[this.refTime];
    if (!row) {
      for (let m = toMin(this.refTime) - 1; m >= toMin(this.mk.open) && !row; m--) row = bars?.[toHHMM(m)];
    }
    if (!row) return null;
    const entry = Math.round(row[closeIdx]);
    const { tradeTarget: tp, tradeSl: sl } = this.rules;
    return { entry, target: tp === null ? null : entry + tp, sl: sl === null ? null : entry - sl, peTarget: tp === null ? null : entry - tp, peSl: sl === null ? null : entry + sl };
  }

  pickByLtp(side, atTime, field) {
    const { ltpMode, ltpValue } = this.rules;
    const rows = [];
    for (const [strike, bars] of this.data[side]) {
      const v = bars?.[atTime]?.[field];
      if (v > 0) rows.push([strike, v]);
    }
    const pool = ltpMode === "above" ? rows.filter((x) => x[1] >= ltpValue) : ltpMode === "below" ? rows.filter((x) => x[1] <= ltpValue) : rows;
    pool.sort((a, b) => a[0] - b[0]);
    pool.sort((a, b) => Math.abs(a[1] - ltpValue) - Math.abs(b[1] - ltpValue));
    return pool.length ? pool[0][0] : null;
  }

  strikeFor(side, spot) {
    if (this.mk.gold) return this.data[side].keys().next().value; // the one series
    const n = this.rules.strikeOffset;
    const atm = Math.round(spot / STRIKE_STEP) * STRIKE_STEP;
    return side === "CE" ? atm - n * STRIKE_STEP : atm + n * STRIKE_STEP; // ITM: CE below ATM, PE above
  }

  select() {
    let spot = this.index?.[this.mk.open]?.[3];
    if (!spot) {
      spot = this.data.spot?.[this.mk.open];
      if (spot) this.log("WARN", `${this.name} index ${this.mk.open} candle missing, ATM taken from the options feed spot`);
    }
    if (this.rules.mode === "index") {
      this.lines = this.linesOf(this.index, 3);
      if (!this.lines) return `no ${this.name} candle in the first 5 minutes to draw the lines from`;
      this.log("SELECT", `${this.name} ENTRY ${this.lines.entry} | TGT ${this.lines.target ?? "off"} | SL ${this.lines.sl ?? "off"}`, { levels: this.lines });
      return null;
    }
    if (!spot) return `no ${this.name} price at ${this.mk.open} to pick the ATM strike`;
    this.spotAtSelect = round(spot);
    this.atm = Math.round(spot / STRIKE_STEP) * STRIKE_STEP;
    for (const side of ["CE", "PE"]) {
      const leg = this.legs[side];
      const strike = this.rules.strikeMode === "ltp" ? this.pickByLtp(side, this.mk.open, 3) : this.strikeFor(side, spot);
      if (strike === null) return `no ${side} strike with a premium ${this.rules.ltpMode === "nearest" ? "near" : this.rules.ltpMode} ${this.rules.ltpValue} at ${this.mk.open}`;
      const bars = this.data[side].get(strike);
      if (!bars) return `no ${side} ${strike} data today`;
      if (!bars[this.mk.open]) return `no ${side} ${strike} candle at ${this.mk.open}, the first candle is unknown`;
      leg.strike = strike;
      leg.strikesUsed.push(strike);
      leg.bars = bars;
      leg.levels = this.linesOf(bars, 3);
      leg.dayOpen = bars[this.mk.open][0];
      leg.firstLevels = [["ENTRY", leg.levels.entry], ["TGT", leg.levels.target], ["SL", leg.levels.sl]].filter((x) => x[1] !== null);
      this.log("SELECT", `${side} ${strike} | ENTRY ${leg.levels.entry} | TGT ${leg.levels.target ?? "off"} | SL ${leg.levels.sl ?? "off"}`, { side, strike, levels: leg.levels });
    }
    return null;
  }

  // ---------- orders ----------

  /** target / SL levels of a side's trade (in the units of the chart that decides: option price or NIFTY points) */
  levelsFor(side, L) {
    return side === "PE" && this.rules.mode === "index" ? { target: L.peTarget, sl: L.peSl } : { target: L.target, sl: L.sl };
  }

  open(leg, price, why, L, ref) {
    const { maxTrades, tradesPerSide } = this.rules;
    if (maxTrades !== null && this.entries >= maxTrades) {
      this.once("max", "SKIP", `${leg.name} entry skipped: the day's ${maxTrades} trade(s) are used up`, { side: leg.name });
      return false;
    }
    if (tradesPerSide !== null && this.sideEntries[leg.name] >= tradesPerSide) {
      this.once(`side${leg.name}`, "SKIP", `${leg.name} entry skipped: ${tradesPerSide} trade(s) on this side are used up`, { side: leg.name });
      return false;
    }
    this.entries += 1;
    leg.entries += 1;
    this.sideEntries[leg.name] += 1;
    const lv = this.levelsFor(leg.name, L);
    leg.position = true;
    leg.entryPrice = price;
    leg.entryTime = this.now;
    leg.entryReason = why;
    leg.entryLevel = L.entry;
    leg.armed = false;
    leg.waiting = false;
    leg.ref = ref;
    leg.best = 0;
    leg.ltp = price;
    leg.targetLevel = lv.target;
    leg.slLevel = lv.sl;
    this.log("ENTRY", `BUY ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${why}`, { side: leg.name, strike: leg.strike, price: round(price) });
    return true;
  }

  exit(leg, price, reason, kind) {
    const cost = spreadCost(this.mk, leg.lot); // the broker's spread, charged once per trade (0 when off)
    const pnl = (price - leg.entryPrice) * this.mk.lotSize * leg.lot - cost;
    leg.pnl += pnl;
    leg.pts += price - leg.entryPrice;
    this.trades.push({
      side: leg.name,
      strike: leg.strike,
      lot: leg.lot,
      quantity: leg.lot * this.mk.lotSize,
      entryTime: leg.entryTime,
      entryPrice: round(leg.entryPrice),
      exitTime: this.now,
      exitPrice: round(price),
      pivot: `VAS_ENTRY ${leg.entryLevel}`,
      levelPrice: leg.entryLevel,
      targetPrice: leg.targetLevel,
      slPrice: leg.slLevel,
      entryType: "CANDLE",
      entryReason: leg.entryReason,
      exitReason: reason,
      exitType: kind,
      points: round(price - leg.entryPrice),
      ...(cost ? { cost: round(cost) } : {}),
      pnl: round(pnl),
      sidePnlAfter: round(leg.pnl),
    });
    this.log("EXIT", `EXIT ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${reason} | ${pnl.toFixed(0)}`, { side: leg.name, strike: leg.strike, price: round(price), pnl: round(pnl), exitType: kind });
    leg.position = false;
    // tick entries: only a candle close behind the line AFTER the exit re-arms the side (else it would buy again at once)
    if (this.rules.pointEntry !== null || this.rules.retest) {
      leg.armed = false;
      leg.waiting = false;
    }
    leg.entryPrice = null;
    leg.entryTime = null;
    leg.targetLevel = null;
    leg.slLevel = null;
    if (this.rules.mode === "index") leg.bars = null;
  }

  squareOffAll(reason, kind) {
    for (const leg of Object.values(this.legs)) {
      if (leg.position) this.exit(leg, leg.ltp, reason, kind);
      leg.tradingDisabled = true;
    }
    this.dayClosed = true;
    this.closeReason = reason;
  }

  checkDay() {
    const hit = limitHit(this.rules, this.legs);
    if (hit) {
      this.log("MTM", `${hit.kind === "DAY_SL" ? "DAY SL" : "DAY TARGET"} HIT (${hit.total.toFixed(2)})`);
      this.squareOffAll(hit.reason, hit.kind);
    }
  }

  // ---------- signals ----------

  /** feeds one candle track; returns the candle that just completed (the first bar of a new slot) or null */
  feed(track, hhmm, bar, tf) {
    const [o, h, l, c] = bar;
    const bucket = bucketOf(hhmm, tf, this.mk.open);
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

  /** the entry confirmations: every selected indicator on the side (sign +1 buy / -1 sell) */
  confirmed(conf, sign) {
    return !conf || conf.agrees(sign);
  }

  /** "second entry above the day open": later entries of a leg need the chart price on the right side of the day open */
  aboveOpen(leg, sign, price, dayOpen) {
    return !this.rules.secondEntryAboveOpen || leg.entries < 1 || dayOpen === null || dayOpen === undefined || sign * (price - dayOpen) > 0;
  }

  confText(conf) {
    return conf ? ` | ${conf.label()} confirm` : "";
  }

  canEnter() {
    return !this.dayClosed && this.now >= this.firstFill && this.now < this.mk.tradeEnd;
  }

  /** option mode: an ENTRY-timeframe candle of the option closed; the entry fills at the open of the minute after it */
  onOptionCandle(leg, candle) {
    const { entry } = leg.levels;
    const c = candle.close;
    leg.conf?.push(candle);
    if (c <= entry) {
      leg.armed = true;
      leg.waiting = false;
    }
    if (this.rules.pointEntry !== null) return; // entries come from ticks
    if (leg.position || !leg.armed || leg.tradingDisabled || !this.canEnter() || !(c > entry)) return;
    if (!this.confirmed(leg.conf, 1) || !this.aboveOpen(leg, 1, c, leg.dayOpen)) return;
    if (this.rules.retest) {
      if (!leg.waiting) this.log("SIGNAL", `${leg.name} ${this.rules.entryTimeframe}-min close ${round(c)} > ENTRY ${entry}, waiting for the retest`, { side: leg.name });
      leg.waiting = true;
      return;
    }
    const bar = leg.bars?.[this.now];
    if (!bar) return;
    this.open(leg, bar[0], `${this.rules.entryTimeframe}-min close ${round(c)} > ENTRY ${entry}${this.confText(leg.conf)}`, leg.levels, bar[0]);
  }

  /** an EXIT-timeframe candle of the deciding chart closed: close based SL / trailing SL */
  onExitCandle(leg, candle) {
    if (!leg.position || this.dayClosed || this.rules.slType !== "close") return;
    const d = this.dirFor(leg);
    const stop = this.stopOf(leg, "close");
    if (!stop || !(d * candle.close < stop.v)) return;
    const bar = leg.bars?.[this.now];
    const chart = this.rules.mode === "index" ? `${this.name} ` : "";
    this.exit(leg, bar ? bar[0] : leg.ltp, `${chart}${this.rules.exitTimeframe}-min close ${round(candle.close)} ${d > 0 ? "<" : ">"} ${stop.label} ${round(d * stop.v)}`, stop.kind);
    this.checkDay();
  }

  /** index mode: an ENTRY-timeframe NIFTY candle closed */
  onIndexCandle(candle) {
    const L = this.lines;
    const c = candle.close;
    this.conf?.push(candle);
    this.legs.CE.armed = this.legs.CE.armed || c <= L.entry;
    this.legs.PE.armed = this.legs.PE.armed || c >= L.entry;
    if (c <= L.entry) this.legs.CE.waiting = false;
    if (c >= L.entry) this.legs.PE.waiting = false;
    if (this.rules.pointEntry !== null) return; // entries come from ticks
    if (!this.canEnter() || Object.values(this.legs).some((l) => l.position)) return;
    const side = c > L.entry && this.legs.CE.armed ? "CE" : c < L.entry && this.legs.PE.armed ? "PE" : null;
    if (!side) return;
    const leg = this.legs[side];
    if (leg.tradingDisabled) return;
    if (!this.confirmed(this.conf, side === "CE" ? 1 : -1) || !this.aboveOpen(leg, side === "CE" ? 1 : -1, c, this.dayOpenIdx)) return;
    const why = `${this.name} ${this.rules.entryTimeframe}-min close ${round(c)} ${side === "CE" ? ">" : "<"} ENTRY ${L.entry}${this.confText(this.conf)}`;
    if (this.rules.retest) {
      if (!leg.waiting) this.log("SIGNAL", `${why}, waiting for the retest`, { side });
      leg.waiting = true;
      return;
    }
    const pick = this.contractFor(side, c);
    const bar = pick.bars?.[this.now];
    if (!bar) {
      this.log("SKIP", `${side} signal skipped: no ${side} ${pick.strike ?? "strike"} price at ${this.now}`, { side });
      return;
    }
    this.openContract(leg, pick, bar[0], why, this.index[this.now][0]);
  }

  /** index mode: the option to buy for a signal at NIFTY price `spot` */
  contractFor(side, spot) {
    const strike = this.rules.strikeMode === "ltp" ? this.pickByLtp(side, this.now, 0) : this.strikeFor(side, spot);
    return { strike, bars: strike === null ? null : this.data[side].get(strike) };
  }

  openContract(leg, { strike, bars }, price, why, ref) {
    leg.strike = strike;
    leg.bars = bars;
    if (!this.open(leg, price, why, this.lines, ref)) {
      leg.bars = null;
      return false;
    }
    leg.strikesUsed.push(strike);
    return true;
  }

  // ---------- positions and tick entries ----------
  // Prices of the deciding chart (the option itself, or NIFTY in index mode) are handled as d * price, d = -1 for an index PE,
  // so "higher is better" holds for every position.

  dirFor(leg) {
    return this.rules.mode === "index" && leg.name === "PE" ? -1 : 1;
  }

  /** the binding (highest) stop of a position: SL line, trailing SL, point exit; how = "tick" | "close" */
  stopOf(leg, how) {
    const d = this.dirFor(leg);
    const { slType, trailing, pointExit } = this.rules;
    const stops = [];
    if (slType === how) {
      if (leg.slLevel !== null) stops.push({ v: d * leg.slLevel, kind: "SL", label: "SL" });
      if (trailing && leg.best >= trailing.start - 1e-9) {
        const lock = trailing.start - trailing.points + Math.floor((leg.best - trailing.start + 1e-9) / trailing.points) * trailing.points;
        stops.push({ v: d * leg.ref + lock, kind: "TRAIL", label: "trailing SL" });
      }
    }
    if (how === "tick" && pointExit !== null) stops.push({ v: d * leg.entryLevel - pointExit, kind: "SL", label: "point exit" });
    return stops.sort((a, b) => b.v - a.v)[0] || null;
  }

  checkDay() {
    const hit = limitHit(this.rules, this.legs);
    if (hit) {
      this.log("MTM", `${hit.kind === "DAY_SL" ? "DAY SL" : "DAY TARGET"} HIT (${hit.total.toFixed(2)})`);
      this.squareOffAll(hit.reason, hit.kind);
    }
  }

  /**
   * One minute as two matching paths: P = the deciding chart (O-L-H-C / O-H-L-C), Q = the option over the same steps (the same
   * path in option mode; in index mode mirrored for a PE). A point is (segment i, fraction f).
   */
  paths(leg, bar, ib) {
    const order = (b, lowFirst) => (lowFirst ? [b[0], b[2], b[1], b[3]] : [b[0], b[1], b[2], b[3]]);
    if (this.rules.mode === "option") {
      const P = order(bar, bar[3] >= bar[0]);
      return { P, Q: P };
    }
    const lowFirst = ib[3] >= ib[0];
    return { P: order(ib, lowFirst), Q: bar ? order(bar, leg.name === "CE" ? lowFirst : !lowFirst) : null };
  }

  static at(path, i, f) {
    return path[i] + f * (path[i + 1] - path[i]);
  }

  /** follows an open position along the minute from point (i0, f0): target, tick stops and day limits, whichever comes first */
  follow(leg, P, Q, i0, f0) {
    const d = this.dirFor(leg);
    const price = (i, f) => (Q ? round(VasDaySim.at(Q, i, f), 4) : leg.ltp);
    const stopOut = (stop, at) => this.exit(leg, at, `${this.rules.mode === "index" ? `${this.name} touched ` : ""}${stop.label} ${round(d * stop.v)}${this.rules.mode === "index" ? "" : ` hit (tick ${at.toFixed(2)})`}`, stop.kind);
    const targetOut = (at) => this.exit(leg, at, this.rules.mode === "index" ? `${this.name} reached target ${leg.targetLevel}` : `target ${leg.targetLevel} reached (tick ${at.toFixed(2)})`, "TARGET");
    const target = leg.targetLevel === null ? null : d * leg.targetLevel;
    const see = (s) => {
      leg.best = Math.max(leg.best, s - d * leg.ref);
    };

    // the starting point itself (a gap through a level fills at the price there)
    const s0 = d * VasDaySim.at(P, i0, f0);
    leg.ltp = price(i0, f0);
    const stop0 = this.stopOf(leg, "tick");
    if (target !== null && s0 >= target - 1e-9) targetOut(leg.ltp);
    else if (stop0 && s0 <= stop0.v + 1e-9) stopOut(stop0, leg.ltp);
    else see(s0);
    this.checkDay();

    for (let i = i0; i < 3 && leg.position && !this.dayClosed; i++) {
      const from = i === i0 ? f0 : 0;
      const a = d * P[i];
      const b = d * P[i + 1];
      const events = [];
      const add = (frac, run) => {
        if (frac > from + 1e-12 && frac <= 1 + 1e-12) events.push({ frac: Math.min(frac, 1), run });
      };
      if (target !== null && b > a && b >= target - 1e-9) add((target - a) / (b - a), () => targetOut(price(i, Math.min((target - a) / (b - a), 1))));
      const stop = this.stopOf(leg, "tick");
      if (stop && b < a && b <= stop.v + 1e-9) add((a - stop.v) / (a - b), () => stopOut(stop, price(i, Math.min((a - stop.v) / (a - b), 1))));
      if (Q && Q[i + 1] !== Q[i]) {
        for (const level of limitLevels(this.rules, this.legs, leg)) {
          const frac = (level - Q[i]) / (Q[i + 1] - Q[i]);
          add(frac, () => {
            leg.ltp = round(level, 4);
            this.checkDay();
          });
        }
      }
      events.sort((x, y) => x.frac - y.frac);
      for (const e of events) {
        if (!leg.position || this.dayClosed) break;
        e.run();
        this.checkDay();
      }
      if (leg.position && !this.dayClosed) {
        see(b);
        leg.ltp = price(i, 1);
        this.checkDay();
      }
    }
  }

  /** first point of the path where d * price reaches `level` from the given direction (up: at or above it) */
  static reach(P, d, level, up) {
    const hit = (s) => (up ? s >= level - 1e-9 : s <= level + 1e-9);
    if (hit(d * P[0])) return { i: 0, f: 0 };
    for (let i = 0; i < 3; i++) {
      const a = d * P[i];
      const b = d * P[i + 1];
      if (!hit(a) && hit(b)) return { i, f: Math.min((level - a) / (b - a), 1) };
    }
    return null;
  }

  /** point entry / retest: the tick entry of this minute, if any; then follows the new position through the rest of it */
  tickEntry(hhmm) {
    const { pointEntry, retest, mode } = this.rules;
    if ((pointEntry === null && !retest) || this.dayClosed || hhmm < this.firstTick || hhmm >= this.mk.tradeEnd) return;
    const index = mode === "index";
    if (index && Object.values(this.legs).some((l) => l.position)) return;
    const ib = index ? this.index[hhmm] : null;
    if (index && !ib) return;
    const found = [];
    for (const leg of Object.values(this.legs)) {
      if (leg.position || leg.tradingDisabled || !leg.armed || (retest && !leg.waiting)) continue;
      const bar = index ? null : leg.bars?.[hhmm];
      if (!index && !bar) continue;
      const L = index ? this.lines : leg.levels;
      const d = this.dirFor(leg);
      const P = this.paths(leg, bar, ib).P;
      const level = retest ? d * L.entry : d * L.entry + pointEntry;
      const point = VasDaySim.reach(P, d, level, !retest);
      if (point && !retest) {
        // the signal of a retest was checked at its candle close; a point entry is checked now (last closed candle)
        const conf = index ? this.conf : leg.conf;
        const price = d * level;
        if (!this.confirmed(conf, d) || !this.aboveOpen(leg, d, price, index ? this.dayOpenIdx : leg.dayOpen)) continue;
      }
      if (point) found.push({ leg, L, P, point, level: round(d * level, 4) });
    }
    found.sort((a, b) => a.point.i - b.point.i || a.point.f - b.point.f);
    for (const { leg, L, P, point, level } of found) {
      const ref = round(VasDaySim.at(P, point.i, point.f), 4);
      const what = `${retest ? `retest of ENTRY ${L.entry}` : `${pointEntry} points beyond ENTRY ${L.entry}`}${this.confText(index ? this.conf : leg.conf)}`;
      let Q;
      if (index) {
        const pick = this.contractFor(leg.name, level);
        const bar = pick.bars?.[hhmm];
        if (!bar) {
          this.once(`nobar${leg.name}${hhmm}`, "SKIP", `${leg.name} entry skipped: no ${leg.name} ${pick.strike ?? "strike"} price at ${hhmm}`, { side: leg.name });
          continue;
        }
        leg.bars = pick.bars;
        Q = this.paths(leg, bar, ib).Q;
        if (!this.openContract(leg, pick, round(VasDaySim.at(Q, point.i, point.f), 4), `${this.name} ${what}`, ref)) continue;
      } else {
        Q = P;
        if (!this.open(leg, ref, what, L, ref)) continue;
      }
      this.follow(leg, P, Q, point.i, point.f);
      if (index) return; // one position at a time
    }
  }

  runPosition(leg, hhmm) {
    const bar = leg.bars?.[hhmm];
    if (hhmm >= this.mk.tradeEnd) {
      if (!this.dayClosed) this.exit(leg, bar ? bar[0] : leg.ltp, `TIME EXIT ${this.mk.tradeEnd}`, "FORCE");
      leg.tradingDisabled = true;
      return;
    }
    const ib = this.rules.mode === "index" ? this.index[hhmm] : null;
    if (this.rules.mode === "index" && !ib) return;
    if (this.rules.mode === "option" && !bar) return;
    const { P, Q } = this.paths(leg, bar, ib);
    this.follow(leg, P, Q, 0, 0);
  }

  run() {
    this.now = this.mk.select;
    const err = this.select();
    if (err) return err;
    const { entryTimeframe: etf, exitTimeframe: xtf } = this.rules;

    for (const hhmm of minutesBetween(this.mk.open, this.mk.dataEnd)) {
      this.now = hhmm;
      if (this.rules.mode === "index") {
        const ib = this.index[hhmm];
        if (ib) {
          const closedX = this.feed(this.ixx, hhmm, ib, xtf);
          const closedE = this.feed(this.ix, hhmm, ib, etf);
          if (closedX) for (const leg of Object.values(this.legs)) this.onExitCandle(leg, closedX);
          if (closedE) this.onIndexCandle(closedE);
        }
      } else {
        for (const side of ["CE", "PE"]) {
          const leg = this.legs[side];
          const bar = leg.bars[hhmm];
          if (!bar) continue;
          const closedX = this.feed(leg.xtrack, hhmm, bar, xtf);
          const closedE = this.feed(leg.track, hhmm, bar, etf);
          if (closedX) this.onExitCandle(leg, closedX);
          if (closedE) this.onOptionCandle(leg, closedE);
          if (hhmm === this.mk.open) leg.ltp = bar[3];
        }
      }
      // index mode, one position at a time: no tick entry in a minute that started with a position
      const busy = this.rules.mode === "index" && Object.values(this.legs).some((l) => l.position);
      for (const side of ["CE", "PE"]) {
        const leg = this.legs[side];
        if (leg.position) this.runPosition(leg, hhmm);
        else if (hhmm >= this.mk.tradeEnd) leg.tradingDisabled = true;
        if (this.dayClosed) break;
      }
      if (this.dayClosed) break;
      if (!busy) this.tickEntry(hhmm);
      if (this.dayClosed) break;
    }
    if (!this.dayClosed) this.squareOffAll(`TIME EXIT ${this.mk.tradeEnd}`, "FORCE");
    return null;
  }

  // ---------- report ----------

  indexIndicatorLines() {
    if (!this.confirming) return [];
    const tf = this.rules.entryTimeframe;
    const past = this.history.flatMap((d) => buildCandles(d.bars, tf, this.mk.open, this.mk.dataEnd));
    const today = buildCandles(this.index, tf, this.mk.open, this.mk.dataEnd);
    return confirmLines(this.rules, [...past, ...today], past.length);
  }

  dayExtras() {
    const { entryTimeframe: tf, mode } = this.rules;
    const charts = [];
    let levels;
    const lvl = (L, pe, pre = "") => [
      { name: `ENTRY ${L.entry}`, value: L.entry, color: "#f08c00" },
      ...(L.target === null ? [] : [{ name: `${pre}TGT ${pe ? L.peTarget : L.target}`, value: pe ? L.peTarget : L.target, color: "#2f9e44", ...(pe ? { dash: "4 4" } : {}) }]),
      ...(L.sl === null ? [] : [{ name: `${pre}SL ${pe ? L.peSl : L.sl}`, value: pe ? L.peSl : L.sl, color: "#e03131", ...(pe ? { dash: "4 4" } : {}) }]),
    ];
    if (mode === "index") {
      const L = this.lines;
      levels = { index: L };
      charts.push(
        indexChart({
          title: `${this.name} ${tf}-min · VAS lines`,
          subtitle: "orange = ENTRY (a close above buys a CE, below buys a PE), solid = CE target / SL, dashed = PE target / SL; the trades are options",
          tf,
          rows: aggregateBars(this.index, tf, this.mk.open, this.mk.dataEnd),
          levels: [...lvl(L, false, "CE "), ...lvl(L, true, "PE ").slice(1)],
          markers: indexMarkers(this.trades),
        }),
        ...optionTradeCharts(this.data, this.trades, tf, this.mk)
      );
      charts[0].lines = this.indexIndicatorLines();
    } else {
      levels = { CE: this.legs.CE.levels, PE: this.legs.PE.levels };
      const IL = this.linesOf(this.index, 3);
      if (IL) {
        // the index chart with its own lines, for reference (the trades are on the option charts)
        charts.push(
          indexChart({
            title: `${this.name} ${tf}-min · VAS lines (reference)`,
            subtitle: `${this.name} chart with the lines of its own first 5-minute candle; the entries are taken on the option charts`,
            tf,
            rows: aggregateBars(this.index, tf, this.mk.open, this.mk.dataEnd),
            levels: [...lvl(IL, false, "CE "), ...lvl(IL, true, "PE ").slice(1)],
            markers: indexMarkers(this.trades),
          })
        );
      }
      for (const side of ["CE", "PE"]) {
        const leg = this.legs[side];
        if (!leg.strike) continue;
        charts.push({
          id: `${side}-vas`,
          title: this.mk.gold ? `${side === "CE" ? "Gold (buy side)" : "Gold mirrored (sell side)"} · ${tf}-min · VAS lines` : `${side} ${leg.strike} · ${tf}-min · VAS lines`,
          subtitle: "orange = ENTRY (a candle closing above it buys), green = target, red = SL",
          tf,
          candles: cleanCandles(aggregateBars(leg.bars, tf, this.mk.open, this.mk.dataEnd)),
          lines: confirmLines(this.rules, buildCandles(leg.bars, tf, this.mk.open, this.mk.dataEnd), 0),
          levels: lvl(leg.levels, false),
          markers: optionMarkers(this.trades.filter((t) => t.side === side)),
        });
      }
    }
    return this.mk.gold ? { levels, charts } : { atmStrike: this.atm, strikes: { CE: this.legs.CE.strike, PE: this.legs.PE.strike }, niftyAtSelect: this.spotAtSelect, levels, charts };
  }
}

// =========================
// RUNNER
// =========================

export async function runVasLevelsBacktest(input) {
  const rules = vasRules(input.options);

  const mk = input.mk || NIFTY_MARKET;
  const inr = (x) => money(x, mk);
  const unit = mk.gold ? "price points" : "points";
  const assemble = (run) => {
    const ok = run.days.filter((d) => d.status === "ok");
    for (const d of ok) {
      d.targetExits = d.trades.filter((t) => t.exitType === "TARGET").length;
      d.slExits = d.trades.filter((t) => t.exitType === "SL").length;
      d.trailExits = d.trades.filter((t) => t.exitType === "TRAIL").length;
    }
    const sum = summarize(run.days, mk.lots ?? LOTS, mk);
    let analysis = ["No traded days in this range."];
    let summary = null;
    if (sum) {
      const { trades, head, tail } = sum;
      summary = { ...sum.summary };
      delete summary.byPivot;
      summary.dayLimits = {
        target: ok.filter((d) => /^MTM \+/.test(d.closeReason)).length,
        loss: ok.filter((d) => /^MTM -/.test(d.closeReason)).length,
      };
      analysis = [...head];
      if (trades.length) {
        const by = (k) => trades.filter((t) => t.exitType === k);
        const net = (a) => inr(a.reduce((x, t) => x + t.pnl, 0));
        analysis.push(`${trades.length} trades: ${by("TARGET").length} hit the target (net ${net(by("TARGET"))}), ${by("SL").length} hit the stop loss (net ${net(by("SL"))}), ${rules.trailing ? `${by("TRAIL").length} on the trailing SL (net ${net(by("TRAIL"))}), ` : ""}${by("FORCE").length} squared off at ${mk.tradeEnd} (net ${net(by("FORCE"))}). Avg win ${inr(summary.avgWin)} vs avg loss ${inr(summary.avgLoss)}.`);
        if (rules.dayTarget !== null || rules.daySl !== null) {
          analysis.push(`Day limits (${rules.limitUnit}): ${summary.dayLimits.target} day(s) ended on the day target (net ${net(by("DAY_TARGET"))}), ${summary.dayLimits.loss} on the day SL (net ${net(by("DAY_SL"))}).`);
        }
      }
      analysis.push(...tail.filter((x) => !x.startsWith("Best pivot")));
    }
    const index = rules.mode === "index";
    const chart = mk.gold ? "gold" : "NIFTY";
    return {
      success: run.success,
      strategy: "nifty_vas_levels_strategy",
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: mk.lotSize,
        lots: mk.lots ?? LOTS,
        ...(mk.gold ? { market: mk.label, currency: mk.currency, window: `${mk.open} - ${mk.tradeEnd} ${mk.tz || "UTC"}`, spreadCost: mk.spread > 0 ? `${mk.spread} points per trade` : "off" } : {}),
        mode: mk.gold ? (index ? "index based: gold candles decide, the trade is gold (BUY above / SELL below)" : "price based: each side (BUY gold, SELL = mirrored gold) on its own chart") : index ? "index based: NIFTY candles decide, options are traded" : "option based: each option on its own chart",
        entryCandleMinutes: rules.entryTimeframe,
        exitCandleMinutes: rules.exitTimeframe,
        lines: `ENTRY = close of the first 5-minute candle of the ${index ? chart : mk.gold ? "side" : "option"} (${mk.open}-${toHHMM(toMin(mk.open) + REF_BARS)}) rounded, TGT = ENTRY + target, SL = ENTRY - SL`,
        entry: rules.pointEntry !== null ? `tick ${rules.pointEntry} points beyond ENTRY` : rules.retest ? `a ${rules.entryTimeframe}-min close beyond ENTRY, then a tick back at the ENTRY line (retest)` : index ? `a ${rules.entryTimeframe}-min ${chart} close above ENTRY buys ${mk.gold ? "" : "a CE"}, below ENTRY ${mk.gold ? "sells" : "buys a PE"} (one position at a time)` : `a ${rules.entryTimeframe}-min close of the option above its ENTRY buys it`,
        strike: mk.gold ? "not used (gold has no strikes)" : rules.strikeMode === "ltp"
          ? `strike whose premium is ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}, ${index ? "picked at the entry" : "fixed all day"}`
          : `${strikeLabel(rules.strikeOffset)}, ${index ? "picked at the entry from the NIFTY candle close" : `from the NIFTY ${mk.open} 1-min close, fixed all day`}`,
        tradeTarget: rules.tradeTarget === null ? "off" : `${rules.tradeTarget} ${index ? `${chart} points (tick)` : `${unit} on the ${mk.gold ? "price" : "option"} (tick)`}`,
        tradeSl: rules.tradeSl === null ? "off" : `${rules.tradeSl} ${index ? `${chart} points` : unit}, ${rules.slType === "close" ? `${rules.exitTimeframe}-min candle close beyond the SL line` : "tick at the SL line"}`,
        confirmation: rules.supertrend || rules.ema ? `${[rules.ema ? (rules.ema.mode === "single" ? `EMA ${rules.ema.period} (close above it)` : `EMA ${rules.ema.fast} above EMA ${rules.ema.slow}`) : null, rules.supertrend ? `Supertrend (${rules.supertrend.period}, ${rules.supertrend.factor}) up` : null].filter(Boolean).join(" and ")} on the ${index ? chart : "option's"} ${rules.entryTimeframe}-min chart${index ? ", warmed up on the previous days" : ", from the day's first candle"}` : "off",
        secondEntryAboveOpen: rules.secondEntryAboveOpen ? "a leg's later entries also need the price above the chart's day open (index PE: below it)" : "off",
        trailingSl: rules.trailing ? `from +${rules.trailing.start} points, steps of ${rules.trailing.points}, ${rules.slType} based` : "off",
        pointExit: rules.pointExit === null ? "off" : `tick ${rules.pointExit} points back across ENTRY`,
        tradesPerSide: rules.tradesPerSide === null ? "no limit" : rules.tradesPerSide,
        maxTrades: rules.maxTrades === null ? "no limit" : rules.maxTrades,
        rearm: "after an exit, a candle must close back at or behind the ENTRY line first",
        ...limitParams(rules),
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

  // index mode with indicators: the NIFTY chart is warmed up on the previous days
  const Sim = rules.mode === "index" && (rules.supertrend || rules.ema) ? class extends VasDaySim { static indexHistoryDays = HISTORY_DAYS; } : VasDaySim;
  const run = await runDays(input, Sim, "vas levels", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
