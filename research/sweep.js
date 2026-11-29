/**
 * Parallel parameter sweep over the cached days.
 *   node research/sweep.js --exp tf_limits [--workers 7] [--from YYYY-MM-DD] [--show-holdout]
 *   node research/sweep.js --exp list
 * Each worker takes a contiguous slice of days and runs every config on it. Results go to research/out/sweep_<exp>.json.
 *
 * Train / hold-out split: the last 12 months of cached data (from 2025-11-28) are the HOLD-OUT. They are computed and
 * stored but NOT printed unless --show-holdout is given, so choices are made on the training period only.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { cachedDates } from "./cache.js";
import { EXPERIMENTS } from "./experiments.js";
import { REC } from "./daydata.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (n, d = null) => {
  const i = process.argv.indexOf(`--${n}`);
  return i === -1 ? d : process.argv[i + 1] === undefined || process.argv[i + 1].startsWith("--") ? true : process.argv[i + 1];
};
const HOLDOUT_FROM = "2025-11-28";
const inr = (x) => `${x < 0 ? "-" : ""}₹${Math.abs(Math.round(x)).toLocaleString("en-IN")}`;
const pad = (s, n) => String(s).padStart(n);

const name = arg("exp");
if (!name || name === "list" || !EXPERIMENTS[name]) {
  console.log("experiments:", Object.keys(EXPERIMENTS).map((k) => `${k} (${EXPERIMENTS[k]().length} configs)`).join(", "));
  process.exit(name && name !== "list" ? 1 : 0);
}
const configs = EXPERIMENTS[name]().map((c) => ({ ...c, params: { ...c.params, ...(c.params.lotStep === Infinity ? { lotStep: "inf" } : {}) } }));
const dates = cachedDates().filter((d) => d >= (arg("from") || "0000"));
const nWorkers = Math.min(Number(arg("workers", Math.max(os.cpus().length - 3, 1))), dates.length);
const t0 = Date.now();

const chunk = Math.ceil(dates.length / nWorkers);
const parts = await Promise.all(
  Array.from({ length: nWorkers }, (_, i) => dates.slice(i * chunk, (i + 1) * chunk)).filter((d) => d.length).map(
    (slice) =>
      new Promise((resolve, reject) => {
        const w = new Worker(new URL("./sweep_worker.js", import.meta.url), { workerData: { dates: slice, configs } });
        w.once("message", resolve);
        w.once("error", reject);
      })
  )
);
const days = parts.flat().sort((a, b) => (a.date < b.date ? -1 : 1));

// ---------- metrics ----------
function metrics(rows) {
  // rows: [{date, expiry, r}]  r = day record of one config
  let net = 0, gw = 0, gl = 0, trades = 0, peak = 0, dd = 0, worst = 0, green = 0, slDays = 0, tickNet = 0, netNoExp = 0, tickN = 0, maxLot = 0;
  const half = {};
  for (const { date, expiry, r } of rows) {
    const p = r[REC.pnl];
    net += p;
    if (!expiry) netNoExp += p;
    gw += r[REC.gw];
    gl += r[REC.gl];
    trades += r[REC.n];
    tickNet += r[REC.pnlTick];
    tickN += r[REC.nTick];
    maxLot = Math.max(maxLot, r[REC.maxLot]);
    peak = Math.max(peak, net);
    dd = Math.min(dd, net - peak);
    worst = Math.min(worst, p);
    if (p > 0) green += 1;
    if (r[REC.reason] === 1) slDays += 1;
    const h = `${date.slice(0, 4)}${date.slice(5, 7) <= "06" ? "H1" : "H2"}`;
    half[h] = (half[h] || 0) + p;
  }
  const n = rows.length;
  const halves = Object.values(half);
  return {
    days: n, net: Math.round(net), perDay: n ? Math.round(net / n) : 0, maxDD: Math.round(dd), worst: Math.round(worst),
    pf: gl ? +(gw / gl).toFixed(2) : null, green: n ? Math.round((100 * green) / n) : 0, trades, slDays, netNoExpiry: Math.round(netNoExp),
    tickNet: Math.round(tickNet), tickTrades: tickN, maxLot, posHalves: halves.filter((x) => x > 0).length, halves: halves.length,
    halfNet: Object.fromEntries(Object.entries(half).map(([k, v]) => [k, Math.round(v)])),
  };
}

const results = configs.map((cfg, i) => {
  const all = days.filter((d) => d.recs[i]).map((d) => ({ date: d.date, expiry: d.expiry, r: d.recs[i] }));
  return {
    label: cfg.label, params: cfg.params,
    daily: days.map((d) => (d.recs[i] ? Math.round(d.recs[i][REC.pnl]) : null)),
    train: metrics(all.filter((x) => x.date < HOLDOUT_FROM)),
    holdout: metrics(all.filter((x) => x.date >= HOLDOUT_FROM)),
  };
});
fs.mkdirSync(path.join(HERE, "out"), { recursive: true });
fs.writeFileSync(path.join(HERE, "out", `sweep_${name}.json`), JSON.stringify({ range: [dates[0], dates[dates.length - 1]], holdoutFrom: HOLDOUT_FROM, dates: days.map((d) => d.date), expiry: days.map((d) => d.expiry), results }));

// ---------- print (training period only) ----------
const show = arg("show-holdout") === true;
const period = show ? "holdout" : "train";
const trainDays = results[0].train.days;
console.log(`\n${name}: ${configs.length} configs x ${days.length} days, ${nWorkers} workers, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
console.log(`TRAIN ${dates[0]} .. 2025-11-27 (${trainDays} traded days)${show ? "   [showing HOLD-OUT instead]" : "   (hold-out 2025-11-28.. kept hidden)"}`);
console.log(`${"config".padEnd(30)} ${pad("net", 11)} ${pad("/day", 7)} ${pad("maxDD", 11)} ${pad("worst", 9)} ${pad("PF", 5)} ${pad("green", 5)} ${pad("trades", 6)} ${pad("daySL", 5)} ${pad("halves+", 7)} ${pad("exExpiry", 10)}`);
const rows = results.map((r) => ({ ...r, m: r[period] })).sort((a, b) => b.m.net - a.m.net);
for (const r of rows) {
  const m = r.m;
  console.log(`${r.label.padEnd(30)} ${pad(inr(m.net), 11)} ${pad(m.perDay, 7)} ${pad(inr(m.maxDD), 11)} ${pad(inr(m.worst), 9)} ${pad(m.pf, 5)} ${pad(m.green + "%", 5)} ${pad(m.trades, 6)} ${pad(m.slDays, 5)} ${pad(`${m.posHalves}/${m.halves}`, 7)} ${pad(inr(m.netNoExpiry), 10)}`);
}
console.log(`\nsaved research/out/sweep_${name}.json`);
