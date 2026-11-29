/**
 * Resumable downloader: Dhan expired options (1-min, ATM±10, nearest weekly expiry) + NIFTY 1-min index bars
 * for a date range, saved to research/cache/. Re-run it any time: days already on disk are skipped.
 *
 *   node research/download.js --from 2021-12-01 --to 2026-11-27            (newest day first)
 *   node research/download.js --from 2026-11-20 --to 2026-11-25 --dry      (list what would be fetched)
 *
 * Credentials are read from the backend .env (DHAN_CLIENT_ID, DHAN_ACCESS_TOKEN) and never printed.
 * Per trading day: 42 option calls (+42 for code 2 when that day was an expiry day: the next day's pivots need it)
 * + 1 index call, ~10-20 s. A 5-year range is a few hours; stop and restart whenever you like.
 */

import "dotenv/config";
import { BacktestError, RunLog, addDays, isWeekend, isExpiryDay } from "../src/modules/backtest/backtest.service.js";
import { CachedDhanData, hasCached, dayKey, indexKey } from "./cache.js";

const arg = (name, def = null) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
};

const clientId = process.env.DHAN_CLIENT_ID;
const accessToken = process.env.DHAN_ACCESS_TOKEN;
const from = arg("from");
const to = arg("to");
const dry = arg("dry", false) === true;

if (!from || !to) {
  console.error("usage: node research/download.js --from YYYY-MM-DD --to YYYY-MM-DD [--dry]");
  process.exit(2);
}
if (!dry && (!clientId || !accessToken)) {
  const missing = [!clientId && "DHAN_CLIENT_ID", !accessToken && "DHAN_ACCESS_TOKEN"].filter(Boolean).join(", ");
  console.error(`Missing in .env: ${missing}`);
  process.exit(2);
}

const log = new RunLog();
const dh = new CachedDhanData({ clientId, accessToken, log });

// newest first, so the most recent (hold-out) data is available earliest
const days = [];
for (let d = to; d >= from; d = addDays(d, -1)) if (!isWeekend(d)) days.push(d);

const started = Date.now();
let done = 0;
let fetched = 0;
let failed = [];

for (const day of days) {
  done += 1;
  const need = !hasCached(dayKey(day, 1)) || !hasCached(indexKey(day));
  try {
    if (dry) {
      if (need) console.log(`would fetch ${day}`);
      continue;
    }
    const calls0 = dh.calls;
    const d1 = await dh.day(day, 1);
    if (!d1.holiday) {
      await dh.indexDay(day);
      // expiry day: the next trading day needs this day's NEXT contract (code 2) for its previous-day pivots
      if (isExpiryDay(d1)) await dh.day(day, 2);
    }
    if (dh.calls > calls0) {
      fetched += 1;
      const min = (Date.now() - started) / 60000;
      const left = ((days.length - done) * min) / Math.max(fetched, 1);
      console.log(`[${done}/${days.length}] ${day} ${d1.holiday ? "holiday" : "ok"} (${dh.calls - calls0} calls) ~${Math.round(left)} min left`);
    }
  } catch (e) {
    if (e instanceof BacktestError && [401, 403].includes(e.status)) {
      console.error(`STOP: ${e.message}. Fix the token / subscription in .env and re-run (finished days are kept).`);
      process.exit(1);
    }
    failed.push(day);
    console.error(`[${done}/${days.length}] ${day} FAILED: ${e.message}`);
  }
}

console.log(`finished: ${days.length} weekdays, ${fetched} fetched from Dhan, ${failed.length} failed${failed.length ? ` (${failed.join(", ")})` : ""}`);
