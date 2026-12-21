/**
 * BACKTEST — nifty_option_pivot_fixed_target (Option pivot, fixed +10)
 *
 * NIFTY CE + PE option buying, two independent legs. Same as pivot_cum except
 * sizing and exits:
 *   - 09:17 selection, strike change (flat, LTP > 280 / < 170), previous-day
 *     pivots (S3..R3) and pivot touch-arming: same as pivot_cum
 *   - entry (1 lot, always the same size), whichever comes first:
 *       * 1-min candle closes above the armed pivot with
 *         pivot < OHLC average < close              -> buy at the next tick
 *       * any tick >= armed pivot + 8                 -> buy at that tick
 *   - exit:
 *       * any tick >= entry + 10 points               (TARGET)
 *       * 1-min candle closes below the entry pivot   (SL)
 *   - every new entry needs a fresh pivot touch (after target and after SL)
 *   - no daily profit / loss limit, everything closed at 15:14
 */

import {
  round,
  DaySim,
  TRADE_START,
  TARGET_LTP,
  ROLL_LOWER,
  ROLL_UPPER,
  PICK_MIN,
  PICK_MAX,
  TICK_EPS,
} from "./backtest.service.js";
import { runDays, summarize } from "./backtestRunner.js";
import { BacktestError } from "./backtest.service.js";
import { NIFTY_MARKET, money, spreadCost } from "./market.js";

// =========================
// CONFIG
// =========================

const TARGET_POINTS = 10;      // fixed target above entry
const TICK_ENTRY_POINTS = 8;   // after a pivot touch: any tick >= pivot + 8 -> entry
const LOTS = 1;

/** gold: target and tick-entry distance are typed in price points (NIFTY keeps +10 / +8) */
export function fixedTargetRules(options, mk = NIFTY_MARKET) {
  if (!mk.gold) return { target: TARGET_POINTS, tickEntry: TICK_ENTRY_POINTS };
  const o = options && typeof options === "object" ? options : {};
  const errors = [];
  const pts = (v, label, def, zero) => {
    const n = v === undefined || v === null || v === "" ? def : Number(v);
    if (!Number.isFinite(n) || n < 0 || (!zero && n === 0)) errors.push(`options.${label} must be a number${zero ? "" : " above 0"} (price points)`);
    return n;
  };
  const r = { target: pts(o.targetPoints, "targetPoints", 3, false), tickEntry: pts(o.tickEntryPoints, "tickEntryPoints", 2, true) };
  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return r;
}

// =========================
// ONE DAY SIMULATION
// =========================

class PivotFixedTargetDaySim extends DaySim {
  static gold = true; // reads its clock and contract from ctx.market, so it also runs on gold

  constructor(day, today, prev, index, ctx = {}) {
    super(day, today, prev, index, ctx);
    this.cfg = fixedTargetRules(ctx.options, this.mk);
  }

  initLeg(name) {
    return { ...super.initLeg(name), lot: LOTS, maxLot: LOTS, target: null };
  }

  enterPosition(leg, price, pivot, reason = null) {
    leg.target = round(price + this.cfg.target, 2);
    super.enterPosition(leg, price, pivot, reason);
  }

  exitPosition(leg, price, reason, kind) {
    const qty = leg.lot * this.lotQty();
    const cost = spreadCost(this.mk, qty / this.mk.lotSize);
    const tradePnl = (price - leg.entryPrice) * qty - cost;
    leg.pnl += tradePnl;
    this.trades.push({
      side: leg.name,
      strike: leg.strike,
      lot: leg.lot,
      quantity: qty,
      entryTime: leg.entryTime,
      entryPrice: round(leg.entryPrice),
      exitTime: this.now,
      exitPrice: round(price),
      pivot: `${leg.entryPivot[0]} ${leg.entryPivot[1]}`,
      target: leg.target,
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
    leg.entryPivot = null;
    leg.target = null;

    // fresh pivot touch required after every exit
    leg.armedPivot = null;
  }

  // ---------- strategy ----------

  checkTickExits(leg, ltp) {
    if (ltp >= leg.target - 1e-9) {
      this.exitPosition(leg, ltp, `Tick ${ltp.toFixed(2)} >= target ${leg.target} (entry + ${this.cfg.target})`, "TARGET");
      return true;
    }
    return false;
  }

  checkTickEntry(leg, ltp) {
    const pivot = leg.armedPivot;
    if (!pivot || !this.inTradeWindow()) return false;
    if (ltp >= pivot[1] + this.cfg.tickEntry - 1e-9) {
      this.enterPosition(leg, ltp, pivot, `Tick >= ${pivot[0]} ${pivot[1]} + ${this.cfg.tickEntry}`);
      return true;
    }
    return false;
  }

  // no daily profit / loss limit in this strategy
  checkMtm() {}

  levelCandidates(leg) {
    const lv = leg.levels.map((x) => x[1]);
    if (leg.position) {
      lv.push(leg.target);
    } else {
      if (leg.armedPivot) lv.push(leg.armedPivot[1] + this.cfg.tickEntry);
      if (!this.mk.gold) {
        lv.push(ROLL_UPPER + TICK_EPS);
        lv.push(ROLL_LOWER - TICK_EPS);
      }
    }
    return lv;
  }
}

// =========================
// RUNNER
// =========================

/** these strategies have no settings: the check only exists so the job / access routes can treat them like the others */
export const validatePivotFixedTargetOptions = () => {};
/** gold: the typed distances; NIFTY has none */
export const validatePivotFixedTargetGold = (options, mk) => { fixedTargetRules(options, mk); };

export async function runNiftyOptionPivotFixedTargetBacktest(input) {
  const mk = input.mk || NIFTY_MARKET;
  const inr = (x) => money(x, mk);
  const cfg = fixedTargetRules(input.options, mk);
  const assemble = (run) => {
    const sum = summarize(run.days, LOTS, mk);

    let analysis = ["No traded days in this range."];
    if (sum) {
      const { summary, trades, head, tail } = sum;
      analysis = [...head];
      if (trades.length) {
        const tickEntries = trades.filter((t) => t.entryReason.startsWith("Tick")).length;
        analysis.push(`${trades.length} trades, ${summary.winRatePct}% hit the +${cfg.target} target ` +
          `(avg win ${inr(summary.avgWin)} vs avg loss ${inr(summary.avgLoss)}). The only stop is a candle close below the pivot, ` +
          `so a loss can be bigger than the fixed ${cfg.target}-point win.`);
        analysis.push(`${tickEntries} of ${trades.length} entries came from the pivot + ${cfg.tickEntry} tick rule, ` +
          `${trades.length - tickEntries} from the candle-close rule.`);
      }
      analysis.push(...tail);
    }

    return {
      success: run.success,
      strategy: "nifty_option_pivot_fixed_target",
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: mk.lotSize,
        lots: LOTS,
        ...(mk.gold
          ? { market: mk.label, currency: mk.currency, window: `${mk.open} - ${mk.tradeEnd} ${mk.tz || "UTC"}`, lotUnit: `1 lot trade = ${mk.lots} lot`, spreadCost: mk.spread > 0 ? `${mk.spread} points per trade` : "off" }
          : { targetLtp: TARGET_LTP, rollRange: [ROLL_LOWER, ROLL_UPPER], pickRange: [PICK_MIN, PICK_MAX] }),
        targetPoints: cfg.target,
        tickEntryPoints: cfg.tickEntry,
        stopLoss: "1-min candle close below the entry pivot",
        tradeWindow: mk.gold ? [mk.select, mk.tradeEnd] : [TRADE_START, mk.tradeEnd],
      },
      summary: sum?.summary || null,
      analysis,
      days: run.days,
      errors: run.errors,
      logs: run.logs,
      meta: run.meta,
    };
  };

  const run = await runDays(input, PivotFixedTargetDaySim, "pivot fixed target", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
