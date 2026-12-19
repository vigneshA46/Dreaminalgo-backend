/**
 * MARKET DATA CHARTS (premium feature, users.ismarketdataallowed)
 *
 * Read-only view on the historical data that is stored in Cloudflare R2 for the backtests. One folder (prefix) per index:
 *   <prefix>manifest.json                { options: [days], nextExpiry: [expiry days], index: [trading days] }
 *   <prefix>opt_YYYY-MM-DD_c1.json.gz    { holiday, spot: {hhmm: spot}, CE: {strike: {hhmm: [o,h,l,c,v]}}, PE: {...} }
 *   <prefix>opt_YYYY-MM-DD_c2.json.gz    same shape, the NEXT expiry (written on expiry days only)
 *   <prefix>idx_YYYY-MM-DD.json.gz       { hhmm: [o,h,l,c] }
 *
 * The files do not name their expiry. The days listed in manifest.nextExpiry are exactly the expiry days, so the contract of
 * expiry E is made of the c1 files of the trading days after the previous expiry up to E, plus the c2 file of the previous
 * expiry day. Days after the last stored expiry belong to the running contract ("current", expiry date not known yet).
 */

import zlib from "zlib";
import { promisify } from "util";
import pool from "../../config/db.js";
import { getObject, cloudflareConfigured } from "../backtest/cloudflareData.js";
import { BacktestError } from "../backtest/backtest.service.js";
import { putGzJson, writeConfigured } from "./r2write.js";

const gunzip = promisify(zlib.gunzip);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const INDICES = {
  nifty: { label: "NIFTY 50", prefix: () => process.env.R2_PREFIX || "nifty/" },
  sensex: { label: "SENSEX", prefix: () => process.env.R2_SENSEX_PREFIX || "sensex/" },
  banknifty: { label: "BANK NIFTY", prefix: () => process.env.R2_BANKNIFTY_PREFIX || "banknifty/" },
};

const bad = (message, status = 400) => new BacktestError(message, status);

/* ---------- DB: the access flag ---------- */

let columnReady = null;
/** adds users.ismarketdataallowed (default off) when it is missing; safe to call any number of times */
export const ensureMarketDataColumn = () => {
  columnReady ||= pool
    .query("ALTER TABLE users ADD COLUMN IF NOT EXISTS ismarketdataallowed BOOLEAN NOT NULL DEFAULT FALSE")
    .catch((e) => {
      columnReady = null;
      console.error("[market-data] could not add users.ismarketdataallowed:", e.message);
    });
  return columnReady;
};

let forexColumnReady = null;
/** adds users.isforexallowed (default off) when it is missing; safe to call any number of times */
export const ensureForexColumn = () => {
  forexColumnReady ||= pool
    .query("ALTER TABLE users ADD COLUMN IF NOT EXISTS isforexallowed BOOLEAN NOT NULL DEFAULT FALSE")
    .catch((e) => {
      forexColumnReady = null;
      console.error("[market-data] could not add users.isforexallowed:", e.message);
    });
  return forexColumnReady;
};

/** { marketData, forex } of a user: the NIFTY market charts flag and the forex (gold) flag */
export const getAccessFlags = async (userId) => {
  const { rows } = await pool.query("SELECT ismarketdataallowed, isforexallowed FROM users WHERE id = $1", [userId]);
  return { marketData: !!rows[0]?.ismarketdataallowed, forex: !!rows[0]?.isforexallowed };
};

export const getAccess = async (userId) => (await getAccessFlags(userId)).marketData;

export const setMarketDataAllowed = async (userId, enabled) => {
  const { rows } = await pool.query(
    `UPDATE users SET ismarketdataallowed = $1, updatedat = NOW() WHERE id = $2
     RETURNING id, email, fullname, ismarketdataallowed`,
    [enabled, userId]
  );
  return rows[0];
};

/* ---------- R2 reading ---------- */

const parseGz = async (buf) => JSON.parse((await gunzip(buf)).toString("utf8"));

function indexCfg(key) {
  const c = INDICES[key];
  if (!c) throw bad("Unknown index", 404);
  return { key, label: c.label, prefix: c.prefix() };
}

const manifests = new Map(); // index -> { at, data }

/** manifest of an index, null when nothing is stored for it yet */
async function getManifest(key) {
  const c = indexCfg(key);
  const hit = manifests.get(key);
  if (hit && Date.now() - hit.at < 120000) return hit.data;
  if (!cloudflareConfigured()) throw new BacktestError("Cloudflare data is not configured on this server", 503);
  const buf = await getObject(`${c.prefix}manifest.json`);
  let data = null;
  if (buf) {
    const m = JSON.parse(buf.toString("utf8"));
    const trading = [...new Set(m.index || [])].sort();
    const expiries = [...new Set(m.nextExpiry || [])].sort();
    data = { trading, tradingSet: new Set(trading), expiries, expirySet: new Set(expiries), updatedAt: m.updatedAt || null };
  }
  manifests.set(key, { at: Date.now(), data });
  return data;
}

async function needManifest(key) {
  const m = await getManifest(key);
  if (!m || !m.trading.length) throw bad("No data is stored for this index yet", 404);
  return m;
}

const dayCache = new Map(); // "index|date|src" -> parsed file (small LRU: a chart reads at most ~7 files)
const DAY_CACHE_MAX = 24;

async function readOptionDay(key, date, src) {
  const k = `${key}|${date}|${src}`;
  if (dayCache.has(k)) {
    const v = dayCache.get(k);
    dayCache.delete(k);
    dayCache.set(k, v);
    return v;
  }
  const buf = await getObject(`${indexCfg(key).prefix}opt_${date}_${src}.json.gz`);
  const v = buf ? await parseGz(buf) : null;
  if (v) {
    dayCache.set(k, v);
    if (dayCache.size > DAY_CACHE_MAX) dayCache.delete(dayCache.keys().next().value);
  }
  return v;
}

/* ---------- expiries ---------- */

/** [{ expiry: "YYYY-MM-DD" | "current", pending, days: [{ date, src }], from, to }] oldest first */
function buildExpiries(m) {
  const out = [];
  let prev = null;
  let ti = 0;
  const take = (limit) => {
    const days = [];
    while (ti < m.trading.length && (limit === null || m.trading[ti] <= limit)) days.push({ date: m.trading[ti++], src: "c1" });
    return days;
  };
  for (const e of m.expiries) {
    const days = take(e);
    if (prev) days.unshift({ date: prev, src: "c2" });
    if (days.length) out.push({ expiry: e, pending: false, days });
    prev = e;
  }
  const rest = take(null);
  if (rest.length) {
    if (prev) rest.unshift({ date: prev, src: "c2" });
    out.push({ expiry: "current", pending: true, days: rest });
  }
  for (const g of out) {
    g.from = g.days[0].date;
    g.to = g.days.at(-1).date;
  }
  return out;
}

const findExpiry = (groups, expiry) => {
  const g = groups.find((x) => x.expiry === expiry);
  if (!g) throw bad("No stored data for this expiry", 404);
  return g;
};

/* ---------- background scan: strikes available per day (search by strike) ---------- */

const scans = new Map(); // index -> { building, loaded, done, total, days: Map(`${date}|${src}` -> { CE: [strikes], PE: [strikes] }), failed }

function scanState(key) {
  if (!scans.has(key)) scans.set(key, { building: false, loaded: false, done: 0, total: 0, days: new Map(), failed: 0 });
  return scans.get(key);
}

const storeKey = (key, name) => `${indexCfg(key).prefix}${name}.json.gz`;

/**
 * The strikes of every stored option file, kept in one small file in the bucket (strikes.json.gz) so a restart reads ONE object
 * instead of re-reading every day. Only days that are not in that file yet are read (new days after the daily sync) and the
 * file is written back when something was added. Without the write key the scan stays in memory only.
 */
async function scanStrikes(key, m) {
  const st = scanState(key);
  if (st.building) return;
  const todo = [];
  for (const d of m.trading) todo.push({ date: d, src: "c1" });
  for (const d of m.expiries) todo.push({ date: d, src: "c2" });
  st.total = todo.length;
  st.building = true; // set before the first await: a second call must not start another scan
  let added = 0;
  const firstLoad = !st.loaded;
  try {
    if (!st.loaded) {
      st.loaded = true;
      try {
        const buf = await getObject(storeKey(key, "strikes"));
        if (buf) for (const [k, v] of Object.entries((await parseGz(buf)).days || {})) st.days.set(k, v);
      } catch (e) {
        console.error("[market-data] could not read strikes.json.gz:", e.message);
      }
    }
    const pending = todo.filter((t) => !st.days.has(`${t.date}|${t.src}`));
    st.done = todo.length - pending.length;
    const prefix = indexCfg(key).prefix;
    let i = 0;
    const worker = async () => {
      while (i < pending.length) {
        const t = pending[i++];
        try {
          const buf = await getObject(`${prefix}opt_${t.date}_${t.src}.json.gz`);
          if (buf) {
            const raw = await parseGz(buf);
            st.days.set(`${t.date}|${t.src}`, { CE: Object.keys(raw.CE || {}).map(Number), PE: Object.keys(raw.PE || {}).map(Number) });
            added += 1;
          } else st.failed += 1;
        } catch {
          st.failed += 1;
        }
        st.done += 1;
        await sleep(0); // let requests through between files
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    if (added && writeConfigured()) {
      const bytes = await putGzJson(storeKey(key, "strikes"), { days: Object.fromEntries(st.days) });
      console.log(`[market-data] ${key}: strikes.json.gz saved (${st.days.size} files, ${(bytes / 1024).toFixed(0)} KB)`);
    }
  } catch (e) {
    console.error("[market-data] strike scan failed:", e.message);
  } finally {
    st.building = false;
    if (added || firstLoad) console.log(`[market-data] ${key}: strike index ready (${st.days.size} files, ${added} read from R2, ${st.failed} unreadable)`);
  }
}

/* ---------- daily candles of the index: one saved file (daily.json.gz) instead of reading every day ---------- */

const dailyStores = new Map(); // index -> { map: Map(date -> [date, o, h, l, c]), loaded, promise }

async function readIndexDay(prefix, date) {
  const buf = await getObject(`${prefix}idx_${date}.json.gz`);
  if (!buf) return null;
  const raw = await parseGz(buf);
  const ts = Object.keys(raw).sort();
  if (!ts.length) return null;
  let hi = -Infinity;
  let lo = Infinity;
  for (const t of ts) {
    hi = Math.max(hi, raw[t][1]);
    lo = Math.min(lo, raw[t][2]);
  }
  return [date, raw[ts[0]][0], hi, lo, raw[ts.at(-1)][3]];
}

/** Map of every trading day's daily candle. Loads daily.json.gz, computes only the missing days, saves the file when it grew. */
function ensureDaily(key, m) {
  let ds = dailyStores.get(key);
  if (!ds) {
    ds = { map: new Map(), loaded: false, promise: null };
    dailyStores.set(key, ds);
  }
  if (!ds.promise) {
    ds.promise = (async () => {
      if (!ds.loaded) {
        ds.loaded = true;
        try {
          const buf = await getObject(storeKey(key, "daily"));
          if (buf) for (const c of (await parseGz(buf)).candles || []) ds.map.set(c[0], c);
        } catch (e) {
          console.error("[market-data] could not read daily.json.gz:", e.message);
        }
      }
      const missing = m.trading.filter((d) => !ds.map.has(d));
      if (!missing.length) return;
      const prefix = indexCfg(key).prefix;
      let i = 0;
      let added = 0;
      const worker = async () => {
        while (i < missing.length) {
          const d = missing[i++];
          try {
            const c = await readIndexDay(prefix, d);
            if (c) {
              ds.map.set(d, c);
              added += 1;
            }
          } catch {
            /* unreadable day: skipped, retried on the next start */
          }
        }
      };
      await Promise.all(Array.from({ length: 8 }, worker));
      if (added && writeConfigured()) {
        const candles = [...ds.map.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
        const bytes = await putGzJson(storeKey(key, "daily"), { candles });
        console.log(`[market-data] ${key}: daily.json.gz saved (${candles.length} days, ${(bytes / 1024).toFixed(0)} KB)`);
      }
    })()
      .catch((e) => console.error("[market-data] daily build failed:", e.message))
      .finally(() => {
        ds.promise = null;
      });
  }
  return ds.promise.then(() => ds.map);
}

/* ---------- public API ---------- */

export async function listIndices() {
  const out = [];
  for (const key of Object.keys(INDICES)) {
    let m = null;
    let error = null;
    try {
      m = await getManifest(key);
    } catch (e) {
      error = e.message;
    }
    if (m?.trading.length) {
      // warm the saved files in the background so searching and the daily view are ready when the user needs them
      scanStrikes(key, m).catch(() => {});
      ensureDaily(key, m).catch(() => {});
    }
    out.push({
      key,
      label: INDICES[key].label,
      available: !!m?.trading.length,
      from: m?.trading[0] || null,
      to: m?.trading.at(-1) || null,
      days: m?.trading.length || 0,
      updatedAt: m?.updatedAt || null,
      error,
    });
  }
  return out;
}

export async function tradingDays(key) {
  const m = await needManifest(key);
  return { days: m.trading, from: m.trading[0], to: m.trading.at(-1) };
}

/** expiries newest first; with `strike` (+ optional leg) only the ones that traded that strike */
export async function listExpiries(key, { strike, leg, from, to } = {}) {
  const m = await needManifest(key);
  let groups = buildExpiries(m);
  if (from) groups = groups.filter((g) => g.to >= from);
  if (to) groups = groups.filter((g) => g.from <= to);

  const wantStrike = strike !== undefined && strike !== "" && strike !== null;
  const legs = leg === "CE" || leg === "PE" ? [leg] : ["CE", "PE"];
  let scan = null;
  if (wantStrike) {
    const s = Number(strike);
    if (!Number.isFinite(s) || s <= 0) throw bad("strike must be a number");
    scanStrikes(key, m); // starts once, in the background
    const st = scanState(key);
    scan = { ready: !st.building && st.done >= st.total && st.total > 0, done: st.done, total: st.total };
    groups = groups
      .map((g) => {
        const found = { CE: [], PE: [] };
        for (const d of g.days) {
          const rec = st.days.get(`${d.date}|${d.src}`);
          if (!rec) continue;
          for (const l of legs) if (rec[l].includes(s)) found[l].push(d.date);
        }
        return { ...g, legs: legs.filter((l) => found[l].length), strikeDays: found };
      })
      .filter((g) => g.legs.length);
  }

  groups = groups
    .map((g) => ({
      expiry: g.expiry,
      pending: g.pending,
      from: g.from,
      to: g.to,
      days: g.days.length,
      ...(wantStrike ? { legs: g.legs, strikeDays: g.strikeDays } : {}),
    }))
    .reverse();
  return { expiries: groups, search: scan };
}

/** strikes that traded in an expiry (per leg), with the number of days each has data */
export async function listStrikes(key, expiry) {
  const m = await needManifest(key);
  const g = findExpiry(buildExpiries(m), expiry);
  const count = { CE: new Map(), PE: new Map() };
  let spotLo = Infinity;
  let spotHi = -Infinity;
  for (const d of g.days) {
    const f = await readOptionDay(key, d.date, d.src);
    if (!f || f.holiday) continue;
    for (const l of ["CE", "PE"]) for (const s of Object.keys(f[l] || {})) count[l].set(Number(s), (count[l].get(Number(s)) || 0) + 1);
    if (d.src === "c1") for (const v of Object.values(f.spot || {})) {
      if (v > 0) {
        spotLo = Math.min(spotLo, v);
        spotHi = Math.max(spotHi, v);
      }
    }
  }
  const toList = (mp) => [...mp.entries()].sort((a, b) => a[0] - b[0]).map(([strike, days]) => ({ strike, days }));
  return {
    expiry: g.expiry,
    from: g.from,
    to: g.to,
    totalDays: g.days.length,
    CE: toList(count.CE),
    PE: toList(count.PE),
    spotLow: Number.isFinite(spotLo) ? spotLo : null,
    spotHigh: Number.isFinite(spotHi) ? spotHi : null,
  };
}

const chartCache = new Map();
const CHART_CACHE_MAX = 40;

/** 1-minute option bars of one strike / leg for every day of an expiry. Zero-volume bars (no trade) are dropped unless clean=false */
export async function optionChart(key, { expiry, strike, leg, clean = true }) {
  if (leg !== "CE" && leg !== "PE") throw bad("leg must be CE or PE");
  const s = Number(strike);
  if (!Number.isFinite(s) || s <= 0) throw bad("strike must be a number");
  const m = await needManifest(key);
  const g = findExpiry(buildExpiries(m), expiry);

  const ck = `${key}|${g.expiry}|${g.to}|${leg}|${s}|${clean}`;
  if (chartCache.has(ck)) return chartCache.get(ck);

  const days = [];
  for (const d of g.days) {
    const f = await readOptionDay(key, d.date, d.src);
    const raw = f && !f.holiday ? f[leg]?.[String(s)] : null;
    if (!raw) continue;
    const bars = [];
    for (const t of Object.keys(raw).sort()) {
      const [o, h, l, c, v] = raw[t];
      if (clean && !(v > 0)) continue;
      bars.push([t, o, h, l, c, v]);
    }
    if (!bars.length) continue;
    days.push({ date: d.date, contract: d.src === "c2" ? "next" : "running", bars, spot: d.src === "c1" ? f.spot || {} : null });
  }
  if (!days.length) throw bad(`No ${leg} ${s} data for this expiry`, 404);
  const out = { index: key, label: INDICES[key].label, expiry: g.expiry, strike: s, leg, from: g.from, to: g.to, days };
  chartCache.set(ck, out);
  if (chartCache.size > CHART_CACHE_MAX) chartCache.delete(chartCache.keys().next().value);
  return out;
}

/** 1-minute index bars of one trading day */
export async function indexChart(key, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) throw bad("date is required as YYYY-MM-DD");
  const m = await needManifest(key);
  if (!m.tradingSet.has(date)) throw bad("No index data for this day (market holiday or not stored)", 404);
  const buf = await getObject(`${indexCfg(key).prefix}idx_${date}.json.gz`);
  if (!buf) throw bad("No index data for this day", 404);
  const raw = await parseGz(buf);
  const bars = Object.keys(raw)
    .sort()
    .map((t) => [t, ...raw[t]]);
  return { index: key, label: INDICES[key].label, date, last: m.trading.at(-1), bars };
}

/** daily candles of the index (open of the first, close of the last 1-minute bar) from the saved daily file */
export async function indexDaily(key, { from, to }) {
  const m = await needManifest(key);
  const last = m.trading.at(-1);
  const toD = to && /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : last;
  const fromD = from && /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : null;
  let dates = m.trading.filter((d) => d <= toD && (!fromD || d >= fromD));
  if (!fromD) dates = dates.slice(-120);
  if (dates.length > 500) throw bad("Pick a range of at most 500 trading days");
  const map = await ensureDaily(key, m);
  return { index: key, label: INDICES[key].label, candles: dates.map((d) => map.get(d)).filter(Boolean) };
}

/** 1-minute index bars of the `count` trading days that end on `to` (oldest first): the chart loads history in blocks while scrolling back */
export async function indexChartDays(key, { to, count }) {
  const m = await needManifest(key);
  const n = Math.max(1, Math.min(10, Number(count) || 5));
  const end = to && /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : m.trading.at(-1);
  const dates = m.trading.filter((d) => d <= end).slice(-n);
  if (!dates.length) throw bad("No index data before this date", 404);
  const prefix = indexCfg(key).prefix;
  const days = await Promise.all(
    dates.map(async (date) => {
      const buf = await getObject(`${prefix}idx_${date}.json.gz`);
      if (!buf) return null;
      const raw = await parseGz(buf);
      return { date, bars: Object.keys(raw).sort().map((t) => [t, ...raw[t]]) };
    })
  );
  return { index: key, label: INDICES[key].label, first: m.trading[0], last: m.trading.at(-1), days: days.filter(Boolean) };
}
