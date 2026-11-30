/**
 * BACKTEST — nifty_futures_pivot_vwap_option_buying
 *
 * A low-budget strategy: always exactly 1 lot (65 qty), no lot increases. Signals come from 5-minute candles of the
 * current-month NIFTY FUTURES, using two lines only: the daily pivot P (from the futures' previous-day high, low and
 * close, same contract) and the futures' intraday VWAP (volume-weighted, from 09:15).
 *
 *   - 09:20: the CE and the PE strike priced nearest Rs. 200 (09:19 close) are picked and kept all day
 *   - a 5-min futures candle closes above BOTH P and VWAP -> buy CE; that CE exits when a later candle closes
 *     below EITHER VWAP or P
 *   - a candle closes below BOTH -> buy PE; that PE exits when a later candle closes above EITHER
 *   - re-entries whenever the condition appears again; one candle can exit one side and enter the other
 *   - one overall MTM for both legs: at +Rs. 3,000 or -Rs. 3,000 on any tick everything is closed and the day is over
 *   - any open trade is closed at 15:14
 *
 * Fills: a candle-close signal fills at the option's first tick of the next minute (the minute the candle closes);
 * the MTM limits fill exactly at the level (the tick path gets a tick there). The first futures candle closes at 09:20,
 * the same moment the strikes are picked, so it already counts as a signal. Runs on the stored (Cloudflare) data only:
 * NIFTY futures history is not part of the Dhan option feed.
 */

import { BacktestError, round, minutesBetween, LOTSIZE, TRADE_END } from "./backtest.service.js";
import { runDays, summarize, inr } from "./backtestRunner.js";
import { aggregateBars, indexMarkers, optionTradeCharts } from "./charts.js";
import { dayHlc } from "./futures.js";
import { assertFuturesRange } from "./cloudflareData.js";

const SELECT_TIME = "09:20";
const TARGET_LTP = 200;
const CANDLE_MIN = 5;
const MTM_LIMIT = 3000;
const LOTS = 1;
const TOL = 0.1; // injected level prices are rounded to 4 decimals: Rs 0.1 tolerance on the MTM limits
const STRATEGY = "nifty_futures_pivot_vwap_option_buying";

const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

export class FuturesPivotVwapDaySim {
  static needsPrev = false;
  static needsIndex = false;
  static needsFutures = true;

  constructor(day, data, prev, index, ctx = {}) {
    this.day = day;
    this.data = data; // nearest-expiry option bars, today
    this.fut = ctx.futures?.today;
    this.prevFut = ctx.futures?.prev;
    this.legs = { CE: this.initLeg("CE"), PE: this.initLeg("PE") };
    this.trades = [];
    this.events = [];
    this.now = null;
    this.dayClosed = false;
    this.closeReason = null;
    this.mtmLimit = MTM_LIMIT; // one overall MTM limit, both directions
    this.pivot = null;
    this.vwapAt = {};
    this.candles = [];
  }

  initLeg(name) {
    return {
      name, strike: null, position: false, entryPrice: null, entryTime: null, entryReason: null, entrySignal: null,
      pnl: 0, ltp: 0, strikesUsed: [], firstLevels: null, maxLot: LOTS, pendingEntry: null, pendingExit: null,
    };
  }

  log(type, msg, extra = {}) {
    this.events.push({ time: this.now, type, message: msg, ...extra });
  }

  // ---------- futures: pivot, VWAP, candles ----------

  prepareFutures() {
    const hlc = dayHlc(this.prevFut);
    if (!hlc) return "no previous-day futures data";
    this.prevHlc = hlc;
    this.pivot = round((hlc.high + hlc.low + hlc.close) / 3, 2);
    const bars = this.fut?.bars || {};
    let pv = 0;
    let vol = 0;
    let last = null;
    for (const m of minutesBetween("09:15", "15:29")) {
      const b = bars[m];
      if (b) {
        const v = Number(b[4]) || 0;
        pv += ((b[1] + b[2] + b[3]) / 3) * v;
        vol += v;
        if (vol > 0) last = pv / vol;
      }
      this.vwapAt[m] = last;
    }
    if (!Object.keys(bars).length) return "no futures data for this day";
    return null;
  }

  /** the futures candle that closes at minute m: { close, vwap } from the 1-min bars m-5 ... m-1 */
  candleClosing(m) {
    const bars = this.fut.bars;
    const end = toMin(m);
    let close = null;
    for (let x = end - 1; x >= end - CANDLE_MIN; x--) {
      const b = bars[toHHMM(x)];
      if (b) {
        close = b[3];
        break;
      }
    }
    let vwap = null;
    for (let x = end - 1; x >= 555 && vwap === null; x--) vwap = this.vwapAt[toHHMM(x)] ?? null;
    return close === null || vwap === null ? null : { close, vwap: round(vwap, 2), end: m };
  }

  // ---------- strikes ----------

  closeBefore(side, strike, hhmm) {
    const bars = this.data[side].get(strike);
    for (let x = toMin(hhmm); x >= 555; x--) {
      const b = bars?.[toHHMM(x)];
      if (b && b[3] > 0) return b[3];
    }
    return null;
  }

  selectStrike(side) {
    const rows = [];
    for (const strike of this.data[side].keys()) {
      const px = this.closeBefore(side, strike, "09:19");
      if (px) rows.push([strike, px]);
    }
    rows.sort((a, b) => a[0] - b[0]);
    rows.sort((a, b) => Math.abs(a[1] - TARGET_LTP) - Math.abs(b[1] - TARGET_LTP));
    return rows[0] || null;
  }

  // ---------- money ----------

  runningPnl(leg) {
    return leg.position ? (leg.ltp - leg.entryPrice) * LOTSIZE * LOTS : 0;
  }

  realizedTotal() {
    return this.legs.CE.pnl + this.legs.PE.pnl;
  }

  // ---------- orders ----------

  enterPosition(leg, price, signal) {
    leg.position = true;
    leg.entryPrice = price;
    leg.entryTime = this.now;
    leg.entrySignal = signal;
    leg.entryReason = `Futures 5-min close ${signal.close} ${leg.name === "CE" ? ">" : "<"} P ${this.pivot} and VWAP ${signal.vwap}`;
    this.log("ENTRY", `BUY ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${leg.entryReason}`, { side: leg.name, strike: leg.strike, price: round(price) });
  }

  exitPosition(leg, price, reason, kind, exitSignal = null) {
    const pnl = (price - leg.entryPrice) * LOTSIZE * LOTS;
    leg.pnl += pnl;
    this.trades.push({
      side: leg.name,
      strike: leg.strike,
      lot: LOTS,
      quantity: LOTSIZE * LOTS,
      entryTime: leg.entryTime,
      entryPrice: round(leg.entryPrice),
      exitTime: this.now,
      exitPrice: round(price),
      pivot: "FUT_PV",
      entryReason: leg.entryReason,
      exitReason: reason,
      exitType: kind,
      pnl: round(pnl),
      sidePnlAfter: round(leg.pnl),
      signal: { futuresClose: leg.entrySignal.close, pivot: this.pivot, vwap: leg.entrySignal.vwap },
      ...(exitSignal ? { exitSignal: { futuresClose: exitSignal.close, pivot: this.pivot, vwap: exitSignal.vwap } } : {}),
    });
    this.log("EXIT", `EXIT ${leg.name} ${leg.strike} @ ${price.toFixed(2)} | ${reason} | ${pnl.toFixed(0)}`, { side: leg.name, strike: leg.strike, price: round(price), pnl: round(pnl), exitType: kind });
    leg.position = false;
    leg.entryPrice = null;
    leg.entryTime = null;
    leg.entrySignal = null;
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
    const total = this.realizedTotal() + this.runningPnl(this.legs.CE) + this.runningPnl(this.legs.PE);
    if (total <= -this.mtmLimit + TOL) {
      this.log("MTM", `MTM LIMIT HIT (${total.toFixed(0)})`);
      this.squareOffAll(`MTM -${this.mtmLimit}`);
    } else if (total >= this.mtmLimit - TOL) {
      this.log("MTM", `MTM TARGET HIT (${total.toFixed(0)})`);
      this.squareOffAll(`MTM +${this.mtmLimit}`);
    }
  }

  // ---------- signals (on a futures 5-min candle close) ----------

  evaluateCandle(candle) {
    this.candles.push({ ...candle });
    const { close, vwap } = candle;
    const P = this.pivot;
    const above = close > P && close > vwap;
    const below = close < P && close < vwap;
    const ce = this.legs.CE;
    const pe = this.legs.PE;
    if (ce.position && (close < P || close < vwap)) ce.pendingExit = { reason: `Futures 5-min close ${close} < ${close < P ? `P ${P}` : `VWAP ${vwap}`}`, candle };
    if (pe.position && (close > P || close > vwap)) pe.pendingExit = { reason: `Futures 5-min close ${close} > ${close > P ? `P ${P}` : `VWAP ${vwap}`}`, candle };
    if (!ce.position && above) ce.pendingEntry = candle;
    if (!pe.position && below) pe.pendingEntry = candle;
  }

  // ---------- ticks ----------

  /** first tick of a minute: the orders from the candle that just closed are filled here */
  fillPending(leg, price) {
    if (leg.pendingExit && leg.position) this.exitPosition(leg, price, leg.pendingExit.reason, "SIGNAL", leg.pendingExit.candle);
    leg.pendingExit = null;
    if (leg.pendingEntry && !leg.position && !this.dayClosed && this.now < TRADE_END) this.enterPosition(leg, price, leg.pendingEntry);
    leg.pendingEntry = null;
  }

  onTick(leg, price, first = false) {
    leg.ltp = price;
    if (this.now >= TRADE_END) {
      this.squareOffAll("TIME EXIT 15:14");
      return;
    }
    if (first) this.fillPending(leg, price);
    this.checkMtm();
  }

  /** option prices at which the day's MTM would hit a limit (the tick path gets a tick exactly there) */
  levelCandidates(leg) {
    if (!leg.position) return [];
    const other = this.legs[leg.name === "CE" ? "PE" : "CE"];
    const rest = this.realizedTotal() + this.runningPnl(other);
    const qty = LOTSIZE * LOTS;
    return [leg.entryPrice + (-this.mtmLimit - rest) / qty, leg.entryPrice + (this.mtmLimit - rest) / qty];
  }

  walk(leg, a, b) {
    let cur = a;
    for (;;) {
      if (this.dayClosed || b === cur) return;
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
    const err = this.prepareFutures();
    if (err) return err;
    this.now = SELECT_TIME;
    for (const side of ["CE", "PE"]) {
      const sel = this.selectStrike(side);
      if (!sel) return `no ${side} strike near ${TARGET_LTP}`;
      const leg = this.legs[side];
      leg.strike = sel[0];
      leg.ltp = sel[1];
      leg.strikesUsed.push(sel[0]);
      this.log("SELECT", `${side} ${sel[0]} @ ${sel[1]} (nearest Rs. ${TARGET_LTP})`, { side, strike: sel[0] });
    }
    this.log("LEVELS", `Pivot P ${this.pivot} (previous-day futures H ${this.prevHlc.high} / L ${this.prevHlc.low} / C ${this.prevHlc.close})`);

    for (const m of minutesBetween(SELECT_TIME, "15:29")) {
      this.now = m;
      if (m >= TRADE_END) {
        // time exit: every open trade closes at its OWN first price of this minute
        for (const side of ["CE", "PE"]) {
          const leg = this.legs[side];
          const bar = this.data[side].get(leg.strike)?.[m];
          if (bar) leg.ltp = bar[0];
        }
        this.squareOffAll("TIME EXIT 15:14");
        break;
      }
      if (m < TRADE_END && (toMin(m) - 555) % CANDLE_MIN === 0) {
        const c = this.candleClosing(m);
        if (c) this.evaluateCandle(c);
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
    if (!this.dayClosed) this.squareOffAll("TIME EXIT 15:14");
    return null;
  }

  // ---------- per-day report ----------

  dayExtras() {
    const bars = this.fut?.bars || {};
    const candles = aggregateBars(bars, CANDLE_MIN);
    const vwapValues = candles.map((c) => {
      const v = this.vwapAt[toHHMM(toMin(c.end) - 1)];
      return v === null || v === undefined ? null : round(v, 2);
    });
    const fut = [...minutesBetween("09:15", "15:29")].map((m) => bars[m]).filter(Boolean);
    return {
      pivot: this.pivot,
      prevDay: this.prevHlc,
      futuresDay: fut.length ? { open: fut[0][0], high: Math.max(...fut.map((b) => b[1])), low: Math.min(...fut.map((b) => b[2])), close: fut[fut.length - 1][3] } : null,
      strikes: { CE: this.legs.CE.strike, PE: this.legs.PE.strike },
      charts: [
        {
          id: "futures",
          title: `NIFTY futures · ${CANDLE_MIN}-min · P and VWAP`,
          subtitle: `the signal chart: P ${this.pivot} (dashed) and VWAP`,
          tf: CANDLE_MIN,
          candles,
          lines: [{ name: "VWAP", color: "#f59f00", values: vwapValues }],
          levels: [{ name: `P ${this.pivot}`, value: this.pivot, color: "#7048e8", dash: "6 4" }],
          markers: indexMarkers(this.trades),
        },
        ...optionTradeCharts(this.data, this.trades, 1),
      ],
    };
  }
}

export const validateFuturesPivotVwapOptions = () => {};

export async function runNiftyFuturesPivotVwapBacktest(input) {
  if (input.dataSource !== "cloudflare") {
    throw new BacktestError("This strategy reads NIFTY futures history, so it runs on the Cloudflare data only - switch it on", 400, ["Use Cloudflare data"]);
  }
  await assertFuturesRange(input.fromDate, input.toDate);

  const assemble = (run) => {
    const sum = summarize(run.days, LOTS);
    let summary = null;
    let analysis = ["No traded days in this range."];
    if (sum) {
      const { trades, head, tail } = sum;
      summary = { ...sum.summary };
      delete summary.byPivot;
      const okDays = run.days.filter((d) => d.status === "ok");
      summary.dayLimits = {
        loss: okDays.filter((d) => /^MTM -/.test(d.closeReason)).length,
        target: okDays.filter((d) => /^MTM \+/.test(d.closeReason)).length,
      };
      analysis = [...head];
      if (trades.length) {
        const sig = trades.filter((t) => t.exitType === "SIGNAL");
        const net = (a) => inr(a.reduce((x, t) => x + t.pnl, 0));
        analysis.push(`${trades.length} trades (1 lot each): ${sig.length} closed on a futures 5-min close back through P or VWAP (net ${net(sig)}), ` +
          `${trades.filter((t) => t.exitType === "DAY_TARGET").length} on the +${inr(MTM_LIMIT)} day MTM (net ${net(trades.filter((t) => t.exitType === "DAY_TARGET"))}), ` +
          `${trades.filter((t) => t.exitType === "DAY_SL").length} on the -${inr(MTM_LIMIT)} day MTM (net ${net(trades.filter((t) => t.exitType === "DAY_SL"))}), ` +
          `${trades.filter((t) => t.exitType === "FORCE").length} squared off at 15:14. Avg win ${inr(summary.avgWin)} vs avg loss ${inr(summary.avgLoss)}.`);
        analysis.push(`The day MTM limit ended ${summary.dayLimits.target} day(s) at the +${inr(MTM_LIMIT)} target and ${summary.dayLimits.loss} day(s) at the -${inr(MTM_LIMIT)} stop.`);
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
        lots: LOTS,
        signalCandle: `${CANDLE_MIN}-min candles of the current-month NIFTY futures`,
        levels: "daily pivot P from the futures' previous-day high / low / close (same contract) and the futures' intraday VWAP",
        strike: `CE and PE nearest Rs. ${TARGET_LTP} at ${SELECT_TIME}, kept all day`,
        entry: "CE on a close above both P and VWAP, PE on a close below both; fills at the next option tick",
        exit: "CE on a later close below P or VWAP, PE on a later close above P or VWAP",
        dayMaxLoss: -MTM_LIMIT,
        dayTarget: MTM_LIMIT,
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

  const run = await runDays(input, FuturesPivotVwapDaySim, "futures pivot + VWAP", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
