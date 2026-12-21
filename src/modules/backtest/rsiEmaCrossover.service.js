/**
 * BACKTEST — nifty_rsi_ema_crossover_option_buying
 *
 * NIFTY option buying, CE and PE traded independently, each on its OWN option chart.
 *   - 09:16: the strikes are picked from the close of the 09:15 candle: by LTP (nearest to / above / below a price,
 *     default nearest to 180, CE and PE each their own strike) or ATM / ITM / OTM of the NIFTY 09:15 close
 *   - indicators on the option's candles (timeframe is an input, aligned to 09:15): EMA 9, EMA 21 (TradingView style,
 *     seeded with the first close) and RSI 14 (Wilder). They run over the previous trading day of the same strike and
 *     today without a break, like on a chart; when the previous day is missing they start fresh today.
 *   - a FRESH CROSSOVER is EMA 9 closing above EMA 21 after it closed at or below it. From that candle until the
 *     reverse crossover (EMA 9 back at or below EMA 21) a trade may be taken: on a candle close with EMA 9 > EMA 21
 *     and RSI > 50 -> BUY 1 lot, filled at the first tick after that candle closed. The crossover candle itself counts.
 *   - one entry per crossover: after an entry, a stop or a target, a new fresh crossover is needed
 *   - per-trade target and stop loss in option points from the entry price (default 20 / 20, each can be switched off),
 *     hit at their exact price (at the open when the price gaps through)
 *   - optional limit on the number of trades per DAY, counted over CE and PE together
 *   - optional day MTM target / day SL on the combined CE + PE result (points or rupees)
 *   - no entries from 15:14, open trades squared off at 15:14
 */

import { BacktestError, round, minutesBetween } from "./backtest.service.js";
import { runDays, summarize } from "./backtestRunner.js";
import { NIFTY_MARKET, money, spreadCost } from "./market.js";
import { optionMarkers } from "./charts.js";
import { parseDayLimits, limitHit, limitLevels, limitParams } from "./dayLimits.js";

const STRATEGY = "nifty_rsi_ema_crossover_option_buying";
const FAST = 9;
const SLOW = 21;
const RSI_PERIOD = 14;
const RSI_LEVEL = 50;
const TF_MINUTES = [1, 3, 5, 15];
const STEP = 50;
const MAX_ITM = 8;
const MAX_OTM = 5;
const SELECT_TIME = "09:15"; // its close is the LTP at 09:16
const TOL = 0.001; // injected level prices are rounded to 4 decimals

export const RSI_EMA_DEFAULTS = {
  timeframe: 5,
  strikeMode: "ltp", // ltp | offset
  ltpMode: "nearest", // nearest | above | below
  ltpValue: 180,
  strike: "ATM",
  tradeTarget: { enabled: true, value: 20 },
  tradeSl: { enabled: true, value: 20 },
  maxTrades: { enabled: false, value: 4 },
  limitUnit: "points",
  dayTarget: { enabled: false, value: 20 },
  daySl: { enabled: false, value: 20 },
};

const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

const parseStrike = (s) => {
  const m = /^(ATM|ITM(\d+)|OTM(\d+))$/.exec(String(s).toUpperCase());
  if (!m) return null;
  if (m[1] === "ATM") return 0;
  if (m[2]) return Number(m[2]) >= 1 && Number(m[2]) <= MAX_ITM ? Number(m[2]) : null;
  return Number(m[3]) >= 1 && Number(m[3]) <= MAX_OTM ? -Number(m[3]) : null;
};
const strikeLabel = (n) => (n === 0 ? "ATM" : n > 0 ? `ITM${n}` : `OTM${-n}`);

/** request body "options" -> rules; throws BacktestError(400) with a list of messages */
export function rsiEmaRules(raw = {}) {
  const o = raw && typeof raw === "object" ? raw : {};
  const errors = [];
  const timeframe = o.timeframe === undefined ? RSI_EMA_DEFAULTS.timeframe : Number(o.timeframe);
  if (!TF_MINUTES.includes(timeframe)) errors.push("options.timeframe must be 1, 3, 5 or 15 (minutes)");
  const strikeMode = o.strikeMode === undefined ? RSI_EMA_DEFAULTS.strikeMode : String(o.strikeMode).toLowerCase();
  if (!["ltp", "offset"].includes(strikeMode)) errors.push("options.strikeMode must be ltp or offset");
  const ltpMode = o.ltpMode === undefined ? RSI_EMA_DEFAULTS.ltpMode : String(o.ltpMode).toLowerCase();
  const ltpValue = o.ltpValue === undefined ? RSI_EMA_DEFAULTS.ltpValue : Number(o.ltpValue);
  let strikeOffset = 0;
  if (strikeMode === "ltp") {
    if (!["nearest", "above", "below"].includes(ltpMode)) errors.push("options.ltpMode must be nearest, above or below");
    if (!Number.isFinite(ltpValue) || ltpValue <= 0) errors.push("options.ltpValue must be a price above 0");
  } else {
    strikeOffset = parseStrike(o.strike === undefined ? RSI_EMA_DEFAULTS.strike : o.strike);
    if (strikeOffset === null) errors.push(`options.strike must be ATM, ITM1 ... ITM${MAX_ITM} or OTM1 ... OTM${MAX_OTM}`);
  }
  const toggled = (name, integer) => {
    const v = o[name] === undefined ? RSI_EMA_DEFAULTS[name] : o[name];
    if (!v || typeof v !== "object" || typeof v.enabled !== "boolean") {
      errors.push(`options.${name} must be { enabled: true | false, value: number }`);
      return null;
    }
    if (!v.enabled) return null;
    const n = Number(v.value);
    if (!Number.isFinite(n) || n <= 0 || (integer && (!Number.isInteger(n) || n > 100))) {
      errors.push(`options.${name}.value must be ${integer ? "a whole number from 1 to 100" : "an amount above 0"} when enabled`);
      return null;
    }
    return n;
  };
  const tradeTarget = toggled("tradeTarget", false);
  const tradeSl = toggled("tradeSl", false);
  const maxTrades = toggled("maxTrades", true);
  const day = parseDayLimits(
    { limitUnit: o.limitUnit, dayTarget: o.dayTarget, daySl: o.daySl },
    errors,
  );
  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return { timeframe, strikeMode, strikeOffset, ltpMode, ltpValue, tradeTarget, tradeSl, maxTrades, ...day, gapShift: false };
}

export const validateRsiEmaOptions = (options) => {
  rsiEmaRules(options);
};

// =========================
// INDICATORS
// =========================

/** EMA like TradingView: seeded with the first value, alpha = 2 / (n + 1) */
export function emaSeries(values, n) {
  const a = 2 / (n + 1);
  const out = [];
  values.forEach((v, i) => out.push(i === 0 ? v : a * v + (1 - a) * out[i - 1]));
  return out;
}

/** RSI like TradingView (Wilder RMA of the gains and losses); null until `n` changes exist */
export function rsiSeries(closes, n = RSI_PERIOD) {
  const out = closes.map(() => null);
  let avgUp = 0;
  let avgDown = 0;
  for (let i = 1; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1];
    const up = Math.max(ch, 0);
    const down = Math.max(-ch, 0);
    if (i <= n) {
      avgUp += up / n;
      avgDown += down / n;
    } else {
      avgUp = (avgUp * (n - 1) + up) / n;
      avgDown = (avgDown * (n - 1) + down) / n;
    }
    if (i >= n) out[i] = avgDown === 0 ? (avgUp === 0 ? 50 : 100) : 100 - 100 / (1 + avgUp / avgDown);
  }
  return out;
}

/** candles of one day's 1-min bars, aligned to 09:15 */
function buildCandles(bars, tf, open = "09:15", last = "15:29") {
  const out = [];
  const o = toMin(open);
  for (const hhmm of minutesBetween(open, last)) {
    const b = bars?.[hhmm];
    if (!b) continue;
    const k = Math.floor((toMin(hhmm) - o) / tf);
    let c = out[out.length - 1];
    if (!c || c.k !== k) {
      c = { k, time: toHHMM(o + k * tf), end: toHHMM(o + (k + 1) * tf), open: b[0], high: b[1], low: b[2], close: b[3] };
      out.push(c);
    } else {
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

export class RsiEmaDaySim {
  static needsIndex = true;
  static gold = true; // reads its clock and contract from ctx.market, so it also runs on gold

  constructor(day, data, prev, index, ctx = {}) {
    this.day = day;
    this.data = data;
    this.prev = prev;
    this.index = index || {};
    this.rules = rsiEmaRules(ctx.options);
    this.mk = ctx.market || NIFTY_MARKET;
    this.name = this.mk.gold ? "Gold" : "NIFTY";
    this.lots = this.mk.lots ?? 1;
    this.rules.lotSize = this.mk.lotSize; // the day limits turn money into points with it
    if (this.mk.gold) this.rules = { ...this.rules, lotSize: this.mk.lotSize, moneySymbol: "$", strikeMode: "offset" };
    this.selectTime = this.mk.open; // its close is the LTP at the select minute
    this.legs = { CE: this.initLeg("CE"), PE: this.initLeg("PE") };
    this.trades = [];
    this.events = [];
    this.now = null;
    this.dayClosed = false;
    this.closeReason = null;
    this.tradeCount = 0;
    this.atm = null;
  }

  initLeg(name) {
    return {
      name, strike: null, position: false, entryPrice: null, entryTime: null, entryReason: null, entrySignal: null, lot: this.lots,
      pnl: 0, pts: 0, ltp: 0, strikesUsed: [], firstLevels: null, pendingEntry: null,
      armed: false, series: null, rows: [], candleAt: new Map(),
    };
  }

  log(type, msg, extra = {}) {
    this.events.push({ time: this.now, type, message: msg, ...extra });
  }

  get strikeText() {
    const r = this.rules;
    if (r.strikeMode !== "ltp") return strikeLabel(r.strikeOffset);
    return `LTP ${r.ltpMode === "nearest" ? "near" : r.ltpMode === "above" ? "above" : "below"} ${r.ltpValue}`;
  }

  // ---------- setup (09:16) ----------

  closeAt(bars, hhmm) {
    const b = bars?.[hhmm];
    return b && b[3] > 0 ? b[3] : null;
  }

  pickByLtp(side) {
    const { ltpMode, ltpValue } = this.rules;
    const rows = [];
    for (const strike of this.data[side].keys()) {
      const px = this.closeAt(this.data[side].get(strike), this.selectTime);
      if (px) rows.push([strike, px]);
    }
    const pool = ltpMode === "above" ? rows.filter((x) => x[1] >= ltpValue) : ltpMode === "below" ? rows.filter((x) => x[1] <= ltpValue) : rows;
    pool.sort((a, b) => a[0] - b[0]);
    pool.sort((a, b) => Math.abs(a[1] - ltpValue) - Math.abs(b[1] - ltpValue));
    return pool.length ? pool[0][0] : null;
  }

  setup() {
    const r = this.rules;
    if (this.mk.gold) {
      for (const side of ["CE", "PE"]) this.legs[side].strike = this.data[side].keys().next().value; // the one gold series
    } else if (r.strikeMode === "ltp") {
      for (const side of ["CE", "PE"]) {
        const strike = this.pickByLtp(side);
        if (strike === null) return `no ${side} strike with a premium ${r.ltpMode === "nearest" ? "near" : r.ltpMode} ${r.ltpValue} at ${this.selectTime}`;
        this.legs[side].strike = strike;
      }
    } else {
      const nifty = this.index?.[this.selectTime]?.[3] ?? this.data.spot?.[this.selectTime];
      if (!nifty) return `no NIFTY price at ${this.selectTime} to pick the ATM strike`;
      this.atm = Math.round(nifty / STEP) * STEP;
      this.legs.CE.strike = this.atm - r.strikeOffset * STEP;
      this.legs.PE.strike = this.atm + r.strikeOffset * STEP;
    }
    const tf = r.timeframe;
    for (const side of ["CE", "PE"]) {
      const leg = this.legs[side];
      const bars = this.data[side].get(leg.strike);
      if (!bars) return `no ${side} ${leg.strike} data today`;
      leg.strikesUsed.push(leg.strike);
      leg.ltp = this.closeAt(bars, this.selectTime) ?? 0;
      leg.selectLtp = leg.ltp ? round(leg.ltp) : null;

      // one unbroken series: previous day of the same strike, then today
      const histCandles = buildCandles(this.prev?.[side]?.get(leg.strike), tf, this.mk.open, this.mk.dataEnd);
      const todayCandles = buildCandles(bars, tf, this.mk.open, this.mk.dataEnd);
      const all = [...histCandles, ...todayCandles];
      const closes = all.map((c) => c.close);
      const ema9 = emaSeries(closes, FAST);
      const ema21 = emaSeries(closes, SLOW);
      const rsi = rsiSeries(closes, RSI_PERIOD);
      const base = histCandles.length;
      leg.base = base;
      leg.series = { all, ema9, ema21, rsi };
      leg.rows = todayCandles.map((c, j) => ({
        time: c.time, end: c.end, open: round(c.open), high: round(c.high), low: round(c.low), close: round(c.close),
        ema9: round(ema9[base + j], 3), ema21: round(ema21[base + j], 3), rsi: rsi[base + j] === null ? null : round(rsi[base + j], 2), signal: null,
      }));
      todayCandles.forEach((c, j) => leg.candleAt.set(c.end, base + j));
      if (!base) {
        this.log("WARN", `${side} ${leg.strike}: no previous-day candles, EMA / RSI start fresh today (RSI needs ${RSI_PERIOD} candles)`, { side });
      }
      this.log("SELECT", `${side} ${leg.strike} (${this.strikeText}) | ${this.selectTime} close ${leg.selectLtp ?? "-"} | ${base} previous-day candles`, { side, strike: leg.strike });
    }
    return null;
  }

  // ---------- orders ----------

  canEnter() {
    const r = this.rules;
    return !this.dayClosed && this.now < this.mk.tradeEnd && (r.maxTrades === null || this.tradeCount < r.maxTrades);
  }

  enterPosition(leg, price, signal) {
    this.tradeCount += 1;
    leg.position = true;
    leg.entryPrice = price;
    leg.entryTime = this.now;
    leg.entrySignal = signal;
    leg.armed = false; // a new fresh crossover is needed for the next entry
    leg.entryReason = `EMA ${FAST} > EMA ${SLOW} (${signal.ema9} / ${signal.ema21}), RSI ${signal.rsi} > ${RSI_LEVEL} on the ${signal.candle} candle`;
    this.log("ENTRY", `BUY ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${leg.entryReason} | trade ${this.tradeCount} of the day`, { side: leg.name, strike: leg.strike, price: round(price) });
  }

  exitPosition(leg, price, reason, kind) {
    const pts = price - leg.entryPrice;
    const cost = spreadCost(this.mk, leg.lot); // the broker's spread, once per trade (0 when off)
    const pnl = pts * this.mk.lotSize * leg.lot - cost;
    leg.pnl += pnl;
    leg.pts += pts;
    this.trades.push({
      side: leg.name,
      strike: leg.strike,
      strikeType: this.strikeText,
      lot: leg.lot,
      quantity: leg.lot * this.mk.lotSize,
      entryTime: leg.entryTime,
      entryPrice: round(leg.entryPrice),
      exitTime: this.now,
      exitPrice: round(price),
      pivot: "EMA_CROSS",
      entryReason: leg.entryReason,
      exitReason: reason,
      exitType: kind,
      points: round(pts),
      ...(cost ? { cost: round(cost) } : {}),
      pnl: round(pnl),
      sidePnlAfter: round(leg.pnl),
      signal: { ema9: leg.entrySignal.ema9, ema21: leg.entrySignal.ema21, rsi: leg.entrySignal.rsi },
    });
    this.log("EXIT", `EXIT ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${reason} | ${pnl.toFixed(0)}`, { side: leg.name, strike: leg.strike, price: round(price), pnl: round(pnl), exitType: kind });
    leg.position = false;
    leg.entryPrice = null;
    leg.entryTime = null;
    leg.entrySignal = null;
    leg.armed = false;
  }

  squareOffAll(reason, kind = "FORCE") {
    if (this.dayClosed) return;
    for (const leg of Object.values(this.legs)) {
      leg.pendingEntry = null;
      if (leg.position) this.exitPosition(leg, leg.ltp, reason, kind);
    }
    this.dayClosed = true;
    this.closeReason = reason;
  }

  // ---------- signals (on an option candle close) ----------

  onCandleClose(leg, idx) {
    const { all, ema9, ema21, rsi } = leg.series;
    const row = leg.rows[idx - leg.base];
    if (idx < 1) return;
    const above = ema9[idx] > ema21[idx];
    const wasAbove = ema9[idx - 1] > ema21[idx - 1];
    if (!leg.position) {
      if (above && !wasAbove) {
        leg.armed = true;
        row.signal = "CROSS UP";
      } else if (!above && leg.armed) {
        leg.armed = false; // the reverse crossover: no entry from this crossover any more
        row.signal = "CROSS DOWN";
      } else if (!above && wasAbove) {
        row.signal = "CROSS DOWN";
      }
      if (leg.armed && above && rsi[idx] !== null && rsi[idx] > RSI_LEVEL && this.canEnter()) {
        leg.pendingEntry = { candle: `${all[idx].time}-${all[idx].end}`, ema9: round(ema9[idx], 3), ema21: round(ema21[idx], 3), rsi: round(rsi[idx], 2) };
        row.signal = row.signal ? `${row.signal} · BUY` : "BUY";
      }
    } else if (above !== wasAbove) {
      row.signal = above ? "CROSS UP" : "CROSS DOWN";
    }
  }

  // ---------- ticks ----------

  fillPending(leg, price) {
    if (leg.pendingEntry && !leg.position && this.canEnter()) this.enterPosition(leg, price, leg.pendingEntry);
    leg.pendingEntry = null;
  }

  onTick(leg, price, first = false) {
    leg.ltp = price;
    if (this.now >= this.mk.tradeEnd) {
      this.squareOffAll(`TIME EXIT ${this.mk.tradeEnd}`);
      return;
    }
    if (first) this.fillPending(leg, price);
    if (leg.position) {
      const { tradeTarget, tradeSl } = this.rules;
      const pts = price - leg.entryPrice;
      if (tradeSl !== null && pts <= -tradeSl + TOL) this.exitPosition(leg, price, `Trade SL: ${round(pts)} points (limit -${tradeSl})`, "SL");
      else if (tradeTarget !== null && pts >= tradeTarget - TOL) this.exitPosition(leg, price, `Trade target: +${round(pts)} points (limit +${tradeTarget})`, "TARGET");
    }
    const hit = limitHit(this.rules, this.legs);
    if (hit) {
      this.log("MTM", `${hit.kind === "DAY_SL" ? "DAY SL" : "DAY TARGET"} HIT (${hit.total.toFixed(2)})`);
      this.squareOffAll(hit.reason, hit.kind);
    }
  }

  levelCandidates(leg) {
    if (!leg.position) return [];
    const out = limitLevels(this.rules, this.legs, leg);
    if (this.rules.tradeTarget !== null) out.push(leg.entryPrice + this.rules.tradeTarget);
    if (this.rules.tradeSl !== null) out.push(leg.entryPrice - this.rules.tradeSl);
    return out;
  }

  walk(leg, a, b) {
    let cur = a;
    for (;;) {
      if (this.dayClosed || b === cur || !leg.position) return;
      const lv = this.levelCandidates(leg);
      let step = b;
      if (b > cur) {
        const nxt = lv.filter((x) => cur < x && x < b);
        if (nxt.length) step = Math.min(...nxt);
      } else {
        const nxt = lv.filter((x) => b < x && x < cur);
        if (nxt.length) step = Math.max(...nxt);
      }
      this.onTick(leg, round(step, 4));
      cur = step;
      if (step === b) return;
    }
  }

  runBar(leg, bar) {
    const [o, h, l, c] = bar;
    this.onTick(leg, o, true);
    const p = c >= o ? [o, l, h, c] : [o, h, l, c];
    for (let i = 0; i < p.length - 1; i++) this.walk(leg, p[i], p[i + 1]);
  }

  // ---------- day ----------

  run() {
    this.now = this.mk.select;
    const err = this.setup();
    if (err) return err;

    for (const m of minutesBetween(this.mk.select, this.mk.dataEnd)) {
      this.now = m;
      if (toMin(m) >= toMin(this.mk.tradeEnd)) {
        // time exit: every open trade closes at its OWN first price of this minute
        for (const side of ["CE", "PE"]) {
          const leg = this.legs[side];
          const bar = this.data[side].get(leg.strike)?.[m];
          if (bar) leg.ltp = bar[0];
        }
        this.squareOffAll(`TIME EXIT ${this.mk.tradeEnd}`);
        break;
      }
      for (const side of ["CE", "PE"]) {
        const leg = this.legs[side];
        const idx = leg.candleAt.get(m); // a candle of this option completes at this minute
        if (idx !== undefined) this.onCandleClose(leg, idx);
        const bar = this.data[side].get(leg.strike)?.[m];
        if (bar) this.runBar(leg, bar);
        else this.onTick(leg, leg.ltp, true); // no print this minute: orders fill at the last price
        if (this.dayClosed) break;
      }
      if (this.dayClosed) break;
    }
    if (!this.dayClosed) this.squareOffAll(`TIME EXIT ${this.mk.tradeEnd}`);
    return null;
  }

  // ---------- per-day report ----------

  dayExtras() {
    const tf = this.rules.timeframe;
    const col = { ema9: "#1c7ed6", ema21: "#f08c00" };
    return {
      atm: this.atm,
      strikes: { CE: this.legs.CE.strike, PE: this.legs.PE.strike },
      selectLtp: { CE: this.legs.CE.selectLtp ?? null, PE: this.legs.PE.selectLtp ?? null },
      tradesToday: this.tradeCount,
      indicatorRows: { CE: this.legs.CE.rows, PE: this.legs.PE.rows },
      warmup: { CE: this.legs.CE.base, PE: this.legs.PE.base },
      charts: ["CE", "PE"].map((side) => {
        const leg = this.legs[side];
        return {
          id: `rsi-ema-${side}-${leg.strike}`,
          title: `${side} ${leg.strike} · ${tf}-min · EMA ${FAST} / EMA ${SLOW}`,
          subtitle: `blue = EMA ${FAST}, orange = EMA ${SLOW}; RSI ${RSI_PERIOD} is in the table below`,
          tf,
          candles: leg.rows.map(({ time, end, open, high, low, close }) => ({ time, end, open, high, low, close })),
          lines: [
            { name: `EMA ${FAST}`, color: col.ema9, width: 1.6, values: leg.rows.map((r) => r.ema9) },
            { name: `EMA ${SLOW}`, color: col.ema21, width: 1.6, values: leg.rows.map((r) => r.ema21) },
          ],
          levels: [],
          markers: optionMarkers(this.trades.filter((t) => t.side === side)),
        };
      }),
    };
  }
}

// =========================
// RUNNER
// =========================

export async function runNiftyRsiEmaCrossoverBacktest(input) {
  const rules = rsiEmaRules(input.options); // bad settings -> 400 before any data is loaded
  const mk = input.mk || NIFTY_MARKET;
  const inr = (x) => money(x, mk);
  const unitWord = rules.limitUnit === "points" ? "points" : mk.gold ? "dollars" : "rupees";

  const assemble = (run) => {
    for (const d of run.days.filter((x) => x.status === "ok")) {
      if (input.slim) delete d.indicatorRows;
    }
    const sum = summarize(run.days, mk.lots ?? 1, mk);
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
      summary.points = round(trades.reduce((a, t) => a + t.points, 0));
      analysis = [...head];
      if (trades.length) {
        const net = (a) => inr(a.reduce((x, t) => x + t.pnl, 0));
        const of = (k) => trades.filter((t) => t.exitType === k);
        analysis.push(`${trades.length} trades: ${of("TARGET").length} hit the trade target (net ${net(of("TARGET"))}), ${of("SL").length} the trade SL (net ${net(of("SL"))}), ` +
          `${of("DAY_TARGET").length} the day target (net ${net(of("DAY_TARGET"))}), ${of("DAY_SL").length} the day SL (net ${net(of("DAY_SL"))}), ` +
          `${of("FORCE").length} closed at ${mk.tradeEnd} (net ${net(of("FORCE"))}). Avg win ${inr(summary.avgWin)} vs avg loss ${inr(summary.avgLoss)}. Total ${summary.points} points.`);
        const ce = trades.filter((t) => t.side === "CE");
        const pe = trades.filter((t) => t.side === "PE");
        analysis.push(`${mk.gold ? "BUY" : "CE"}: ${ce.length} trades, net ${net(ce)}. ${mk.gold ? "SELL" : "PE"}: ${pe.length} trades, net ${net(pe)}.`);
        if (rules.dayTarget !== null || rules.daySl !== null) {
          analysis.push(`Day limits (${unitWord}): ${summary.dayLimits.target} day(s) ended on the day target, ${summary.dayLimits.loss} on the day SL.`);
        }
      }
      analysis.push(...tail.filter((x) => !x.startsWith("Best pivot")));
    }
    return {
      success: run.success,
      strategy: STRATEGY,
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: mk.lotSize,
        lots: mk.lots ?? 1,
        ...(mk.gold ? { market: mk.label, currency: mk.currency, window: `${mk.open} - ${mk.tradeEnd} ${mk.tz || "UTC"}`, spreadCost: mk.spread > 0 ? `${mk.spread} points per trade` : "off" } : {}),
        candleMinutes: rules.timeframe,
        strike:
          mk.gold ? "not used (gold has no strikes)" : rules.strikeMode === "ltp"
            ? `at 09:16 the strike whose premium (09:15 close) is ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}, CE and PE each their own, fixed all day`
            : `${strikeLabel(rules.strikeOffset)} from the NIFTY ${SELECT_TIME} close (nearest ${STEP}), fixed all day`,
        indicators: `EMA ${FAST}, EMA ${SLOW} and RSI ${RSI_PERIOD} on the option's own ${rules.timeframe}-min candles, warmed up on the previous trading day`,
        entry: `after a fresh EMA ${FAST} / EMA ${SLOW} crossover (up), on a candle close with EMA ${FAST} > EMA ${SLOW} and RSI > ${RSI_LEVEL} (the crossover candle counts), before the reverse crossover; fills at the next tick; one entry per crossover`,
        tradeTargetPoints: rules.tradeTarget === null ? false : rules.tradeTarget,
        tradeSlPoints: rules.tradeSl === null ? false : rules.tradeSl,
        maxTradesPerDay: rules.maxTrades === null ? false : rules.maxTrades,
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

  const run = await runDays(input, RsiEmaDaySim, "rsi ema crossover", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
