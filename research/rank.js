/**
 * Ranks the Phase 4 candidates by the rule in PHASE4_PLAN.md.
 *   node research/rank.js                                 training period only
 *   node research/rank.js --holdout "name1" "name2" ...   opens the hold-out ONCE for the named candidates (+ production)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const j = JSON.parse(fs.readFileSync(path.join(HERE, "out", "sweep_phase4.json"), "utf8"));
const inr = (x) => `${x < 0 ? "-" : ""}₹${Math.abs(Math.round(x)).toLocaleString("en-IN")}`;
const pad = (s, n) => String(s).padStart(n);
const by = new Map();
for (const r of j.results) {
  const [name, sc] = r.label.split(" || ");
  if (!by.has(name)) by.set(name, {});
  by.get(name)[sc] = r;
}
const hIdx = process.argv.indexOf("--holdout");
if (hIdx === -1) {
  const rows = [...by.entries()].map(([name, s]) => ({
    name, s, score: (s.B.train.net + s.C.train.net) / 2,
    ok: s.B.train.net > 0 && s.C.train.net > 0 && s.B.train.pf >= 1.05,
  })).sort((a, b) => b.score - a.score);
  console.log(`TRAIN ${j.range[0]} .. ${j.holdoutFrom} (exclusive); hold-out hidden. Score = mean(B, C).`);
  console.log(`${"candidate".padEnd(28)} ${pad("A nominal", 11)} ${pad("B cost.5", 11)} ${pad("C adverse", 11)} ${pad("D cost1", 11)} ${pad("score", 10)} ${pad("B maxDD", 10)} ${pad("B PF", 5)} ${pad("trades", 6)} ok`);
  for (const r of rows) {
    const { A, B, C, D } = r.s;
    console.log(`${r.name.padEnd(28)} ${pad(inr(A.train.net), 11)} ${pad(inr(B.train.net), 11)} ${pad(inr(C.train.net), 11)} ${pad(inr(D.train.net), 11)} ${pad(inr(r.score), 10)} ${pad(inr(B.train.maxDD), 10)} ${pad(B.train.pf, 5)} ${pad(A.train.trades, 6)} ${r.ok ? "yes" : "-"}`);
  }
} else {
  const names = ["production", ...process.argv.slice(hIdx + 1).filter((x) => x !== "production")];
  fs.appendFileSync(path.join(HERE, "out", "holdout_opened.txt"), `${new Date().toISOString()} opened hold-out for: ${names.join(" | ")}\n`);
  console.log(`HOLD-OUT ${j.holdoutFrom} .. ${j.range[1]}  (${by.get("production").A.holdout.days} traded days)`);
  console.log(`${"candidate".padEnd(28)} ${pad("A nominal", 11)} ${pad("B cost.5", 11)} ${pad("C adverse", 11)} ${pad("D cost1", 11)} ${pad("A maxDD", 10)} ${pad("A worst", 9)} ${pad("A PF", 5)} ${pad("trades", 6)}`);
  for (const n of names) {
    const s = by.get(n);
    if (!s) { console.log(`${n}: unknown`); continue; }
    console.log(`${n.padEnd(28)} ${pad(inr(s.A.holdout.net), 11)} ${pad(inr(s.B.holdout.net), 11)} ${pad(inr(s.C.holdout.net), 11)} ${pad(inr(s.D.holdout.net), 11)} ${pad(inr(s.A.holdout.maxDD), 10)} ${pad(inr(s.A.holdout.worst), 9)} ${pad(s.A.holdout.pf, 5)} ${pad(s.A.holdout.trades, 6)}`);
  }
}
