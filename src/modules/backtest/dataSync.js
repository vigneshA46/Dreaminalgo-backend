/**
 * DAILY DATA SYNC: Dhan -> Cloudflare R2
 *
 * Keeps the backtest bucket current. After market close it finds the weekdays that are newer than the last day in
 * <prefix>manifest.json, downloads them from Dhan (the same data the research cache holds) and uploads:
 *   <prefix>opt_YYYY-MM-DD_c1.json.gz   nearest weekly expiry   ({holiday:true} on a holiday)
 *   <prefix>opt_YYYY-MM-DD_c2.json.gz   next expiry (expiry days only: the next day's previous-day pivots)
 *   <prefix>idx_YYYY-MM-DD.json.gz      NIFTY index 1-min bars
 * and finally rewrites manifest.json (read-modify-write: fields it does not know, e.g. futures, are kept).
 *
 * Needs: DHAN_CLIENT_ID, DHAN_ACCESS_TOKEN (a valid, unexpired token) and the READ+WRITE R2 key
 * (R2_READ_WRITE_ACCESS_KEY_ID / R2_READ_WRITE_ACCESS_KEY). The READ key used by backtests cannot write.
 *
 * Safety rules
 *  - Today is only fetched after 15:45 IST, so a half-finished day is never stored.
 *  - Days are stored oldest first and the manifest is written last, so the stored range never has a gap.
 *  - A recent weekday that comes back as "holiday" is NOT stored unless a later day has data (then it really was a
 *    holiday): Dhan may simply not have published it yet, and a wrong holiday file would stay forever.
 *  - Raw data is stored (zero-volume bars are dropped when a backtest loads it, as with the existing files).
 *
 * Manual run:  node src/modules/backtest/dataSync.js [--dry]
 */

import "dotenv/config";
import crypto from "crypto";
import zlib from "zlib";
import { promisify } from "util";
import { fileURLToPath } from "url";
import { BacktestError, DhanData, RunLog, addDays, isExpiryDay, isWeekend } from "./backtest.service.js";

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CLOSE_AFTER_IST_MIN = 15 * 60 + 45; // 15:45 IST
const HOLIDAY_RECHECK_DAYS = 5;
const MAX_DAYS_PER_RUN = 40; // a long outage is caught up over several runs, the cron retries

// ---------- R2 (S3 API, SigV4 with node:crypto, same approach as cloudflareData.js but with the write key) ----------

const cfg = () => ({
  endpoint: (process.env.R2_S3_ENDPOINT || "").replace(/\/+$/, ""),
  bucket: process.env.R2_BUCKET_NAME || process.env.R2_BUCKET || "",
  prefix: process.env.R2_PREFIX || "nifty/",
  keyId: process.env.R2_READ_WRITE_ACCESS_KEY_ID || "",
  secret: process.env.R2_READ_WRITE_ACCESS_KEY || "",
});

export const syncConfigured = () => {
  const c = cfg();
  return !!(c.endpoint && c.bucket && c.keyId && c.secret && process.env.DHAN_CLIENT_ID && process.env.DHAN_ACCESS_TOKEN);
};

const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
const hmac = (key, s) => crypto.createHmac("sha256", key).update(s).digest();

function sign(c, method, host, path, body) {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8);
  const payloadHash = sha256(body || "");
  const headers = { host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  const names = Object.keys(headers).sort();
  const canonical = [method, path, "", ...names.map((n) => `${n}:${headers[n]}`), "", names.join(";"), payloadHash].join("\n");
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

async function r2(method, key, body) {
  const c = cfg();
  const url = new URL(c.endpoint);
  const path = `/${c.bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${c.endpoint}${path}`, {
        method,
        headers: { ...sign(c, method, url.host, path, body), ...(body ? { "content-type": "application/octet-stream" } : {}) },
        body,
        signal: AbortSignal.timeout(60000),
      });
      if (method === "GET" && res.status === 404) return null;
      if (res.ok) return method === "GET" ? Buffer.from(await res.arrayBuffer()) : true;
      lastErr = new Error(`R2 ${method} ${key} answered ${res.status}`);
      if (res.status === 401 || res.status === 403) break; // wrong or read-only key: retrying will not help
    } catch (e) {
      lastErr = e;
    }
    await sleep(500 * (attempt + 1));
  }
  throw lastErr;
}

// ---------- Dhan (paced: the data API allows 5 req/s; 429 -> cool down instead of failing the day) ----------

const MIN_GAP_MS = 450;
const COOLDOWN_MS = [60_000, 120_000, 240_000, 480_000, 900_000];
let lastCall = 0;

class PacedDhanData extends DhanData {
  async post(body, url) {
    for (let i = 0; i <= COOLDOWN_MS.length; i++) {
      const wait = MIN_GAP_MS - (Date.now() - lastCall);
      if (wait > 0) await sleep(wait);
      lastCall = Date.now();
      try {
        return await super.post(body, url);
      } catch (e) {
        if (e?.status !== 503 || i === COOLDOWN_MS.length) throw e; // 503 = repeated 429 / network errors
        console.error(`[data-sync] Dhan rate limit / network error, cooling down ${COOLDOWN_MS[i] / 1000}s`);
        await sleep(COOLDOWN_MS[i]);
      }
    }
  }
}

const mapToObj = (m) => Object.fromEntries([...m.entries()]);

// ---------- helpers ----------

function istNow() {
  const ist = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const p = (n) => String(n).padStart(2, "0");
  return {
    date: `${ist.getFullYear()}-${p(ist.getMonth() + 1)}-${p(ist.getDate())}`,
    minutes: ist.getHours() * 60 + ist.getMinutes(),
  };
}

/** the newest day whose data should be complete: today after the close, otherwise the last weekday before */
export function targetDay() {
  const now = istNow();
  let d = now.minutes >= CLOSE_AFTER_IST_MIN ? now.date : addDays(now.date, -1);
  while (isWeekend(d)) d = addDays(d, -1);
  return d;
}

async function readManifest() {
  const buf = await r2("GET", `${cfg().prefix}manifest.json`);
  if (!buf) throw new Error("manifest.json not found in the bucket");
  return JSON.parse(buf.toString("utf8"));
}

const putJson = async (key, obj) => r2("PUT", `${cfg().prefix}${key}`, await gzip(JSON.stringify(obj)));

let running = false;
export const syncStatus = { lastRunAt: null, lastOk: null, lastMessage: "never run", lastDays: [] };

/**
 * One sync run. Returns { ok, message, added: [dates], pending: [dates] }.
 * Never throws: failures are logged and reported in the result, the cron simply tries again.
 */
export async function syncMarketData({ dry = false } = {}) {
  if (running) return { ok: false, message: "a sync is already running", added: [], pending: [] };
  running = true;
  const result = { ok: false, message: "", added: [], pending: [] };
  try {
    if (!syncConfigured()) {
      result.message = "not configured (need DHAN_CLIENT_ID, DHAN_ACCESS_TOKEN and the R2 read+write key)";
      return result;
    }
    const manifest = await readManifest();
    const options = new Set(manifest.options || []);
    const last = [...options].sort().at(-1);
    if (!last) {
      result.message = "manifest has no days; run the initial upload first";
      return result;
    }
    const target = targetDay();

    const missing = [];
    for (let d = addDays(last, 1); d <= target; d = addDays(d, 1)) if (!isWeekend(d) && !options.has(d)) missing.push(d);
    if (!missing.length) {
      result.ok = true;
      result.message = `up to date (latest stored ${last}, target ${target})`;
      return result;
    }
    const batch = missing.slice(0, MAX_DAYS_PER_RUN);
    console.log(`[data-sync] latest stored ${last}, target ${target}: ${missing.length} day(s) to add${dry ? " (dry run)" : ""}: ${batch.join(", ")}`);
    if (dry) {
      result.ok = true;
      result.message = `dry run: would add ${batch.join(", ")}`;
      result.pending = batch;
      return result;
    }

    const dh = new PacedDhanData({ clientId: process.env.DHAN_CLIENT_ID, accessToken: process.env.DHAN_ACCESS_TOKEN, log: new RunLog() });

    // 1) download oldest first (in memory, a day is a few hundred KB)
    const fetched = []; // { day, holiday, opt1, opt2, idx }
    let stoppedBy = null;
    for (const day of batch) {
      try {
        const d1 = await dh.day(day, 1);
        if (d1.holiday) {
          fetched.push({ day, holiday: true });
          continue;
        }
        const idx = await dh.indexDay(day);
        const d2 = isExpiryDay(d1) ? await dh.day(day, 2) : null;
        fetched.push({ day, holiday: false, d1, idx, d2 });
      } catch (e) {
        stoppedBy = e;
        if ([401, 403].includes(e?.status)) console.error("[data-sync] Dhan rejected the access token (invalid or expired): renew DHAN_ACCESS_TOKEN");
        else console.error(`[data-sync] ${day} failed: ${e.message}`);
        break; // keep the stored range gap-free: stop at the first failed day
      }
    }

    // 2) decide which "holiday" days are trustworthy
    const hasLaterData = (i) => fetched.slice(i + 1).some((f) => !f.holiday);
    const recentFrom = addDays(target, -HOLIDAY_RECHECK_DAYS);
    let accepted = [];
    for (let i = 0; i < fetched.length; i++) {
      const f = fetched[i];
      if (f.holiday && f.day >= recentFrom && !hasLaterData(i)) break; // maybe not published yet: wait, retry next run
      accepted.push(f);
    }
    result.pending = batch.filter((d) => !accepted.some((f) => f.day === d));

    // 3) upload data files, then the manifest last
    const next = { ...manifest, options: [...(manifest.options || [])], nextExpiry: [...(manifest.nextExpiry || [])], index: [...(manifest.index || [])] };
    for (const f of accepted) {
      if (f.holiday) {
        await putJson(`opt_${f.day}_c1.json.gz`, { holiday: true });
        next.options.push(f.day);
      } else {
        await putJson(`opt_${f.day}_c1.json.gz`, { holiday: false, spot: f.d1.spot, CE: mapToObj(f.d1.CE), PE: mapToObj(f.d1.PE) });
        next.options.push(f.day);
        await putJson(`idx_${f.day}.json.gz`, f.idx);
        next.index.push(f.day);
        if (f.d2 && !f.d2.holiday) {
          await putJson(`opt_${f.day}_c2.json.gz`, { holiday: false, spot: f.d2.spot, CE: mapToObj(f.d2.CE), PE: mapToObj(f.d2.PE) });
          next.nextExpiry.push(f.day);
        }
      }
      result.added.push(f.day);
    }
    if (accepted.length) {
      for (const k of ["options", "nextExpiry", "index"]) next[k] = [...new Set(next[k])].sort();
      next.updatedAt = new Date().toISOString();
      await r2("PUT", `${cfg().prefix}manifest.json`, Buffer.from(JSON.stringify(next)));
    }

    result.ok = !stoppedBy;
    result.message = `added ${result.added.length} day(s)${result.added.length ? ` (${result.added[0]} .. ${result.added.at(-1)})` : ""}` +
      (result.pending.length ? `; waiting for ${result.pending.join(", ")}` : "") +
      (stoppedBy ? `; stopped: ${stoppedBy.message}` : "");
    return result;
  } catch (e) {
    result.message = `failed: ${e.message}`;
    console.error("[data-sync]", e);
    return result;
  } finally {
    running = false;
    syncStatus.lastRunAt = new Date().toISOString();
    syncStatus.lastOk = result.ok;
    syncStatus.lastMessage = result.message;
    syncStatus.lastDays = result.added;
    console.log(`[data-sync] ${result.ok ? "ok" : "NOT ok"}: ${result.message}`);
  }
}

// node src/modules/backtest/dataSync.js [--dry]
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const res = await syncMarketData({ dry: process.argv.includes("--dry") });
  process.exit(res.ok ? 0 : 1);
}
