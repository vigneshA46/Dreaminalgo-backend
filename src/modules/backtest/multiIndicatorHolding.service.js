/**
 * BACKTEST — multi_indicator_holding_strategy  (key: multi_indicator_holding_strategy)
 *
 * Signals from the NIFTY index chart, execution in options (buying), one position at a time.
 *   - indicators on the index candles (1 / 3 / 5 / 15-min, warmed up on the previous trading days):
 *     EMA 5 and EMA 10, MACD (12, 26, 9), Supertrend (10, 1.5), RSI (14) against 50
 *   - buy side: EMA 5 > EMA 10, MACD line > signal line, Supertrend up, RSI > 50; sell side: the mirror
 *   - entry: an EMA 5 / 10 crossover on a candle of today starts a signal (up = CE, down = PE). The option is bought on
 *     the first candle close where all four are on that side, as long as the EMAs have not crossed back. One entry per
 *     crossover. Filled at the open of the next minute, strike picked from the NIFTY close of that candle
 *   - exit: any one indicator on the opposite side on a candle close, filled at the open of the next minute
 *   - holding (options.holding): "carry" keeps the position over later days until an indicator turns, closed at 15:14 on
 *     the expiry day at the latest (and on the last day of the test range); "intraday" closes everything at 15:14
 *   - lots: entries alternate between lots.first and lots.second (2, 4, 2, 4 ...) whatever the side; restarts each day
 *   - optional max trades (entries) per day and weekdays with no new entries (open positions are still managed)
 *
 * A carried trade is booked on the day it is closed (P&L is realised, not marked to market per day).
 * If the held strike is no longer in the day's data (the index moved far), it is closed at its intrinsic value and the
 * trade is marked priceEstimated.
 */

import { round, minutesBetween, BacktestError, isExpiryDay, addDays, isWeekend } from "./backtest.service.js";
import { runDays, summarize, parseSkipWeekdays } from "./backtestRunner.js";
import { NIFTY_MARKET, money, spreadCost } from "./market.js";
import { indexChart, indexMarkers, optionTradeCharts } from "./charts.js";
import { buildCandles, emaSeries } from "./emaRetest.service.js";
import { rsiSeries } from "./rangeSeries.js";
import { newSt, stStep } from "./supertrend.js";
import { parseStrike, strikeLabel } from "./firstCandleLine.service.js";

const STRIKE_STEP = 50;
const TF_MINUTES = [1, 3, 5, 15];
const HISTORY_DAYS = 5;

export const MIH_DEFAULTS = {
  timeframe: 5,
  emaFast: 5,
  emaSlow: 10,
  macd: { fast: 12, slow: 26, signal: 9 },
  supertrend: { period: 10, factor: 1.5 },
  rsi: { length: 14, level: 50 },
  holding: "carry", // carry | intraday
  lots: { first: 2, second: 4 },
  strikeMode: "offset", // offset (ATM / ITM / OTM) | ltp
  strike: "ATM",
  ltpMode: "nearest", // nearest | above | below
  ltpValue: 100,
  maxTrades: { enabled: false, value: 4 },
  noEntryDays: [],
};

/** options -> the strategy settings; throws BacktestError(400) with the messages */
export function mihRules(raw = {}) {
  const o = raw && typeof raw === "object" ? raw : {};
  const errors = [];
  const block = (k) => ({ ...MIH_DEFAULTS[k], ...(o[k] && typeof o[k] === "object" ? o[k] : {}) });
  const whole = (v, label, min, max) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) errors.push(`${label} must be a whole number from ${min} to ${max}`);
    return n;
  };
  const pick = (k) => (o[k] === undefined ? MIH_DEFAULTS[k] : o[k]);

  const timeframe = Number(pick("timeframe"));
  if (!TF_MINUTES.includes(timeframe)) errors.push("options.timeframe must be 1, 3, 5 or 15 (minutes)");
  const emaFast = whole(pick("emaFast"), "options.emaFast", 1, 200);
  const emaSlow = whole(pick("emaSlow"), "options.emaSlow", 2, 500);
  if (emaFast >= emaSlow) errors.push("options.emaFast must be shorter than options.emaSlow");
  const m = block("macd");
  const macd = { fast: whole(m.fast, "options.macd.fast", 1, 200), slow: whole(m.slow, "options.macd.slow", 2, 200), signal: whole(m.signal, "options.macd.signal", 1, 100) };
  if (macd.fast >= macd.slow) errors.push("options.macd.fast must be shorter than options.macd.slow");
  const s = block("supertrend");
  const supertrend = { period: whole(s.period, "options.supertrend.period", 1, 100), factor: Number(s.factor) };
  if (!(supertrend.factor > 0 && supertrend.factor <= 20)) errors.push("options.supertrend.factor must be a number above 0 and up to 20");
  const r = block("rsi");
  const rsi = { length: whole(r.length, "options.rsi.length", 2, 200), level: Number(r.level) };
  if (!(rsi.level > 0 && rsi.level < 100)) errors.push("options.rsi.level must be between 0 and 100");
  const holding = String(pick("holding"));
  if (!["carry", "intraday"].includes(holding)) errors.push("options.holding must be carry or intraday");
  const l = block("lots");
  const lots = [whole(l.first, "options.lots.first", 1, 100), whole(l.second, "options.lots.second", 1, 100)];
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
  const mt = o.maxTrades === undefined ? { enabled: false } : o.maxTrades;
  let maxTrades = null;
  if (!mt || typeof mt !== "object" || typeof mt.enabled !== "boolean") errors.push("options.maxTrades.enabled must be true or false");
  else if (mt.enabled) maxTrades = whole(mt.value, "options.maxTrades.value", 1, 100);
  const skip = parseSkipWeekdays({ skipWeekdays: o.noEntryDays });
  errors.push(...skip.errors);
  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return { timeframe, emaFast, emaSlow, macd, supertrend, rsi, holding, lots, strikeMode, strikeOffset, ltpMode, ltpValue, maxTrades, noEntry: skip.set, noEntryDays: o.noEntryDays || [] };
}

export const validateMultiIndicatorOptions = (options) => {
  mihRules(options);
};

/** index candles of the previous days + today with every indicator; each row only uses itself and the rows before it */
export function indicatorRows(history, index, rules, mk = NIFTY_MARKET) {
  const tf = rules.timeframe;
  const rows = [
    ...history.flatMap((d) => buildCandles(d.bars, tf, mk.open, mk.dataEnd).map((c) => ({ ...c, today: false }))),
    ...buildCandles(index || {}, tf, mk.open, mk.dataEnd).map((c) => ({ ...c, today: true })),
  ];
  const closes = rows.map((r) => r.close);
  const fast = emaSeries(closes, rules.emaFast);
  const slow = emaSeries(closes, rules.emaSlow);
  const mFast = emaSeries(closes, rules.macd.fast);
  const mSlow = emaSeries(closes, rules.macd.slow);
  const line = closes.map((_, i) => mFast[i] - mSlow[i]);
  const signal = emaSeries(line, rules.macd.signal);
  const rsi = rsiSeries(closes, rules.rsi.length);
  const st = newSt();
  const minRows = Math.max(rules.macd.slow + rules.macd.signal, rules.emaSlow, rules.rsi.length + 1, rules.supertrend.period);
  rows.forEach((r, i) => {
    const s = stStep(st, r, rules.supertrend.period, rules.supertrend.factor);
    Object.assign(r, { emaFast: fast[i], emaSlow: slow[i], macd: line[i], signal: signal[i], rsi: rsi[i], stDir: s.dir, st: s.value, ready: i >= minRows && s.dir !== null && rsi[i] !== null });
  });
  return rows;
}

/** the indicators of a candle that are on the given side ("CE" = buy side, "PE" = sell side) */
export function indicatorSides(row, level) {
  return {
    EMA: Math.sign(row.emaFast - row.emaSlow),
    MACD: Math.sign(row.macd - row.signal),
    Supertrend: row.stDir === -1 ? 1 : -1,
    RSI: Math.sign(row.rsi - level),
  };
}
const want = (side) => (side === "CE" ? 1 : -1);
const allOn = (row, side, level) => Object.values(indicatorSides(row, level)).every((v) => v === want(side));
const against = (row, side, level) => Object.entries(indicatorSides(row, level)).filter(([, v]) => v === -want(side)).map(([k]) => k);
const values = (row) => `EMA ${round(row.emaFast)} / ${round(row.emaSlow)}, MACD ${round(row.macd)} / ${round(row.signal)}, Supertrend ${row.stDir === -1 ? "buy" : "sell"} ${round(row.st)}, RSI ${round(row.rsi)}`;

// =========================
// ONE DAY SIMULATION
// =========================

class MultiIndicatorDaySim {
  static needsIndex = true;
  static needsPrev = false;
  static indexHistoryDays = HISTORY_DAYS;
  static gold = true; // reads its clock and contract from ctx.market; on gold every trade is closed the same day

  /** the open position travels from day to day here; finalDay = the last trading day of the range */
  static async prepareRun(input, dh) {
    let finalDay = input.toDate;
    // gold carries nothing over a day, and asking for the last day first would fix the mirror's K to that day
    if (input.mk?.gold) return { pos: null, lastDay: null, finalDay };
    for (let i = 0; i < 12 && finalDay > input.fromDate; i++) {
      if (!isWeekend(finalDay)) {
        try {
          if (!(await dh.day(finalDay, 1)).holiday) break;
        } catch {
          // no data for that day: try the one before
        }
      }
      finalDay = addDays(finalDay, -1);
    }
    return { pos: null, lastDay: null, finalDay };
  }

  constructor(day, todayData, prevData, indexBars, ctx) {
    this.day = day;
    this.mk = ctx?.market || NIFTY_MARKET;
    this.rules = mihRules(ctx?.options);
    if (this.mk.gold) this.rules.holding = "intraday"; // the gold series changes its strike every day: nothing is carried
    this.data = todayData;
    this.index = indexBars || {};
    this.history = ctx?.history || [];
    this.shared = ctx.shared;
    this.legs = { CE: this.initLeg("CE"), PE: this.initLeg("PE") };
    this.expiry = this.mk.gold ? false : isExpiryDay(todayData);
    this.entries = 0;
    this.cross = null; // { side, time, used }
    this.pendingExit = null;
    this.trades = [];
    this.events = [];
    this.now = null;
    this.closeReason = null;
    this.openAtEnd = null;
    this.carriedIn = false;
  }

  initLeg(name) {
    return { name, pnl: 0, pts: 0, lot: this.rules.lots[0], strikesUsed: [] };
  }

  log(type, msg, extra = {}) {
    this.events.push({ time: this.now, type, message: msg, ...extra });
  }

  bars(side, strike) {
    return this.data[side].get(strike);
  }

  exit(price, reason, kind, estimated = false) {
    const p = this.shared.pos;
    const leg = this.legs[p.side];
    const quantity = p.lot * this.mk.lotSize * (this.mk.gold ? this.mk.lots : 1);
    const cost = spreadCost(this.mk, quantity / this.mk.lotSize);
    const pnl = (price - p.entryPrice) * quantity - cost;
    leg.pnl += pnl;
    leg.pts += price - p.entryPrice;
    this.trades.push({
      side: p.side,
      strike: p.strike,
      lot: p.lot,
      quantity,
      entryDate: p.entryDate,
      entryTime: p.entryTime,
      entryPrice: round(p.entryPrice),
      exitTime: this.now,
      exitPrice: round(price),
      pivot: "EMA_CROSS",
      entryType: "CANDLE",
      entryReason: p.entryReason,
      exitReason: reason,
      exitType: kind,
      daysHeld: p.days,
      ...(estimated ? { priceEstimated: true } : {}),
      points: round(price - p.entryPrice),
      ...(cost ? { cost: round(cost) } : {}),
      pnl: round(pnl),
      sidePnlAfter: round(leg.pnl),
    });
    this.log("EXIT", `EXIT ${p.side} ${p.strike} @ ${price.toFixed(2)} | ${reason} | ${pnl.toFixed(0)}`, { side: p.side, strike: p.strike, price: round(price), pnl: round(pnl), exitType: kind });
    this.shared.pos = null;
    this.pendingExit = null;
    this.closeReason = reason;
  }

  /** the strike for a new entry: offset from the ATM of the signal close, or by premium at the entry minute */
  pickStrike(side, spot, hhmm) {
    const { strikeMode, strikeOffset, ltpMode, ltpValue } = this.rules;
    if (this.mk.gold) return this.data[side].keys().next().value ?? null;
    if (strikeMode === "offset") {
      const atm = Math.round(spot / STRIKE_STEP) * STRIKE_STEP;
      return side === "CE" ? atm - strikeOffset * STRIKE_STEP : atm + strikeOffset * STRIKE_STEP;
    }
    const rows = [];
    for (const [strike, bars] of this.data[side]) if (bars?.[hhmm]?.[0] > 0) rows.push([strike, bars[hhmm][0]]);
    const pool = ltpMode === "above" ? rows.filter((x) => x[1] >= ltpValue) : ltpMode === "below" ? rows.filter((x) => x[1] <= ltpValue) : rows;
    pool.sort((a, b) => a[0] - b[0]);
    pool.sort((a, b) => Math.abs(a[1] - ltpValue) - Math.abs(b[1] - ltpValue));
    return pool.length ? pool[0][0] : null;
  }

  enter(side, row, hhmm) {
    const max = this.rules.maxTrades;
    this.cross.used = true;
    if (max !== null && this.entries >= max) {
      this.log("SKIP", `${side} signal skipped: the day's ${max} trade(s) are used up`, { side });
      return;
    }
    const strike = this.pickStrike(side, row.close, hhmm);
    const bar = strike === null ? null : this.bars(side, strike)?.[hhmm];
    if (!bar) {
      this.log("SKIP", `${side} signal skipped: no option price for ${strike ?? "a matching strike"} at ${hhmm}`, { side });
      return;
    }
    const lot = this.rules.lots[this.entries % this.rules.lots.length];
    this.entries += 1;
    const reason = `EMA ${this.rules.emaFast} crossed ${side === "CE" ? "above" : "below"} EMA ${this.rules.emaSlow} at ${this.cross.time}; all four on the ${side === "CE" ? "buy" : "sell"} side on the ${row.start} candle (${values(row)})`;
    this.shared.pos = { side, strike, lot, entryPrice: bar[0], entryTime: hhmm, entryDate: this.day, entryReason: reason, last: bar[0], days: 0 };
    this.legs[side].strikesUsed.push(strike);
    this.log("ENTRY", `BUY ${side} ${strike} x ${lot} lot(s) @ ${bar[0].toFixed(2)} | ${reason}`, { side, strike, price: round(bar[0]) });
  }

  /** a candle of today has closed: indicator exit, a new crossover, then the entry */
  onCandle(row, prevRow, hhmm) {
    const { rsi, emaFast, emaSlow } = this.rules;
    if (!row.ready) return;
    const pos = this.shared.pos;
    if (pos && !this.pendingExit) {
      const bad = against(row, pos.side, rsi.level);
      if (bad.length) this.pendingExit = `${bad.join(" + ")} turned ${pos.side === "CE" ? "sell" : "buy"} on the ${row.start} candle (${values(row)})`;
    }
    const diff = row.emaFast - row.emaSlow;
    const before = prevRow ? prevRow.emaFast - prevRow.emaSlow : 0;
    if (diff > 0 && before <= 0) this.cross = { side: "CE", time: row.start, used: false };
    else if (diff < 0 && before >= 0) this.cross = { side: "PE", time: row.start, used: false };
    if (this.pendingExit) this.fillExit(hhmm);
    if (this.shared.pos || !this.cross || this.cross.used || hhmm >= this.mk.tradeEnd) return;
    if (this.rules.noEntry.has(new Date(`${this.day}T00:00:00Z`).getUTCDay())) return;
    if (Math.sign(row.emaFast - row.emaSlow) !== want(this.cross.side)) return;
    if (!allOn(row, this.cross.side, rsi.level)) return;
    this.log("SIGNAL", `${this.cross.side} signal: EMA ${emaFast} / ${emaSlow} crossed at ${this.cross.time}, all agree at ${hhmm}`, { side: this.cross.side });
    this.enter(this.cross.side, row, hhmm);
  }

  /** an exit waits for the first minute the option has a price */
  fillExit(hhmm) {
    const p = this.shared.pos;
    const bar = p && this.bars(p.side, p.strike)?.[hhmm];
    if (bar) this.exit(bar[0], this.pendingExit, "SIGNAL");
  }

  /** a position left from an earlier day, before the first minute; false = nothing to carry on */
  takeOver(rows) {
    const p = this.shared.pos;
    if (!p) return;
    this.carriedIn = true;
    this.now = this.mk.open;
    const lastSeen = this.history[this.history.length - 1]?.date;
    if (lastSeen !== this.shared.lastDay) {
      this.exit(p.last, `data missing between ${this.shared.lastDay} and ${this.day}: closed at the last known price`, "FORCE", true);
      return;
    }
    p.days += 1;
    this.legs[p.side].strikesUsed.push(p.strike);
    if (!this.bars(p.side, p.strike)) {
      const spot = this.index[this.mk.open]?.[0] ?? this.data.spot?.[this.mk.open];
      const intrinsic = spot ? Math.max(0, p.side === "CE" ? spot - p.strike : p.strike - spot) : p.last;
      this.exit(Math.max(intrinsic, 0.05), `strike ${p.strike} is outside today's data: closed at its intrinsic value`, "FORCE", true);
      return;
    }
    // the last candle of the previous day closes at 15:30: its turn is acted on at today's open
    const before = rows.filter((r) => !r.today);
    const last = before[before.length - 1];
    const bad = last?.ready ? against(last, p.side, this.rules.rsi.level) : [];
    if (bad.length) this.pendingExit = `${bad.join(" + ")} was ${p.side === "CE" ? "sell" : "buy"} at the previous day's close`;
  }

  run() {
    const rows = indicatorRows(this.history, this.index, this.rules, this.mk);
    this.rows = rows;
    const byEnd = new Map();
    rows.forEach((r, i) => { if (r.today) byEnd.set(r.end, i); });
    if (!Object.keys(this.index).length) return `no ${this.mk.gold ? "gold" : "NIFTY"} index candles for this day`;
    if (rows.length && !rows[rows.length - 1].ready) this.log("WARN", "not enough earlier candles to warm the indicators up: no signals today");
    this.takeOver(rows);

    const squareOff = this.rules.holding === "intraday" ? `TIME EXIT ${this.mk.tradeEnd}`
      : this.expiry ? `expiry day square-off ${this.mk.tradeEnd}`
        : this.day >= this.shared.finalDay ? `end of the test range ${this.mk.tradeEnd}` : null;

    for (const hhmm of minutesBetween(this.mk.open, this.mk.dataEnd)) {
      this.now = hhmm;
      const i = byEnd.get(hhmm);
      if (squareOff && hhmm >= this.mk.tradeEnd) {
        const p = this.shared.pos;
        if (p) this.exit(this.bars(p.side, p.strike)?.[hhmm]?.[0] ?? p.last, squareOff, "FORCE");
      } else if (i !== undefined) {
        this.onCandle(rows[i], rows[i - 1], hhmm);
      } else if (this.pendingExit) {
        this.fillExit(hhmm);
      }
      const p = this.shared.pos;
      const bar = p && this.bars(p.side, p.strike)?.[hhmm];
      if (bar) p.last = bar[3];
    }
    const p = this.shared.pos;
    if (p && squareOff) this.exit(p.last, squareOff, "FORCE"); // no minute at or after 15:14 in the data
    this.shared.lastDay = this.day;
    const left = this.shared.pos;
    if (left) {
      this.openAtEnd = {
        side: left.side, strike: left.strike, lot: left.lot, entryDate: left.entryDate, entryTime: left.entryTime, entryPrice: round(left.entryPrice),
        lastPrice: round(left.last), unrealised: round((left.last - left.entryPrice) * left.lot * this.mk.lotSize * (this.mk.gold ? this.mk.lots : 1)),
      };
      this.closeReason = `holding ${left.side} ${left.strike} to the next day`;
    }
    return null;
  }

  dayExtras() {
    const r = this.rules;
    const tf = r.timeframe;
    const rows = this.rows.filter((x) => x.today).map((x) => ({
      time: x.start, open: x.open, high: x.high, low: x.low, close: x.close, end: x.end,
      emaFast: x.emaFast, emaSlow: x.emaSlow, supertrend: x.st, trend: x.stDir === -1 ? "buy" : "sell",
      macd: x.macd, signal: x.signal, rsi: x.rsi, ready: x.ready,
    }));
    // the first candles of a series are not settled yet: nothing is drawn for them
    const col = (key, digits = 2) => rows.map((x) => (x.ready && Number.isFinite(x[key]) ? round(x[key], digits) : null));
    const hist = rows.map((x) => (x.ready && Number.isFinite(x.macd) ? round(x.macd - x.signal, 2) : null));
    const held = this.openAtEnd;
    // markers only for what happened today: a carried trade's entry belongs to an earlier chart
    const today = this.trades.map((t) => (t.entryDate === this.day ? t : { ...t, entryTime: this.mk.open }));
    const open = held ? [{ side: held.side, strike: held.strike, entryTime: held.entryDate === this.day ? held.entryTime : this.mk.open, entryPrice: held.entryPrice, exitTime: this.mk.dataEnd, exitPrice: held.lastPrice, pnl: held.unrealised }] : [];
    return {
      openPosition: held,
      carriedIn: this.carriedIn,
      charts: [
        indexChart({
          title: `${this.mk.gold ? "Gold" : "NIFTY"} ${tf}-min · EMA ${r.emaFast} / ${r.emaSlow} · Supertrend (${r.supertrend.period}, ${r.supertrend.factor})`,
          subtitle: "signals come from this chart (MACD and RSI are in the panels below it); the trades are options",
          tf,
          rows,
          lines: [
            { name: `EMA ${r.emaFast}`, color: "#f08c00", key: "emaFast", width: 1.4 },
            { name: `EMA ${r.emaSlow}`, color: "#7048e8", key: "emaSlow", width: 1.4 },
            { name: "Supertrend", color: "#2f9e44", key: "supertrend", colorKey: "trend", colorMap: { buy: "#2f9e44", sell: "#e03131" }, width: 1.8 },
          ],
          markers: indexMarkers([...today, ...open]),
          panes: [
            {
              id: "macd",
              title: `MACD (${r.macd.fast}, ${r.macd.slow}, ${r.macd.signal})`,
              lines: [
                { name: "MACD", color: "#1c7ed6", values: col("macd"), width: 1.5 },
                { name: "Signal", color: "#f08c00", values: col("signal"), width: 1.5 },
              ],
              bars: [{ name: "Histogram", values: hist, colors: ["#2f9e44", "#e03131"] }],
              levels: [{ name: "0", value: 0, color: "#868e96", dash: "3 3" }],
            },
            {
              id: "rsi",
              title: `RSI (${r.rsi.length})`,
              lines: [{ name: "RSI", color: "#7048e8", values: col("rsi"), width: 1.5 }],
              levels: [{ name: String(r.rsi.level), value: r.rsi.level, color: "#868e96", dash: "3 3" }, { name: "70", value: 70, color: "#ced4da", dash: "2 4" }, { name: "30", value: 30, color: "#ced4da", dash: "2 4" }],
              min: 0,
              max: 100,
            },
          ],
        }),
        ...optionTradeCharts(this.data, [...today, ...open], tf, this.mk),
      ],
    };
  }
}

// =========================
// RUNNER
// =========================

export async function runMultiIndicatorHoldingBacktest(input) {
  const rules = mihRules(input.options);
  const mk = input.mk || NIFTY_MARKET;
  const inr = (x) => money(x, mk);
  if (mk.gold) rules.holding = "intraday";
  // weekdays are handled here (no new entries only), never by skipping the day: a held position must stay managed
  const options = { ...(input.options || {}), skipWeekdays: undefined };

  const assemble = (run) => {
    const ok = run.days.filter((d) => d.status === "ok");
    for (const d of ok) {
      d.signalExits = d.trades.filter((t) => t.exitType === "SIGNAL").length;
      d.carriedTrades = d.trades.filter((t) => t.entryDate !== d.date).length;
    }
    let analysis = ["No traded days in this range."];
    let summary = null;
    const sum = summarize(run.days, 1, mk);
    if (sum) {
      const { trades, head, tail } = sum;
      summary = { ...sum.summary };
      delete summary.byPivot;
      summary.maxLotUsed = trades.length ? Math.max(...trades.map((t) => t.lot)) : null;
      const net = (a) => inr(a.reduce((x, t) => x + t.pnl, 0));
      analysis = [head[0].replace("with 1 lot per trade", `with ${rules.lots.join(" / ")} lots alternating`), ...head.slice(1)];
      if (trades.length) {
        const by = (k) => trades.filter((t) => t.exitType === k);
        analysis.push(`Exits: ${by("SIGNAL").length} on an indicator turning (net ${net(by("SIGNAL"))}), ${by("FORCE").length} on a square-off (net ${net(by("FORCE"))}).`);
        const carried = trades.filter((t) => t.daysHeld > 0);
        if (rules.holding === "carry") analysis.push(`${carried.length} trade(s) were held overnight (net ${net(carried)}), ${trades.length - carried.length} closed the same day (net ${net(trades.filter((t) => !t.daysHeld))}). A held trade is booked on the day it closes.`);
        const est = trades.filter((t) => t.priceEstimated);
        if (est.length) analysis.push(`${est.length} exit price(s) were estimated because the held strike or a day's data was not available (net ${net(est)}).`);
      }
      analysis.push(...tail.filter((x) => !x.startsWith("Best pivot")));
    }
    return {
      success: run.success,
      strategy: "multi_indicator_holding_strategy",
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: mk.lotSize,
        ...(mk.gold ? { market: mk.label, currency: mk.currency, window: `${mk.open} - ${mk.tradeEnd} ${mk.tz || "UTC"}`, lotUnit: `each ladder lot = ${mk.lots} lot`, spreadCost: mk.spread > 0 ? `${mk.spread} points per trade` : "off" } : {}),
        candleMinutes: rules.timeframe,
        indicators: `EMA ${rules.emaFast} / ${rules.emaSlow}, MACD (${rules.macd.fast}, ${rules.macd.slow}, ${rules.macd.signal}), Supertrend (${rules.supertrend.period}, ${rules.supertrend.factor}), RSI ${rules.rsi.length} against ${rules.rsi.level} on the NIFTY chart`,
        entry: "EMA crossover, then the first candle close where all four agree (CE buy side, PE sell side)",
        exit: "any one indicator turning opposite on a candle close",
        holding: rules.holding === "carry" ? "held over days; closed on the expiry day at the latest" : `intraday, closed at ${mk.tradeEnd}`,
        lots: `${rules.lots.join(" / ")} alternating, restarting each day`,
        strike: rules.strikeMode === "offset" ? `${strikeLabel(rules.strikeOffset)} of the NIFTY at the signal` : `LTP ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}`,
        maxTrades: rules.maxTrades === null ? "no limit" : rules.maxTrades,
        noEntryDays: rules.noEntryDays,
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

  const run = await runDays({ ...input, options }, MultiIndicatorDaySim, "multi indicator holding", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
