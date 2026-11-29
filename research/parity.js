/**
 * Proves research/engine.js == production: runs the parameterised Sim with DEFAULTS on every cached day and compares
 * the day P&L / trade count with a production baseline run (baseline.js --clean) day by day.
 *   node research/parity.js [research/out/baseline_..._clean.json]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Sim } from "./engine.js";
import { prepareDay } from "./daydata.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
let file = process.argv[2];
if (!file) {
  const c = fs.readdirSync(path.join(HERE, "out")).filter((f) => f.endsWith("_clean.json") && f.includes("_tf1_")).sort();
  file = path.join(HERE, "out", c[c.length - 1]);
}
const base = JSON.parse(fs.readFileSync(file, "utf8"));
let same = 0;
let diff = 0;
let sameSkip = 0;
let totalMine = 0;
let totalProd = 0;
const bad = [];
for (const d of base.days) {
  if (d.status === "holiday") continue;
  const r = prepareDay(d.date);
  let mine = null;
  let err = r.error || null;
  if (!r.holiday && !r.error) {
    const sim = new Sim(d.date, r.today, r.prev);
    err = sim.run();
    if (!err) mine = { pnl: sim.legs.CE.pnl + sim.legs.PE.pnl, n: sim.trades.length };
  }
  if (d.status !== "ok") {
    if (!mine) sameSkip += 1;
    else bad.push(`${d.date}: production ${d.status}, mine traded`);
    continue;
  }
  if (!mine) {
    bad.push(`${d.date}: production traded, mine ${err}`);
    continue;
  }
  totalMine += mine.pnl;
  totalProd += d.dayPnl;
  if (Math.abs(mine.pnl - d.dayPnl) < 0.5 && mine.n === d.totalTrades) same += 1;
  else {
    diff += 1;
    bad.push(`${d.date}: production ${d.dayPnl} / ${d.totalTrades} trades, mine ${Math.round(mine.pnl)} / ${mine.n}`);
  }
}
console.log(`days identical ${same}, different ${diff}, skipped on both ${sameSkip}`);
console.log(`net production ${Math.round(totalProd)}  mine ${Math.round(totalMine)}`);
if (bad.length) console.log(bad.slice(0, 15).join("\n"));
console.log(diff === 0 && !bad.length ? "PARITY OK" : "PARITY FAILED");
