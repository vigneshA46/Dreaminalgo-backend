/**
 * FOREX MARKET DATA (XAUUSD / gold) — read-only view on the 1-minute bars stored as Parquet in the forex R2 bucket.
 *
 *   market/<symbol>/bars_1m/year=YYYY/month=MM.parquet
 *     ts_utc, open, high, low, close, tick_count, spread_avg, instrument, source      (UTC, mid price, only minutes with ticks)
 *
 * Months are read on demand (about 1 MB each), kept in memory as typed arrays, and aggregated here:
 *   bars()   the last `count` candles of a timeframe (1 minute ... 1 day) up to a time, for a chart that loads while scrolling back
 *   daily()  one candle per UTC day
 * Timeframes are aligned to UTC (4 hour candles start at 00, 04, 08 ... UTC; a day is the UTC day).
 * A candle is [timeMs, open, high, low, close, ticks, avgSpread].
 */

import { parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { BacktestError } from "../backtest/backtest.service.js";
import { getForexObject, listForexKeys, forexConfigured } from "./forexR2.js";

const bad = (message, status = 400) => new BacktestError(message, status);

export const FOREX_INSTRUMENTS = {
  xauusd: { label: "Gold (XAUUSD)", dir: "xauusd", digits: 3 },
};

export const FOREX_TIMEFRAMES = [1, 3, 5, 15, 30, 60, 240, 1440]; // minutes
const MAX_COUNT = 5000;
const MAX_DAILY = 2000;
const MIN_MS = 60000;
const DAY_MS = 86400000;

const cfgOf = (symbol) => {
  const i = FOREX_INSTRUMENTS[String(symbol || "").toLowerCase()];
  if (!i) throw bad("Unknown forex instrument", 404);
  return { key: String(symbol).toLowerCase(), ...i };
};

const ensureConfigured = () => {
  if (!forexConfigured()) throw new BacktestError("Forex data is not configured on this server", 503);
};

/* ---------- which months exist ---------- */

const monthLists = new Map(); // symbol -> { at, months: ["2021-12", ...] }

async function months(symbol) {
  ensureConfigured();
  const hit = monthLists.get(symbol);
  if (hit && Date.now() - hit.at < 600000) return hit.months;
  const { dir } = cfgOf(symbol);
  const keys = await listForexKeys(`market/${dir}/bars_1m/`);
  const list = keys
    .map((k) => /year=(\d{4})\/month=(\d{1,2})\.parquet$/.exec(k))
    .filter(Boolean)
    .map((m) => `${m[1]}-${String(m[2]).padStart(2, "0")}`)
    .sort();
  monthLists.set(symbol, { at: Date.now(), months: list });
  return list;
}

/* ---------- one month as typed arrays ---------- */

const monthCache = new Map(); // "symbol|YYYY-MM" -> columns (LRU)
const MONTH_CACHE_MAX = 30;
const pending = new Map();

/** a Parquet timestamp as epoch ms: Date, number (ms) or BigInt (micro / nano seconds) */
const toMs = (v) => {
  if (v instanceof Date) return v.getTime();
  if (typeof v === "bigint") return Number(v > 10n ** 17n ? v / 1000000n : v > 10n ** 14n ? v / 1000n : v);
  const n = Number(v);
  return n > 1e17 ? Math.floor(n / 1e6) : n > 1e14 ? Math.floor(n / 1e3) : n;
};

async function loadMonth(symbol, ym) {
  const ck = `${symbol}|${ym}`;
  if (monthCache.has(ck)) {
    const v = monthCache.get(ck);
    monthCache.delete(ck);
    monthCache.set(ck, v);
    return v;
  }
  if (pending.has(ck)) return pending.get(ck);
  const p = (async () => {
    const { dir } = cfgOf(symbol);
    const [y, m] = ym.split("-");
    const buf = await getForexObject(`market/${dir}/bars_1m/year=${y}/month=${m}.parquet`);
    if (!buf) return null;
    const rows = await parquetReadObjects({
      file: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      columns: ["ts_utc", "open", "high", "low", "close", "tick_count", "spread_avg"],
      compressors,
    });
    const n = rows.length;
    const cols = { n, t: new Float64Array(n), o: new Float64Array(n), h: new Float64Array(n), l: new Float64Array(n), c: new Float64Array(n), k: new Int32Array(n), s: new Float32Array(n) };
    rows.forEach((r, i) => {
      cols.t[i] = toMs(r.ts_utc);
      cols.o[i] = Number(r.open);
      cols.h[i] = Number(r.high);
      cols.l[i] = Number(r.low);
      cols.c[i] = Number(r.close);
      cols.k[i] = Number(r.tick_count) || 0;
      cols.s[i] = Number(r.spread_avg) || 0;
    });
    // files are written in time order, but a sort is cheap insurance for the binary searches below
    for (let i = 1; i < n; i++) {
      if (cols.t[i] < cols.t[i - 1]) {
        const order = [...cols.t.keys()].sort((a, b) => cols.t[a] - cols.t[b]);
        for (const key of ["t", "o", "h", "l", "c", "k", "s"]) {
          const src = cols[key];
          const copy = src.constructor.from(order.map((j) => src[j]));
          cols[key] = copy;
        }
        break;
      }
    }
    monthCache.set(ck, cols);
    if (monthCache.size > MONTH_CACHE_MAX) monthCache.delete(monthCache.keys().next().value);
    return cols;
  })().finally(() => pending.delete(ck));
  pending.set(ck, p);
  return p;
}

const lowerBound = (arr, n, x) => {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

const ymOf = (ms) => new Date(ms).toISOString().slice(0, 7);
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/* ---------- aggregation ---------- */

/** appends the 1-minute rows [from, to) of a month into candles of `tfMs` (merging into the last candle when it is the same slot) */
function aggregateInto(out, cols, from, to, tfMs) {
  const i0 = lowerBound(cols.t, cols.n, from);
  const i1 = lowerBound(cols.t, cols.n, to);
  for (let i = i0; i < i1; i++) {
    const slot = Math.floor(cols.t[i] / tfMs) * tfMs;
    const last = out[out.length - 1];
    if (last && last.t === slot) {
      if (cols.h[i] > last.h) last.h = cols.h[i];
      if (cols.l[i] < last.l) last.l = cols.l[i];
      last.c = cols.c[i];
      last.sp += cols.s[i] * cols.k[i];
      last.k += cols.k[i];
    } else {
      out.push({ t: slot, o: cols.o[i], h: cols.h[i], l: cols.l[i], c: cols.c[i], k: cols.k[i], sp: cols.s[i] * cols.k[i] });
    }
  }
}

const rowOf = (c, digits = 3) => {
  const r = (x) => Math.round(x * 10 ** digits) / 10 ** digits;
  return [c.t, r(c.o), r(c.h), r(c.l), r(c.c), c.k, c.k ? Math.round((c.sp / c.k) * 1e4) / 1e4 : 0];
};

/* ---------- public API ---------- */

export async function listForexInstruments() {
  const out = [];
  for (const [key, i] of Object.entries(FOREX_INSTRUMENTS)) {
    let info = { key, label: i.label, kind: "forex", available: false, from: null, to: null, months: 0, timeframes: FOREX_TIMEFRAMES, error: null };
    try {
      const list = await months(key);
      if (list.length) {
        const first = await loadMonth(key, list[0]);
        const last = list.length === 1 ? first : await loadMonth(key, list.at(-1));
        info = { ...info, available: !!(first?.n && last?.n), from: first?.n ? first.t[0] : null, to: last?.n ? last.t[last.n - 1] : null, months: list.length };
      }
    } catch (e) {
      info.error = e.message;
    }
    out.push(info);
  }
  return out;
}

/**
 * The last `count` candles of timeframe `tf` (minutes) that start before `to` (epoch ms or ISO, default: the end of the data),
 * oldest first. `first` / `last` are the first and last minute stored, so a chart knows when scrolling back ends.
 */
export async function forexBars(symbol, { tf, to, count }) {
  const cfg = cfgOf(symbol);
  const tfm = Number(tf || 1);
  if (!FOREX_TIMEFRAMES.includes(tfm)) throw bad(`tf must be one of ${FOREX_TIMEFRAMES.join(", ")} (minutes)`);
  const n = Math.max(1, Math.min(MAX_COUNT, Number(count) || 500));
  const list = await months(cfg.key);
  if (!list.length) throw bad("No data is stored for this instrument yet", 404);

  const firstCols = await loadMonth(cfg.key, list[0]);
  const lastCols = await loadMonth(cfg.key, list.at(-1));
  const first = firstCols?.n ? firstCols.t[0] : null;
  const last = lastCols?.n ? lastCols.t[lastCols.n - 1] : null;
  if (first === null || last === null) throw bad("No data is stored for this instrument yet", 404);

  let end = last + MIN_MS; // exclusive
  if (to !== undefined && to !== null && to !== "") {
    const t = /^\d+$/.test(String(to)) ? Number(to) : Date.parse(String(to));
    if (!Number.isFinite(t)) throw bad("to must be an epoch time in milliseconds or an ISO date");
    end = Math.min(end, t);
  }
  if (end <= first) throw bad("No data before this time", 404);

  const tfMs = tfm * MIN_MS;
  // walk months backwards from the one that holds `end` until enough candles exist
  const lastIdx = Math.max(0, list.findLastIndex((ym) => ym <= ymOf(end - 1)));
  const collected = [];
  for (let mi = lastIdx; mi >= 0; mi--) {
    const cols = await loadMonth(cfg.key, list[mi]);
    if (!cols?.n) continue;
    const part = [];
    aggregateInto(part, cols, -Infinity, end, tfMs);
    // candles of this month go in front of the later ones; a candle cut by the month border is merged below
    const head = collected[0];
    if (head && part.length && part.at(-1).t === head.t) {
      const tail = part.pop();
      head.o = tail.o;
      if (tail.h > head.h) head.h = tail.h;
      if (tail.l < head.l) head.l = tail.l;
      head.sp += tail.sp;
      head.k += tail.k;
    }
    collected.unshift(...part);
    if (collected.length >= n + 1) break;
  }
  // a candle that is still open at `end` is only part of its slot: keep it (its time is before `to`)
  const candles = collected.slice(-n).map((c) => rowOf(c, cfg.digits));
  return { symbol: cfg.key, label: cfg.label, tf: tfm, first, last, count: candles.length, candles };
}

const dailyMonths = new Map(); // "symbol|YYYY-MM" -> [[date, o, h, l, c, ticks, spread]] (finished months only are kept long)

async function monthDaily(symbol, ym, latest) {
  const ck = `${symbol}|${ym}`;
  if (dailyMonths.has(ck)) return dailyMonths.get(ck);
  const cols = await loadMonth(symbol, ym);
  const out = [];
  if (cols?.n) {
    const candles = [];
    aggregateInto(candles, cols, -Infinity, Infinity, DAY_MS);
    for (const c of candles) out.push([isoDay(c.t), ...rowOf(c, FOREX_INSTRUMENTS[symbol].digits).slice(1)]);
  }
  if (ym !== latest) dailyMonths.set(ck, out); // the running month still grows
  return out;
}

/** one candle per UTC day: [date, open, high, low, close, ticks, avgSpread] */
export async function forexDaily(symbol, { from, to }) {
  const cfg = cfgOf(symbol);
  const list = await months(cfg.key);
  if (!list.length) throw bad("No data is stored for this instrument yet", 404);
  const okDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
  const toD = okDate(to) ? to : "9999-12-31";
  const fromD = okDate(from) ? from : null;
  if (fromD && toD !== "9999-12-31" && fromD > toD) throw bad("from must be before to");
  let wanted = list.filter((ym) => ym <= toD.slice(0, 7) && (!fromD || ym >= fromD.slice(0, 7)));
  if (!fromD) wanted = wanted.slice(-6); // default: about the last 120 trading days
  const latest = list.at(-1);
  let rows = [];
  let i = 0;
  const parts = new Array(wanted.length);
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (i < wanted.length) {
        const k = i++;
        parts[k] = await monthDaily(cfg.key, wanted[k], latest);
      }
    })
  );
  rows = parts.flat().filter((r) => r[0] <= toD && (!fromD || r[0] >= fromD));
  if (!fromD) rows = rows.slice(-120);
  if (rows.length > MAX_DAILY) throw bad(`Pick a range of at most ${MAX_DAILY} days`);
  return { symbol: cfg.key, label: cfg.label, candles: rows };
}

/** the stored 1-minute bars of one UTC day as { "HH:MM": [open, high, low, close, ticks] } ({} when the day has none) */
export async function forexDayBars(symbol, date) {
  const cfg = cfgOf(symbol);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) throw bad("date must be YYYY-MM-DD");
  const list = await months(cfg.key);
  if (!list.includes(date.slice(0, 7))) return {};
  const cols = await loadMonth(cfg.key, date.slice(0, 7));
  if (!cols?.n) return {};
  const from = Date.parse(`${date}T00:00:00Z`);
  const i0 = lowerBound(cols.t, cols.n, from);
  const i1 = lowerBound(cols.t, cols.n, from + DAY_MS);
  const out = {};
  for (let i = i0; i < i1; i++) {
    const hhmm = new Date(cols.t[i]).toISOString().slice(11, 16);
    out[hhmm] = [cols.o[i], cols.h[i], cols.l[i], cols.c[i], cols.k[i]];
  }
  return out;
}

/** first and last stored day: { from, to } as YYYY-MM-DD */
export async function forexRange(symbol) {
  const cfg = cfgOf(symbol);
  const list = await months(cfg.key);
  if (!list.length) return { from: null, to: null };
  const first = await loadMonth(cfg.key, list[0]);
  const last = await loadMonth(cfg.key, list.at(-1));
  if (!first?.n || !last?.n) return { from: null, to: null };
  return { from: isoDay(first.t[0]), to: isoDay(last.t[last.n - 1]) };
}
