/**
 * Phase 2 diagnosis of a baseline run: where does the strategy win, lose and leave money on the table?
 * Reads a research/out/baseline_*.json (made by baseline.js --clean) plus the cached 1-minute bars. Offline.
 *
 *   node research/diagnose.js                      newest *_clean.json in research/out
 *   node research/diagnose.js research/out/baseline_X.json
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDay } from "./cache.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOT = 65;
const inr = (x) => `${x < 0 ? "-" : ""}₹${Math.abs(Math.round(x)).toLocaleString("en-IN")}`;
const pad = (s, n) => String(s).padStart(n);
const med = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : 0);
const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const pct = (a, b) => `${b ? Math.round((100 * a) / b) : 0}%`;
const out = { };

// ---------- load ----------
let file = process.argv[2];
if (!file) {
  const c = fs.readdirSync(path.join(HERE, "out")).filter((f) => f.endsWith("_clean.json")).sort();
  if (!c.length) throw new Error("no *_clean.json in research/out - run baseline.js --clean first");
  file = path.join(HERE, "out", c[c.length - 1]);
}
const base = JSON.parse(fs.readFileSync(file, "utf8"));
const days = base.days.filter((d) => d.status === "ok");
console.log(`\nDIAGNOSIS of ${path.basename(file)}: ${days.length} traded days, ${inr(days.reduce((s, d) => s + d.dayPnl, 0))} net`);

// ---------- flatten trades with extras ----------
const dayCache = new Map();
const bars = (date, side, strike) => {
  if (!dayCache.has(date)) dayCache.set(date, loadDay(date, 1, { clean: true }));
  const d = dayCache.get(date);
  return d && !d.holiday ? d[side].get(strike) || {} : {};
};
const trades = [];
for (const d of days) {
  for (const t of d.trades) {
    const [pname, pval] = t.pivot.split(" ");
    const level = Number(pval);
    const b = bars(d.date, t.side, t.strike);
    let mfe = 0;
    let mae = 0;
    let after = 0;
    let afterLow = 0;
    const eb = [];
    for (const k of Object.keys(b)) {
      if (k >= t.entryTime && k <= t.exitTime) eb.push(b[k]);
    }
    if (eb.length) {
      mfe = Math.max(...eb.map((x) => x[1])) - t.entryPrice;
      mae = t.entryPrice - Math.min(...eb.map((x) => x[2]));
    }
    const ab = Object.keys(b).filter((k) => k > t.exitTime && k <= "15:14").map((k) => b[k]);
    if (ab.length) {
      after = Math.max(...ab.map((x) => x[1])) - t.exitPrice; // best price still to come after we exited
      afterLow = t.exitPrice - Math.min(...ab.map((x) => x[2]));
    }
    const [eh, em] = t.entryTime.split(":").map(Number);
    const [xh, xm] = t.exitTime.split(":").map(Number);
    trades.push({
      ...t,
      date: d.date,
      expiry: d.expiryDay,
      pname,
      level,
      kind: t.entryReason.startsWith("Tick") ? "tick +12" : "candle close",
      exitKind: t.exitType === "SL" ? (t.exitReason.startsWith("Tick") ? "SL tick" : "SL candle") : t.exitType,
      mfe: Math.max(mfe, 0),
      mae: Math.max(mae, 0),
      after,
      afterLow,
      hold: xh * 60 + xm - (eh * 60 + em),
      half: `${t.entryTime.slice(0, 2)}:${Number(t.entryTime.slice(3)) < 30 ? "00" : "30"}`,
    });
  }
}

const group = (title, keyFn, rows = trades, sortKeys = true) => {
  const m = new Map();
  for (const t of rows) {
    const k = keyFn(t);
    const b = m.get(k) || { n: 0, w: 0, pnl: 0, gw: 0, gl: 0 };
    b.n += 1;
    b.pnl += t.pnl;
    if (t.pnl > 0) {
      b.w += 1;
      b.gw += t.pnl;
    } else b.gl -= t.pnl;
    m.set(k, b);
  }
  console.log(`\n${title}`);
  console.log(`${"".padEnd(14)} ${pad("trades", 7)} ${pad("win%", 5)} ${pad("net P&L", 11)} ${pad("per trade", 10)} ${pad("PF", 5)}`);
  let ents = [...m.entries()];
  if (sortKeys) ents = ents.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  for (const [k, b] of ents) {
    console.log(`${String(k).padEnd(14)} ${pad(b.n, 7)} ${pad(pct(b.w, b.n), 5)} ${pad(inr(b.pnl), 11)} ${pad(inr(b.pnl / b.n), 10)} ${pad(b.gl ? (b.gw / b.gl).toFixed(2) : "-", 5)}`);
  }
};

// =====================================================================
// A. WHERE THE TRADES COME FROM
// =====================================================================
console.log("\n############ A. TRADE ANATOMY ############");
group("Entry type", (t) => t.kind);
group("Exit type", (t) => t.exitKind);
group("Pivot level", (t) => t.pname);
group("Side", (t) => t.side);
group("Entry time (30 min)", (t) => t.half);
group("Expiry vs normal", (t) => (t.expiry ? "expiry" : "normal"));
group("Lot size at entry", (t) => String(t.lot).padStart(2, "0"));
group("Holding time", (t) => (t.hold <= 2 ? "0-2 min" : t.hold <= 5 ? "3-5 min" : t.hold <= 15 ? "6-15 min" : t.hold <= 60 ? "16-60 min" : "60+ min"), trades, false);
const holdOrder = ["0-2 min", "3-5 min", "6-15 min", "16-60 min", "60+ min"];
{
  const h = holdOrder.map((k) => [k, trades.filter((t) => (t.hold <= 2 ? "0-2 min" : t.hold <= 5 ? "3-5 min" : t.hold <= 15 ? "6-15 min" : t.hold <= 60 ? "16-60 min" : "60+ min") === k)]);
  console.log("  (holding time sorted:)", h.map(([k, r]) => `${k}: ${r.length} trades ${inr(r.reduce((s, t) => s + t.pnl, 0))}`).join(" | "));
}

// =====================================================================
// B. FILL QUALITY: gaps beyond the intended level
// =====================================================================
console.log("\n############ B. FILL QUALITY (bars jumping past the intended level) ############");
{
  const te = trades.filter((t) => t.kind === "tick +12");
  const entrySlip = te.map((t) => t.entryPrice - (t.level + 12));
  const big = entrySlip.filter((x) => x > 3);
  console.log(`Tick entries: ${te.length}; filled more than 3 pts above pivot+12: ${big.length} (${pct(big.length, te.length)}), average overshoot ${avg(big).toFixed(1)} pts`);
  const ts = trades.filter((t) => t.exitKind === "SL tick");
  const exitSlip = ts.map((t) => t.level - 8 - t.exitPrice);
  const bigX = ts.filter((t) => t.level - 8 - t.exitPrice > 3);
  const extraLoss = bigX.reduce((s, t) => s + (t.level - 8 - t.exitPrice) * LOT * t.lot, 0);
  console.log(`Tick stop losses: ${ts.length}; filled more than 3 pts below pivot-8: ${bigX.length} (${pct(bigX.length, ts.length)}), extra loss from those gaps ${inr(extraLoss)}`);
  const cs = trades.filter((t) => t.exitKind === "SL candle");
  const csLoss = cs.map((t) => t.pnl);
  console.log(`Candle-close stop losses: ${cs.length}; average loss ${inr(avg(csLoss))} (a tick SL at pivot-8 from a pivot+12 entry would be -20 pts)`);
}

// =====================================================================
// C. LEFT ON THE TABLE / GIVEN BACK
// =====================================================================
console.log("\n############ C. PROFIT LEFT ON THE TABLE (points, option premium) ############");
{
  const T = trades.filter((t) => t.exitType === "TARGET");
  const S = trades.filter((t) => t.exitType === "SL");
  console.log(`TARGET exits (${T.length}): median run after exit ${med(T.map((t) => t.after)).toFixed(1)} pts, avg ${avg(T.map((t) => t.after)).toFixed(1)}; ` +
    `${pct(T.filter((t) => t.after >= 20).length, T.length)} ran another 20+ pts, ${pct(T.filter((t) => t.after >= 40).length, T.length)} another 40+ pts, ${pct(T.filter((t) => t.after >= 80).length, T.length)} another 80+ pts`);
  console.log(`  profit points actually captured on TARGET trades: avg ${avg(T.map((t) => t.exitPrice - t.entryPrice)).toFixed(1)} pts (MFE during trade avg ${avg(T.map((t) => t.mfe)).toFixed(1)})`);
  console.log(`STOP-LOSS exits (${S.length}): reached +10 pts before stopping out ${pct(S.filter((t) => t.mfe >= 10).length, S.length)}, +20 pts ${pct(S.filter((t) => t.mfe >= 20).length, S.length)}, +30 pts ${pct(S.filter((t) => t.mfe >= 30).length, S.length)}`);
  console.log(`  of those SL trades, after stopping out the option went on to rise another 20+ pts: ${pct(S.filter((t) => t.after >= 20).length, S.length)} ; 40+ pts: ${pct(S.filter((t) => t.after >= 40).length, S.length)}  (whipsaw)`);
  console.log(`  median adverse excursion of SL trades ${med(S.map((t) => t.mae)).toFixed(1)} pts; median favourable excursion ${med(S.map((t) => t.mfe)).toFixed(1)} pts`);
  // profit if every SL trade that reached +X had exited at +X instead (ignores path / lot effects)
  for (const x of [10, 15, 20]) {
    const gain = S.filter((t) => t.mfe >= x).reduce((s, t) => s + (x - (t.exitPrice - t.entryPrice)) * LOT * t.lot, 0);
    console.log(`  fixed +${x}-pt exit would have turned ${S.filter((t) => t.mfe >= x).length} SL trades into winners: +${inr(gain)} on those trades alone (path-dependent, only an upper hint)`);
  }
  const fT = trades.filter((t) => t.exitType === "FORCE");
  console.log(`FORCE exits at 15:14 (${fT.length}): net ${inr(fT.reduce((s, t) => s + t.pnl, 0))}`);
}

// =====================================================================
// D. LOT LADDER
// =====================================================================
console.log("\n############ D. LOT LADDER ############");
{
  // per day, per side: longest run of consecutive SLs before a TARGET reset
  const runs = new Map();
  let recovered = 0;
  let failed = 0;
  for (const d of days) {
    for (const side of ["CE", "PE"]) {
      let run = 0;
      for (const t of d.trades.filter((x) => x.side === side)) {
        if (t.exitType === "SL") run += 1;
        else if (t.exitType === "TARGET") {
          if (run) runs.set(run, (runs.get(run) || 0) + 1);
          if (run >= 4) recovered += 1;
          run = 0;
        }
      }
      if (run) {
        runs.set(run, (runs.get(run) || 0) + 1);
        if (run >= 4) failed += 1;
      }
    }
  }
  console.log("SL streaks (same side, same day), how many streaks of each length, then whether it ended in a target:");
  console.log("  " + [...runs.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}:${v}`).join("  "));
  console.log(`  streaks of 4+ SLs: ${recovered} ended with a target, ${failed} ran to the end of the day / day SL without one`);
  const lotPnl = new Map();
  for (const t of trades) lotPnl.set(t.lot, (lotPnl.get(t.lot) || 0) + t.pnl);
  const base2 = lotPnl.get(2) || 0;
  console.log(`Net P&L from trades at the base 2 lots: ${inr(base2)}; from trades at 3+ lots: ${inr([...lotPnl.entries()].filter(([l]) => l >= 3).reduce((s, [, v]) => s + v, 0))}`);
  const targetByLot = trades.filter((t) => t.exitType === "TARGET");
  console.log(`Target trades avg points captured by lot: ` + [2, 3, 4, 5, 6, 7, 8].map((l) => { const r = targetByLot.filter((t) => t.lot === l); return r.length ? `${l}L=${avg(r.map((t) => t.exitPrice - t.entryPrice)).toFixed(1)}pts(${r.length})` : null; }).filter(Boolean).join("  "));
  const slByLot = trades.filter((t) => t.exitType === "SL");
  console.log(`SL trades avg loss by lot: ` + [2, 3, 4, 5, 6, 7, 8].map((l) => { const r = slByLot.filter((t) => t.lot === l); return r.length ? `${l}L=${inr(avg(r.map((t) => t.pnl)))}(${r.length})` : null; }).filter(Boolean).join("  "));
}

// =====================================================================
// E. DAY-LEVEL: WHEN DOES THE DAY SL HIT, AND WHAT KIND OF DAYS LOSE
// =====================================================================
console.log("\n############ E. DAYS ############");
{
  const sl = days.filter((d) => d.closeReason.startsWith("MTM -"));
  const lastExit = sl.map((d) => d.trades[d.trades.length - 1].exitTime);
  const hr = {};
  for (const t of lastExit) hr[t.slice(0, 2)] = (hr[t.slice(0, 2)] || 0) + 1;
  console.log(`Day-SL days: ${sl.length} of ${days.length}. Hour the day SL hit: ${JSON.stringify(hr)}`);
  console.log(`  they averaged ${avg(sl.map((d) => d.totalTrades)).toFixed(1)} trades and max lot ${avg(sl.map((d) => Math.max(d.ce.maxLot, d.pe.maxLot))).toFixed(1)}`);
  const other = days.filter((d) => !d.closeReason.startsWith("MTM -"));
  console.log(`  other days: ${other.length}, net ${inr(other.reduce((s, d) => s + d.dayPnl, 0))}; day-SL days net ${inr(sl.reduce((s, d) => s + d.dayPnl, 0))}`);
  // had the day SL been tighter / wider? approximate with the per-day running P&L path from trade exits
  const path = (d) => {
    let run = 0;
    let min = 0;
    for (const t of d.trades) {
      run += t.pnl;
      min = Math.min(min, run);
    }
    return { min, final: d.dayPnl };
  };
  const deep = days.map((d) => ({ d, ...path(d) }));
  const recoveredAfter = deep.filter((x) => x.min <= -8000 && x.final > 0).length;
  console.log(`Days that were ever at -8,000 or worse (closed-trade basis): ${deep.filter((x) => x.min <= -8000).length}; ${recoveredAfter} of them still finished green`);
  const rec10 = deep.filter((x) => x.min <= -10000);
  console.log(`  at -10,000 or worse: ${rec10.length}; finished green ${rec10.filter((x) => x.final > 0).length}, finished above -13,000 but red ${rec10.filter((x) => x.final <= 0 && x.final > -13000).length}, stopped at -13,000 ${rec10.filter((x) => x.final <= -12990).length}`);
}

// ---- market regime of the day, from the NIFTY spot series stored with the option data ----
console.log("\n############ F. MARKET CONDITIONS vs RESULT ############");
{
  const spotDay = (date) => {
    const d = loadDay(date, 1, { clean: true });
    if (!d || d.holiday) return null;
    const ks = Object.keys(d.spot).sort().filter((k) => k >= "09:15" && k <= "15:29");
    if (!ks.length) return null;
    const v = ks.map((k) => d.spot[k]);
    return { open: v[0], close: v[v.length - 1], hi: Math.max(...v), lo: Math.min(...v) };
  };
  const all = base.days.filter((d) => d.status === "ok" || d.status === "holiday").map((d) => d.date);
  const feat = [];
  let prevClose = null;
  for (const date of all) {
    const s = spotDay(date);
    if (!s) continue;
    const d = days.find((x) => x.date === date);
    if (d && prevClose) {
      feat.push({
        d,
        gap: (100 * (s.open - prevClose)) / prevClose,
        range: (100 * (s.hi - s.lo)) / s.open,
        eff: Math.abs(s.close - s.open) / Math.max(s.hi - s.lo, 1e-9),
        dir: s.close >= s.open ? "up day" : "down day",
        move: (100 * (s.close - s.open)) / s.open,
      });
    }
    prevClose = s.close;
  }
  const rank = (arr, f) => {
    const v = arr.map(f).sort((a, b) => a - b);
    const q = [0.2, 0.4, 0.6, 0.8].map((p) => v[Math.floor(p * v.length)]);
    return (x) => q.filter((c) => f(x) >= c).length; // 0..4
  };
  const show = (title, key, labels) => {
    const r = rank(feat, key);
    const m = new Map();
    for (const x of feat) {
      const b = m.get(r(x)) || { n: 0, pnl: 0, g: 0, lo: Infinity, hi: -Infinity, sl: 0 };
      b.n += 1;
      b.pnl += x.d.dayPnl;
      if (x.d.dayPnl > 0) b.g += 1;
      b.lo = Math.min(b.lo, key(x));
      b.hi = Math.max(b.hi, key(x));
      if (x.d.closeReason.startsWith("MTM -")) b.sl += 1;
      m.set(r(x), b);
    }
    console.log(`\n${title} (quintiles of days, lowest to highest)`);
    console.log(`${"".padEnd(22)} ${pad("days", 5)} ${pad("net P&L", 11)} ${pad("avg/day", 9)} ${pad("green%", 7)} ${pad("daySL%", 7)}`);
    for (const [k, b] of [...m.entries()].sort((a, b) => a[0] - b[0])) {
      console.log(`${(`${labels(b.lo)} .. ${labels(b.hi)}`).padEnd(22)} ${pad(b.n, 5)} ${pad(inr(b.pnl), 11)} ${pad(inr(b.pnl / b.n), 9)} ${pad(pct(b.g, b.n), 7)} ${pad(pct(b.sl, b.n), 7)}`);
    }
  };
  console.log(`(${feat.length} days with spot data)`);
  show("Opening gap vs yesterday's close, %", (x) => x.gap, (v) => `${v.toFixed(2)}%`);
  show("Day range, % of open (volatility)", (x) => x.range, (v) => `${v.toFixed(2)}%`);
  show("Trend efficiency |close-open| / range (0 = chop, 1 = straight line)", (x) => x.eff, (v) => v.toFixed(2));
  show("Day move open->close, %", (x) => x.move, (v) => `${v.toFixed(2)}%`);
  out.regimeDays = feat.length;
}

// =====================================================================
// G. CONCENTRATION AND CONSISTENCY
// =====================================================================
console.log("\n############ G. CONCENTRATION ############");
{
  const sorted = [...days].sort((a, b) => b.dayPnl - a.dayPnl);
  const total = days.reduce((s, d) => s + d.dayPnl, 0);
  for (const n of [5, 10, 20]) {
    const top = sorted.slice(0, n).reduce((s, d) => s + d.dayPnl, 0);
    console.log(`Best ${n} days = ${inr(top)} (${pct(top, total)} of net); net without them ${inr(total - top)}`);
  }
  let run = 0;
  let worstWindow = 0;
  const win = 20;
  const ps = days.map((d) => d.dayPnl);
  for (let i = 0; i + win <= ps.length; i++) {
    const s = ps.slice(i, i + win).reduce((a, b) => a + b, 0);
    if (s < worstWindow) {
      worstWindow = s;
      run = i;
    }
  }
  console.log(`Worst 20-trading-day window: ${inr(worstWindow)} starting ${days[run].date}`);
  const pos = [];
  for (let i = 0; i + win <= ps.length; i += 5) pos.push(ps.slice(i, i + win).reduce((a, b) => a + b, 0));
  console.log(`Rolling 20-day windows that were negative: ${pct(pos.filter((x) => x < 0).length, pos.length)} of ${pos.length}`);
}

fs.writeFileSync(path.join(HERE, "out", "diagnosis_trades.json"), JSON.stringify(trades));
console.log("\nSaved per-trade table: research/out/diagnosis_trades.json");
