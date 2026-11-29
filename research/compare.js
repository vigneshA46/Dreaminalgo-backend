/**
 * Paired block-bootstrap comparison of configs against a reference config, on the TRAINING days only
 * (hold-out is never touched here).  Days are resampled in blocks of 5 so streaks of related days stay together.
 *   node research/compare.js <exp> "<reference label>" "<label>" "<label>" ...      (labels exactly as in sweep output)
 *   node research/compare.js <exp> "<reference label>" --top 8                      (8 best by train net)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const [exp, refLabel, ...rest] = process.argv.slice(2);
const j = JSON.parse(fs.readFileSync(path.join(HERE, "out", `sweep_${exp}.json`), "utf8"));
const trainIdx = j.dates.map((d, i) => (d < j.holdoutFrom ? i : -1)).filter((i) => i >= 0);
const ref = j.results.find((r) => r.label === refLabel);
if (!ref) throw new Error(`no config "${refLabel}" in ${exp}`);
let labels = rest.filter((x) => !x.startsWith("--") && !/^\d+$/.test(x));
const topI = rest.indexOf("--top");
if (topI !== -1) labels = [...j.results].sort((a, b) => b.train.net - a.train.net).slice(0, Number(rest[topI + 1])).map((r) => r.label);
const inr = (x) => `${x < 0 ? "-" : ""}₹${Math.abs(Math.round(x)).toLocaleString("en-IN")}`;
const pad = (s, n) => String(s).padStart(n);

// seeded RNG so reruns give the same answer
let seed = 12345;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const B = 5;
const N = trainIdx.length;
const diffsOf = (r) => trainIdx.map((i) => (r.daily[i] ?? 0) - (ref.daily[i] ?? 0));

console.log(`reference: ${refLabel}  (train ${N} days, net ${inr(ref.train.net)}, maxDD ${inr(ref.train.maxDD)})`);
console.log(`${"config".padEnd(30)} ${pad("net diff", 11)} ${pad("90% interval", 27)} ${pad("P(better)", 9)}  net by half-year`);
for (const label of labels) {
  const r = j.results.find((x) => x.label === label);
  if (!r) { console.log(`${label}: not found`); continue; }
  const d = diffsOf(r);
  const total = d.reduce((a, b) => a + b, 0);
  const sims = [];
  for (let it = 0; it < 4000; it++) {
    let s = 0;
    for (let k = 0; k < N; k += B) {
      const start = Math.floor(rnd() * (N - B + 1));
      for (let m = 0; m < B && k + m < N; m++) s += d[start + m];
    }
    sims.push(s);
  }
  sims.sort((a, b) => a - b);
  const lo = sims[Math.floor(0.05 * sims.length)];
  const hi = sims[Math.floor(0.95 * sims.length)];
  const pb = sims.filter((x) => x > 0).length / sims.length;
  const halves = Object.entries(r.train.halfNet).map(([k, v]) => `${k} ${inr(v)}`).join("  ");
  console.log(`${label.padEnd(30)} ${pad(inr(total), 11)} ${pad(`${inr(lo)} .. ${inr(hi)}`, 27)} ${pad(Math.round(pb * 100) + "%", 9)}  ${halves}`);
}
