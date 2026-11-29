/**
 * Phase 1 baseline: runs the PRODUCTION pivot_cumulative_option_buying backtest (unchanged code) on the cached
 * Dhan days only. No Dhan call is ever made: DhanData.day() is replaced by a disk lookup, and a day that is not
 * cached shows up as an "error" day (so a half-finished download simply gives a shorter, honest range).
 *
 *   node research/baseline.js                         whole cached range, defaults (1 min, day SL -13,000, no target)
 *   node research/baseline.js --from 2026-01-01 --to 2026-06-30 --tf 5 --sl 13000 --target 0
 *   (--sl 0 / --target 0 = switched off;  --clean = drop zero-volume bars, see cache.js loadDay)
 *
 * Writes research/out/baseline_<from>_<to>_tf<N>.json (every day + trade) and prints the report.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DhanData, isWeekend, addDays } from "../src/modules/backtest/backtest.service.js";
import { runPivotOptionBuyingCumRangeBacktest } from "../src/modules/backtest/pivotCumulative.service.js";
import { loadDay, cachedDates } from "./cache.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? def : process.argv[i + 1];
};

// ---- offline: the production runner asks DhanData for days, we answer from disk ----
const CLEAN = process.argv.includes("--clean");
DhanData.prototype.day = async function (day, code = 1) {
  if (isWeekend(day)) return { holiday: true };
  const d = loadDay(day, code, { clean: CLEAN });
  if (!d) throw new Error(`not cached: ${day} (expiry code ${code})`);
  return d;
};
DhanData.prototype.post = async () => {
  throw new Error("offline run: Dhan must not be called");
};

const dates = cachedDates();
if (!dates.length) {
  console.error("cache is empty - run research/download.js first");
  process.exit(1);
}
const from = arg("from", dates[0]);
const to = arg("to", dates[dates.length - 1]);
const tf = Number(arg("tf", 1));
const sl = Number(arg("sl", 13000));
const target = Number(arg("target", 0));
const options = {
  timeframe: tf,
  daySl: sl > 0 ? { enabled: true, value: sl } : { enabled: false, value: 1 },
  dayTarget: target > 0 ? { enabled: true, value: target } : { enabled: false, value: 1 },
};

// quiet the production per-day console lines
const realLog = console.log;
console.log = () => {};
const warn = console.warn;
console.warn = () => {};
const t0 = Date.now();
const res = await runPivotOptionBuyingCumRangeBacktest({ fromDate: from, toDate: to, clientId: "offline", accessToken: "offline", options });
console.log = realLog;
console.warn = warn;

// ---------- report ----------
const inr = (x) => `${x < 0 ? "-" : ""}₹${Math.abs(Math.round(x)).toLocaleString("en-IN")}`;
const pad = (s, n) => String(s).padStart(n);
const days = res.days;
const ok = days.filter((d) => d.status === "ok");
const bad = days.filter((d) => d.status === "error" || d.status === "skipped");

fs.mkdirSync(path.join(HERE, "out"), { recursive: true });
const outFile = path.join(HERE, "out", `baseline_${from}_${to}_tf${tf}${CLEAN ? "_clean" : ""}.json`);
fs.writeFileSync(outFile, JSON.stringify({ params: res.params, summary: res.summary, days }, null, 1));

const bucket = (keyFn) => {
  const m = new Map();
  for (const d of ok) {
    const k = keyFn(d);
    const b = m.get(k) || { days: 0, pnl: 0, green: 0, worst: 0, best: 0 };
    b.days += 1;
    b.pnl += d.dayPnl;
    if (d.dayPnl > 0) b.green += 1;
    b.worst = Math.min(b.worst, d.dayPnl);
    b.best = Math.max(b.best, d.dayPnl);
    m.set(k, b);
  }
  return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
};
const table = (title, rows) => {
  console.log(`\n${title}`);
  console.log(`${pad("", 10)} ${pad("days", 5)} ${pad("net P&L", 11)} ${pad("avg/day", 9)} ${pad("green%", 7)} ${pad("worst day", 11)} ${pad("best day", 10)}`);
  for (const [k, b] of rows) {
    console.log(`${String(k).padEnd(10)} ${pad(b.days, 5)} ${pad(inr(b.pnl), 11)} ${pad(inr(b.pnl / b.days), 9)} ${pad(Math.round((100 * b.green) / b.days) + "%", 7)} ${pad(inr(b.worst), 11)} ${pad(inr(b.best), 10)}`);
  }
};

console.log(`\n=== BASELINE  ${from} -> ${to}  | timeframe ${tf} min | ${CLEAN ? "CLEAN (zero-volume bars dropped)" : "raw data"} | day SL ${sl || "off"} | day target ${target || "off"} ===`);
console.log(`cached days in range: ${ok.length} traded, ${days.filter((d) => d.status === "holiday").length} holidays, ${bad.length} not usable (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
if (bad.length) {
  const kinds = {};
  for (const d of bad) kinds[d.message.replace(/\d{4}-\d{2}-\d{2}/g, "<date>")] = (kinds[d.message.replace(/\d{4}-\d{2}-\d{2}/g, "<date>")] || 0) + 1;
  console.log("not usable because:", JSON.stringify(kinds));
}
if (!res.summary) {
  console.log("no traded days");
  process.exit(0);
}

const s = res.summary;
console.log(`\nNet P&L ${inr(s.netPnl)}   (CE ${inr(s.cePnl)} | PE ${inr(s.pePnl)})   avg/day ${inr(s.avgPnlPerDay)}`);
console.log(`Days: ${s.winDays} green / ${s.lossDays} red / ${s.flatDays} flat   longest red streak ${s.longestLosingStreakDays}d   max drawdown ${inr(s.maxDrawdown)}`);
console.log(`Best day ${s.bestDay.date} ${inr(s.bestDay.pnl)}   worst day ${s.worstDay.date} ${inr(s.worstDay.pnl)}`);
console.log(`Trades ${s.totalTrades}: win rate ${s.winRatePct}%  avg win ${inr(s.avgWin)}  avg loss ${inr(s.avgLoss)}  profit factor ${s.profitFactor}`);
console.log(`Exits ${JSON.stringify(s.exits)}   max lot used ${s.maxLotUsed}   day-SL/target stops ${s.mtmStopDays}   expiry days ${s.expiryDays} (${inr(s.expiryDaysPnl)})`);

table("By year", bucket((d) => d.date.slice(0, 4)));
table("By month", bucket((d) => d.date.slice(0, 7)));
table("By weekday", bucket((d) => ["Mon", "Tue", "Wed", "Thu", "Fri"][new Date(`${d.date}T00:00:00Z`).getUTCDay() - 1]));
table("Expiry vs normal day", bucket((d) => (d.expiryDay ? "expiry" : "normal")));
const reasons = (d) => (d.closeReason === "-" ? "ran to 15:14" : d.closeReason.startsWith("MTM -") ? "day SL hit" : d.closeReason.startsWith("MTM +") ? "day target hit" : "other");
table("How the day ended", bucket(reasons));

// trades by lot size: the lot ladder is the heart of the risk
const trades = ok.flatMap((d) => d.trades);
const byLot = new Map();
for (const t of trades) {
  const b = byLot.get(t.lot) || { n: 0, wins: 0, pnl: 0, sl: 0 };
  b.n += 1;
  b.pnl += t.pnl;
  if (t.pnl > 0) b.wins += 1;
  if (t.exitType === "SL") b.sl += 1;
  byLot.set(t.lot, b);
}
console.log("\nBy lot size at entry");
console.log(`${pad("lots", 5)} ${pad("trades", 7)} ${pad("win%", 5)} ${pad("net P&L", 11)}`);
for (const [lot, b] of [...byLot.entries()].sort((a, b) => a[0] - b[0])) {
  console.log(`${pad(lot, 5)} ${pad(b.n, 7)} ${pad(Math.round((100 * b.wins) / b.n) + "%", 5)} ${pad(inr(b.pnl), 11)}`);
}
console.log(`\nBy pivot: ${JSON.stringify(s.byPivot || {})}`);
console.log(`\nSaved: ${outFile}`);
 