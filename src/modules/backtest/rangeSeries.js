/**
 * Candle series of one chart for Range_tracing_strategy: normal or Heikin Ashi candles and the indicators on them
 * (Supertrend, RSI, Hull MA, EMAs), running over the previous day(s) + today without a break. Every value of a candle
 * only uses that candle and the ones before it.
 */

import { round, minutesBetween } from "./backtest.service.js";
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
export function buildSeries(prevBars, todayBars, { tf, heikin, supertrend, rsi, hull, emaLengths }, mk = null) {
  const open = mk?.open ?? "09:15";
  const last = mk?.dataEnd ?? "15:29";
  const candles = [
    ...prevBars.flatMap((bars) => buildCandles(bars, tf, open, last).map((c) => ({ ...c, today: false }))),
    ...buildCandles(todayBars || {}, tf, open, last).map((c) => ({ ...c, today: true })),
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
export function haRangeBars(prevBars, todayBars, { kind, from, to, tf }, mk = null) {
  const open = mk?.open ?? "09:15";
  const last = mk?.dataEnd ?? "15:29";
  const cut = (a, b) => Object.fromEntries(minutesBetween(a, last).filter((m) => m < b && todayBars?.[m]).map((m) => [m, todayBars[m]]));
  const upTo = cut(open, kind === "candle" ? from : to);
  const before = [...prevBars.flatMap((bars) => buildCandles(bars, tf, open, last)), ...buildCandles(upTo, tf, open, last)];
  let ha = null;
  if (kind === "candle") {
    for (const c of before) ha = haCandle(c, ha);
    const win = Object.values(cut(from, to));
    if (!win.length) return [];
    const x = haCandle({ open: win[0][0], high: Math.max(...win.map((b) => b[1])), low: Math.min(...win.map((b) => b[2])), close: win[win.length - 1][3] }, ha);
    return [[x.open, x.high, x.low, x.close]];
  }
  const firstToday = before.length - buildCandles(upTo, tf, open, last).length; // earlier days come first
  const out = [];
  before.forEach((c, i) => {
    ha = haCandle(c, ha);
    if (i >= firstToday && c.start >= from) out.push([ha.open, ha.high, ha.low, ha.close]); // begins inside the window
  });
  return out;
}

// ---------- indicator confirmation (shared by the range and the Heikin Ashi strategies) ----------

export const INDICATOR_DEFAULTS = {
  supertrend: { enabled: false, period: 10, factor: 1.5 },
  rsi: { enabled: false, length: 14, level: 50 },
  hull: { enabled: false, length: 20 },
  emas: { enabled: false, lengths: [9, 21], crossover: false },
};

/** checked indicator settings from the options (defaults already filled in); problems are added to errors */
export function indicatorSettings(merged, errors) {
  const whole = (v, label, min, max) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) errors.push(`${label} must be a whole number from ${min} to ${max}`);
    return n;
  };
  const block = (k) => {
    const v = merged[k] && typeof merged[k] === "object" ? merged[k] : {};
    if (typeof v.enabled !== "boolean") errors.push(`options.${k}.enabled must be true or false`);
    return v.enabled === true ? v : null;
  };
  const st = block("supertrend");
  const supertrend = st ? { period: whole(st.period, "options.supertrend.period", 1, 100), factor: Number(st.factor) } : null;
  if (supertrend && !(supertrend.factor > 0 && supertrend.factor <= 20)) errors.push("options.supertrend.factor must be a number above 0 and up to 20");
  const rs = block("rsi");
  const rsi = rs ? { length: whole(rs.length, "options.rsi.length", 2, 200), level: Number(rs.level) } : null;
  if (rsi && !(rsi.level > 0 && rsi.level < 100)) errors.push("options.rsi.level must be between 0 and 100");
  const hu = block("hull");
  const hull = hu ? { length: whole(hu.length, "options.hull.length", 2, 500) } : null;
  const em = block("emas");
  let emas = null;
  if (em) {
    const list = Array.isArray(em.lengths) ? [...new Set(em.lengths.map(Number))].sort((a, b) => a - b) : [];
    if (!list.length || list.length > 5 || list.some((n) => !Number.isInteger(n) || n < 1 || n > 500)) errors.push("options.emas.lengths must be 1 to 5 different lengths from 1 to 500");
    if (typeof em.crossover !== "boolean") errors.push("options.emas.crossover must be true or false");
    else if (em.crossover && list.length < 2) errors.push("options.emas.crossover needs at least two lengths");
    emas = { lengths: list, crossover: em.crossover === true };
  }
  return { supertrend, rsi, hull, emas };
}

/** every enabled indicator agrees on this buildSeries row: up = the signal chart has to rise for the trade */
export function indicatorsAgree(row, up, { supertrend, rsi, hull, emas }) {
  if (!supertrend && !rsi && !hull && !emas) return true;
  if (!row) return false;
  const beyond = (v) => v !== null && v !== undefined && (up ? row.c > v : row.c < v);
  if (supertrend && !(row.st && row.st.dir === (up ? -1 : 1))) return false;
  if (rsi && !(row.rsi !== null && (up ? row.rsi > rsi.level : row.rsi < rsi.level))) return false;
  if (hull && !beyond(row.hull)) return false;
  if (emas) {
    const v = emas.lengths.map((n) => row.ema[n]);
    if (emas.crossover) return v.every((x, i) => i === 0 || (up ? v[i - 1] > x : v[i - 1] < x));
    return v.every(beyond);
  }
  return true;
}

/** chart lines of the enabled indicators; rows are aligned with the chart's candles (undefined where there is none) */
export function indicatorLines(rows, { supertrend, rsi, hull, emas }) { // eslint-disable-line no-unused-vars
  const line = (name, color, pick) => ({ name, color, values: rows.map((row) => { const v = row ? pick(row) : null; return v === null || v === undefined ? null : Math.round(v * 100) / 100; }) });
  const lines = [];
  if (supertrend) lines.push(line(`Supertrend (${supertrend.period}, ${supertrend.factor})`, "#2f9e44", (row) => row.st?.value ?? null));
  if (hull) lines.push(line(`Hull MA ${hull.length}`, "#1c7ed6", (row) => row.hull));
  (emas?.lengths || []).forEach((n, i) => lines.push(line(`EMA ${n}`, ["#212529", "#f08c00", "#ae3ec9", "#0c8599", "#e8590c"][i], (row) => row.ema[n])));
  return lines;
}

// ---------- the range (shared by the range and the Heikin Ashi strategies) ----------

const TRACK_TF = [1, 3, 5, 15, 30, 60];
const BASES = ["highlow", "openclose", "close", "open", "high", "low"];
const RANGE_MIN_START = "09:15";
const RANGE_MAX_END = "15:00";

export const RANGE_SELECTION_DEFAULTS = {
  tracking: { kind: "candle", start: "09:15", tf: 15, from: "09:15", to: "09:30" }, // candle: start + tf | time: from - to
  basis: "highlow", // highlow | openclose | close | open | high | low
};

const toMin = (x) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3));
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const isTime = (x) => typeof x === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(x);

/** the tracking window used when nothing is typed: NIFTY 09:15 + 15 min; gold: the first 15 minutes of the user's window */
export function rangeDefaults(mk) {
  if (!mk?.gold) return RANGE_SELECTION_DEFAULTS;
  return { tracking: { kind: "candle", start: mk.open, tf: 15, from: mk.open, to: toHHMM(toMin(mk.open) + 15) }, basis: "highlow" };
}

/** typed tracking over the defaults; on gold a blank box means "from my window" */
export function mergeTracking(given, mk) {
  const d = rangeDefaults(mk).tracking;
  const g = given && typeof given === "object" ? given : {};
  return { ...d, ...(mk?.gold ? Object.fromEntries(Object.entries(g).filter(([, v]) => v !== "" && v !== null)) : g) };
}

/** checked tracking window and basis -> { kind, from, to, basis, single }; problems are added to errors */
export function rangeSelection(merged, errors, mk = null) {
  const minStart = mk?.gold ? mk.open : RANGE_MIN_START;
  const maxEnd = mk?.gold ? mk.tradeEnd : RANGE_MAX_END;
  const tr = merged.tracking && typeof merged.tracking === "object" ? merged.tracking : {};
  const kind = String(tr.kind).toLowerCase();
  let from = null;
  let to = null;
  if (!["candle", "time"].includes(kind)) errors.push("options.tracking.kind must be candle or time");
  else if (kind === "candle") {
    const tf = Number(tr.tf);
    if (!isTime(tr.start)) errors.push("options.tracking.start must be a time HH:MM");
    else if (!TRACK_TF.includes(tf)) errors.push(`options.tracking.tf must be ${TRACK_TF.join(", ")} (minutes)`);
    else {
      from = tr.start;
      to = toHHMM(toMin(tr.start) + tf);
    }
  } else if (!isTime(tr.from) || !isTime(tr.to)) errors.push("options.tracking.from and options.tracking.to must be times HH:MM");
  else if (tr.from >= tr.to) errors.push("options.tracking.from must be before options.tracking.to");
  else {
    from = tr.from;
    to = tr.to;
  }
  if (from !== null && (from < minStart || to > maxEnd)) errors.push(`the range must lie between ${minStart} and ${maxEnd}${mk?.gold ? " (your trading window, UTC)" : ""}`);
  const basis = String(merged.basis).toLowerCase();
  if (!BASES.includes(basis)) errors.push(`options.basis must be ${BASES.join(", ")}`);
  return { kind, from, to, basis, single: ["close", "open", "high", "low"].includes(basis) };
}

/**
 * The range of a chart from its 1-min bars (object hh:mm -> [o, h, l, c, v]) over [from, to); null when the window has
 * no bars. heikin: drawn from Heikin Ashi candles (tf = the candle size for time tracking), warmed up on prevBars.
 */
export function buildRange(bars, prevBars, { kind, from, to, basis, single }, heikin, tf, mk = null) {
  let rows = [];
  if (heikin) {
    rows = haRangeBars(prevBars, bars, { kind, from, to, tf: kind === "candle" ? toMin(to) - toMin(from) : tf }, mk);
  } else {
    for (const hhmm of minutesBetween(from, mk?.dataEnd ?? "15:29")) {
      if (hhmm >= to) break;
      const b = bars?.[hhmm];
      if (b) rows.push(b);
    }
  }
  if (!rows.length) return null;
  const open = rows[0][0];
  const close = rows[rows.length - 1][3];
  const high = Math.max(...rows.map((b) => b[1]));
  const low = Math.min(...rows.map((b) => b[2]));
  let lines;
  if (single) {
    const v = { close, open, high, low }[basis];
    lines = [["Line", round(v, 2)]];
  } else if (basis === "openclose") {
    lines = [["Range high", round(Math.max(open, close), 2)], ["Range low", round(Math.min(open, close), 2)]];
  } else {
    lines = [["Range high", round(high, 2)], ["Range low", round(low, 2)]];
  }
  const upper = lines[0];
  const lower = lines[lines.length - 1];
  return { lines, upper, lower, single, readyAt: to, from, to, info: { open: round(open, 2), high: round(high, 2), low: round(low, 2), close: round(close, 2), bars: rows.length } };
}

/** dashed chart lines of a range */
export const rangeLevels = (range) =>
  range.lines.map(([name, value]) => ({ name: `${name} ${value}`, value, color: name === "Range low" ? "#e03131" : name === "Range high" ? "#2f9e44" : "#1c7ed6", dash: "4 4" }));
