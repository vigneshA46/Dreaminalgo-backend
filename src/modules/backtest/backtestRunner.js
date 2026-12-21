/**
 * Day loop + report shared by the 1-lot pivot backtests
 * (pivotBuffer.service.js, pivotFixedTarget.service.js, levelBreakout.service.js).
 *
 * A strategy only provides its DaySim subclass and a few analysis lines:
 *   runDays(input, SimClass)  -> { days, errors, logs, meta }
 *   summarize(days)           -> { summary, trades, inr } common stats
 */

import { enrichDay } from "./enrich.js";
import { futuresForDay } from "./futures.js";
import {
  BacktestError,
  round,
  addDays,
  isWeekend,
  dowName,
  RunLog,
  createData,
  isExpiryDay,
  prevTradingDay,
} from "./backtest.service.js";
import { optionTradeCharts } from "./charts.js";
import { NIFTY_MARKET, money } from "./market.js";

function legReport(leg) {
  return {
    pnl: round(leg.pnl),
    strikes: leg.strikesUsed,
    strikeChanges: Math.max(leg.strikesUsed.length - 1, 0),
    firstPivots: leg.firstLevels ? Object.fromEntries(leg.firstLevels) : null,
    trades: 0,
    targets: 0,
    stopLosses: 0,
    ...(leg.maxLot !== undefined ? { maxLot: leg.maxLot } : {}),
  };
}

const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** options.skipWeekdays: weekdays with no trading at all, e.g. ["Tue"] (Mon..Fri or Mon=1..Fri=5). Returns { set, errors } */
export function parseSkipWeekdays(options) {
  const raw = options?.skipWeekdays;
  const errors = [];
  const set = new Set();
  if (raw === undefined || raw === null) return { set, errors };
  if (!Array.isArray(raw)) return { set, errors: ["skipWeekdays must be a list of weekdays, e.g. [\"Tue\"]"] };
  for (const w of raw) {
    const i = typeof w === "number" ? w : WEEKDAY_NAMES.findIndex((n) => n.toLowerCase() === String(w).slice(0, 3).toLowerCase());
    if (!Number.isInteger(i) || i < 1 || i > 5) errors.push(`skipWeekdays: "${w}" is not a weekday (use Mon, Tue, Wed, Thu, Fri)`);
    else set.add(i);
  }
  if (set.size >= 5) errors.push("skipWeekdays: all five weekdays are skipped, nothing would trade");
  return { set, errors };
}

export function validateSkipWeekdays(options) {
  const { errors } = parseSkipWeekdays(options);
  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
}

/**
 * Gold sessions: marketSettings.sessions switches on one or more session windows. Each enabled session is run as its own
 * independent pass (its own window, previous-session data, ranges, entries and limits), then the passes are merged day by
 * day: trades are tagged with the session, P&L adds up. A strategy that marks a range (SimClass.usesRange) skips a session
 * whose "mark range" switch is off (no range there = no range entries).
 */
export async function runDays(input, SimClass, label, hooks = {}) {
  const sessions = input.mk?.gold ? input.mk.sessions : null;
  if (!sessions?.length) return runDaysOnce(input, SimClass, label, hooks);
  const use = sessions.filter((x) => x.markRange || !SimClass.usesRange);
  if (!use.length) throw new BacktestError("No session to trade", 400, ["every enabled session has range marking switched off, and this strategy trades on a range"]);
  const runs = [];
  const charts = new Map(); // date -> [{ label, charts }]
  let cancelled = false;
  for (const [i, sx] of use.entries()) {
    const sub = {
      ...input,
      mk: Object.freeze({ ...sx, sessions: null }),
      onUpdate: null,
      collectCharts: (day, list) => {
        if (!charts.has(day)) charts.set(day, []);
        charts.get(day).push({ label: sx.sessionLabel, charts: list });
      },
    };
    if (input.onUpdate) input.onUpdate({ progress: { done: i, total: use.length, date: sx.sessionLabel } });
    const r = await runDaysOnce(sub, SimClass, `${label} (${sx.sessionLabel})`, { ...hooks, assemble: null });
    runs.push({ sx, r });
    if (r.cancelled) {
      cancelled = true;
      break;
    }
  }
  const merged = mergeSessionRuns(runs, input);
  if (input.collectCharts) {
    for (const [day, parts] of charts) {
      input.collectCharts(day, parts.flatMap((p) => (Array.isArray(p.charts) ? p.charts.map((c) => (c && typeof c === "object" && c.title ? { ...c, title: `${p.label} · ${c.title}` } : c)) : [])));
    }
  }
  return { ...merged, cancelled, doneDays: runs.at(-1)?.r.doneDays ?? 0, totalDays: runs.at(-1)?.r.totalDays ?? 0 };
}

const sum = (a, b) => round((a || 0) + (b || 0));

/** the days of several session passes -> one record per date */
function mergeSessionRuns(runs, input) {
  const byDate = new Map();
  for (const { sx, r } of runs) for (const d of r.days) {
    if (!byDate.has(d.date)) byDate.set(d.date, []);
    byDate.get(d.date).push({ sx, d });
  }
  const rank = { ok: 0, skipped: 1, error: 2, holiday: 3 };
  let cumulative = 0;
  const days = [];
  for (const date of [...byDate.keys()].sort()) {
    const parts = byDate.get(date);
    const oks = parts.filter((x) => x.d.status === "ok");
    if (!oks.length) {
      days.push([...parts].sort((a, b) => (rank[a.d.status] ?? 9) - (rank[b.d.status] ?? 9))[0].d);
      continue;
    }
    const merged = { ...oks[0].d };
    const leg = (k) => {
      const l = oks.map((x) => x.d[k]);
      return {
        ...l[0],
        pnl: l.reduce((t, x) => sum(t, x.pnl), 0),
        trades: l.reduce((t, x) => t + x.trades, 0),
        targets: l.reduce((t, x) => t + x.targets, 0),
        stopLosses: l.reduce((t, x) => t + x.stopLosses, 0),
        strikes: l.flatMap((x) => x.strikes || []),
        strikeChanges: l.reduce((t, x) => t + x.strikeChanges, 0),
        ...(l.some((x) => x.maxLot !== undefined) ? { maxLot: Math.max(...l.map((x) => x.maxLot ?? 0)) } : {}),
      };
    };
    merged.ce = leg("ce");
    merged.pe = leg("pe");
    merged.dayPnl = oks.reduce((t, x) => sum(t, x.d.dayPnl), 0);
    cumulative += merged.dayPnl;
    merged.cumulativePnl = round(cumulative);
    merged.trades = oks.flatMap((x) => x.d.trades.map((t) => ({ ...t, session: x.sx.sessionLabel })));
    merged.totalTrades = merged.trades.length;
    merged.targets = merged.ce.targets + merged.pe.targets;
    merged.stopLosses = merged.ce.stopLosses + merged.pe.stopLosses;
    merged.closeReason = oks.map((x) => `${x.sx.sessionLabel}: ${x.d.closeReason}`).join(" | ");
    merged.sessions = oks.map((x) => ({ key: x.sx.session, label: x.sx.sessionLabel, window: `${x.sx.open} - ${x.sx.tradeEnd} ${x.sx.tz}`, dayPnl: x.d.dayPnl, trades: x.d.totalTrades, closeReason: x.d.closeReason }));
    if (input.includeEvents) {
      merged.events = oks.flatMap((x) => (x.d.events || []).map((e) => ({ ...e, session: x.sx.sessionLabel })));
      const ch = oks.flatMap((x) => (x.d.charts || []).map((c) => (c && c.title ? { ...c, title: `${x.sx.sessionLabel} · ${c.title}` } : c)));
      if (ch.length) merged.charts = ch;
    }
    days.push(merged);
  }
  const first = runs[0].r;
  const tradingDays = days.filter((d) => d.status !== "holiday");
  return {
    success: !(tradingDays.length > 0 && tradingDays.every((d) => d.status === "error")),
    days,
    errors: runs.flatMap(({ sx, r }) => r.errors.map((e) => ({ ...e, session: sx.sessionLabel }))),
    logs: runs.flatMap(({ r }) => r.logs),
    meta: { ...first.meta, sessions: runs.map(({ sx }) => `${sx.sessionLabel} ${sx.open} - ${sx.tradeEnd} ${sx.tz}`), apiCalls: runs.reduce((t, x) => t + (x.r.meta?.apiCalls || 0), 0) },
  };
}

async function runDaysOnce(input, SimClass, label, hooks = {}) {
  const started = Date.now();
  const mk = input.mk || NIFTY_MARKET;
  // a strategy takes part in a market once it reads its clock and contract from ctx.market (SimClass.gold = true)
  if (mk.gold && !SimClass.gold) throw new BacktestError("This strategy is not available on gold yet", 400, [`${label} cannot run on ${mk.label} yet`]);
  const log = new RunLog();
  const dh = createData(input, log);

  log.info(`${label} backtest ${input.fromDate} -> ${input.toDate}`);

  const days = [];
  const errors = [];
  let cumulative = 0;

  const snapshot = () => {
    const tradingDays = days.filter((d) => d.status !== "holiday");
    return {
      success: !(tradingDays.length > 0 && tradingDays.every((d) => d.status === "error")),
      days,
      errors,
      logs: log.entries,
      meta: {
        apiCalls: dh.calls,
        durationSec: round((Date.now() - started) / 1000, 1),
        ...(mk.gold ? { market: mk.key, currency: mk.currency } : {}),
        dataSource: mk.gold ? "Dukascopy XAUUSD 1-min bars (mid price) from Cloudflare R2" : input.dataSource === "cloudflare" ? "Cloudflare R2 copy of the Dhan data (1-min)" : "Dhan /v2/charts/rollingoption (expired options, 1-min, ATM±10)",
      },
    };
  };

  // background jobs: progress / partial results after every day, and a way to stop early
  let totalDays = 0;
  for (let d = input.fromDate; d <= input.toDate; d = addDays(d, 1)) if (!isWeekend(d)) totalDays += 1;
  let doneDays = 0;
  let cancelled = false;
  let dailyAll = null;
  const skipDow = parseSkipWeekdays(input.options).set;
  // strategies that need data across the whole run (e.g. levels from months of history) build it once here
  const shared = typeof SimClass.prepareRun === "function" ? await SimClass.prepareRun(input, dh, log) : null;

  for (let day = input.fromDate; day <= input.toDate; day = addDays(day, 1)) {
    if (isWeekend(day)) continue;
    if (input.onUpdate && hooks.assemble) input.onUpdate({ result: hooks.assemble(snapshot()), progress: { done: doneDays, total: totalDays, date: day } });
    if (input.isCancelled?.()) {
      cancelled = true;
      log.warn("stopped by the user");
      break;
    }
    doneDays += 1;
    const rec = { date: day, day: dowName(day) };
    if (skipDow.size && skipDow.has(new Date(`${day}T00:00:00Z`).getUTCDay())) {
      days.push({ ...rec, status: "holiday", message: `no trading on ${rec.day} (weekday filter)` });
      log.info(`no trading on ${rec.day} (weekday filter)`, day);
      continue;
    }

    let today;
    let prev;
    let prev2 = null;
    let index = null;
    let history = null;
    let daily = null;
    let futures = null;
    try {
      const calls0 = dh.calls;
      dh.warm?.(day);
      today = await dh.day(day, 1);
      if (today.holiday) {
        days.push({ ...rec, status: "holiday", message: "market holiday / no data" });
        log.info("holiday / no data", day);
        continue;
      }
      // strategies that only use today's bars (needsPrev = false) skip the previous day's download
      // (a strategy can decide from its options: SimClass.wantsPrev(options) / wantsPrev2(options))
      const wantsPrev = typeof SimClass.wantsPrev === "function" ? SimClass.wantsPrev(input.options) : SimClass.needsPrev !== false;
      if (wantsPrev) {
        const pday = await prevTradingDay(dh, day);
        if (!pday) {
          days.push({ ...rec, status: "skipped", message: "no previous trading day found" });
          log.warn("no previous trading day found", day);
          continue;
        }
        // today's nearest contract on the previous day: code 1, or code 2 if that day was an expiry
        const prevExpiry = isExpiryDay(await dh.day(pday, 1));
        prev = await dh.day(pday, prevExpiry ? 2 : 1);
        // the day before the previous one (same contracts): one expiry further for every expiry day in between. The
        // stored data has the next contract only on expiry days, so a missing file leaves prev2 null and the strategy skips the day
        if (typeof SimClass.wantsPrev2 === "function" && SimClass.wantsPrev2(input.options)) {
          prev2 = null;
          try {
            const pday2 = await prevTradingDay(dh, pday);
            if (pday2) {
              const code2 = 1 + (prevExpiry ? 1 : 0) + (isExpiryDay(await dh.day(pday2, 1)) ? 1 : 0);
              const d2 = await dh.day(pday2, code2);
              if (d2 && !d2.holiday) prev2 = d2;
            }
          } catch (e) {
            log.warn(`no data for the day before the previous trading day: ${e.message}`, day);
          }
        }
      }
      if (SimClass.needsIndex) index = await dh.indexDay(day);
      // indicator strategies: the NIFTY 1-min bars of the last N trading days before this one (oldest first),
      // so an indicator can start fully warmed up at 09:15 like it is on a chart
      if (SimClass.indexHistoryDays) {
        history = [];
        let d = day;
        for (let i = 0; i < 14 && history.length < SimClass.indexHistoryDays; i++) {
          d = addDays(d, -1);
          if (isWeekend(d)) continue;
          const bars = await dh.indexDay(d);
          if (Object.keys(bars).length) history.unshift({ date: d, bars });
        }
      }
      // strategies that size their levels from the last year of NIFTY daily closes (completed days before this one)
      if (SimClass.needsDaily) {
        if (!dailyAll) dailyAll = await dh.indexDaily(addDays(input.fromDate, -640), input.toDate);
        daily = dailyAll.filter((r) => r.date < day).slice(-(SimClass.dailyCloses || 361));
      }
      // strategies that read NIFTY futures candles: today's contract and the previous trading day of the same contract
      if (SimClass.needsFutures) {
        futures = await futuresForDay(dh, day);
        if (!futures.today) throw new BacktestError(`No NIFTY futures data for ${day}`, 404);
      }
      if (dh.calls > calls0) log.info(`data ready (${dh.calls - calls0} API calls)`, day);
    } catch (e) {
      // token / subscription problems -> nothing else will work, stop the whole run
      if (e instanceof BacktestError && [401, 403].includes(e.status)) {
        log.error(e.message, day);
        e.details = { ...(e.details || {}), logs: log.entries };
        throw e;
      }
      log.error(`data error: ${e.message}`, day);
      errors.push({ date: day, stage: "data", message: e.message, details: e.details || null });
      days.push({ ...rec, status: "error", message: e.message });
      continue;
    }

    let sim;
    try {
      sim = new SimClass(day, today, prev, index, { history, daily, futures, prev2, shared, options: input.options, market: mk });
      const err = sim.run();
      if (err) {
        days.push({ ...rec, status: "skipped", message: err });
        log.warn(`skipped: ${err}`, day);
        continue;
      }
    } catch (e) {
      log.error(`simulation error: ${e.message}`, day);
      errors.push({ date: day, stage: "simulation", message: e.message, stack: e.stack?.split("\n").slice(0, 4) });
      days.push({ ...rec, status: "error", message: e.message });
      continue;
    }

    const ce = legReport(sim.legs.CE);
    const pe = legReport(sim.legs.PE);
    for (const t of sim.trades) {
      const r = t.side === "CE" ? ce : pe;
      r.trades += 1;
      if (t.exitType === "TARGET") r.targets += 1;
      if (t.exitType === "SL") r.stopLosses += 1;
    }
    const dayPnl = round(sim.legs.CE.pnl + sim.legs.PE.pnl);
    cumulative += dayPnl;

    const out = {
      ...rec,
      status: "ok",
      expiryDay: isExpiryDay(today),
      ...(mk.gold ? { market: mk.key } : {}),
      ce,
      pe,
      dayPnl,
      cumulativePnl: round(cumulative),
      totalTrades: sim.trades.length,
      targets: ce.targets + pe.targets,
      stopLosses: ce.stopLosses + pe.stopLosses,
      closeReason: sim.closeReason || "-",
      trades: sim.trades,
    };
    // strategy-specific per-day fields (levels, ATM ...)
    if (sim.dayExtras) Object.assign(out, sim.dayExtras());
    enrichDay(out, today, mk); // per-trade best / worst / after-exit detail and the day's market + running P&L, for the analysis
    // charts of the day: from the strategy, or the traded options with their entries / exits. Handed to a
    // background job's store, or sent with a single-day result; never stored in the database
    let charts = out.charts;
    delete out.charts;
    if (!charts) charts = optionTradeCharts(today, sim.trades, 1, mk);
    if (input.collectCharts) input.collectCharts(day, charts);
    else if (input.includeEvents) out.charts = charts;
    if (input.includeEvents) out.events = sim.events;
    days.push(out);
    log.info(`CE ${ce.pnl} | PE ${pe.pnl} | day ${dayPnl} | trades ${sim.trades.length}`, day);
  }

  return { ...snapshot(), cancelled, doneDays, totalDays };
}

export const inr = (x) => `${x < 0 ? "-" : ""}₹${Math.abs(Math.round(x)).toLocaleString("en-IN")}`;

/** Common stats + the analysis lines every strategy shares. */
export function summarize(days, lots, mk = NIFTY_MARKET) {
  const inr = (x) => money(x, mk);
  const ok = days.filter((d) => d.status === "ok");
  if (!ok.length) return null;

  const trades = ok.flatMap((d) => d.trades);
  const ceTot = ok.reduce((s, d) => s + d.ce.pnl, 0);
  const peTot = ok.reduce((s, d) => s + d.pe.pnl, 0);
  const total = ceTot + peTot;
  const winDays = ok.filter((d) => d.dayPnl > 0);
  const lossDays = ok.filter((d) => d.dayPnl < 0);
  const wins = trades.filter((t) => t.pnl > 0).map((t) => t.pnl);
  const losses = trades.filter((t) => t.pnl <= 0).map((t) => t.pnl);
  const grossWin = wins.reduce((s, x) => s + x, 0);
  const grossLoss = -losses.reduce((s, x) => s + x, 0);

  let peak = 0;
  let maxDd = 0;
  for (const d of ok) {
    peak = Math.max(peak, d.cumulativePnl);
    maxDd = Math.min(maxDd, d.cumulativePnl - peak);
  }
  let streak = 0;
  let worstStreak = 0;
  for (const d of ok) {
    streak = d.dayPnl < 0 ? streak + 1 : 0;
    worstStreak = Math.max(worstStreak, streak);
  }
  const best = ok.reduce((a, b) => (b.dayPnl > a.dayPnl ? b : a));
  const worst = ok.reduce((a, b) => (b.dayPnl < a.dayPnl ? b : a));
  const expiryDays = ok.filter((d) => d.expiryDay);
  const exits = {};
  for (const t of trades) exits[t.exitType] = (exits[t.exitType] || 0) + 1;
  const pf = grossLoss ? grossWin / grossLoss : null;
  const byPivot = {};
  for (const t of trades) {
    const k = t.pivot.split(" ")[0];
    byPivot[k] = byPivot[k] || { trades: 0, pnl: 0 };
    byPivot[k].trades += 1;
    byPivot[k].pnl = round(byPivot[k].pnl + t.pnl);
  }

  const summary = {
    daysTraded: ok.length,
    winDays: winDays.length,
    lossDays: lossDays.length,
    flatDays: ok.length - winDays.length - lossDays.length,
    netPnl: round(total),
    cePnl: round(ceTot),
    pePnl: round(peTot),
    avgPnlPerDay: round(total / ok.length),
    bestDay: { date: best.date, pnl: best.dayPnl },
    worstDay: { date: worst.date, pnl: worst.dayPnl },
    maxDrawdown: round(maxDd),
    longestLosingStreakDays: worstStreak,
    totalTrades: trades.length,
    winningTrades: wins.length,
    losingTrades: losses.length,
    winRatePct: round((100 * wins.length) / Math.max(trades.length, 1)),
    avgWin: round(grossWin / Math.max(wins.length, 1)),
    avgLoss: round(-grossLoss / Math.max(losses.length, 1)),
    profitFactor: pf === null ? null : round(pf),
    exits,
    byPivot,
    expiryDays: expiryDays.length,
    expiryDaysPnl: round(expiryDays.reduce((s, d) => s + d.dayPnl, 0)),
  };

  const head = [];
  head.push(`Strategy ${total >= 0 ? "made" : "lost"} ${inr(Math.abs(total))} over ${ok.length} days with ${lots} lot per trade; ` +
    `${Math.round((100 * winDays.length) / ok.length)}% of days were green.`);
  if (ceTot * peTot < 0) {
    head.push(`${ceTot > peTot ? "CE" : "PE"} side carried the result (CE ${inr(ceTot)} vs PE ${inr(peTot)}).`);
  } else {
    head.push(`Both sides moved the same way (CE ${inr(ceTot)}, PE ${inr(peTot)}).`);
  }

  const tail = [];
  const pivots = Object.entries(byPivot).sort((a, b) => b[1].pnl - a[1].pnl);
  if (pivots.length > 1) {
    const [bk, bv] = pivots[0];
    const [wk, wv] = pivots[pivots.length - 1];
    tail.push(`Best pivot to trade from: ${bk} (${bv.trades} trades, ${inr(bv.pnl)}); worst: ${wk} (${wv.trades} trades, ${inr(wv.pnl)}).`);
  }
  if (expiryDays.length) tail.push(`Expiry days: ${expiryDays.length} day(s), net ${inr(summary.expiryDaysPnl)}.`);
  tail.push((mk.gold
    ? `P&L is in USD${mk.spread > 0 ? ` after a spread of ${mk.spread} points per trade` : " before any spread, commission or swap"}. Prices are the mid of bid and ask. `
    : "P&L is gross: no brokerage, taxes or slippage. ") +
    "Fills come from 1-min bars (O-L-H-C / O-H-L-C path), so treat it as an estimate, not tick-exact.");

  return { summary, trades, head, tail };
}
