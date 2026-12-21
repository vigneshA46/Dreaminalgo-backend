/**
 * BACKTEST — Reversal_levels_strategy  (key: nifty_reversal_levels_option_buying)
 *
 * Support / resistance levels from the 4H and 1H swing pivots of the NIFTY index (the "Dreamin - Historical Reversal MTF"
 * indicator, see reversalLevels.js). Signals come from the NIFTY chart, NIFTY options are bought at the entry (CE / PE, the
 * strike is chosen at the entry), one position at a time. It runs on the engine of the Pivot_based_buying_strategy
 * (pivotBased.service.js): strike choice, lots, per-trade stop / target, trailing, no-entry ranges, day limits and the
 * tick-path simulation are the same code.
 *
 * LEVELS      pivots of the last N months, known only after their confirming candles closed (no look-ahead); levels
 *             within `merge` points become one; only levels within ±range of the price are active; minimum strength
 * MODES       (any combination, `zone` = ±points around a level, entry timeframe candles)
 *   bounce    support: the candle reaches the zone from above, closes back above the level and has a lower wick of at
 *             least `wick` points -> CE; resistance: mirrored -> PE
 *   breakout  a candle closes `break` points beyond a level (the candle before did not) -> CE above / PE below; with the
 *             tick switch a tick through level ± break enters straight away
 *   retest    after such a break, within `wait` candles a candle (after the price has first closed beyond the zone) touches the zone from the broken side and closes on the
 *             broken side again -> entry in the direction of the break; a close back through the level cancels it
 * ENTRY       bounce and retest are candle-close entries, a breakout can use the candle close and / or a tick;
 *             filled at the next option tick; optional confirmation on the entry timeframe (EMA or Supertrend);
 *             at most N entries per level per day; one position at a time
 * EXIT        stop line = level ∓ buffer (CE below, PE above) on a candle close of the EXIT timeframe and / or a tick;
 *             index target = the next level in the trade's direction or R times the risk; per-trade option target / stop
 *             (points or money); trailing (replaces the stop); day limits; 15:14
 * RE-ENTRY    switches after a stop and after a target (off = that side takes no more trades that day); max trades per day
 * LOTS        start lot, +N after M stops (or targets), max lot
 */

import { BacktestError, round, minutesBetween, buildSummary, TRADE_START, addDays, isWeekend } from "./backtest.service.js";
import { runDays, validateSkipWeekdays } from "./backtestRunner.js";
import { NIFTY_MARKET, money } from "./market.js";
import { indexChart, indexMarkers, optionTradeCharts, aggregateBars } from "./charts.js";
import { PivotBasedDaySim, pivotRules } from "./pivotBased.service.js";
import { strikeLabel } from "./firstCandleLine.service.js";
import { buildCandles } from "./emaRetest.service.js";
import { newSt, stStep } from "./supertrend.js";
import { LEVEL_TFS, sessionCandles, findPivots, mergeLevels } from "./reversalLevels.js";

const TFS = [1, 3, 5, 15];

export const LEVELS_DEFAULTS = {
  levelTfs: { h4: true, h1: true },
  lookbackMonths: 3,
  pivotLeft: 3,
  pivotRight: 3,
  pivotSource: "close", // close | wick
  swing4h: { minSwing: 10, major: 50 },
  swing1h: { minSwing: 5, major: 25 },
  levelKind: "major", // major | all
  rangePts: 300,
  mergePts: 10,
  minPivots: 1,
  bothTfs: false,
  modes: { bounce: true, breakout: true, retest: true },
  zone: 5,
  entryTf: 5,
  exitTf: 5,
  closeEntry: true,
  tickEntry: false,
  wickMin: 3,
  breakDist: 3,
  retestWait: 6,
  maxPerLevel: { enabled: true, value: 1 },
  confirm: { type: "off", period: 20, stPeriod: 10, stFactor: 1.5 }, // off | ema | supertrend
  slType: "both", // both | close | tick
  slBuffer: 5,
  indexTarget: { kind: "level", rr: 2, minDist: 10 }, // level | rr | off
  strikeMode: "offset",
  strike: "ATM",
  ltpMode: "nearest",
  ltpValue: 150,
  tradeSl: { enabled: false, unit: "points", value: 20 },
  sideTarget: "none", // trade | none
  tradeTarget: { kind: "fixed", unit: "points", value: 30 },
  reentrySl: true,
  reentryTarget: true,
  maxTrades: { enabled: false, value: 5 },
  startLot: 1,
  maxLot: 10,
  lotIncrease: { enabled: false, value: 1 },
  lotIncreaseEvery: 2,
  lotIncreaseOn: "sl", // sl | target
  trail: { mode: "off", start: 20, step: 10, haTimeframe: 5 },
  noEntry: { enabled: false, ranges: [{ from: "12:00", to: "13:30" }] },
  dayTarget: { enabled: false, value: 5000 },
  daySl: { enabled: true, value: 5000 },
};

const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const trendOf = (dir) => (dir === null || dir === undefined ? null : dir === -1 ? "buy" : "sell");

// =========================
// OPTIONS
// =========================

/** request body "options" -> rules; throws BacktestError(400) with the messages */
export function levelsRules(raw = {}, mk = null) {
  const o = raw && typeof raw === "object" ? raw : {};
  const D = LEVELS_DEFAULTS;
  const errors = [];
  const merged = {};
  for (const [k, def] of Object.entries(D)) {
    if (def && typeof def === "object" && !Array.isArray(def)) {
      merged[k] = o[k] && typeof o[k] === "object" && !Array.isArray(o[k]) ? { ...def, ...o[k] } : o[k] === undefined ? { ...def } : o[k];
    } else merged[k] = o[k] === undefined ? def : o[k];
  }
  const num = (v, label, { min = 0, max = Infinity, int = false, gt = false } = {}) => {
    const n = Number(v);
    if (!Number.isFinite(n) || (gt ? n <= min : n < min) || n > max || (int && !Number.isInteger(n))) {
      errors.push(`${label} must be ${int ? "a whole number" : "a number"} ${gt ? "above" : "from"} ${min}${max === Infinity ? "" : ` to ${max}`}`);
    }
    return n;
  };
  const bool = (v, label) => {
    if (typeof v !== "boolean") errors.push(`${label} must be true or false`);
    return v === true;
  };

  const lt = merged.levelTfs;
  const useTf = { "4H": bool(lt.h4, "options.levelTfs.h4"), "1H": bool(lt.h1, "options.levelTfs.h1") };
  if (!useTf["4H"] && !useTf["1H"]) errors.push("options.levelTfs: switch on 4H and / or 1H");
  const lookbackMonths = num(merged.lookbackMonths, "options.lookbackMonths", { min: 1, max: 6, int: true });
  const pivotLeft = num(merged.pivotLeft, "options.pivotLeft", { min: 1, max: 20, int: true });
  const pivotRight = num(merged.pivotRight, "options.pivotRight", { min: 1, max: 20, int: true });
  const pivotSource = String(merged.pivotSource).toLowerCase();
  if (!["close", "wick"].includes(pivotSource)) errors.push("options.pivotSource must be close or wick");
  const swing = (key) => {
    const s = merged[key];
    const minSwing = num(s.minSwing, `options.${key}.minSwing`, { min: 0 });
    const major = num(s.major, `options.${key}.major`, { min: 0, gt: true });
    return { minSwing, major };
  };
  const swing4h = swing("swing4h");
  const swing1h = swing("swing1h");
  const levelKind = String(merged.levelKind).toLowerCase();
  if (!["major", "all"].includes(levelKind)) errors.push("options.levelKind must be major or all");
  const rangePts = num(merged.rangePts, "options.rangePts", { min: 0, gt: true });
  const mergePts = num(merged.mergePts, "options.mergePts", { min: 0 });
  const minPivots = num(merged.minPivots, "options.minPivots", { min: 1, max: 20, int: true });
  const bothTfs = bool(merged.bothTfs, "options.bothTfs");
  if (bothTfs && !(useTf["4H"] && useTf["1H"])) errors.push("options.bothTfs needs both 4H and 1H switched on");

  const md = merged.modes;
  const modes = { bounce: bool(md.bounce, "options.modes.bounce"), breakout: bool(md.breakout, "options.modes.breakout"), retest: bool(md.retest, "options.modes.retest") };
  if (!modes.bounce && !modes.breakout && !modes.retest) errors.push("options.modes: switch on bounce, breakout and / or retest");
  const zone = num(merged.zone, "options.zone", { min: 0 });
  const entryTf = Number(merged.entryTf);
  const exitTf = Number(merged.exitTf);
  if (!TFS.includes(entryTf)) errors.push("options.entryTf must be 1, 3, 5 or 15 (minutes)");
  if (!TFS.includes(exitTf)) errors.push("options.exitTf must be 1, 3, 5 or 15 (minutes)");
  const closeEntry = bool(merged.closeEntry, "options.closeEntry");
  const tickEntry = bool(merged.tickEntry, "options.tickEntry");
  if (modes.breakout && !closeEntry && !tickEntry) errors.push("options.closeEntry and options.tickEntry cannot both be off when breakout is on");
  const wickMin = num(merged.wickMin, "options.wickMin", { min: 0 });
  const breakDist = num(merged.breakDist, "options.breakDist", { min: 0 });
  const retestWait = num(merged.retestWait, "options.retestWait", { min: 1, max: 100, int: true });
  const mp = merged.maxPerLevel;
  let maxPerLevel = null;
  if (bool(mp.enabled, "options.maxPerLevel.enabled")) maxPerLevel = num(mp.value, "options.maxPerLevel.value", { min: 1, max: 50, int: true });

  const cf = merged.confirm;
  const cType = String(cf.type).toLowerCase();
  if (!["off", "ema", "supertrend"].includes(cType)) errors.push("options.confirm.type must be off, ema or supertrend");
  const confirm = { type: cType, period: Number(cf.period), stPeriod: Number(cf.stPeriod), stFactor: Number(cf.stFactor) };
  if (cType === "ema") num(cf.period, "options.confirm.period", { min: 1, max: 500, int: true });
  if (cType === "supertrend") {
    num(cf.stPeriod, "options.confirm.stPeriod", { min: 1, max: 100, int: true });
    num(cf.stFactor, "options.confirm.stFactor", { min: 0, gt: true, max: 20 });
  }

  const slType = String(merged.slType).toLowerCase();
  if (!["both", "close", "tick"].includes(slType)) errors.push("options.slType must be both, close or tick");
  const slBuffer = num(merged.slBuffer, "options.slBuffer", { min: 0 });
  const it = merged.indexTarget;
  const itKind = String(it.kind).toLowerCase();
  if (!["level", "rr", "off"].includes(itKind)) errors.push("options.indexTarget.kind must be level, rr or off");
  const indexTarget = { kind: itKind, rr: Number(it.rr), minDist: Number(it.minDist) };
  if (itKind === "rr") num(it.rr, "options.indexTarget.rr", { min: 0, gt: true, max: 20 });
  if (itKind === "level") num(it.minDist, "options.indexTarget.minDist", { min: 0 });

  for (const k of ["reentrySl", "reentryTarget"]) bool(merged[k], `options.${k}`);
  const sideTarget = String(merged.sideTarget).toLowerCase();
  if (!["trade", "none"].includes(sideTarget)) errors.push("options.sideTarget must be trade or none");
  const lotIncreaseOn = String(merged.lotIncreaseOn).toLowerCase();
  if (!["sl", "target"].includes(lotIncreaseOn)) errors.push("options.lotIncreaseOn must be sl or target");
  const mt = merged.maxTrades && typeof merged.maxTrades === "object" ? merged.maxTrades : {};
  let maxTrades = null;
  if (typeof mt.enabled !== "boolean") errors.push("options.maxTrades.enabled must be true or false");
  else if (mt.enabled) maxTrades = num(mt.value, "options.maxTrades.value", { min: 1, max: 100, int: true });

  // everything the pivot engine knows goes through its own checks
  const forPivot = {
    ...merged, mode: "index", pivotDay: "current", timeframe: entryTf, sideTarget: sideTarget === "trade" ? "trade" : "none",
    buffer: { enabled: false, value: 1 }, slType, slBuffer: 0, rearm: true,
    confirm: { type: cType === "ema" ? "ema" : "off", period: confirm.period },
  };
  let pivot = null;
  try {
    pivot = pivotRules(forPivot, mk);
  } catch (e) {
    errors.push(...(Array.isArray(e.details) ? e.details : [e.message]));
  }

  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return {
    ...pivot, candleEntry: true,
    levels: { useTf, lookbackMonths, pivotLeft, pivotRight, pivotSource, swing: { "4H": swing4h, "1H": swing1h }, levelKind, rangePts, mergePts, minPivots, bothTfs },
    modes, zone, entryTf, exitTf, closeEntry, tickEntry, wickMin, breakDist, retestWait, maxPerLevel, confirm,
    stBuffer: slBuffer, indexTarget, reentrySl: merged.reentrySl, reentryTarget: merged.reentryTarget, maxTrades, lotIncreaseOn,
  };
}

export const validateLevelsOptions = (options, mk = null) => {
  validateSkipWeekdays(options);
  levelsRules(options, mk);
};

// =========================
// LEVELS OF THE WHOLE RUN (built once)
// =========================

async function buildLevelStore(input, dh, log) {
  const rules = levelsRules(input.options, input.mk);
  const lv = rules.levels;
  const startDay = addDays(input.fromDate, -(lv.lookbackMonths * 30 + 25));
  const days = [];
  for (let d = startDay; d <= input.toDate; d = addDays(d, 1)) if (!isWeekend(d)) days.push(d);
  const loaded = new Map();
  let next = 0;
  const worker = async () => {
    while (next < days.length) {
      const d = days[next++];
      try {
        const bars = await dh.indexDay(d);
        if (bars && Object.keys(bars).length) loaded.set(d, bars);
      } catch (e) {
        log.warn(`levels: no NIFTY index data for ${d}: ${e.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  const dates = days.filter((d) => loaded.has(d));
  log.info(`levels: ${dates.length} index days loaded from ${dates[0] || "-"} (${lv.lookbackMonths} months back + warm-up)`);
  const pivots = [];
  for (const tf of LEVEL_TFS) {
    if (!lv.useTf[tf]) continue;
    const candles = dates.flatMap((d) => sessionCandles(loaded.get(d), tf, d, input.mk));
    pivots.push(...findPivots(candles, tf, { left: lv.pivotLeft, right: lv.pivotRight, source: lv.pivotSource, ...lv.swing[tf] }));
  }
  pivots.sort((a, b) => (a.availableAt < b.availableAt ? -1 : a.availableAt > b.availableAt ? 1 : 0));
  log.info(`levels: ${pivots.length} valid pivots (${pivots.filter((p) => p.major).length} major)`);
  return { pivots };
}

// =========================
// ONE DAY SIMULATION
// =========================

class LevelsDaySim extends PivotBasedDaySim {
  static rulesFrom(options, mk) {
    return levelsRules(options, mk);
  }
  static wantsPrev() {
    return false; // only the index is used
  }
  static wantsPrev2() {
    return false;
  }
  static prepareRun(input, dh, log) {
    return buildLevelStore(input, dh, log);
  }

  constructor(day, todayData, prevData, index, ctx = {}) {
    super(day, todayData, prevData, index, ctx);
    this.shared = ctx.shared || { pivots: [] };
    this.pool = [];
    this.poolN = 0;
    this.cache = { n: -1, list: [] };
    this.act = []; // active levels (within the range of the last candle's close)
    this.prevC = null;
    this.candleN = 0;
    this.breaks = []; // breaks waiting for their retest
    this.lastExit = null;
    this.sig = null; // the entry signal of the last entry candle
    this.sigAt = null;
    this.entryCtx = null;
    this.levelCount = new Map();
    this.everEntered = false;
    this.stBy = new Map();
    this.cur = null;
    this.closedStart = null;
    this.notes = []; // chart markers
  }

  // ---------- levels ----------

  setup() {
    if (!Object.keys(this.index).length) return { error: `no ${this.mk.gold ? "gold" : "NIFTY"} index data for this day` };
    const r = this.rules;
    const lv = r.levels;
    const cutoff = addDays(this.day, -lv.lookbackMonths * 30);
    this.pool = this.shared.pivots.filter((p) => p.date >= cutoff && p.availableAt <= `${this.day} ${this.mk.gold ? toHHMM(toMin(this.mk.dataEnd) + 1) : "15:30"}` && (lv.levelKind === "all" || p.major));
    // Supertrend of the entry timeframe (confirmation), warmed up on the previous days
    if (r.confirm.type === "supertrend") {
      const st = newSt();
      for (const d of this.history) for (const c of buildCandles(d.bars, r.entryTf, this.mk.open, this.mk.dataEnd)) stStep(st, c, r.confirm.stPeriod, r.confirm.stFactor);
      for (const c of buildCandles(this.index, r.entryTf, this.mk.open, this.mk.dataEnd)) {
        const x = stStep(st, c, r.confirm.stPeriod, r.confirm.stFactor);
        this.stBy.set(c.start, { dir: x.dir, value: x.value });
      }
    }
    for (const leg of Object.values(this.legs)) {
      leg.levels = [];
      leg.firstLevels = [];
      leg.skipFirstCandle = false;
    }
    return { start: this.mk.open };
  }

  /** merged levels from the pivots known at this minute (cached until a new pivot becomes known) */
  clusters() {
    const stamp = `${this.day} ${this.now}`;
    while (this.poolN < this.pool.length && this.pool[this.poolN].availableAt <= stamp) this.poolN += 1;
    if (this.cache.n !== this.poolN) {
      const lv = this.rules.levels;
      let list = mergeLevels(this.pool.slice(0, this.poolN), lv.mergePts);
      list = list.filter((c) => c.pivots >= lv.minPivots && (!lv.bothTfs || c.tfs.length === 2));
      this.cache = { n: this.poolN, list };
    }
    return this.cache.list;
  }

  activeAround(price) {
    const range = this.rules.levels.rangePts;
    return this.clusters().filter((c) => Math.abs(c.price - price) <= range);
  }

  levelKey(price) {
    return Math.round(price / Math.max(this.rules.levels.mergePts, 1));
  }

  levelBlocked(price) {
    const max = this.rules.maxPerLevel;
    return max !== null && (this.levelCount.get(this.levelKey(price)) || 0) >= max;
  }

  tfLabel(c) {
    return c.tfs ? c.tfs.join("+") : "";
  }

  // ---------- candle tracks ----------

  /** entry-timeframe candles come from the base engine; the exit-timeframe candles are built here */
  feed(leg, bar) {
    const kPrev = leg.bucket ? leg.bucket.k : null;
    const out = super.feed(leg, bar);
    const [o, h, l, c] = bar;
    const kx = Math.floor((toMin(this.now) - toMin(this.mk.open)) / this.rules.exitTf);
    const xb = leg.xb;
    let xc = null;
    if (xb && xb.k !== kx) xc = [xb.o, xb.h, xb.l, xb.c];
    leg.xb = xb && xb.k === kx ? { k: kx, o: xb.o, h: Math.max(xb.h, h), l: Math.min(xb.l, l), c } : { k: kx, o, h, l, c };
    if (out?.candle && kPrev !== null && this.sigAt !== this.now) {
      this.sigAt = this.now;
      this.closedStart = toHHMM(toMin(this.mk.open) + kPrev * this.rules.entryTf);
      this.cur = this.stBy.get(this.closedStart) || null;
      this.onEntryCandle(out.candle);
    }
    if (xc) return { ...(out || { candle: null, ha: null }), x: xc };
    return out;
  }

  /** the day's signal from the entry candle that just closed: bounce / breakout / retest at the active levels */
  onEntryCandle(candle) {
    const r = this.rules;
    const [o, h, l, c] = candle;
    const prevC = this.prevC;
    this.prevC = c;
    this.candleN += 1;
    this.act = this.activeAround(c);
    this.sig = null;
    if (prevC === null) return;
    const Z = r.zone;
    const B = r.breakDist;
    const cands = [];
    const add = (side, mode, price, tfs, why) => {
      if (this.levelBlocked(price)) return;
      cands.push({ side, mode, price, tfs, why, dist: Math.abs(c - price) });
    };

    // ---- retests of earlier breaks ----
    if (r.modes.retest) {
      this.breaks = this.breaks.filter((b) => {
        const since = this.candleN - b.n;
        const wasAway = b.away; // the price must have left the zone before it can come back to it
        if (b.dir > 0) {
          if (c <= b.price) return false; // closed back through the level: the break failed
          if (c > b.price + Z) b.away = true;
          if (wasAway && l <= b.price + Z) {
            add("CE", "RETEST", b.price, b.tfs, `retest of ${b.tfs} ${b.price}: low ${round(l, 2)} reached the zone, closed ${round(c, 2)} above the level`);
            return false;
          }
        } else {
          if (c >= b.price) return false;
          if (c < b.price - Z) b.away = true;
          if (wasAway && h >= b.price - Z) {
            add("PE", "RETEST", b.price, b.tfs, `retest of ${b.tfs} ${b.price}: high ${round(h, 2)} reached the zone, closed ${round(c, 2)} below the level`);
            return false;
          }
        }
        return since <= r.retestWait;
      });
    }

    for (const cl of this.act) {
      const L = cl.price;
      const tfs = this.tfLabel(cl);
      // ---- breakout / start of a retest ----
      if (r.modes.breakout || r.modes.retest) {
        if (c > L + B && prevC <= L + B) {
          if (r.modes.breakout && r.closeEntry) add("CE", "BREAKOUT", L, tfs, `candle closed ${round(c, 2)} above ${tfs} ${L} (+${B})`);
          if (r.modes.retest) this.breaks.push({ price: L, dir: 1, n: this.candleN, tfs, away: c > L + Z });
        } else if (c < L - B && prevC >= L - B) {
          if (r.modes.breakout && r.closeEntry) add("PE", "BREAKOUT", L, tfs, `candle closed ${round(c, 2)} below ${tfs} ${L} (-${B})`);
          if (r.modes.retest) this.breaks.push({ price: L, dir: -1, n: this.candleN, tfs, away: c < L - Z });
        }
      }
      // ---- bounce ----
      if (r.modes.bounce) {
        if (prevC > L && l <= L + Z && c > L && Math.min(o, c) - l >= r.wickMin) {
          add("CE", "BOUNCE", L, tfs, `support ${tfs} ${L}: low ${round(l, 2)} reached the zone, lower wick ${round(Math.min(o, c) - l, 2)}, closed ${round(c, 2)} above`);
        } else if (prevC < L && h >= L - Z && c < L && h - Math.max(o, c) >= r.wickMin) {
          add("PE", "BOUNCE", L, tfs, `resistance ${tfs} ${L}: high ${round(h, 2)} reached the zone, upper wick ${round(h - Math.max(o, c), 2)}, closed ${round(c, 2)} below`);
        }
      }
    }
    if (cands.length) this.sig = cands.sort((a, b) => a.dist - b.dist)[0];
  }

  // ---------- rules around the entry ----------

  wanted(leg) {
    return leg.name === "CE" ? -1 : 1;
  }

  /** the confirmation of the entry timeframe */
  confirmOk(leg) {
    const t = this.rules.confirm.type;
    if (t === "supertrend") return !!this.cur && this.cur.dir !== null && this.cur.dir === this.wanted(leg);
    if (t === "ema") return this.confirmed(leg);
    return true;
  }

  /** the other side exited earlier in this same minute: nothing can fill before that tick */
  beforeExit() {
    const x = this.lastExit;
    return !!x && x.now === this.now && this.t < x.t - 1e-9;
  }

  canEnter(leg) {
    if (!super.canEnter(leg) || this.beforeExit()) return false;
    if (this.legs[leg.name === "CE" ? "PE" : "CE"].position) return false; // one position at a time
    const max = this.rules.maxTrades;
    if (max !== null && this.trades.length >= max) return false;
    return true;
  }

  nextLevelTarget(side, from, minDist) {
    const list = this.clusters().filter((c) => Math.abs(c.price - from) <= this.rules.levels.rangePts * 2);
    if (side === "CE") return list.filter((c) => c.price - from >= minDist).sort((a, b) => a.price - b.price)[0] || null;
    return list.filter((c) => from - c.price >= minDist).sort((a, b) => b.price - a.price)[0] || null;
  }

  enterWith(leg, sig, opt, s, type, reason) {
    this.entryCtx = s;
    const ok = this.openTrade(leg, sig, opt, [`${s.mode} ${s.tfs}`, s.price], reason, type);
    if (!ok) this.entryCtx = null;
    return ok;
  }

  enterPosition(leg, price, sig, pivot, reason, type) {
    const s = this.entryCtx || {};
    this.entryCtx = null;
    this.everEntered = true;
    leg.mode = s.mode || null;
    leg.lvlPrice = s.price ?? null;
    leg.lvlTfs = s.tfs || "";
    const ce = leg.name === "CE";
    const buf = this.rules.stBuffer;
    leg.stopLine = s.price === undefined ? null : ce ? s.price - buf : s.price + buf;
    leg.idxTarget = null;
    leg.idxTargetNote = null;
    const it = this.rules.indexTarget;
    if (it.kind === "level" && s.price !== undefined) {
      const t = this.nextLevelTarget(leg.name, sig, it.minDist);
      if (t) {
        leg.idxTarget = t.price;
        leg.idxTargetNote = `next level ${this.tfLabel(t)} ${t.price}`;
      }
    } else if (it.kind === "rr" && leg.stopLine !== null) {
      const risk = Math.abs(sig - leg.stopLine);
      if (risk > 0) {
        leg.idxTarget = round(ce ? sig + it.rr * risk : sig - it.rr * risk, 2);
        leg.idxTargetNote = `${it.rr}R of ${round(risk, 2)} points`;
      }
    }
    if (s.price !== undefined) this.levelCount.set(this.levelKey(s.price), (this.levelCount.get(this.levelKey(s.price)) || 0) + 1);
    super.enterPosition(leg, price, sig, pivot, reason, type);
  }

  /** the stop loss line the base engine reads for the tick stop */
  slRef(leg) {
    return ["Stop", leg.stopLine ?? (leg.name === "CE" ? -Infinity : Infinity)];
  }

  // ---------- entries ----------

  onCandleClose(leg, candle, sig, opt) {
    if (leg.position) return false; // exits are read on the exit-timeframe candles
    const s = this.sig;
    if (!s || s.side !== leg.name || !this.confirmOk(leg)) return false;
    if (this.beforeExit()) {
      leg.deferred = { s, now: this.now }; // fills on the first tick at / after the exit
      return false;
    }
    if (!this.canEnter(leg)) return false;
    this.enterWith(leg, sig, opt, s, "CANDLE", s.why);
    return false;
  }

  /** a tick through level ± break distance enters a breakout before the candle closes */
  checkTickEntry(leg, sig, opt) {
    const r = this.rules;
    if (!r.tickEntry || !r.modes.breakout || leg.position || leg.prevSig === null || !this.canEnter(leg)) return false;
    const ce = leg.name === "CE";
    for (const cl of this.act) {
      const T = ce ? cl.price + r.breakDist : cl.price - r.breakDist;
      const crossed = ce ? leg.prevSig < T - 1e-9 && sig >= T - 1e-9 : leg.prevSig > T + 1e-9 && sig <= T + 1e-9;
      if (!crossed || this.levelBlocked(cl.price)) continue;
      if (!this.confirmOk(leg)) return false;
      const tfs = this.tfLabel(cl);
      return this.enterWith(leg, sig, opt, { side: leg.name, mode: "BREAKOUT", price: cl.price, tfs }, "TICK", `tick ${round(sig, 2)} ${ce ? ">=" : "<="} ${tfs} ${cl.price} ${ce ? "+" : "-"} ${r.breakDist}`);
    }
    return false;
  }

  updateTouch() {} // no pivots to touch

  sigLevels(leg) {
    const lv = super.sigLevels(leg);
    const r = this.rules;
    if (leg.position) {
      if (leg.idxTarget !== null && leg.idxTarget !== undefined) lv.push(leg.idxTarget);
    } else if (r.tickEntry && r.modes.breakout && !this.dayClosed) {
      for (const cl of this.act) lv.push(leg.name === "CE" ? cl.price + r.breakDist : cl.price - r.breakDist);
    }
    return lv;
  }

  // ---------- exits ----------

  onTick(leg, sig, opt, closed = null) {
    const d = leg.deferred;
    if (d) {
      if (d.now !== this.now) leg.deferred = null;
      else if (!this.beforeExit()) {
        leg.deferred = null;
        if (!leg.position && !leg.tradingDisabled && !this.dayClosed && this.canEnter(leg) && this.confirmOk(leg)) this.enterWith(leg, sig, opt, d.s, "CANDLE", d.s.why);
      }
    }
    if (closed?.x && leg.position && !leg.tradingDisabled && !leg.rolling && this.now < this.mk.tradeEnd) {
      const [, , , xc] = closed.x;
      const px = opt ?? leg.ltp;
      if (this.rules.slType !== "tick" && !leg.trailOn && leg.stopLine !== null && leg.stopLine !== undefined) {
        const hit = leg.name === "CE" ? xc < leg.stopLine : xc > leg.stopLine;
        if (hit) this.exitPosition(leg, px, `Candle close ${xc} ${leg.name === "CE" ? "<" : ">"} stop line ${round(leg.stopLine, 2)} (${leg.mode} at ${leg.lvlTfs} ${leg.lvlPrice})`, "SL");
      }
    }
    return super.onTick(leg, sig, opt, closed);
  }

  checkTickExits(leg, sig, opt) {
    if (leg.idxTarget !== null && leg.idxTarget !== undefined) {
      const hit = leg.name === "CE" ? sig >= leg.idxTarget - 1e-9 : sig <= leg.idxTarget + 1e-9;
      if (hit) {
        this.exitPosition(leg, opt, `Index target ${round(leg.idxTarget, 2)} reached (${leg.idxTargetNote})`, "TARGET");
        return true;
      }
    }
    return super.checkTickExits(leg, sig, opt);
  }

  exitPosition(leg, price, reason, kind) {
    super.exitPosition(leg, price, reason, kind);
    this.lastExit = { now: this.now, t: this.t };
    const pnl = this.trades[this.trades.length - 1].pnl;
    const stopLike = pnl < 0 && ["SL", "TRADE_SL", "TRAIL"].includes(kind);
    if ((stopLike && !this.rules.reentrySl) || (kind === "TARGET" && !this.rules.reentryTarget)) leg.tradingDisabled = true;
  }

  /** lots: after every M-th stop in a row (default) or after every M-th target in a row, as the range strategy */
  updateLots(leg, kind, tradePnl, stopKind) {
    const r = this.rules;
    if (r.lotIncreaseOn === "sl") return super.updateLots(leg, kind, tradePnl, stopKind);
    const win = kind === "TARGET" || (kind === "TRAIL" && tradePnl >= 0);
    if (win) {
      leg.winStreak = (leg.winStreak || 0) + 1;
      if (r.lotIncrease !== null && leg.winStreak % r.lotEvery === 0) leg.lot = Math.min(leg.lot + r.lotIncrease, r.maxLot);
    } else if (stopKind) {
      leg.winStreak = 0;
      leg.lot = r.startLot;
    }
    return undefined;
  }

  tradeExtras(leg) {
    return {
      action: "BUY",
      mode: leg.mode,
      level: leg.lvlPrice,
      levelTfs: leg.lvlTfs,
      stopLine: leg.stopLine === null || leg.stopLine === undefined ? null : round(leg.stopLine, 2),
      indexTarget: leg.idxTarget === null || leg.idxTarget === undefined ? null : round(leg.idxTarget, 2),
    };
  }

  // ---------- day ----------

  run() {
    const prep = this.setup();
    if (prep.error) return prep.error;
    for (const hhmm of minutesBetween(prep.start, this.mk.dataEnd)) {
      this.now = hhmm;
      // the leg that holds the position goes first, so an exit on a candle close frees the entry of the other side
      const order = this.legs.PE.position && !this.legs.CE.position ? ["PE", "CE"] : ["CE", "PE"];
      for (const side of order) {
        const leg = this.legs[side];
        const bar = this.index[hhmm];
        if (bar) this.runBar(leg, bar);
        else if (hhmm >= this.mk.tradeEnd) {
          this.t = 0;
          this.onTick(leg, leg.sigLtp ?? leg.ltp, null);
        }
      }
      if (this.dayClosed) break;
    }
    if (!this.dayClosed) this.squareOffAll(`TIME EXIT ${this.mk.tradeEnd}`);
    return null;
  }

  dayExtras() {
    const tf = this.rules.entryTf;
    const closes = Object.values(this.index).map((b) => b[3]);
    const lo = closes.length ? Math.min(...closes) - 60 : 0;
    const hi = closes.length ? Math.max(...closes) + 60 : 0;
    this.now = this.mk.dataEnd;
    const levels = this.clusters()
      .filter((c) => c.price >= lo && c.price <= hi)
      .map((c) => ({
        name: `${this.tfLabel(c)} ${c.price}`,
        value: c.price,
        color: c.tfs.length === 2 ? "#7048e8" : c.tfs[0] === "4H" ? "#212529" : "#1c7ed6",
        dash: c.majors ? undefined : "4 4",
      }));
    const rows = aggregateBars(this.index, tf, this.mk.open, this.mk.dataEnd).map((c) => {
      const s = this.stBy.get(c.time);
      return { ...c, supertrend: s && s.value !== null ? round(s.value, 3) : null, trend: s ? trendOf(s.dir) : null };
    });
    const stLine = this.rules.confirm.type === "supertrend"
      ? [{ name: `Supertrend (${this.rules.confirm.stPeriod}, ${this.rules.confirm.stFactor})`, color: "#2f9e44", key: "supertrend", colorKey: "trend", colorMap: { buy: "#2f9e44", sell: "#e03131" }, width: 1.6 }]
      : [];
    return {
      levelsToday: this.clusters().filter((c) => c.price >= lo && c.price <= hi).map((c) => ({ price: c.price, tfs: c.tfs, pivots: c.pivots, majors: c.majors })),
      charts: [
        indexChart({
          title: `${this.mk.gold ? "Gold" : "NIFTY"} ${tf}-min · support / resistance levels (4H / 1H)`,
          subtitle: "black = 4H, blue = 1H, purple = both; dashed = minor; entries and exits are the traded options",
          tf,
          rows,
          lines: stLine,
          levels,
          markers: indexMarkers(this.trades),
        }),
        ...optionTradeCharts(this.data, this.trades, tf, this.mk),
      ],
    };
  }
}

// =========================
// RUNNER
// =========================

export async function runReversalLevelsBacktest(input) {
  const rules = levelsRules(input.options, input.mk);
  const lv = rules.levels;
  const mk = input.mk || NIFTY_MARKET;
  const inr = (x) => money(x, mk);

  const assemble = (run) => {
    const { summary, analysis } = buildSummary(run.days, mk);
    const ok = run.days.filter((d) => d.status === "ok");
    for (const d of ok) {
      d.tickEntries = d.trades.filter((t) => t.entryType === "TICK").length;
      d.candleEntries = d.trades.filter((t) => t.entryType === "CANDLE").length;
      d.tradeStops = d.trades.filter((t) => t.exitType === "TRADE_SL").length;
      d.trailExits = d.trades.filter((t) => t.exitType === "TRAIL").length;
    }
    const lines = [...analysis];
    if (ok.length) {
      const trades = ok.flatMap((d) => d.trades);
      const by = (k) => trades.filter((t) => t.exitType === k);
      const net = (a) => inr(a.reduce((x, t) => x + t.pnl, 0));
      const mode = (m) => trades.filter((t) => t.mode === m);
      lines.push(`By mode: bounce ${mode("BOUNCE").length} trades (net ${net(mode("BOUNCE"))}), breakout ${mode("BREAKOUT").length} (net ${net(mode("BREAKOUT"))}), retest ${mode("RETEST").length} (net ${net(mode("RETEST"))}).`);
      lines.push(`Exits: ${by("TARGET").length} target (net ${net(by("TARGET"))}), ${by("SL").length} level stop (net ${net(by("SL"))})` +
        `${rules.tradeSl ? `, ${by("TRADE_SL").length} trade SL (net ${net(by("TRADE_SL"))})` : ""}` +
        `${rules.trail.mode !== "off" ? `, ${by("TRAIL").length} trailing (net ${net(by("TRAIL"))})` : ""}` +
        `, ${by("FORCE").length} time / day limit (net ${net(by("FORCE"))}).`);
    }
    const on = Object.entries(rules.modes).filter(([, v]) => v).map(([k]) => k).join(", ");
    return {
      success: run.success,
      strategy: "nifty_reversal_levels_option_buying",
      params: {
        fromDate: input.fromDate,
        toDate: input.toDate,
        lotSize: mk.lotSize,
        ...(mk.gold ? { market: mk.label, currency: mk.currency, window: `${mk.open} - ${mk.tradeEnd} ${mk.tz || "UTC"}`, lotUnit: "the lot ladder is in real lots", spreadCost: mk.spread > 0 ? `${mk.spread} points per trade` : "off" } : {}),
        description: "support / resistance levels of the NIFTY index (4H / 1H swing pivots); bounce, breakout and retest trades are bought as CE / PE, the strike is chosen at the entry",
        levels: `${LEVEL_TFS.filter((t) => lv.useTf[t]).join(" + ")} pivots (${lv.pivotLeft} left / ${lv.pivotRight} right, ${lv.pivotSource}) of the last ${lv.lookbackMonths} month(s), ${lv.levelKind} only, merged within ${lv.mergePts} points, active within ±${lv.rangePts} points of the price` +
          `${lv.minPivots > 1 ? `, at least ${lv.minPivots} pivots` : ""}${lv.bothTfs ? ", seen on both timeframes" : ""}; 4H swing ${lv.swing["4H"].minSwing}/${lv.swing["4H"].major}, 1H swing ${lv.swing["1H"].minSwing}/${lv.swing["1H"].major}`,
        modes: on,
        zone: `±${rules.zone} points`,
        entryTimeframe: rules.entryTf,
        exitTimeframe: rules.exitTf,
        candleMinutes: rules.entryTf,
        entry: [rules.closeEntry ? "breakout on a candle close" : null, rules.tickEntry ? "breakout on a tick" : null, rules.modes.bounce ? `bounce (wick ≥ ${rules.wickMin})` : null, rules.modes.retest ? `retest (within ${rules.retestWait} candles)` : null].filter(Boolean).join(", "),
        breakDistance: rules.breakDist,
        maxPerLevel: rules.maxPerLevel === null ? false : rules.maxPerLevel,
        confirm: rules.confirm.type === "off" ? false : rules.confirm.type === "ema" ? `EMA ${rules.confirm.period}` : `Supertrend (${rules.confirm.stPeriod}, ${rules.confirm.stFactor})`,
        stopLoss: `${rules.slType === "both" ? "candle close (exit timeframe) and tick" : rules.slType === "close" ? "candle close (exit timeframe)" : "tick"} ${rules.stBuffer} points beyond the level`,
        indexTarget: rules.indexTarget.kind === "off" ? false : rules.indexTarget.kind === "level" ? `next level (at least ${rules.indexTarget.minDist} points away)` : `${rules.indexTarget.rr}R`,
        tradeSl: rules.tradeSl ? `${rules.tradeSl.value} ${rules.tradeSl.unit === "points" ? "points" : mk.symbol} from the entry` : false,
        sideTarget: rules.sideTarget === "none" ? "none" : `${rules.tradeTarget.kind === "recover" ? "recover loss + " : ""}${rules.tradeTarget.value} ${rules.tradeTarget.unit === "points" ? "points" : mk.symbol} per trade`,
        strike: rules.strikeMode === "offset" ? `${strikeLabel(rules.strikeOffset)} of the NIFTY at the entry` : `LTP ${rules.ltpMode === "nearest" ? "nearest to" : rules.ltpMode === "above" ? "just above" : "just below"} ${rules.ltpValue}`,
        reentryAfterSl: rules.reentrySl,
        reentryAfterTarget: rules.reentryTarget,
        maxTrades: rules.maxTrades === null ? false : rules.maxTrades,
        baseLot: rules.startLot,
        maxLot: rules.maxLot,
        lotStepEverySl: rules.lotIncrease === null ? "off" : `+${rules.lotIncrease} lot after every ${rules.lotEvery} ${rules.lotIncreaseOn === "sl" ? "stop loss(es)" : "target(s)"} in a row`,
        trail: rules.trail.mode === "off" ? false : rules.trail.mode === "heikin" ? `Heikin Ashi ${rules.trail.haTf}-min` : `${rules.trail.mode}: start ${rules.trail.start}, step ${rules.trail.step}`,
        dayTarget: rules.dayTarget,
        dayMaxLoss: rules.dayMaxLoss,
        tradeWindow: mk.gold ? [mk.select, mk.tradeEnd] : [TRADE_START, mk.tradeEnd],
        noEntry: rules.noEntry.length ? rules.noEntry.map((r) => `${r.from}-${r.to}`).join(", ") : false,
        skipWeekdays: Array.isArray(input.options?.skipWeekdays) ? input.options.skipWeekdays : [],
      },
      summary: ok.length ? summary : null,
      analysis: ok.length ? lines : ["No traded days in this range."],
      days: run.days,
      errors: run.errors,
      logs: run.logs,
      meta: run.meta,
    };
  };

  const run = await runDays(input, LevelsDaySim, "reversal levels", { assemble });
  const out = assemble(run);
  if (run.cancelled) out.cancelled = true;
  if (input.onUpdate) input.onUpdate({ result: out, progress: { done: run.doneDays, total: run.totalDays, date: null } });
  return out;
}
