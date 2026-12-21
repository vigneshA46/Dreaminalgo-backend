/**
 * BACKTEST — nifty_range_lines_option_selling
 *
 * NIFTY option SELLING (1 lot, short) driven by two lines drawn on the NIFTY index:
 *   - the 5-minute NIFTY candle 09:55–10:00: the larger of its open / close is the TOP line, the smaller the BOTTOM line;
 *     its close, rounded to the nearest 50, is the ATM reference. CE = ATM - 400 and PE = ATM + 400 (the strike input
 *     moves the 400), fixed for the day.
 *   - from 10:01 the index is watched on candles of the timeframe input (1 minute by default), the same two lines:
 *       SELL PE : an index candle closes above the TOP line AND its average (O+H+L+C)/4 is above the TOP line and below
 *                 the candle close. Entry on the next candle at market (the first option tick after the candle closed).
 *                 Exit when an index candle closes back below the TOP line.
 *       SELL CE : an index candle closes below the BOTTOM line AND its average is below the BOTTOM line and above the
 *                 candle close. Exit when an index candle closes back above the BOTTOM line.
 *     the two options are evaluated independently, re-entries follow the same rule
 *   - profit lock / trail on each sold option (all in option points from the sell price; defaults SL 15, TSL 30, step 10):
 *       nothing is active until the price has fallen to TSL level = entry - 30. Then SL = entry - 15 (15 points of profit
 *       locked), and for every further 10 points the price falls, both move down 10 (TSL = entry - 40, SL = entry - 25 ...).
 *       The option is bought back when the price rises to the SL.
 *   - day rule: the combined result of CE + PE (points by default) reaching the day target (38) closes everything and stops
 *     the day; an optional day SL does the same. Points or rupees.
 *   - no entries from 15:14, open positions are bought back at 15:14
 */

import { BacktestError, round, minutesBetween } from "./backtest.service.js";
import { runDays, summarize } from "./backtestRunner.js";
import { NIFTY_MARKET, money, spreadCost } from "./market.js";
import { aggregateBars } from "./charts.js";
import { parseDayLimits, limitHit, limitLevels, limitParams } from "./dayLimits.js";

const STRATEGY = "nifty_range_lines_option_selling";
const STEP = 50;
const TF_MINUTES = [1, 3, 5, 15];
const MAX_ITM = 12;
const MAX_OTM = 8;
const MARK_FROM = "09:55"; // the marking candle: 09:55 .. 09:59 bars (closes at 10:00)
const MARK_TO = "09:59";
const SIGNAL_FROM = 601; // 10:01
const TOL = 0.001; // injected level prices are rounded to 4 decimals

export const RANGE_LINES_DEFAULTS = {
  timeframe: 1,
  strike: "ITM8", // CE = ATM - 400, PE = ATM + 400
  trail: { enabled: true, sl: 15, tsl: 30, step: 10 },
  limitUnit: "points",
  dayTarget: { enabled: true, value: 38 },
  daySl: { enabled: false, value: 38 },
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
export function rangeLinesRules(raw = {}) {
  const o = raw && typeof raw === "object" ? raw : {};
  const errors = [];
  const timeframe = o.timeframe === undefined ? RANGE_LINES_DEFAULTS.timeframe : Number(o.timeframe);
  if (!TF_MINUTES.includes(timeframe)) errors.push("options.timeframe must be 1, 3, 5 or 15 (minutes)");
  const strikeOffset = parseStrike(o.strike === undefined ? RANGE_LINES_DEFAULTS.strike : o.strike);
  if (strikeOffset === null) errors.push(`options.strike must be ATM, ITM1 ... ITM${MAX_ITM} or OTM1 ... OTM${MAX_OTM}`);

  const t = o.trail === undefined ? RANGE_LINES_DEFAULTS.trail : o.trail;
  let trail = null;
  if (!t || typeof t !== "object" || typeof t.enabled !== "boolean") errors.push("options.trail must be { enabled, sl, tsl, step }");
  else if (t.enabled) {
    const sl = Number(t.sl ?? RANGE_LINES_DEFAULTS.trail.sl);
    const tsl = Number(t.tsl ?? RANGE_LINES_DEFAULTS.trail.tsl);
    const step = Number(t.step ?? RANGE_LINES_DEFAULTS.trail.step);
    if (![sl, tsl, step].every((x) => Number.isFinite(x) && x > 0)) errors.push("options.trail sl, tsl and step must be points above 0");
    else if (sl > tsl) errors.push("options.trail.sl cannot be larger than options.trail.tsl");
    else trail = { sl, tsl, step };
  }

  const day = parseDayLimits(
    {
      limitUnit: o.limitUnit,
      dayTarget: o.dayTarget === undefined ? RANGE_LINES_DEFAULTS.dayTarget : o.dayTarget,
      daySl: o.daySl === undefined ? RANGE_LINES_DEFAULTS.daySl : o.daySl,
    },
    errors,
  );
  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return { timeframe, strikeOffset, trail, ...day, gapShift: false };
}

export const validateRangeLinesOptions = (options) => {
  rangeLinesRules(options);
};

export class RangeLinesDaySim {
  static usesRange = true;
  static needsPrev = false;
  static needsIndex = true;
  static gold = true; // reads its clock and contract from ctx.market, so it also runs on gold

  constructor(day, data, prev, index, ctx = {}) {
    this.day = day;
    this.mk = ctx.market || NIFTY_MARKET;
    this.name = this.mk.gold ? "Gold" : "NIFTY";
    // the marking candle: 5 minutes. NIFTY 09:55-10:00; gold the first 5 minutes of your window
    this.markFrom = this.mk.gold ? this.mk.open : MARK_FROM;
    this.markEnd = this.mk.gold ? toHHMM(toMin(this.mk.open) + 5) : "10:00";
    this.markTo = toHHMM(toMin(this.markEnd) - 1);
    this.signalFrom = toMin(this.markEnd) + 1;
    this.tradeEnd = this.mk.tradeEnd;
    this.unitLots = this.mk.gold ? this.mk.lots : 1;
    this.data = data;
    this.index = index || {};
    this.rules = rangeLinesRules(ctx.options);
    this.legs = { CE: this.initLeg("CE"), PE: this.initLeg("PE") };
    this.trades = [];
    this.events = [];
    this.now = null;
    this.dayClosed = false;
    this.closeReason = null;
    this.atm = null;
    this.top = null;
    this.bottom = null;
    this.mark = null;
    this.candles = new Map(); // candle end "HH:MM" -> index candle
  }

  initLeg(name) {
    return {
      name, strike: null, dir: -1, lot: this.unitLots, position: false, entryPrice: null, entryTime: null, entryReason: null, entrySignal: null,
      pnl: 0, pts: 0, ltp: 0, strikesUsed: [], firstLevels: null, pendingEntry: null, pendingExit: null,
      active: false, steps: 0, // profit lock: switched on once the price has fallen tsl points; steps = whole steps beyond that
    };
  }

  log(type, msg, extra = {}) {
    this.events.push({ time: this.now, type, message: msg, ...extra });
  }

  // ---------- setup ----------

  setup() {
    const idx = this.index;
    let open = null;
    let close = null;
    for (const m of minutesBetween(this.markFrom, this.markTo)) {
      const b = idx[m];
      if (!b) continue;
      if (open === null) open = b[0];
      close = b[3];
    }
    if (open === null) return `no ${this.name} index data for the ${this.markFrom}-${this.markEnd} candle`;
    this.mark = { open: round(open), close: round(close) };
    this.top = round(Math.max(open, close), 4);
    this.bottom = round(Math.min(open, close), 4);
    this.atm = this.mk.gold ? null : Math.round(close / STEP) * STEP;
    const n = this.rules.strikeOffset;
    if (this.mk.gold) {
      for (const side of ["CE", "PE"]) this.legs[side].strike = this.data[side].keys().next().value; // the one gold series
    } else {
      this.legs.CE.strike = this.atm - n * STEP;
      this.legs.PE.strike = this.atm + n * STEP;
    }
    for (const side of ["CE", "PE"]) {
      const leg = this.legs[side];
      const bars = this.data[side].get(leg.strike);
      if (!bars) return `no ${side} ${leg.strike} data today`;
      leg.strikesUsed.push(leg.strike);
      leg.ltp = bars[this.markTo]?.[3] ?? 0;
    }
    // index candles of the timeframe, aligned to 09:15; the marking candle itself (ends 10:00) is never a signal
    const tf = this.rules.timeframe;
    for (const c of aggregateBars(idx, tf, this.mk.open, this.mk.dataEnd)) this.candles.set(c.end, c);
    this.now = this.markEnd;
    this.log("LEVELS", `${this.name} ${this.markFrom}-${this.markEnd} open ${this.mark.open} close ${this.mark.close} -> TOP ${this.top}, BOTTOM ${this.bottom}, ATM ${this.atm}; CE ${this.legs.CE.strike} / PE ${this.legs.PE.strike}`);
    return null;
  }

  // ---------- orders ----------

  enterPosition(leg, price, signal) {
    leg.position = true;
    leg.entryPrice = price;
    leg.entryTime = this.now;
    leg.entrySignal = signal;
    leg.active = false;
    leg.steps = 0;
    const line = leg.name === "PE" ? this.top : this.bottom;
    leg.entryReason = leg.name === "PE"
      ? `index ${this.rules.timeframe}-min close ${signal.close} > TOP ${line}, avg ${signal.avg}`
      : `index ${this.rules.timeframe}-min close ${signal.close} < BOTTOM ${line}, avg ${signal.avg}`;
    this.log("ENTRY", `SELL ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${leg.entryReason}`, { side: leg.name, strike: leg.strike, price: round(price) });
  }

  exitPosition(leg, price, reason, kind) {
    const pts = leg.entryPrice - price; // sold: gains when the price falls
    const cost = spreadCost(this.mk, leg.lot); // the broker's spread, once per trade (0 when off)
    const pnl = pts * this.mk.lotSize * leg.lot - cost;
    leg.pnl += pnl;
    leg.pts += pts;
    const line = leg.name === "PE" ? this.top : this.bottom;
    this.trades.push({
      side: leg.name,
      strike: leg.strike,
      strikeType: strikeLabel(this.rules.strikeOffset),
      action: "SELL",
      dir: -1,
      lot: leg.lot,
      quantity: leg.lot * this.mk.lotSize,
      entryTime: leg.entryTime,
      entryPrice: round(leg.entryPrice),
      exitTime: this.now,
      exitPrice: round(price),
      pivot: leg.name === "PE" ? "TOP_LINE" : "BOTTOM_LINE",
      line,
      entryReason: leg.entryReason,
      exitReason: reason,
      exitType: kind,
      points: round(pts),
      ...(cost ? { cost: round(cost) } : {}),
      pnl: round(pnl),
      sidePnlAfter: round(leg.pnl),
      trailActive: leg.active,
      trailSteps: leg.steps,
      signal: { close: leg.entrySignal.close, avg: leg.entrySignal.avg, line },
    });
    this.log("EXIT", `BUY BACK ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${reason} | ${pnl.toFixed(0)}`, { side: leg.name, strike: leg.strike, price: round(price), pnl: round(pnl), exitType: kind });
    leg.position = false;
    leg.entryPrice = null;
    leg.entryTime = null;
    leg.entrySignal = null;
    leg.active = false;
    leg.steps = 0;
  }

  squareOffAll(reason, kind = "FORCE") {
    if (this.dayClosed) return;
    for (const leg of Object.values(this.legs)) {
      leg.pendingEntry = null;
      leg.pendingExit = null;
      if (leg.position) this.exitPosition(leg, leg.ltp, reason, kind);
    }
    this.dayClosed = true;
    this.closeReason = reason;
  }

  // ---------- profit lock ----------

  /** TSL level and SL level of a position in its current step */
  trailLevels(leg) {
    const { sl, tsl, step } = this.rules.trail;
    return { tsl: leg.entryPrice - tsl - leg.steps * step, sl: leg.entryPrice - sl - leg.steps * step };
  }

  updateTrail(leg, price) {
    const t = this.rules.trail;
    if (!t) return;
    if (!leg.active && price <= leg.entryPrice - t.tsl + TOL) leg.active = true;
    if (leg.active) {
      const k = Math.floor((leg.entryPrice - t.tsl - price + TOL) / t.step);
      if (k > leg.steps) leg.steps = k;
    }
  }

  // ---------- signals (on an index candle close) ----------

  evaluate(c) {
    const avg = (c.open + c.high + c.low + c.close) / 4;
    const pe = this.legs.PE;
    const ce = this.legs.CE;
    // PE: sell when the index closes above the top line, buy back when it closes back below it
    if (pe.position) {
      if (c.close < this.top) pe.pendingExit = { reason: `index ${this.rules.timeframe}-min close ${round(c.close)} < TOP ${this.top}` };
    } else if (c.close > this.top && avg > this.top && avg < c.close) {
      pe.pendingEntry = { close: round(c.close), avg: round(avg) };
    }
    // CE: sell when the index closes below the bottom line, buy back when it closes back above it
    if (ce.position) {
      if (c.close > this.bottom) ce.pendingExit = { reason: `index ${this.rules.timeframe}-min close ${round(c.close)} > BOTTOM ${this.bottom}` };
    } else if (c.close < this.bottom && avg < this.bottom && avg > c.close) {
      ce.pendingEntry = { close: round(c.close), avg: round(avg) };
    }
  }

  // ---------- ticks ----------

  fillPending(leg, price) {
    if (leg.pendingExit && leg.position) this.exitPosition(leg, price, leg.pendingExit.reason, "SIGNAL");
    leg.pendingExit = null;
    if (leg.pendingEntry && !leg.position && !this.dayClosed && this.now < this.tradeEnd) this.enterPosition(leg, price, leg.pendingEntry);
    leg.pendingEntry = null;
  }

  onTick(leg, price, first = false) {
    leg.ltp = price;
    if (this.now >= this.tradeEnd) {
      this.squareOffAll(`TIME EXIT ${this.tradeEnd}`);
      return;
    }
    if (first) this.fillPending(leg, price);
    if (leg.position && this.rules.trail) {
      this.updateTrail(leg, price);
      if (leg.active) {
        const lv = this.trailLevels(leg);
        if (price >= lv.sl - TOL) this.exitPosition(leg, price, `Profit lock hit: price ${price.toFixed(2)} >= SL ${round(lv.sl)} (TSL ${round(lv.tsl)}, step ${leg.steps})`, "TSL");
      }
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
    const t = this.rules.trail;
    if (t) {
      if (!leg.active) out.push(leg.entryPrice - t.tsl);
      else {
        const lv = this.trailLevels(leg);
        out.push(lv.sl, lv.tsl - t.step); // the stop, and the next step down
      }
    }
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
    const err = this.setup();
    if (err) return err;

    for (const m of minutesBetween(this.markEnd, this.mk.dataEnd)) {
      this.now = m;
      const end = toMin(m);
      if (end >= toMin(this.tradeEnd)) {
        // time exit: every open position is bought back at its OWN first price of this minute
        for (const side of ["CE", "PE"]) {
          const leg = this.legs[side];
          const bar = this.data[side].get(leg.strike)?.[m];
          if (bar) leg.ltp = bar[0];
        }
        this.squareOffAll(`TIME EXIT ${this.tradeEnd}`);
        break;
      }
      // an index candle completes at this minute (the marking candle ends at 10:00 and is no signal)
      if (end >= this.signalFrom && this.candles.has(m)) this.evaluate(this.candles.get(m));
      if (end < this.signalFrom) continue;
      for (const side of ["CE", "PE"]) {
        const leg = this.legs[side];
        const bar = this.data[side].get(leg.strike)?.[m];
        if (bar) this.runBar(leg, bar);
        else this.onTick(leg, leg.ltp, true); // no print this minute: orders fill at the last price
        if (this.dayClosed) break;
      }
      if (this.dayClosed) break;
    }
    if (!this.dayClosed) this.squareOffAll(`TIME EXIT ${this.tradeEnd}`);
    return null;
  }

  // ---------- per-day report ----------

  dayExtras() {
    const tf = this.rules.timeframe;
    const trades = this.trades;
    const idxCandles = [...this.candles.values()].map(({ time, end, open, high, low, close }) => ({ time, end, open: round(open), high: round(high), low: round(low), close: round(close) }));
    const markers = [];
    for (const t of trades) {
      markers.push({ time: t.entryTime, kind: t.side === "PE" ? "buy" : "sell", at: t.side === "PE" ? "low" : "high", text: `SELL ${t.side} ${t.strike}` });
      markers.push({ time: t.exitTime, kind: "exit", at: t.side === "PE" ? "high" : "low", text: `BUY BACK ${t.side} (${t.pnl >= 0 ? "+" : ""}${Math.round(t.pnl)})` });
    }
    return {
      atm: this.atm,
      markCandle: this.mark,
      lines: { top: this.top, bottom: this.bottom },
      strikes: { CE: this.legs.CE.strike, PE: this.legs.PE.strike },
      charts: [
        {
          id: "nifty-lines",
          title: `${this.name} ${tf}-min · top / bottom lines of the ${this.markFrom}-${this.markEnd} candle`,
          subtitle: `TOP ${this.top} (a close above it sells PE), BOTTOM ${this.bottom} (a close below it sells CE)`,
          tf,
          candles: idxCandles,
          lines: [],
          levels: [
            { name: `TOP ${this.top}`, value: this.top, color: "#e03131", dash: "6 4" },
            { name: `BOTTOM ${this.bottom}`, value: this.bottom, color: "#1c7ed6", dash: "6 4" },
          ],
          markers,
        },
        ...["CE", "PE"].map((side) => {
          const leg = this.legs[side];
          const list = trades.filter((t) => t.side === side);
          return {
            id: `sell-${side}-${leg.strike}`,
            title: `${side} ${leg.strike} · ${tf}-min (sold)`,
            subtitle: "orange diamond = bought back",
            tf,
            candles: aggregateBars(this.data[side].get(leg.strike), tf, this.mk.open, this.mk.dataEnd),
            lines: [],
            levels: [],
            markers: list.flatMap((t) => [
              { time: t.entryTime, kind: "sell", price: t.entryPrice, text: `SELL @ ${t.entryPrice}` },
              { time: t.exitTime, kind: "exit", price: t.exitPrice, text: `BUY BACK @ ${t.exitPrice} (${t.pnl >= 0 ? "+" : ""}${Math.round(t.pnl)})` },
            ]),
          };
        }),
      ],
    };
  }
}

export async function runNiftyRangeLinesSellingBacktest(input) {
  const rules = rangeLinesRules(input.options); // bad settings -> 400 before any data is loaded
  const mk = input.mk || NIFTY_MARKET;
  const inr = (x) => money(x, mk);
  const unitWord = rules.limitUnit === "points" ? "points" : mk.gold ? "dollars" : "rupees";

  const assemble = (run) => {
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
        analysis.push(`${trades.length} sold positions: ${of("SIGNAL").length} bought back when the index crossed back over its line (net ${net(of("SIGNAL"))}), ` +
          `${of("TSL").length} by the profit lock (net ${net(of("TSL"))}), ${of("DAY_TARGET").length} on the day target (net ${net(of("DAY_TARGET"))}), ` +
          `${of("DAY_SL").length} on the day SL (net ${net(of("DAY_SL"))}), ${of("FORCE").length} at ${mk.tradeEnd} (net ${net(of("FORCE"))}). Avg win ${inr(summary.avgWin)} vs avg loss ${inr(summary.avgLoss)}. Total ${summary.points} points.`);
        const ce = trades.filter((t) => t.side === "CE");
        const pe = trades.filter((t) => t.side === "PE");
        analysis.push(`${mk.gold ? "Short gold" : "Sold CE"} (index below the bottom line): ${ce.length} trades, net ${net(ce)}. ${mk.gold ? "Long gold" : "Sold PE"} (index above the top line): ${pe.length} trades, net ${net(pe)}.`);
        if (rules.dayTarget !== null || rules.daySl !== null) {
          analysis.push(`Day rule (${unitWord}): ${summary.dayLimits.target} day(s) ended on the target, ${summary.dayLimits.loss} on the day SL.`);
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
        position: mk.gold ? "a close above the top line goes long gold, a close below the bottom line goes short gold" : "SELL (short) 1 lot of each option",
        candleMinutes: rules.timeframe,
        markingCandle: `${mk.gold ? "Gold" : "NIFTY"} 5-min candle ${mk.gold ? `${mk.open}-${toHHMM(toMin(mk.open) + 5)} (the first 5 minutes of your window)` : "09:55-10:00"}: top line = larger of open / close, bottom line = smaller; its close gives ATM`,
        strike: mk.gold ? "not used (gold has no strikes)" : `${strikeLabel(rules.strikeOffset)}: CE = ATM ${rules.strikeOffset >= 0 ? "-" : "+"} ${Math.abs(rules.strikeOffset) * STEP}, PE = ATM ${rules.strikeOffset >= 0 ? "+" : "-"} ${Math.abs(rules.strikeOffset) * STEP}, fixed all day`,
        entry: `from ${mk.gold ? toHHMM(toMin(mk.open) + 6) : "10:01"}: an index candle closes above the top line (average above the top line and below the close) sells PE; closes below the bottom line (average below the bottom line and above the close) sells CE; filled at the next candle`,
        exit: "an index candle closes back below the top line (PE) / above the bottom line (CE), or the profit lock",
        profitLock: rules.trail
          ? `inactive until the price falls ${rules.trail.tsl} points (TSL level); then SL locks ${rules.trail.sl} points of profit; both move ${rules.trail.step} points for every further ${rules.trail.step} points of fall`
          : false,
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

  const run = await runDays(input, RangeLinesDaySim, "range lines selling", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
