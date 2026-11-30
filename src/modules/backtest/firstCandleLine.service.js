/**
 * BACKTEST — nifty_first_candle_line_option_buying
 *
 * NIFTY option buying on 1-minute data (the candle timeframe is an input). The NIFTY index picks the strike, the
 * options are traded, CE and PE independently:
 *   - the close of the first NIFTY candle is ATM; CE and PE use that strike (shifted by the strike input:
 *     ITM = CE below ATM / PE above, OTM the other way)
 *   - the close of each option's first candle is its reference line
 *   - BUY: a candle closes above the line AND its average price (O+H+L+C)/4 is above the line AND below the candle
 *     close -> one lot, filled at the next candle's first tick. The first candle itself never triggers.
 *   - EXIT: close based = any candle closes below the line (read on the candle close, filled at the next tick);
 *     tick based = the price trades down to the line (filled on that tick). The input picks one of the two.
 *   - re-entries whenever the condition appears again; the lot size grows by one on every new trade, for CE and
 *     PE separately (1st trade 1 lot, 2nd trade 2 lots ...)
 *   - day limits (each can be switched on or off): the combined CE+PE profit reaches the target, or the combined loss
 *     reaches the SL -> everything is closed, no more trades. Measured in POINTS (price points, added over both legs,
 *     lots not counted: the strategy's own "8 points") or in RUPEES (lots counted). The limit fills at the level.
 *   - 15:20: open trades are closed, no entries from then on.
 */

import { BacktestError, round, minutesBetween, LOTSIZE } from "./backtest.service.js";
import { runDays, summarize, inr } from "./backtestRunner.js";
import { aggregateBars, optionMarkers } from "./charts.js";

const DAY_END = "15:20";
const STEP = 50;
const TF_MINUTES = [1, 3, 5, 15];
const MAX_ITM = 8;
const MAX_OTM = 5;
const STRATEGY = "nifty_first_candle_line_option_buying";

export const LINE_DEFAULTS = {
  timeframe: 1,
  strike: "ATM",
  slType: "close",
  limitUnit: "points",
  dayTarget: { enabled: true, value: 8 },
  daySl: { enabled: false, value: 8 },
};

const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

/** "ATM" -> 0, "ITM2" -> 2, "OTM1" -> -1 (steps in the money), or null */
const parseStrike = (s) => {
  const m = /^(ATM|ITM(\d+)|OTM(\d+))$/.exec(String(s).toUpperCase());
  if (!m) return null;
  if (m[1] === "ATM") return 0;
  if (m[2]) return Number(m[2]) >= 1 && Number(m[2]) <= MAX_ITM ? Number(m[2]) : null;
  return Number(m[3]) >= 1 && Number(m[3]) <= MAX_OTM ? -Number(m[3]) : null;
};
const strikeLabel = (n) => (n === 0 ? "ATM" : n > 0 ? `ITM${n}` : `OTM${-n}`);

/** request body "options" -> rules; throws BacktestError(400) with a list of messages */
export function lineRules(raw = {}) {
  const o = raw && typeof raw === "object" ? raw : {};
  const errors = [];
  const timeframe = o.timeframe === undefined ? LINE_DEFAULTS.timeframe : Number(o.timeframe);
  if (!TF_MINUTES.includes(timeframe)) errors.push("options.timeframe must be 1, 3, 5 or 15 (minutes)");
  const strikeIn = o.strike === undefined ? LINE_DEFAULTS.strike : o.strike;
  const strikeOffset = parseStrike(strikeIn);
  if (strikeOffset === null) errors.push(`options.strike must be ATM, ITM1 ... ITM${MAX_ITM} or OTM1 ... OTM${MAX_OTM}`);
  const slType = o.slType === undefined ? LINE_DEFAULTS.slType : String(o.slType).toLowerCase();
  if (!["close", "tick"].includes(slType)) errors.push("options.slType must be close or tick");
  const limitUnit = o.limitUnit === undefined ? LINE_DEFAULTS.limitUnit : String(o.limitUnit).toLowerCase();
  if (!["points", "rupees"].includes(limitUnit)) errors.push("options.limitUnit must be points or rupees");
  const limit = (name) => {
    const v = o[name] === undefined ? LINE_DEFAULTS[name] : o[name];
    if (!v || typeof v !== "object" || typeof v.enabled !== "boolean") {
      errors.push(`options.${name} must be { enabled: true | false, value: amount }`);
      return null;
    }
    if (!v.enabled) return null;
    const value = Number(v.value);
    if (!Number.isFinite(value) || value <= 0) {
      errors.push(`options.${name}.value must be an amount above 0 when enabled`);
      return null;
    }
    return value;
  };
  const dayTarget = limit("dayTarget");
  const daySl = limit("daySl");
  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return { timeframe, strikeOffset, slType, limitUnit, dayTarget, daySl };
}

export const validateFirstCandleLineOptions = (options) => {
  lineRules(options);
};

export class FirstCandleLineDaySim {
  static needsPrev = false;
  static needsIndex = true;

  constructor(day, data, prev, index, ctx = {}) {
    this.day = day;
    this.data = data; // nearest-expiry option bars, today
    this.index = index || {};
    this.rules = lineRules(ctx.options);
    this.legs = { CE: this.initLeg("CE"), PE: this.initLeg("PE") };
    this.trades = [];
    this.events = [];
    this.now = null;
    this.dayClosed = false;
    this.closeReason = null;
    this.atm = null;
  }

  initLeg(name) {
    return {
      name, strike: null, line: null, position: false, entryPrice: null, entryTime: null, entryLot: 0, entryReason: null, entrySignal: null,
      trades: 0, pnl: 0, pts: 0, ltp: 0, strikesUsed: [], firstLevels: null, maxLot: 0, pendingEntry: null, pendingExit: null,
    };
  }

  log(type, msg, extra = {}) {
    this.events.push({ time: this.now, type, message: msg, ...extra });
  }

  // ---------- setup ----------

  /** candle of the bars [from, to) minutes: { o, h, l, c } or null */
  candleOf(bars, fromMin, toMinExcl) {
    let o = null;
    let h = -Infinity;
    let l = Infinity;
    let c = null;
    for (let x = fromMin; x < toMinExcl; x++) {
      const b = bars?.[toHHMM(x)];
      if (!b) continue;
      if (o === null) o = b[0];
      h = Math.max(h, b[1]);
      l = Math.min(l, b[2]);
      c = b[3];
    }
    return o === null ? null : { o, h, l, c };
  }

  setup() {
    const tf = this.rules.timeframe;
    const first = this.candleOf(this.index, 555, 555 + tf);
    let niftyClose = first?.c ?? null;
    if (niftyClose === null) {
      for (let x = 555 + tf - 1; x >= 555 && niftyClose === null; x--) niftyClose = this.data.spot?.[toHHMM(x)] ?? null;
    }
    if (niftyClose === null) return "no NIFTY data for the first candle";
    this.atm = Math.round(niftyClose / STEP) * STEP;
    this.niftyClose = round(niftyClose, 2);
    const n = this.rules.strikeOffset;
    this.legs.CE.strike = this.atm - n * STEP;
    this.legs.PE.strike = this.atm + n * STEP;
    for (const side of ["CE", "PE"]) {
      const leg = this.legs[side];
      const c = this.candleOf(this.data[side].get(leg.strike), 555, 555 + tf);
      if (!c) return `no ${side} ${leg.strike} data in the first candle`;
      leg.line = round(c.c, 2);
      leg.ltp = c.c;
      leg.strikesUsed.push(leg.strike);
      this.log("LEVELS", `${side} ${leg.strike} reference line ${leg.line} (close of its first ${tf}-min candle)`, { side, strike: leg.strike, line: leg.line });
    }
    this.log("SELECT", `NIFTY first ${tf}-min candle closed ${this.niftyClose} -> ATM ${this.atm}; ${strikeLabel(n)}: CE ${this.legs.CE.strike} / PE ${this.legs.PE.strike}`);
    return null;
  }

  // ---------- money ----------

  unitsOf(leg, price) {
    return this.rules.limitUnit === "points" ? price - leg.entryPrice : (price - leg.entryPrice) * LOTSIZE * leg.entryLot;
  }

  running(leg) {
    return leg.position ? this.unitsOf(leg, leg.ltp) : 0;
  }

  realized(leg) {
    return this.rules.limitUnit === "points" ? leg.pts : leg.pnl;
  }

  total() {
    const { CE, PE } = this.legs;
    return this.realized(CE) + this.realized(PE) + this.running(CE) + this.running(PE);
  }

  // ---------- orders ----------

  enterPosition(leg, price, signal) {
    leg.trades += 1;
    leg.position = true;
    leg.entryPrice = price;
    leg.entryTime = this.now;
    leg.entryLot = leg.trades; // 1st trade 1 lot, 2nd 2 lots ... independently per side
    leg.maxLot = Math.max(leg.maxLot, leg.entryLot);
    leg.entrySignal = signal;
    leg.entryReason = `${this.rules.timeframe}-min close ${signal.close} > line ${leg.line}, avg ${signal.avg}`;
    this.log("ENTRY", `BUY ${leg.name} ${leg.strike} @ ${price.toFixed(2)} lot ${leg.entryLot} | ${leg.entryReason}`, { side: leg.name, strike: leg.strike, price: round(price), lot: leg.entryLot });
  }

  exitPosition(leg, price, reason, kind) {
    const pts = price - leg.entryPrice;
    const pnl = pts * LOTSIZE * leg.entryLot;
    leg.pnl += pnl;
    leg.pts += pts;
    this.trades.push({
      side: leg.name,
      strike: leg.strike,
      strikeType: strikeLabel(this.rules.strikeOffset),
      lot: leg.entryLot,
      quantity: leg.entryLot * LOTSIZE,
      entryTime: leg.entryTime,
      entryPrice: round(leg.entryPrice),
      exitTime: this.now,
      exitPrice: round(price),
      pivot: "REF_LINE",
      line: leg.line,
      entryReason: leg.entryReason,
      exitReason: reason,
      exitType: kind,
      points: round(pts),
      pnl: round(pnl),
      sidePnlAfter: round(leg.pnl),
      signal: { close: leg.entrySignal.close, avg: leg.entrySignal.avg, line: leg.line },
    });
    this.log("EXIT", `EXIT ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${reason} | ${pnl.toFixed(0)}`, { side: leg.name, strike: leg.strike, price: round(price), pnl: round(pnl), exitType: kind });
    leg.position = false;
    leg.entryPrice = null;
    leg.entryTime = null;
    leg.entrySignal = null;
  }

  limitLabel(v) {
    return this.rules.limitUnit === "points" ? `${v} pts` : `Rs ${v}`;
  }

  squareOffAll(reason) {
    if (this.dayClosed) return;
    const kind = /^MTM -/.test(reason) ? "DAY_SL" : /^MTM \+/.test(reason) ? "DAY_TARGET" : "FORCE";
    for (const leg of Object.values(this.legs)) {
      leg.pendingEntry = null;
      leg.pendingExit = null;
      if (leg.position) this.exitPosition(leg, leg.ltp, reason, kind);
    }
    this.dayClosed = true;
    this.closeReason = reason;
  }

  checkMtm() {
    if (this.dayClosed) return;
    const { dayTarget, daySl, limitUnit } = this.rules;
    const tol = limitUnit === "points" ? 0.001 : 0.1; // injected level prices are rounded to 4 decimals
    const total = this.total();
    if (daySl !== null && total <= -daySl + tol) {
      this.log("MTM", `DAY SL HIT (${total.toFixed(2)})`);
      this.squareOffAll(`MTM -${this.limitLabel(daySl)}`);
    } else if (dayTarget !== null && total >= dayTarget - tol) {
      this.log("MTM", `DAY TARGET HIT (${total.toFixed(2)})`);
      this.squareOffAll(`MTM +${this.limitLabel(dayTarget)}`);
    }
  }

  // ---------- signals (on an option candle close) ----------

  evaluateCandle(leg, end) {
    const tf = this.rules.timeframe;
    const c = this.candleOf(this.data[leg.name].get(leg.strike), end - tf, end);
    if (!c) return;
    const avg = (c.o + c.h + c.l + c.c) / 4;
    if (leg.position) {
      if (this.rules.slType === "close" && c.c < leg.line) leg.pendingExit = { reason: `${tf}-min close ${round(c.c)} < line ${leg.line}` };
    } else if (c.c > leg.line && avg > leg.line && avg < c.c) {
      leg.pendingEntry = { close: round(c.c), avg: round(avg), end: toHHMM(end) };
    }
  }

  // ---------- ticks ----------

  fillPending(leg, price) {
    if (leg.pendingExit && leg.position) this.exitPosition(leg, price, leg.pendingExit.reason, "SL");
    leg.pendingExit = null;
    if (leg.pendingEntry && !leg.position && !this.dayClosed && this.now < DAY_END) {
      if (this.rules.slType === "tick" && price <= leg.line) {
        this.log("SKIP", `${leg.name} entry skipped: price ${price.toFixed(2)} is already at or below the line ${leg.line}`, { side: leg.name });
      } else {
        this.enterPosition(leg, price, leg.pendingEntry);
      }
    }
    leg.pendingEntry = null;
  }

  onTick(leg, price, first = false) {
    leg.ltp = price;
    if (this.now >= DAY_END) {
      this.squareOffAll(`TIME EXIT ${DAY_END}`);
      return;
    }
    if (first) this.fillPending(leg, price);
    if (leg.position && this.rules.slType === "tick" && price <= leg.line + 1e-9) {
      this.exitPosition(leg, price, `Tick ${price.toFixed(2)} <= line ${leg.line}`, "SL");
    }
    this.checkMtm();
  }

  /** option prices where something happens: the tick stop at the line, the day limits (a tick is put there) */
  levelCandidates(leg) {
    if (!leg.position) return [];
    const out = [];
    if (this.rules.slType === "tick") out.push(leg.line);
    const other = this.legs[leg.name === "CE" ? "PE" : "CE"];
    const rest = this.realized(this.legs.CE) + this.realized(this.legs.PE) + this.running(other);
    const f = this.rules.limitUnit === "points" ? 1 : LOTSIZE * leg.entryLot;
    if (this.rules.dayTarget !== null) out.push(leg.entryPrice + (this.rules.dayTarget - rest) / f);
    if (this.rules.daySl !== null) out.push(leg.entryPrice + (-this.rules.daySl - rest) / f);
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
    const tf = this.rules.timeframe;
    const firstEnd = 555 + tf;

    for (const m of minutesBetween(toHHMM(firstEnd), "15:29")) {
      this.now = m;
      const end = toMin(m);
      if (end >= toMin(DAY_END)) {
        // time exit: every open trade closes at its OWN first price of this minute
        for (const side of ["CE", "PE"]) {
          const leg = this.legs[side];
          const bar = this.data[side].get(leg.strike)?.[m];
          if (bar) leg.ltp = bar[0];
        }
        this.squareOffAll(`TIME EXIT ${DAY_END}`);
        break;
      }
      // a candle closes here (not the first one: it only marks the line)
      if (end < toMin(DAY_END) && end > firstEnd && (end - 555) % tf === 0) {
        for (const side of ["CE", "PE"]) this.evaluateCandle(this.legs[side], end);
      }
      for (const side of ["CE", "PE"]) {
        const leg = this.legs[side];
        const bar = this.data[side].get(leg.strike)?.[m];
        if (bar) this.runBar(leg, bar);
        else this.onTick(leg, leg.ltp, true); // no print this minute: orders fill at the last price
        if (this.dayClosed) break;
      }
      if (this.dayClosed) break;
    }
    if (!this.dayClosed) this.squareOffAll(`TIME EXIT ${DAY_END}`);
    return null;
  }

  // ---------- per-day report ----------

  dayExtras() {
    const tf = this.rules.timeframe;
    return {
      atm: this.atm,
      niftyFirstClose: this.niftyClose,
      lines: { CE: this.legs.CE.line, PE: this.legs.PE.line },
      strikes: { CE: this.legs.CE.strike, PE: this.legs.PE.strike },
      charts: ["CE", "PE"].map((side) => {
        const leg = this.legs[side];
        return {
          id: `opt-${side}-${leg.strike}`,
          title: `${side} ${leg.strike} · ${tf}-min · reference line`,
          subtitle: `line ${leg.line} = close of the first ${tf}-min candle`,
          tf,
          candles: aggregateBars(this.data[side].get(leg.strike), tf),
          lines: [],
          levels: [{ name: `Line ${leg.line}`, value: leg.line, color: "#7048e8", dash: "6 4" }],
          markers: optionMarkers(this.trades.filter((t) => t.side === side)),
        };
      }),
    };
  }
}

export async function runNiftyFirstCandleLineBacktest(input) {
  const rules = lineRules(input.options); // bad settings -> 400 before any data is loaded
  const unitWord = rules.limitUnit === "points" ? "points" : "rupees";
  const lim = (v) => (rules.limitUnit === "points" ? `${v} points` : inr(v));

  const assemble = (run) => {
    const sum = summarize(run.days, 1);
    let summary = null;
    let analysis = ["No traded days in this range."];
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
      summary.maxLot = Math.max(0, ...trades.map((t) => t.lot));
      const byLot = {};
      for (const t of trades) {
        const k = `${t.lot} lot${t.lot === 1 ? "" : "s"}`;
        byLot[k] = byLot[k] || { trades: 0, pnl: 0 };
        byLot[k].trades += 1;
        byLot[k].pnl = round(byLot[k].pnl + t.pnl);
      }
      summary.byLot = byLot;
      analysis = head.map((x) => x.replace("with 1 lot per trade", "with the lot size growing by one on every new trade"));
      if (trades.length) {
        const net = (a) => inr(a.reduce((x, t) => x + t.pnl, 0));
        const of = (k) => trades.filter((t) => t.exitType === k);
        analysis.push(`${trades.length} trades: ${of("SL").length} stopped on the ${rules.slType === "close" ? "candle close" : "tick"} below the line (net ${net(of("SL"))}), ` +
          `${of("DAY_TARGET").length} on the day target (net ${net(of("DAY_TARGET"))}), ${of("DAY_SL").length} on the day SL (net ${net(of("DAY_SL"))}), ` +
          `${of("FORCE").length} closed at ${DAY_END} (net ${net(of("FORCE"))}). Avg win ${inr(summary.avgWin)} vs avg loss ${inr(summary.avgLoss)}.`);
        analysis.push(`The lot size grows by one on every new trade of a side: up to ${summary.maxLot} lots were used. Total ${summary.points} points over all trades.`);
        if (rules.dayTarget !== null || rules.daySl !== null) {
          analysis.push(`Day limits (${unitWord}): ${summary.dayLimits.target} day(s) ended at the ${rules.dayTarget === null ? "(off)" : `+${lim(rules.dayTarget)}`} target, ${summary.dayLimits.loss} at the ${rules.daySl === null ? "(off)" : `-${lim(rules.daySl)}`} SL.`);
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
        lotSize: LOTSIZE,
        lots: "1, +1 on every new trade (CE and PE separately)",
        candleMinutes: rules.timeframe,
        strike: `${strikeLabel(rules.strikeOffset)} from the close of the first ${rules.timeframe}-min NIFTY candle (nearest ${STEP})`,
        line: `close of each option's first ${rules.timeframe}-min candle`,
        entry: "candle close above the line, average price above the line and below the close; fills at the next candle's first tick",
        stopLoss: rules.slType === "close" ? "a candle closes below the line (filled at the next tick)" : "the price trades down to the line (filled on that tick)",
        limitUnit: rules.limitUnit,
        dayTargetLimit: rules.dayTarget === null ? false : `${rules.dayTarget} ${unitWord}`,
        daySlLimit: rules.daySl === null ? false : `${rules.daySl} ${unitWord}`,
        // rupee limits are also given in the standard fields so the analysis can draw them
        ...(rules.limitUnit === "rupees" ? { dayTarget: rules.dayTarget ?? undefined, dayMaxLoss: rules.daySl === null ? undefined : -rules.daySl } : {}),
        tradeEnd: DAY_END,
      },
      summary,
      analysis,
      days: run.days,
      errors: run.errors,
      logs: run.logs,
      meta: run.meta,
    };
  };

  const run = await runDays(input, FirstCandleLineDaySim, "first candle line", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
