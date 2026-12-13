/**
 * Candle series of one chart for Range_tracing_strategy: normal or Heikin Ashi candles and the indicators on them
 * (Supertrend, RSI, Hull MA, EMAs), running over the previous day(s) + today without a break. Every value of a candle
 * only uses that candle and the ones before it.
 */

import { minutesBetween } from "./backtest.service.js";
import { buildCandles, emaSeries } from "./emaRetest.service.js";
import { haCandle } from "./heikinAshi.service.js";
import { newSt, stStep } from "./supertrend.js";

/** Wilder's RSI (as TradingView); null until n changes are known */
export function rsiSeries(closes, n) {
  const out = closes.map(() => null);
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const up = Math.max(d, 0);
    const down = Math.max(-d, 0);
    if (i <= n) {
      gain += up / n;
      loss += down / n;
    } else {
      gain = (gain * (n - 1) + up) / n;
      loss = (loss * (n - 1) + down) / n;
    }
    if (i >= n) out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

const wmaSeries = (values, len) =>
  values.map((_, i) => {
    if (i < len - 1) return null;
    let sum = 0;
    for (let k = 0; k < len; k++) {
      const v = values[i - len + 1 + k];
      if (v === null) return null;
      sum += v * (k + 1);
    }
    return sum / ((len * (len + 1)) / 2);
  });

/** Hull MA: WMA(2 * WMA(n / 2) - WMA(n), sqrt n) */
export function hullSeries(closes, n) {
  const half = wmaSeries(closes, Math.max(1, Math.round(n / 2)));
  const full = wmaSeries(closes, n);
  const diff = closes.map((_, i) => (half[i] === null || full[i] === null ? null : 2 * half[i] - full[i]));
  return wmaSeries(diff, Math.max(1, Math.round(Math.sqrt(n))));
}

/**
 * prevBars: bars of the earlier days (oldest first), todayBars: today's 1-min bars.
 * -> { rows: [{ today, start, end, o, h, l, c, st, rsi, hull, ema: { len: value } }], byStart: Map(today's start -> row) }
 */
export function buildSeries(prevBars, todayBars, { tf, heikin, supertrend, rsi, hull, emaLengths }) {
  const candles = [
    ...prevBars.flatMap((bars) => buildCandles(bars, tf).map((c) => ({ ...c, today: false }))),
    ...buildCandles(todayBars || {}, tf).map((c) => ({ ...c, today: true })),
  ];
  let ha = null;
  const rows = candles.map((c) => {
    const x = heikin ? (ha = haCandle(c, ha)) : c;
    return { today: c.today, start: c.start, end: c.end, o: x.open, h: x.high, l: x.low, c: x.close, st: null, rsi: null, hull: null, ema: {} };
  });
  const closes = rows.map((r) => r.c);
  if (supertrend) {
    const st = newSt();
    for (const r of rows) {
      const s = stStep(st, { high: r.h, low: r.l, close: r.c }, supertrend.period, supertrend.factor);
      r.st = s.dir === null ? null : { dir: s.dir, value: s.value };
    }
  }
  if (rsi) rsiSeries(closes, rsi.length).forEach((v, i) => { rows[i].rsi = v; });
  if (hull) hullSeries(closes, hull.length).forEach((v, i) => { rows[i].hull = v; });
  for (const n of emaLengths || []) emaSeries(closes, n).forEach((v, i) => { rows[i].ema[n] = v; });
  return { rows, byStart: new Map(rows.filter((r) => r.today).map((r) => [r.start, r])) };
}

/**
 * Heikin Ashi bars [o, h, l, c] the range is drawn from. candle tracking: the Heikin Ashi candle of the tracked window
 * (its open comes from the candles before it); time tracking: the Heikin Ashi candles (of tf minutes) inside the window.
 */
export function haRangeBars(prevBars, todayBars, { kind, from, to, tf }) {
  const cut = (a, b) => Object.fromEntries(minutesBetween(a, "15:29").filter((m) => m < b && todayBars?.[m]).map((m) => [m, todayBars[m]]));
  const upTo = cut("09:15", kind === "candle" ? from : to);
  const before = [...prevBars.flatMap((bars) => buildCandles(bars, tf)), ...buildCandles(upTo, tf)];
  let ha = null;
  if (kind === "candle") {
    for (const c of before) ha = haCandle(c, ha);
    const win = Object.values(cut(from, to));
    if (!win.length) return [];
    const x = haCandle({ open: win[0][0], high: Math.max(...win.map((b) => b[1])), low: Math.min(...win.map((b) => b[2])), close: win[win.length - 1][3] }, ha);
    return [[x.open, x.high, x.low, x.close]];
  }
  const firstToday = before.length - buildCandles(upTo, tf).length; // earlier days come first
  const out = [];
  before.forEach((c, i) => {
    ha = haCandle(c, ha);
    if (i >= firstToday && c.start >= from) out.push([ha.open, ha.high, ha.low, ha.close]); // begins inside the window
  });
  return out;
}
