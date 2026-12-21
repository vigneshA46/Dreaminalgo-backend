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
 */

import { round, minutesBetween, BacktestError } from "./backtest.service.js";
import { NIFTY_MARKET, money, spreadCost } from "./market.js";
import { runDays, summarize } from "./backtestRunner.js";
import { aggregateBars, indexChart, indexMarkers, optionMarkers, optionTradeCharts, cleanCandles } from "./charts.js";
import { parseDayLimits, limitHit, limitLevels, limitParams } from "./dayLimits.js";
import { parseStrike, strikeLabel } from "./firstCandleLine.service.js";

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
  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return { ...day, entryTimeframe, exitTimeframe, mode, slType, strikeMode, strikeOffset, ltpMode, ltpValue, tradeTarget, tradeSl, tradesPerSide, maxTrades };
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
    this.data = todayData;
    this.index = indexBars || {};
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
      targetPrice: null, slPrice: null, targetLevel: null, slLevel: null, entryLevel: null,
      armed: true, // a candle close beyond the line is allowed to enter (after an exit: needs a close back behind the line first)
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

  open(leg, price, why, L) {
    const { maxTrades, tradesPerSide, mode, slType } = this.rules;
    if (maxTrades !== null && this.entries >= maxTrades) {
      this.once("max", "SKIP", `${leg.name} entry skipped: the day's ${maxTrades} trade(s) are used up`, { side: leg.name });
      return false;
    }
    if (tradesPerSide !== null && this.sideEntries[leg.name] >= tradesPerSide) {
      this.once(`side${leg.name}`, "SKIP", `${leg.name} entry skipped: ${tradesPerSide} trade(s) on this side are used up`, { side: leg.name });
      return false;
    }
    this.entries += 1;
    this.sideEntries[leg.name] += 1;
    const lv = this.levelsFor(leg.name, L);
    leg.position = true;
    leg.entryPrice = price;
    leg.entryTime = this.now;
    leg.entryReason = why;
    leg.entryLevel = L.entry;
    leg.armed = false;
    leg.ltp = price;
    leg.targetLevel = lv.target;
    leg.slLevel = lv.sl;
    // option mode: ticks on the option itself; index mode: ticks are read from the NIFTY path instead
    leg.targetPrice = mode === "option" ? lv.target : null;
    leg.slPrice = mode === "option" && slType === "tick" ? lv.sl : null;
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
    leg.entryPrice = null;
    leg.entryTime = null;
    leg.targetPrice = null;
    leg.slPrice = null;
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

  canEnter() {
    return !this.dayClosed && this.now >= this.firstFill && this.now < this.mk.tradeEnd;
  }

  /** option mode: an ENTRY-timeframe candle of the option closed; the entry fills at the open of the minute after it */
  onOptionCandle(leg, candle) {
    const { entry } = leg.levels;
    const c = candle.close;
    if (c <= entry) leg.armed = true;
    if (leg.position || !leg.armed || leg.tradingDisabled || !this.canEnter() || !(c > entry)) return;
    const bar = leg.bars?.[this.now];
    if (!bar) return;
    this.open(leg, bar[0], `${this.rules.entryTimeframe}-min close ${round(c)} > ENTRY ${entry}`, leg.levels);
  }

  /** option mode: an EXIT-timeframe candle closed (close based SL) */
  onOptionExitCandle(leg, candle) {
    if (!leg.position || this.dayClosed || this.rules.slType !== "close" || leg.slLevel === null) return;
    if (!(candle.close < leg.slLevel)) return;
    const bar = leg.bars?.[this.now];
    this.exit(leg, bar ? bar[0] : leg.ltp, `${this.rules.exitTimeframe}-min close ${round(candle.close)} < SL ${leg.slLevel}`, "SL");
    this.checkDay();
  }

  /** index mode: an ENTRY-timeframe NIFTY candle closed */
  onIndexCandle(candle) {
    const L = this.lines;
    const c = candle.close;
    this.legs.CE.armed = this.legs.CE.armed || c <= L.entry;
    this.legs.PE.armed = this.legs.PE.armed || c >= L.entry;
    if (!this.canEnter() || Object.values(this.legs).some((l) => l.position)) return;
    const side = c > L.entry && this.legs.CE.armed ? "CE" : c < L.entry && this.legs.PE.armed ? "PE" : null;
    if (!side) return;
    const leg = this.legs[side];
    if (leg.tradingDisabled) return;
    const strike = this.rules.strikeMode === "ltp" ? this.pickByLtp(side, this.now, 0) : this.strikeFor(side, c);
    const bars = strike === null ? null : this.data[side].get(strike);
    const bar = bars?.[this.now];
    if (!bar) {
      this.log("SKIP", `${side} signal skipped: no ${side} ${strike ?? "strike"} price at ${this.now}`, { side });
      return;
    }
    const why = `${this.name} ${this.rules.entryTimeframe}-min close ${round(c)} ${side === "CE" ? ">" : "<"} ENTRY ${L.entry}`;
    leg.strike = strike;
    leg.bars = bars;
    if (this.open(leg, bar[0], why, L)) leg.strikesUsed.push(strike);
    else leg.bars = null;
  }

  /** index mode: an EXIT-timeframe NIFTY candle closed (close based SL) */
  onIndexExitCandle(candle) {
    if (this.dayClosed || this.rules.slType !== "close") return;
    for (const leg of Object.values(this.legs)) {
      if (!leg.position || leg.slLevel === null) continue;
      const beyond = leg.name === "CE" ? candle.close < leg.slLevel : candle.close > leg.slLevel;
      if (!beyond) continue;
      const bar = leg.bars?.[this.now];
      this.exit(leg, bar ? bar[0] : leg.ltp, `${this.name} ${this.rules.exitTimeframe}-min close ${round(candle.close)} ${leg.name === "CE" ? "<" : ">"} SL ${leg.slLevel}`, "SL");
      this.checkDay();
    }
  }

  // ---------- positions ----------

  /** a price of the leg's option while a position is open: target, SL (option mode), day limits */
  tick(leg, price) {
    if (!leg.position || this.dayClosed) return;
    leg.ltp = price;
    if (leg.targetPrice !== null && price >= leg.targetPrice - 1e-9) {
      this.exit(leg, price, `target ${this.rules.tradeTarget} points reached (tick ${price.toFixed(2)})`, "TARGET");
    } else if (leg.slPrice !== null && price <= leg.slPrice + 1e-9) {
      this.exit(leg, price, `stop loss ${this.rules.tradeSl} points hit (tick ${price.toFixed(2)})`, "SL");
    }
    this.checkDay();
  }

  levelCandidates(leg) {
    return [leg.targetPrice, leg.slPrice, ...limitLevels(this.rules, this.legs, leg)].filter((x) => x !== null && x !== undefined);
  }

  walk(leg, a, b) {
    let cur = a;
    for (;;) {
      if (!leg.position || this.dayClosed) return;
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
      this.tick(leg, round(step, 4));
      cur = step;
      if (step === b) return;
    }
  }

  /**
   * index mode: the first of target / tick SL that the NIFTY bar reaches along its O-L-H-C / O-H-L-C path, and the option price
   * at that moment (the option bar is spread over the same path, mirrored for a PE). Returns { kind, price } or null.
   */
  indexHit(leg, ib, bar) {
    const [o, h, l, c] = ib;
    const lowFirst = c >= o;
    const P = lowFirst ? [o, l, h, c] : [o, h, l, c];
    const ce = leg.name === "CE";
    const cands = [];
    if (leg.targetLevel !== null) cands.push({ kind: "TARGET", price: leg.targetLevel, up: ce });
    if (this.rules.slType === "tick" && leg.slLevel !== null) cands.push({ kind: "SL", price: leg.slLevel, up: !ce });
    if (!cands.length) return null;
    const trig = (cd, x) => (cd.up ? x >= cd.price : x <= cd.price);
    let Q = null;
    if (bar) {
      const [oo, oh, ol, oc] = [bar[0], bar[1], bar[2], bar[3]];
      const optLowFirst = ce ? lowFirst : !lowFirst;
      Q = optLowFirst ? [oo, ol, oh, oc] : [oo, oh, ol, oc];
    }
    const at = (i, f) => (Q ? Q[i] + f * (Q[i + 1] - Q[i]) : leg.ltp);
    const start = cands.filter((cd) => trig(cd, P[0]));
    if (start.length) return { kind: start[0].kind, price: Q ? Q[0] : leg.ltp };
    for (let i = 0; i < 3; i++) {
      const a = P[i];
      const b = P[i + 1];
      const cross = cands.filter((cd) => !trig(cd, a) && trig(cd, b)).sort((x, y) => Math.abs(x.price - a) - Math.abs(y.price - a));
      if (cross.length) return { kind: cross[0].kind, price: at(i, (cross[0].price - a) / (b - a)) };
    }
    return null;
  }

  runPosition(leg, hhmm) {
    const bar = leg.bars?.[hhmm];
    if (hhmm >= this.mk.tradeEnd) {
      if (!this.dayClosed) this.exit(leg, bar ? bar[0] : leg.ltp, `TIME EXIT ${this.mk.tradeEnd}`, "FORCE");
      leg.tradingDisabled = true;
      return;
    }
    if (this.rules.mode === "index") {
      const ib = this.index[hhmm];
      const hit = ib ? this.indexHit(leg, ib, bar) : null;
      if (hit) {
        const price = round(hit.price, 4);
        leg.ltp = price;
        const sl = hit.kind === "SL";
        this.exit(leg, price, sl ? `${this.name} touched SL ${leg.slLevel}` : `${this.name} reached target ${leg.targetLevel}`, hit.kind);
        this.checkDay();
        return;
      }
    }
    if (!bar) return;
    const [o, h, l, c] = bar;
    this.tick(leg, o);
    const p = c >= o ? [o, l, h, c] : [o, h, l, c];
    for (let i = 0; i < p.length - 1; i++) this.walk(leg, p[i], p[i + 1]);
    if (leg.position) leg.ltp = c;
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
          if (closedX) this.onIndexExitCandle(closedX);
          if (closedE) this.onIndexCandle(closedE);
        }
      } else {
        for (const side of ["CE", "PE"]) {
          const leg = this.legs[side];
          const bar = leg.bars[hhmm];
          if (!bar) continue;
          const closedX = this.feed(leg.xtrack, hhmm, bar, xtf);
          const closedE = this.feed(leg.track, hhmm, bar, etf);
          if (closedX) this.onOptionExitCandle(leg, closedX);
          if (closedE) this.onOptionCandle(leg, closedE);
          if (hhmm === this.mk.open) leg.ltp = bar[3];
        }
      }
      for (const side of ["CE", "PE"]) {
        const leg = this.legs[side];
        if (leg.position) this.runPosition(leg, hhmm);
        else if (hhmm >= this.mk.tradeEnd) leg.tradingDisabled = true;
        if (this.dayClosed) break;
      }
      if (this.dayClosed) break;
    }
    if (!this.dayClosed) this.squareOffAll(`TIME EXIT ${this.mk.tradeEnd}`, "FORCE");
    return null;
  }

  // ---------- report ----------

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
    } else {
      levels = { CE: this.legs.CE.levels, PE: this.legs.PE.levels };
      for (const side of ["CE", "PE"]) {
        const leg = this.legs[side];
        if (!leg.strike) continue;
        charts.push({
          id: `${side}-vas`,
          title: this.mk.gold ? `${side === "CE" ? "Gold (buy side)" : "Gold mirrored (sell side)"} · ${tf}-min · VAS lines` : `${side} ${leg.strike} · ${tf}-min · VAS lines`,
          subtitle: "orange = ENTRY (a candle closing above it buys), green = target, red = SL",
          tf,
          candles: cleanCandles(aggregateBars(leg.bars, tf, this.mk.open, this.mk.dataEnd)),
          lines: [],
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
        analysis.push(`${trades.length} trades: ${by("TARGET").length} hit the target (net ${net(by("TARGET"))}), ${by("SL").length} hit the stop loss (net ${net(by("SL"))}), ${by("FORCE").length} squared off at ${mk.tradeEnd} (net ${net(by("FORCE"))}). Avg win ${inr(summary.avgWin)} vs avg loss ${inr(summary.avgLoss)}.`);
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
        entry: index ? `a ${rules.entryTimeframe}-min ${chart} close above ENTRY buys ${mk.gold ? "" : "a CE"}, below ENTRY ${mk.gold ? "sells" : "buys a PE"} (one position at a time)` : `a ${rules.entryTimeframe}-min close of the option above its ENTRY buys it`,
        strike: mk.gold ? "not used (gold has no strikes)" : rules.strikeMode === "ltp"
          ? `strike whose premium is ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}, ${index ? "picked at the entry" : "fixed all day"}`
          : `${strikeLabel(rules.strikeOffset)}, ${index ? "picked at the entry from the NIFTY candle close" : `from the NIFTY ${mk.open} 1-min close, fixed all day`}`,
        tradeTarget: rules.tradeTarget === null ? "off" : `${rules.tradeTarget} ${index ? `${chart} points (tick)` : `${unit} on the ${mk.gold ? "price" : "option"} (tick)`}`,
        tradeSl: rules.tradeSl === null ? "off" : `${rules.tradeSl} ${index ? `${chart} points` : unit}, ${rules.slType === "close" ? `${rules.exitTimeframe}-min candle close beyond the SL line` : "tick at the SL line"}`,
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

  const run = await runDays(input, VasDaySim, "vas levels", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
