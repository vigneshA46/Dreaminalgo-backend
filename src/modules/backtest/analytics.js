/**
 * BACKTEST ANALYTICS (phase 1): scorecard, equity and drawdown, where it wins and loses, reliability, data flags.
 *
 * A pure function of a finished run: buildAnalytics(result) reads result.days (status "ok" days with their trades)
 * and returns one JSON block that is added to the run as result.analytics. No strategy is re-run and no setting is
 * changed: everything is an observation of the numbers the run already produced.
 *
 * Trade fields used (all strategies have them): side, strike, lot, entryTime / exitTime ("HH:MM"), entryPrice,
 * exitType, pnl. Day fields: date, day, dayPnl, expiryDay, closeReason, trades, status.
 */

const MIN_DAYS = 5;
const ROLLING_WINDOW = 60;
const BOOTSTRAP_RUNS = 2000;
const DAY_START_MIN = 9 * 60 + 15;

const r2 = (x) => Math.round(Number(x) * 100) / 100;
const sum = (a) => a.reduce((s, x) => s + x, 0);
const mean = (a) => (a.length ? sum(a) / a.length : 0);
const stdev = (a) => {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(sum(a.map((x) => (x - m) ** 2)) / (a.length - 1));
};
const pct = (n, d) => (d ? r2((100 * n) / d) : 0);
const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const toMin = (t) => {
  const [h, m] = String(t || "").split(":").map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
};
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dow = (date) => new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 Sun
const weekdayName = (date) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][dow(date)];
const weekStart = (date) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};

// ---------- small helpers ----------

/** profit factor of a list of trade pnls (null when there is no loss) */
const profitFactor = (pnls) => {
  const gw = sum(pnls.filter((x) => x > 0));
  const gl = -sum(pnls.filter((x) => x <= 0));
  return gl > 0 ? r2(gw / gl) : null;
};

/** one table row: what a group of trades did */
const row = (key, trades, extra = {}) => {
  const pnls = trades.map((t) => t.pnl);
  const wins = pnls.filter((x) => x > 0).length;
  return { key, trades: trades.length, pnl: r2(sum(pnls)), winRatePct: pct(wins, trades.length), avg: trades.length ? r2(sum(pnls) / trades.length) : 0, ...extra };
};

const groupRows = (trades, keyFn, order) => {
  const map = new Map();
  for (const t of trades) {
    const k = keyFn(t);
    if (k === null || k === undefined) continue;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(t);
  }
  const keys = order ? order.filter((k) => map.has(k)) : [...map.keys()].sort();
  return keys.map((k) => row(k, map.get(k)));
};

/** deterministic PRNG so the same run always gives the same bootstrap numbers */
const mulberry32 = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const quantile = (sorted, q) => {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
};

/** a "nice" histogram bin width for the given spread */
const niceStep = (spread, bins) => {
  const raw = Math.max(spread / bins, 1);
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
};

/** a day that ended on a money limit (day SL or day MTM target), and which one */
const dayLimit = (d) => {
  const reason = String(d.closeReason || "");
  if (!reason || /^TIME EXIT/i.test(reason) || reason === "-") return null;
  if (!/MTM|DAY MAX|DAY (SL|TARGET)/i.test(reason)) return null;
  return /\bSL\b|LOSS|MTM\s*-/i.test(reason) ? "loss" : "profit";
};

// ---------- main ----------

export function buildAnalytics(result) {
  const all = result?.days || [];
  const days = all.filter((d) => d.status === "ok");
  if (days.length < MIN_DAYS) return null;

  const n = days.length;
  const dayPnls = days.map((d) => Number(d.dayPnl) || 0);
  const net = sum(dayPnls);
  const trades = days.flatMap((d, di) =>
    (d.trades || []).map((t, ti) => ({ ...t, _date: d.date, _day: di, _n: ti + 1, _prev: ti ? d.trades[ti - 1].pnl : null }))
  );
  const pnls = trades.map((t) => t.pnl);
  const wins = pnls.filter((x) => x > 0);
  const losses = pnls.filter((x) => x <= 0);
  const avgWin = wins.length ? mean(wins) : 0;
  const avgLoss = losses.length ? mean(losses) : 0;

  // ----- equity and drawdowns (end-of-day equity) -----
  const series = [];
  let cum = 0;
  let peak = 0;
  let peakDate = null;
  let peakIdx = -1; // -1 = the starting equity (before the first day)
  let maxDd = 0;
  const episodes = [];
  let ep = null;
  days.forEach((d, i) => {
    cum += dayPnls[i];
    if (cum > peak) {
      if (ep) {
        ep.recoveryDate = d.date;
        ep.days = i - ep.peakIdx;
        episodes.push(ep);
        ep = null;
      }
      peak = cum;
      peakDate = d.date;
      peakIdx = i;
    }
    const dd = cum - peak;
    if (dd < 0) {
      if (!ep) ep = { peakDate, peakIdx, trough: 0, troughDate: d.date, recoveryDate: null };
      if (dd < ep.trough) {
        ep.trough = dd;
        ep.troughDate = d.date;
      }
    }
    maxDd = Math.min(maxDd, dd);
    series.push({ date: d.date, pnl: r2(dayPnls[i]), cum: r2(cum), dd: r2(dd) });
  });
  if (ep) {
    ep.days = n - 1 - ep.peakIdx;
    episodes.push(ep);
  }
  const drawdowns = episodes
    .map((e) => ({
      peakDate: e.peakDate,
      troughDate: e.troughDate,
      recoveryDate: e.recoveryDate,
      depth: r2(e.trough),
      days: e.days,
      recovered: !!e.recoveryDate,
    }))
    .sort((a, b) => a.depth - b.depth);
  const ddEp = drawdowns[0] || null;
  const longestDd = drawdowns.reduce((m, e) => Math.max(m, e.days), 0);

  // ----- streaks -----
  let streak = 0;
  let longestRedDays = 0;
  for (const x of dayPnls) {
    streak = x < 0 ? streak + 1 : 0;
    longestRedDays = Math.max(longestRedDays, streak);
  }
  const runs = []; // consecutive losing trades
  let cur = [];
  for (const t of trades) {
    if (t.pnl <= 0) cur.push(t);
    else {
      if (cur.length) runs.push(cur);
      cur = [];
    }
  }
  if (cur.length) runs.push(cur);
  const runStat = (min) => {
    const sel = runs.filter((r) => r.length >= min);
    return { runs: sel.length, pnl: r2(sum(sel.map((r) => sum(r.map((t) => t.pnl))))) };
  };
  const longestRun = runs.reduce((a, b) => (b.length > a.length ? b : a), []);

  // ----- weeks, months, top days -----
  const byKey = (keyFn) => {
    const m = new Map();
    days.forEach((d, i) => m.set(keyFn(d), (m.get(keyFn(d)) || 0) + dayPnls[i]));
    return m;
  };
  const weeks = byKey((d) => weekStart(d.date));
  const months = byKey((d) => d.date.slice(0, 7));
  const worstOf = (m) => {
    let w = null;
    for (const [k, v] of m) if (!w || v < w.pnl) w = { key: k, pnl: r2(v) };
    return w;
  };
  const sortedDesc = [...days].map((d, i) => ({ d, p: dayPnls[i] })).sort((a, b) => b.p - a.p);
  const topN = (k) => {
    const s = r2(sum(sortedDesc.slice(0, k).map((x) => x.p)));
    return { sum: s, shareOfNetPct: net > 0 ? r2((100 * s) / net) : null };
  };

  // ----- limits hit -----
  const limitDays = (kind) => {
    const sel = days.filter((d) => dayLimit(d) === kind);
    return { days: sel.length, pnl: r2(sum(sel.map((d) => d.dayPnl))) };
  };

  // ----- scorecard -----
  const sd = stdev(dayPnls);
  const downside = Math.sqrt(mean(dayPnls.map((x) => Math.min(0, x) ** 2)));
  const scorecard = {
    netPnl: r2(net),
    avgPerDay: r2(net / n),
    avgPerTrade: trades.length ? r2(net / trades.length) : 0,
    trades: trades.length,
    winRatePct: pct(wins.length, trades.length),
    avgWin: r2(avgWin),
    avgLoss: r2(avgLoss),
    payoffRatio: avgLoss < 0 ? r2(avgWin / -avgLoss) : null,
    profitFactor: profitFactor(pnls),
    expectancy: trades.length ? r2((wins.length / trades.length) * avgWin + (losses.length / trades.length) * avgLoss) : 0,
    maxDrawdown: r2(maxDd),
    maxDrawdownEpisode: ddEp,
    longestDrawdownDays: longestDd,
    longestLosingStreakDays: longestRedDays,
    longestLosingTradeStreak: { trades: longestRun.length, pnl: r2(sum(longestRun.map((t) => t.pnl))) },
    losingTradeRuns: { atLeast3: runStat(3), atLeast5: runStat(5), atLeast7: runStat(7) },
    largestLossTrade: losses.length ? (() => { const t = trades.reduce((a, b) => (b.pnl < a.pnl ? b : a)); return { pnl: r2(t.pnl), date: t._date, time: t.exitTime || null }; })() : null,
    bestDay: { date: sortedDesc[0].d.date, pnl: r2(sortedDesc[0].p) },
    worstDay: { date: sortedDesc[n - 1].d.date, pnl: r2(sortedDesc[n - 1].p) },
    top10Days: topN(10),
    top20Days: topN(20),
    redDaysPct: pct(dayPnls.filter((x) => x < 0).length, n),
    worstWeek: worstOf(weeks),
    worstMonth: worstOf(months),
    // risk-adjusted, daily P&L in rupees, annualised with 252 trading days, risk-free rate 0
    sharpe: sd > 0 ? r2((mean(dayPnls) / sd) * Math.sqrt(252)) : null,
    sortino: downside > 0 ? r2((mean(dayPnls) / downside) * Math.sqrt(252)) : null,
    calmar: maxDd < 0 ? r2(net / -maxDd) : null,
    dayLimitLoss: limitDays("loss"),
    dayLimitProfit: limitDays("profit"),
    maxLot: trades.some((t) => typeof t.lot === "number") ? Math.max(...trades.map((t) => Number(t.lot) || 0)) : null,
  };

  // ----- equity section -----
  const step = niceStep(Math.max(...dayPnls) - Math.min(...dayPnls), 20);
  const lo = Math.floor(Math.min(...dayPnls) / step) * step;
  const hist = [];
  for (let a = lo; a <= Math.max(...dayPnls); a += step) hist.push({ from: a, to: a + step, count: 0 });
  for (const x of dayPnls) hist[Math.min(Math.floor((x - lo) / step), hist.length - 1)].count += 1;

  // rolling window over trading days
  const gwDay = days.map((d) => sum((d.trades || []).filter((t) => t.pnl > 0).map((t) => t.pnl)));
  const glDay = days.map((d) => -sum((d.trades || []).filter((t) => t.pnl <= 0).map((t) => t.pnl)));
  const win = n >= ROLLING_WINDOW + 20 ? ROLLING_WINDOW : null;
  const rolling = [];
  if (win) {
    for (let i = win - 1; i < n; i++) {
      const gw = sum(gwDay.slice(i - win + 1, i + 1));
      const gl = sum(glDay.slice(i - win + 1, i + 1));
      rolling.push({ date: days[i].date, pf: gl > 0 ? r2(gw / gl) : null, net: r2(sum(dayPnls.slice(i - win + 1, i + 1))) });
    }
  }

  const yearMonth = new Map();
  for (const [k, v] of months) {
    const [y, m] = k.split("-");
    if (!yearMonth.has(y)) yearMonth.set(y, Array(12).fill(null));
    yearMonth.get(y)[Number(m) - 1] = r2(v);
  }
  const heatmap = [...yearMonth.entries()].sort().map(([year, cells]) => ({ year, months: cells, total: r2(sum(cells.filter((x) => x !== null))) }));

  const equity = {
    series,
    drawdowns: drawdowns.slice(0, 5),
    rolling: { window: win, points: rolling },
    monthly: { monthNames: MONTHS, rows: heatmap },
    histogram: hist.map((b) => ({ from: b.from, to: b.to, count: b.count })),
  };

  // ----- where it wins and loses -----
  const dayRow = (key, list) => {
    const p = list.map((d) => Number(d.dayPnl) || 0);
    return { key, days: list.length, pnl: r2(sum(p)), avgPerDay: list.length ? r2(sum(p) / list.length) : 0, greenPct: pct(p.filter((x) => x > 0).length, list.length) };
  };
  const dayGroups = (keyFn, order) => {
    const m = new Map();
    for (const d of days) {
      const k = keyFn(d);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(d);
    }
    return order.filter((k) => m.has(k)).map((k) => dayRow(k, m.get(k)));
  };
  const bucketOf = (t) => {
    const m = toMin(t.entryTime);
    if (m === null || m < DAY_START_MIN) return null;
    const b = Math.floor((m - DAY_START_MIN) / 30);
    return `${hhmm(DAY_START_MIN + b * 30)}-${hhmm(DAY_START_MIN + b * 30 + 30)}`;
  };
  const buckets = [...new Set(trades.map(bucketOf).filter(Boolean))].sort();
  const heat = buckets.map((b) => ({
    bucket: b,
    cells: WEEKDAYS.map((w) => {
      const sel = trades.filter((t) => bucketOf(t) === b && weekdayName(t._date) === w);
      return { trades: sel.length, pnl: r2(sum(sel.map((t) => t.pnl))) };
    }),
  }));
  const premiumBand = (t) => {
    const p = Number(t.entryPrice);
    if (!Number.isFinite(p)) return null;
    return p < 50 ? "< 50" : p < 100 ? "50-100" : p < 150 ? "100-150" : p < 200 ? "150-200" : p < 300 ? "200-300" : "300+";
  };
  const traits = (list) => {
    const tr = list.flatMap((d) => d.trades || []);
    const exits = {};
    for (const t of tr) exits[t.exitType] = (exits[t.exitType] || 0) + 1;
    const wd = {};
    for (const d of list) wd[weekdayName(d.date)] = (wd[weekdayName(d.date)] || 0) + 1;
    return {
      days: list.length,
      expiryPct: pct(list.filter((d) => d.expiryDay).length, list.length),
      avgTrades: list.length ? r2(tr.length / list.length) : 0,
      cePnl: r2(sum(list.map((d) => d.ce?.pnl || 0))),
      pePnl: r2(sum(list.map((d) => d.pe?.pnl || 0))),
      weekdays: wd,
      exits,
    };
  };
  const k = Math.min(20, Math.floor(n / 2));
  const pick = (arr) => arr.map((x) => ({ date: x.d.date, day: weekdayName(x.d.date), pnl: r2(x.p), trades: (x.d.trades || []).length, expiry: !!x.d.expiryDay, closeReason: x.d.closeReason || null }));
  const best = sortedDesc.slice(0, k);
  const worstDays = sortedDesc.slice(-k).reverse();

  const cuts = {
    byWeekday: dayGroups((d) => weekdayName(d.date), WEEKDAYS),
    byMonthOfYear: dayGroups((d) => MONTHS[Number(d.date.slice(5, 7)) - 1], MONTHS),
    expiry: dayGroups((d) => (d.expiryDay ? "Expiry day" : "Normal day"), ["Expiry day", "Normal day"]),
    byEntryTime: groupRows(trades, bucketOf),
    timeByWeekday: { weekdays: WEEKDAYS, rows: heat },
    byExitType: groupRows(trades, (t) => t.exitType || "-"),
    bySide: groupRows(trades, (t) => t.side, ["CE", "PE"]),
    byLotStep: groupRows(trades, (t) => (typeof t.lot === "number" ? `${t.lot} lot${t.lot === 1 ? "" : "s"}` : null)).sort((a, b) => parseInt(a.key) - parseInt(b.key)),
    byPremium: groupRows(trades, premiumBand, ["< 50", "50-100", "100-150", "150-200", "200-300", "300+"]),
    byTradeNumber: groupRows(trades, (t) => (t._n >= 4 ? "4th+ trade" : `Trade ${t._n}`), ["Trade 1", "Trade 2", "Trade 3", "4th+ trade"]),
    afterPrevious: groupRows(trades, (t) => (t._prev === null ? "First trade of the day" : t._prev > 0 ? "After a win" : "After a loss"), ["First trade of the day", "After a win", "After a loss"]),
    bestDays: { days: pick(best), traits: traits(best.map((x) => x.d)) },
    worstDays: { days: pick(worstDays), traits: traits(worstDays.map((x) => x.d)) },
    allDays: traits(days),
  };

  // ----- reliability -----
  const slice = (list) => {
    const p = list.flatMap((d) => (d.trades || []).map((t) => t.pnl));
    const dp = list.map((d) => Number(d.dayPnl) || 0);
    let c = 0;
    let pk = 0;
    let dd = 0;
    for (const x of dp) {
      c += x;
      pk = Math.max(pk, c);
      dd = Math.min(dd, c - pk);
    }
    return { days: list.length, trades: p.length, net: r2(sum(dp)), winRatePct: pct(p.filter((x) => x > 0).length, p.length), profitFactor: profitFactor(p), maxDrawdown: r2(dd), from: list[0]?.date, to: list[list.length - 1]?.date };
  };
  const groupDays = (keyFn) => {
    const m = new Map();
    for (const d of days) {
      const key = keyFn(d);
      if (!m.has(key)) m.set(key, []);
      m.get(key).push(d);
    }
    return [...m.entries()].sort().map(([key, list]) => ({ key, ...slice(list) }));
  };
  const half = Math.floor(n / 2);
  const without = (cnt) => {
    const drop = new Set(sortedDesc.slice(0, cnt).map((x) => x.d.date));
    const rest = days.filter((d) => !drop.has(d.date));
    return { removed: cnt, net: r2(sum(rest.map((d) => d.dayPnl))), profitFactor: profitFactor(rest.flatMap((d) => (d.trades || []).map((t) => t.pnl))) };
  };
  const bestMonth = [...months.entries()].reduce((a, b) => (b[1] > a[1] ? b : a));

  // bootstrap: resample the trading days with replacement
  const rnd = mulberry32(n * 7919 + trades.length);
  const nets = [];
  const pfs = [];
  for (let b = 0; b < BOOTSTRAP_RUNS; b++) {
    let tot = 0;
    let gw = 0;
    let gl = 0;
    for (let j = 0; j < n; j++) {
      const i = Math.floor(rnd() * n);
      tot += dayPnls[i];
      gw += gwDay[i];
      gl += glDay[i];
    }
    nets.push(tot);
    if (gl > 0) pfs.push(gw / gl);
  }
  nets.sort((a, b) => a - b);
  pfs.sort((a, b) => a - b);

  // edge decay: slope of the rolling profit factor over time
  let decay = null;
  const pts = rolling.filter((x) => x.pf !== null);
  if (pts.length >= 10) {
    const xs = pts.map((_, i) => i);
    const ys = pts.map((x) => x.pf);
    const mx = mean(xs);
    const my = mean(ys);
    const slope = sum(xs.map((x, i) => (x - mx) * (ys[i] - my))) / sum(xs.map((x) => (x - mx) ** 2));
    const per = slope * ROLLING_WINDOW;
    decay = { slopePer60Days: r2(per), first: ys[0], last: ys[ys.length - 1], verdict: Math.abs(per) < 0.05 ? "flat" : per > 0 ? "improving" : "decaying" };
  }

  const reliability = {
    perYear: groupDays((d) => d.date.slice(0, 4)),
    perQuarter: groupDays((d) => `${d.date.slice(0, 4)}-Q${Math.floor((Number(d.date.slice(5, 7)) - 1) / 3) + 1}`),
    halves: n >= 10 ? [{ key: "First half", ...slice(days.slice(0, half)) }, { key: "Second half", ...slice(days.slice(half)) }] : [],
    withoutTopDays: [without(5), ...(n >= 30 ? [without(10)] : [])],
    bestMonth: { month: bestMonth[0], pnl: r2(bestMonth[1]), shareOfNetPct: net > 0 ? r2((100 * bestMonth[1]) / net) : null },
    bootstrap: {
      runs: BOOTSTRAP_RUNS,
      netCi95: [r2(quantile(nets, 0.025)), r2(quantile(nets, 0.975))],
      profitFactorCi95: pfs.length ? [r2(quantile(pfs, 0.025)), r2(quantile(pfs, 0.975))] : null,
      probabilityProfitPct: pct(nets.filter((x) => x > 0).length, nets.length),
    },
    edgeDecay: decay,
  };

  // ----- data flags -----
  const count = (s) => all.filter((d) => d.status === s).length;
  const dataFlags = {
    weekdays: all.length,
    okDays: days.length,
    holidays: count("holiday"),
    skippedDays: count("skipped"),
    errorDays: count("error"),
    problems: all.filter((d) => d.status === "error" || d.status === "skipped").slice(0, 15).map((d) => ({ date: d.date, status: d.status, message: d.message || null })),
    dataSource: result?.meta?.dataSource || null,
    notes: [
      "P&L is gross: no brokerage, taxes or slippage; fills come from 1-minute bars, so treat the result as an estimate, not tick-exact.",
      "Sharpe and Sortino use daily P&L in rupees, 252 trading days a year and a 0% risk-free rate. Calmar is net P&L divided by the maximum drawdown.",
      `Bootstrap numbers resample the ${n} trading days ${BOOTSTRAP_RUNS} times (fixed seed, so a run always gives the same figures).`,
    ],
  };

  return {
    version: 1,
    period: { from: days[0].date, to: days[n - 1].date, days: n },
    inputs: { params: result?.params || null, dataSource: result?.meta?.dataSource || null },
    scorecard,
    equity,
    cuts,
    reliability,
    dataFlags,
  };
}

/** add result.analytics (null when the run has too few trading days); never throws into the caller */
export function withAnalytics(result) {
  try {
    if (result && Array.isArray(result.days)) {
      const a = buildAnalytics(result);
      if (a) result.analytics = a;
    }
  } catch (err) {
    console.error("[backtest-analytics]", err);
  }
  return result;
}
