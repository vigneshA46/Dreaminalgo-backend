/**
 * BACKTEST DATA FROM CLOUDFLARE R2
 *
 * Same interface and same result shapes as DhanData (backtest.service.js), so every strategy runs unchanged:
 *   day(date, code)          { holiday, spot: {hhmm: spot}, CE: Map(strike -> {hhmm: [o,h,l,c,v]}), PE: Map(...) }
 *   indexDay(date)           { hhmm: [o,h,l,c] }  09:15 ... 15:29  ({} on a holiday)
 *   indexDaily(from, to)     [{ date, close }] oldest first (close = last 1-min close of the day)
 *
 * The bucket holds the gzipped JSON files of the research cache, one per trading day:
 *   <prefix>opt_YYYY-MM-DD_c1.json.gz   nearest weekly expiry   ({holiday:true} on a holiday)
 *   <prefix>opt_YYYY-MM-DD_c2.json.gz   next expiry (expiry days only; the next day's previous-day pivots)
 *   <prefix>idx_YYYY-MM-DD.json.gz      NIFTY index 1-min bars
 *   <prefix>manifest.json               { options: [dates], nextExpiry: [dates], index: [dates] }
 *
 * Read-only: the backend only ever holds the READ key (R2_READ_ACCESS_KEY_ID / R2_READ_ACCESS_KEY).
 * Requests are signed with AWS SigV4 using node:crypto, no SDK needed.
 */

import crypto from "crypto";
import zlib from "zlib";
import { promisify } from "util";
import { BacktestError, addDays, isWeekend } from "./backtest.service.js";

const gunzip = promisify(zlib.gunzip);

const cfg = () => ({
  endpoint: (process.env.R2_S3_ENDPOINT || "").replace(/\/+$/, ""),
  bucket: process.env.R2_BUCKET_NAME || process.env.R2_BUCKET || "",
  prefix: process.env.R2_PREFIX || "nifty/",
  keyId: process.env.R2_READ_ACCESS_KEY_ID || "",
  secret: process.env.R2_READ_ACCESS_KEY || "",
});

export const cloudflareConfigured = () => {
  const c = cfg();
  return !!(c.endpoint && c.bucket && c.keyId && c.secret);
};

// ---------- SigV4 GET ----------

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const hmac = (key, s) => crypto.createHmac("sha256", key).update(s).digest();

function signedHeaders(c, host, path) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ""); // 20260101T123000Z
  const date = amzDate.slice(0, 8);
  const payloadHash = sha256("");
  const headers = { host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  const names = Object.keys(headers).sort();
  const canonical = ["GET", path, "", ...names.map((n) => `${n}:${headers[n]}`), "", names.join(";"), payloadHash].join("\n");
  const scope = `${date}/auto/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  let k = hmac("AWS4" + c.secret, date);
  k = hmac(k, "auto");
  k = hmac(k, "s3");
  k = hmac(k, "aws4_request");
  const signature = crypto.createHmac("sha256", k).update(toSign).digest("hex");
  return {
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${c.keyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}

/** raw object bytes, or null when the object does not exist */
export async function getObject(key) {
  const c = cfg();
  if (!cloudflareConfigured()) throw new BacktestError("Cloudflare data is not configured on this server", 503);
  const url = new URL(c.endpoint);
  const path = `/${c.bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${c.endpoint}${path}`, { headers: signedHeaders(c, url.host, path), signal: AbortSignal.timeout(30000) });
      if (res.status === 404) return null;
      if (res.status === 200) return Buffer.from(await res.arrayBuffer());
      lastErr = new Error(`Cloudflare R2 answered ${res.status}`);
      if (res.status === 403 || res.status === 401) break;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
  }
  console.error("[cloudflare-data]", key, lastErr?.message);
  throw new BacktestError("Cloudflare data is temporarily unavailable. Please try again later.", 503);
}

// ---------- shared (all requests) caches: raw gzip bytes only, every request parses its own copy ----------

const GZ_MAX = 300;
const gzCache = new Map(); // key -> Buffer | null (null = known missing is NOT cached, only hits)

async function getGz(key) {
  if (gzCache.has(key)) {
    const v = gzCache.get(key);
    gzCache.delete(key);
    gzCache.set(key, v); // most recent
    return v;
  }
  const buf = await getObject(key);
  if (buf) {
    gzCache.set(key, buf);
    if (gzCache.size > GZ_MAX) gzCache.delete(gzCache.keys().next().value);
  }
  return buf;
}

const closeCache = new Map(); // date -> daily close

let manifestCache = { at: 0, data: null };

export async function getManifest() {
  if (manifestCache.data && Date.now() - manifestCache.at < 120000) return manifestCache.data;
  const buf = await getObject(`${cfg().prefix}manifest.json`);
  if (!buf) throw new BacktestError("Cloudflare data is not available yet (no manifest)", 503);
  const m = JSON.parse(buf.toString("utf8"));
  const data = {
    options: new Set(m.options || []),
    nextExpiry: new Set(m.nextExpiry || []),
    index: new Set(m.index || []),
    futures: new Set(m.futures || []),
    futuresNext: new Set(m.futuresNext || []),
    first: (m.options || [])[0] || null,
    last: (m.options || [])[(m.options || []).length - 1] || null,
    updatedAt: m.updatedAt || null,
  };
  manifestCache = { at: Date.now(), data };
  return data;
}

/** { from, to } of the dates a backtest can use from Cloudflare */
export async function cloudflareRange() {
  const m = await getManifest();
  return { from: m.first, to: m.last, updatedAt: m.updatedAt };
}

/** the dates the stored NIFTY futures cover (for the futures strategies); null when none are stored */
export async function cloudflareFuturesRange() {
  const m = await getManifest();
  const list = [...m.futures].sort();
  return list.length ? { from: list[0], to: list[list.length - 1] } : null;
}

/** throws BacktestError(400) when the requested dates are outside the stored futures data */
export async function assertFuturesRange(fromDate, toDate) {
  const r = await cloudflareFuturesRange();
  if (!r) throw new BacktestError("This strategy needs NIFTY futures history, which is not stored yet", 400, ["No NIFTY futures data in the Cloudflare bucket yet"]);
  const firstUsable = addDays(r.from, 4); // the previous trading day's contract data is needed for the pivot
  if (fromDate < firstUsable || toDate > r.to) {
    throw new BacktestError("Dates are outside the stored futures data", 400, [`NIFTY futures data is available from ${firstUsable} to ${r.to}`]);
  }
}

/** throws BacktestError(400) when the requested dates are outside the Cloudflare data */
export async function assertCloudflareRange(fromDate, toDate) {
  const { from, to } = await cloudflareRange();
  if (!from || !to) throw new BacktestError("Cloudflare data is empty", 503);
  // the previous trading day is needed for pivots / warm-up, so the first usable day is a few days after the first file
  const firstUsable = addDays(from, 4);
  if (fromDate < firstUsable || toDate > to) {
    throw new BacktestError("Dates are outside the Cloudflare data", 400, [`Cloudflare data is available from ${firstUsable} to ${to}`]);
  }
}

// ---------- data source ----------

const parse = async (gz) => JSON.parse((await gunzip(gz)).toString("utf8"));

export class CloudflareData {
  constructor({ log }) {
    this.log = log;
    this.calls = 0; // files read (the same counter DhanData reports as API calls)
    this.mem = new Map(); // per request: a day is parsed once, strategies get their own copy
  }

  async file(key) {
    this.calls += 1;
    return getGz(`${cfg().prefix}${key}`);
  }

  /** read-ahead: start loading the next trading days' files while the current day is simulated (results are not awaited) */
  warm(day) {
    let d = day;
    for (let n = 0; n < 6; ) {
      d = addDays(d, 1);
      if (isWeekend(d)) continue;
      n += 1;
      for (const k of [`opt_${d}_c1.json.gz`, `idx_${d}.json.gz`]) {
        if (!gzCache.has(`${cfg().prefix}${k}`)) getGz(`${cfg().prefix}${k}`).catch(() => {});
      }
    }
  }

  async day(day, code = 1) {
    const key = `${day}_c${code}`;
    if (this.mem.has(key)) return this.mem.get(key);
    if (isWeekend(day)) return { holiday: true };

    const m = await getManifest();
    const listed = code === 2 ? m.nextExpiry.has(day) : m.options.has(day);
    const gz = listed ? await this.file(`opt_${day}_c${code}.json.gz`) : null;
    if (!gz) {
      if (code === 1 && day >= m.first && day <= m.last) {
        // inside the covered period but no file: a gap in the data, not a market holiday
        throw new BacktestError(`No Cloudflare data for ${day} (missing day in the stored data)`, 404);
      }
      throw new BacktestError(`No Cloudflare data for ${day} (available ${m.first} to ${m.last})`, 404);
    }
    const raw = await parse(gz);
    let out;
    if (raw.holiday) {
      out = { holiday: true };
    } else {
      out = { holiday: false, spot: raw.spot || {}, CE: new Map(), PE: new Map() };
      for (const side of ["CE", "PE"]) {
        for (const [strike, bars] of Object.entries(raw[side] || {})) out[side].set(Number(strike), bars);
      }
    }
    this.mem.set(key, out);
    return out;
  }

  /** NIFTY futures day (see futures.js), null on a market holiday; code 2 = next contract */
  async futuresDay(day, code = 1) {
    const key = `${day}_fut${code}`;
    if (this.mem.has(key)) return this.mem.get(key);
    if (isWeekend(day)) return null;
    const m = await getManifest();
    const listed = (code === 2 ? m.futuresNext : m.futures).has(day);
    let out = null;
    if (listed) {
      const gz = await this.file(`fut_${day}_c${code}.json.gz`);
      if (gz) {
        const raw = await parse(gz);
        out = { expiry: raw.expiry || null, bars: raw.bars || raw };
      }
    } else if (code === 1) {
      const opt = await this.day(day, 1); // a market holiday has no futures either
      if (!opt.holiday) throw new BacktestError(`No Cloudflare futures data for ${day}`, 404);
    }
    this.mem.set(key, out);
    return out;
  }

  async indexDay(day) {
    const key = `${day}_index`;
    if (this.mem.has(key)) return this.mem.get(key);
    if (isWeekend(day)) return {};
    const m = await getManifest();
    let out = {};
    if (m.index.has(day)) {
      const gz = await this.file(`idx_${day}.json.gz`);
      if (!gz) throw new BacktestError(`No Cloudflare index data for ${day}`, 404);
      out = await parse(gz);
    } else if (day >= m.first && day <= m.last && m.options.has(day)) {
      // listed day without index file: a holiday has none; a trading day should have one
      const opt = await this.day(day, 1);
      if (!opt.holiday) throw new BacktestError(`No Cloudflare index data for ${day} (missing day in the stored data)`, 404);
    }
    // days before the first stored day: no bars (indicator warm-up simply starts later)
    this.mem.set(key, out);
    return out;
  }

  /** daily closes (the last 1-min close of each stored day) between two dates, oldest first */
  async indexDaily(fromDate, toDate) {
    const key = `daily_${fromDate}_${toDate}`;
    if (this.mem.has(key)) return this.mem.get(key);
    const m = await getManifest();
    const dates = [...m.index].filter((d) => d >= fromDate && d <= toDate).sort();
    const out = [];
    let i = 0;
    const worker = async () => {
      while (i < dates.length) {
        const d = dates[i++];
        // a past day never changes: its close is kept for the life of the server
        if (!closeCache.has(d)) {
          const gz = await this.file(`idx_${d}.json.gz`);
          if (!gz) continue;
          const bars = await parse(gz);
          const last = Object.keys(bars).sort().at(-1);
          const close = last ? Number(bars[last][3]) : NaN;
          if (!(Number.isFinite(close) && close > 0)) continue;
          closeCache.set(d, close);
        }
        out.push({ date: d, close: closeCache.get(d) });
      }
    };
    await Promise.all(Array.from({ length: 12 }, worker));
    out.sort((a, b) => (a.date < b.date ? -1 : 1));
    this.mem.set(key, out);
    return out;
  }
}
