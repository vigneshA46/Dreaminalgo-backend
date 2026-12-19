/**
 * BACKTEST — nifty_gann_levels_strategy  (Gann_levels_strategy)
 *
 * From the Gann lines of the "Sarma's Auto Trend & Option Levels" TradingView indicator:
 *   base         = the day's first price (09:15 open) of the chart the lines are drawn on
 *   GANN BULLISH = base + base x 0.01%        GANN BEARISH = base - base x 0.154%
 * Entry (candle close, 1 lot, filled at the open of the next minute):
 *   option mode: at 09:16 the strike is picked (ATM / ITM / OTM or by premium, from the NIFTY 09:15 close), CE and PE stay
 *                fixed all day. Each option has its own lines (from its own 09:15 open); a candle of that option closing
 *                ABOVE its GANN BULLISH buys that option. (The bearish line of an option is only drawn.)
 *   index mode:  lines from the NIFTY 09:15 open. A NIFTY candle closing above GANN BULLISH buys a CE, closing below GANN
 *                BEARISH buys a PE; the strike is picked at that moment. One position at a time.
 * Exit: trade target and trade SL in option points from the entry price (each can be off), day MTM target / day SL
 *       (combined CE + PE, points or rupees), square off 15:14. Max trades per day (CE and PE together).
 * Re-entry: after any exit a side enters again only once a candle has closed back at or below the bullish line (bearish
 *           line: at or above it), then closes beyond it again.
 * The Black-Scholes premium, expiry and ticker parts of the indicator are not used: the option prices come from the data.
 */

import { round, minutesBetween, LOTSIZE, TRADE_END, BacktestError } from "./backtest.service.js";
import { runDays, summarize, inr } from "./backtestRunner.js";
import { aggregateBars, indexChart, indexMarkers, optionMarkers, optionTradeCharts, cleanCandles } from "./charts.js";
import { parseDayLimits, limitHit, limitLevels, limitParams } from "./dayLimits.js";
import { parseStrike, strikeLabel } from "./firstCandleLine.service.js";

const TF_MINUTES = [1, 3, 5, 15];
const STRIKE_STEP = 50;
const SELECT_TIME = "09:15";
const LOTS = 1;
const BULL_PCT = 0.0001; // 0.01% above the open
const BEAR_PCT = 0.00154; // 0.154% below the open

const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const bucketOf = (hhmm, tf) => Math.floor((toMin(hhmm) - toMin("09:15")) / tf);
const r2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;

export const GANN_DEFAULTS = {
  timeframe: 5,
  mode: "option", // option | index
  strikeMode: "offset", // offset (ATM / ITM / OTM) | ltp
  strike: "ATM",
  ltpMode: "nearest", // nearest | above | below
  ltpValue: 100,
  tradeTarget: { enabled: true, value: 20 }, // option points above the entry
  tradeSl: { enabled: true, value: 10 }, // option points below the entry
  maxTrades: { enabled: false, value: 4 },
};

/** the two lines from a day's first price */
export const gannLines = (base) => ({ base: round(base), bullish: r2(base + base * BULL_PCT), bearish: r2(base - base * BEAR_PCT) });

/** options -> day limits + the strategy settings; throws BacktestError(400) with the messages */
export function gannRules(raw = {}) {
  const o = raw && typeof raw === "object" ? raw : {};
  const errors = [];
  const day = parseDayLimits(o, errors);
  const pick = (k) => (o[k] === undefined ? GANN_DEFAULTS[k] : o[k]);
  const timeframe = Number(pick("timeframe"));
  if (!TF_MINUTES.includes(timeframe)) errors.push("options.timeframe must be 1, 3, 5 or 15 (minutes)");
  const mode = String(pick("mode")).toLowerCase();
  if (!["option", "index"].includes(mode)) errors.push("options.mode must be option or index");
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
  const maxTrades = toggled("maxTrades", "a whole number from 1 to 100", (n) => Number.isInteger(n) && n >= 1 && n <= 100);
  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return { ...day, timeframe, mode, strikeMode, strikeOffset, ltpMode, ltpValue, tradeTarget, tradeSl, maxTrades };
}

export const validateGannOptions = (options) => {
  gannRules(options);
};

// =========================
// ONE DAY SIMULATION
// =========================

class GannDaySim {
  static needsIndex = true;
  static needsPrev = false;

  constructor(day, todayData, prevData, indexBars, ctx) {
    this.day = day;
    this.rules = gannRules(ctx?.options);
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
    this.maxLogged = false;
    this.lines = null; // index mode: lines of the NIFTY
    this.ix = { bucket: null, candle: null };
  }

  initLeg(name) {
    return {
      name, strike: null, strikesUsed: [], levels: null, firstLevels: null, bars: null, track: { bucket: null, candle: null },
      pnl: 0, pts: 0, ltp: 0, lot: LOTS, position: false, entryPrice: null, entryTime: null, entryReason: null,
      targetPrice: null, slPrice: null, entryLevel: null,
      armed: true, // a candle close beyond the line is allowed to enter (after an exit: needs a close back behind the line first)
      tradingDisabled: false,
    };
  }

  log(type, msg, extra = {}) {
    this.events.push({ time: this.now, type, message: msg, ...extra });
  }

  // ---------- setup ----------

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
    const n = this.rules.strikeOffset;
    const atm = Math.round(spot / STRIKE_STEP) * STRIKE_STEP;
    return side === "CE" ? atm - n * STRIKE_STEP : atm + n * STRIKE_STEP; // ITM: CE below ATM, PE above
  }

  select() {
    let spot = this.index?.[SELECT_TIME]?.[3];
    if (!spot) {
      spot = this.data.spot?.[SELECT_TIME];
      if (spot) this.log("WARN", `NIFTY index ${SELECT_TIME} candle missing, ATM taken from the options feed spot`);
    }
    if (this.rules.mode === "index") {
      const open = this.index?.[SELECT_TIME]?.[0];
      if (!open) return `no NIFTY ${SELECT_TIME} candle to draw the Gann lines from`;
      this.lines = gannLines(open);
      this.log("SELECT", `NIFTY open ${this.lines.base} | GANN BULLISH ${this.lines.bullish} | GANN BEARISH ${this.lines.bearish}`, { levels: this.lines });
      return null;
    }
    if (!spot) return `no NIFTY price at ${SELECT_TIME} to pick the ATM strike`;
    this.spotAtSelect = round(spot);
    this.atm = Math.round(spot / STRIKE_STEP) * STRIKE_STEP;
    for (const side of ["CE", "PE"]) {
      const leg = this.legs[side];
      const strike = this.rules.strikeMode === "ltp" ? this.pickByLtp(side, SELECT_TIME, 3) : this.strikeFor(side, spot);
      if (strike === null) return `no ${side} strike with a premium ${this.rules.ltpMode === "nearest" ? "near" : this.rules.ltpMode} ${this.rules.ltpValue} at ${SELECT_TIME}`;
      const bars = this.data[side].get(strike);
      if (!bars) return `no ${side} ${strike} data today`;
      if (!bars[SELECT_TIME]) return `no ${side} ${strike} candle at ${SELECT_TIME}, the open is unknown`;
      leg.strike = strike;
      leg.strikesUsed.push(strike);
      leg.bars = bars;
      leg.levels = gannLines(bars[SELECT_TIME][0]);
      leg.firstLevels = [["GANN BULLISH", leg.levels.bullish], ["GANN BEARISH", leg.levels.bearish]];
      this.log("SELECT", `${side} ${strike} | open ${leg.levels.base} | GANN BULLISH ${leg.levels.bullish} | GANN BEARISH ${leg.levels.bearish}`, { side, strike, levels: leg.levels });
    }
    return null;
  }

  // ---------- orders ----------

  open(leg, price, why, level) {
    const { tradeTarget, tradeSl, maxTrades } = this.rules;
    if (maxTrades !== null && this.entries >= maxTrades) {
      if (!this.maxLogged) this.log("SKIP", `${leg.name} entry skipped: the day's ${maxTrades} trade(s) are used up`, { side: leg.name });
      this.maxLogged = true;
      return false;
    }
    this.entries += 1;
    leg.position = true;
    leg.entryPrice = price;
    leg.entryTime = this.now;
    leg.entryReason = why;
    leg.entryLevel = level;
    leg.armed = false;
    leg.ltp = price;
    leg.targetPrice = tradeTarget === null ? null : round(price + tradeTarget, 4);
    leg.slPrice = tradeSl === null ? null : round(price - tradeSl, 4);
    this.log("ENTRY", `BUY ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${why}`, { side: leg.name, strike: leg.strike, price: round(price) });
    return true;
  }

  exit(leg, price, reason, kind) {
    const pnl = (price - leg.entryPrice) * LOTSIZE * leg.lot;
    leg.pnl += pnl;
    leg.pts += price - leg.entryPrice;
    const bearish = this.rules.mode === "index" && leg.name === "PE";
    this.trades.push({
      side: leg.name,
      strike: leg.strike,
      lot: leg.lot,
      quantity: leg.lot * LOTSIZE,
      entryTime: leg.entryTime,
      entryPrice: round(leg.entryPrice),
      exitTime: this.now,
      exitPrice: round(price),
      pivot: `${bearish ? "GANN_BEARISH" : "GANN_BULLISH"} ${leg.entryLevel}`,
      levelPrice: leg.entryLevel,
      targetPrice: leg.targetPrice,
      slPrice: leg.slPrice,
      entryType: "CANDLE",
      entryReason: leg.entryReason,
      exitReason: reason,
      exitType: kind,
      points: round(price - leg.entryPrice),
      pnl: round(pnl),
      sidePnlAfter: round(leg.pnl),
    });
    this.log("EXIT", `EXIT ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${reason} | ${pnl.toFixed(0)}`, { side: leg.name, strike: leg.strike, price: round(price), pnl: round(pnl), exitType: kind });
    leg.position = false;
    leg.entryPrice = null;
    leg.entryTime = null;
    leg.targetPrice = null;
    leg.slPrice = null;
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

  // ---------- signals ----------

  /** feeds one candle track; returns the candle that just completed (the first bar of a new slot) or null */
  feed(track, hhmm, bar) {
    const [o, h, l, c] = bar;
    const bucket = bucketOf(hhmm, this.rules.timeframe);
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

  /** option mode: a candle of the option closed; the entry fills at the open of the minute after it */
  onOptionCandle(leg, candle) {
    const { bullish } = leg.levels;
    const c = candle.close;
    if (c <= bullish) leg.armed = true;
    if (leg.position || !leg.armed || leg.tradingDisabled || this.dayClosed || this.now >= TRADE_END) return;
    if (!(c > bullish)) return;
    const bar = leg.bars?.[this.now];
    if (!bar) return;
    this.open(leg, bar[0], `${this.rules.timeframe}-min close ${round(c)} > GANN BULLISH ${bullish}`, bullish);
  }

  /** index mode: a NIFTY candle closed */
  onIndexCandle(candle) {
    const { bullish, bearish } = this.lines;
    const c = candle.close;
    this.legs.CE.armed = this.legs.CE.armed || c <= bullish;
    this.legs.PE.armed = this.legs.PE.armed || c >= bearish;
    if (this.dayClosed || this.now >= TRADE_END || Object.values(this.legs).some((l) => l.position)) return;
    const side = c > bullish && this.legs.CE.armed ? "CE" : c < bearish && this.legs.PE.armed ? "PE" : null;
    if (!side) return;
    const leg = this.legs[side];
    const strike = this.rules.strikeMode === "ltp" ? this.pickByLtp(side, this.now, 0) : this.strikeFor(side, c);
    const bars = strike === null ? null : this.data[side].get(strike);
    const bar = bars?.[this.now];
    if (!bar) {
      this.log("SKIP", `${side} signal skipped: no ${side} ${strike ?? "strike"} price at ${this.now}`, { side });
      return;
    }
    const line = side === "CE" ? bullish : bearish;
    const why = `NIFTY ${this.rules.timeframe}-min close ${round(c)} ${side === "CE" ? ">" : "<"} GANN ${side === "CE" ? "BULLISH" : "BEARISH"} ${line}`;
    leg.strike = strike;
    leg.bars = bars;
    if (this.open(leg, bar[0], why, line)) leg.strikesUsed.push(strike);
    else leg.bars = null;
  }

  // ---------- positions ----------

  /** a price of the leg's option while a position is open: target, SL, day limits */
  tick(leg, price) {
    if (!leg.position || this.dayClosed) return;
    leg.ltp = price;
    if (leg.targetPrice !== null && price >= leg.targetPrice - 1e-9) {
      this.exit(leg, price, `target ${this.rules.tradeTarget} points reached (tick ${price.toFixed(2)})`, "TARGET");
    } else if (leg.slPrice !== null && price <= leg.slPrice + 1e-9) {
      this.exit(leg, price, `stop loss ${this.rules.tradeSl} points hit (tick ${price.toFixed(2)})`, "SL");
    }
    const hit = limitHit(this.rules, this.legs);
    if (hit) {
      this.log("MTM", `${hit.kind === "DAY_SL" ? "DAY SL" : "DAY TARGET"} HIT (${hit.total.toFixed(2)})`);
      this.squareOffAll(hit.reason, hit.kind);
    }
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

  runPosition(leg, hhmm) {
    const bar = leg.bars?.[hhmm];
    if (hhmm >= TRADE_END) {
      if (!this.dayClosed) this.exit(leg, bar ? bar[0] : leg.ltp, "TIME EXIT 15:14", "FORCE");
      leg.tradingDisabled = true;
      return;
    }
    if (!bar) return;
    const [o, h, l, c] = bar;
    this.tick(leg, o);
    const p = c >= o ? [o, l, h, c] : [o, h, l, c];
    for (let i = 0; i < p.length - 1; i++) this.walk(leg, p[i], p[i + 1]);
    if (leg.position) leg.ltp = c;
  }

  run() {
    this.now = "09:16";
    const err = this.select();
    if (err) return err;

    for (const hhmm of minutesBetween("09:15", "15:29")) {
      this.now = hhmm;
      if (this.rules.mode === "index") {
        const ib = this.index[hhmm];
        if (ib) {
          const closed = this.feed(this.ix, hhmm, ib);
          if (closed) this.onIndexCandle(closed);
        }
      } else {
        for (const side of ["CE", "PE"]) {
          const leg = this.legs[side];
          const bar = leg.bars[hhmm];
          if (!bar) continue;
          const closed = this.feed(leg.track, hhmm, bar);
          if (closed) this.onOptionCandle(leg, closed);
          if (hhmm === SELECT_TIME) leg.ltp = bar[3];
        }
      }
      for (const side of ["CE", "PE"]) {
        const leg = this.legs[side];
        if (leg.position) this.runPosition(leg, hhmm);
        else if (hhmm >= TRADE_END) leg.tradingDisabled = true;
        if (this.dayClosed) break;
      }
      if (this.dayClosed) break;
    }
    if (!this.dayClosed) this.squareOffAll("TIME EXIT 15:14", "FORCE");
    return null;
  }

  // ---------- report ----------

  dayExtras() {
    const { timeframe: tf, mode } = this.rules;
    const charts = [];
    let levels;
    if (mode === "index") {
      const L = this.lines;
      levels = { index: L };
      charts.push(
        indexChart({
          title: `NIFTY ${tf}-min · Gann lines`,
          subtitle: "green = GANN BULLISH (a close above buys a CE), red = GANN BEARISH (a close below buys a PE); the trades are options",
          tf,
          rows: aggregateBars(this.index, tf),
          levels: [
            { name: `GANN BULLISH ${L.bullish}`, value: L.bullish, color: "#2f9e44" },
            { name: `GANN BEARISH ${L.bearish}`, value: L.bearish, color: "#e03131" },
          ],
          markers: indexMarkers(this.trades),
        }),
        ...optionTradeCharts(this.data, this.trades, tf)
      );
    } else {
      levels = { CE: this.legs.CE.levels, PE: this.legs.PE.levels };
      for (const side of ["CE", "PE"]) {
        const leg = this.legs[side];
        if (!leg.strike) continue;
        const L = leg.levels;
        charts.push({
          id: `${side}-gann`,
          title: `${side} ${leg.strike} · ${tf}-min · Gann lines`,
          subtitle: "green = GANN BULLISH (a candle closing above it buys), red dashed = GANN BEARISH (reference only)",
          tf,
          candles: cleanCandles(aggregateBars(leg.bars, tf)),
          lines: [],
          levels: [
            { name: `GANN BULLISH ${L.bullish}`, value: L.bullish, color: "#2f9e44" },
            { name: `GANN BEARISH ${L.bearish}`, value: L.bearish, color: "#e03131", dash: "4 4" },
          ],
          markers: optionMarkers(this.trades.filter((t) => t.side === side)),
        });
      }
    }
    return { atmStrike: this.atm, strikes: { CE: this.legs.CE.strike, PE: this.legs.PE.strike }, niftyAtSelect: this.spotAtSelect, levels, charts };
  }
}

// =========================
// RUNNER
// =========================

export async function runGannLevelsBacktest(input) {
  const rules = gannRules(input.options);

  const assemble = (run) => {
    const ok = run.days.filter((d) => d.status === "ok");
    for (const d of ok) {
      d.targetExits = d.trades.filter((t) => t.exitType === "TARGET").length;
      d.slExits = d.trades.filter((t) => t.exitType === "SL").length;
    }
    const sum = summarize(run.days, LOTS);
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
        analysis.push(`${trades.length} trades: ${by("TARGET").length} hit the target (net ${net(by("TARGET"))}), ${by("SL").length} hit the stop loss (net ${net(by("SL"))}), ${by("FORCE").length} squared off at ${TRADE_END} (net ${net(by("FORCE"))}). Avg win ${inr(summary.avgWin)} vs avg loss ${inr(summary.avgLoss)}.`);
        if (rules.dayTarget !== null || rules.daySl !== null) {
          analysis.push(`Day limits (${rules.limitUnit}): ${summary.dayLimits.target} day(s) ended on the day target (net ${net(by("DAY_TARGET"))}), ${summary.dayLimits.loss} on the day SL (net ${net(by("DAY_SL"))}).`);
        }
      }
      analysis.push(...tail.filter((x) => !x.startsWith("Best pivot")));
    }
    return {
      success: run.success,
      strategy: "nifty_gann_levels_strategy",
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: LOTSIZE,
        lots: LOTS,
        mode: rules.mode === "index" ? "index based: NIFTY candles decide, options are traded" : "option based: each option on its own chart",
        candleMinutes: rules.timeframe,
        lines: `GANN BULLISH = first price of the day x 1.0001, GANN BEARISH = first price x (1 - 0.00154), from the ${rules.mode === "index" ? "NIFTY" : "option's"} 09:15 open`,
        entry: rules.mode === "index" ? `a ${rules.timeframe}-min NIFTY close above GANN BULLISH buys a CE, below GANN BEARISH buys a PE (one position at a time)` : `a ${rules.timeframe}-min close of the option above its GANN BULLISH buys it`,
        strike: rules.strikeMode === "ltp"
          ? `strike whose premium is ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}, ${rules.mode === "index" ? "picked at the entry" : "fixed all day"}`
          : `${strikeLabel(rules.strikeOffset)}, ${rules.mode === "index" ? "picked at the entry from the NIFTY candle close" : `from the NIFTY ${SELECT_TIME} 1-min close, fixed all day`}`,
        tradeTarget: rules.tradeTarget === null ? "off" : `${rules.tradeTarget} option points`,
        tradeSl: rules.tradeSl === null ? "off" : `${rules.tradeSl} option points`,
        maxTrades: rules.maxTrades === null ? "no limit" : rules.maxTrades,
        rearm: "after an exit, a candle must close back at or below the bullish line (at or above the bearish line) first",
        ...limitParams(rules),
        tradeEnd: TRADE_END,
      },
      summary,
      analysis,
      days: run.days,
      errors: run.errors,
      logs: run.logs,
      meta: run.meta,
    };
  };

  const run = await runDays(input, GannDaySim, "gann levels", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
