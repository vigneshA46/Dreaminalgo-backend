/**
 * Day preparation shared by parity.js, sweep_worker.js: the same today / previous-day contract pairing as the
 * production runner (backtestRunner.js runDays), from the clean cache. Keeps a few days in memory so walking the
 * calendar forward loads each file about once.
 */

import { loadDay } from "./cache.js";
import { isExpiryDay, addDays, isWeekend } from "../src/modules/backtest/backtest.service.js";

const memo = new Map();
function get(day, code) {
  const key = `${day}_${code}`;
  if (memo.has(key)) return memo.get(key);
  const d = loadDay(day, code, { clean: true });
  memo.set(key, d);
  if (memo.size > 8) memo.delete(memo.keys().next().value);
  return d;
}

/** -> { holiday: true } | { error } | { today, prev, expiryDay } */
export function prepareDay(date) {
  if (isWeekend(date)) return { holiday: true };
  const today = get(date, 1);
  if (!today) return { error: `not cached: ${date}` };
  if (today.holiday) return { holiday: true };
  let pday = null;
  let d = addDays(date, -1);
  for (let i = 0; i < 12 && !pday; i++) {
    if (!isWeekend(d)) {
      const dd = get(d, 1);
      if (!dd) return { error: `not cached: ${d}` };
      if (!dd.holiday) pday = d;
    }
    d = addDays(d, -1);
  }
  if (!pday) return { error: "no previous trading day found" };
  const prevCode = isExpiryDay(get(pday, 1)) ? 2 : 1;
  const prev = get(pday, prevCode);
  if (!prev) return { error: `not cached: ${pday} (expiry code ${prevCode})` };
  return { today, prev, expiryDay: isExpiryDay(today) };
}

/** one number array per simulated day, small enough to send between threads */
export function dayRecord(sim) {
  let gw = 0;
  let gl = 0;
  let tgt = 0;
  let sl = 0;
  let pnlTick = 0;
  let nTick = 0;
  let maxLot = 0;
  for (const t of sim.trades) {
    if (t.pnl > 0) gw += t.pnl;
    else gl -= t.pnl;
    if (t.exitType === "TARGET") tgt += 1;
    if (t.exitType === "SL") sl += 1;
    if (t.entryKind === "tick") {
      pnlTick += t.pnl;
      nTick += 1;
    }
    maxLot = Math.max(maxLot, t.lot);
  }
  const reason = sim.closeReason === "MTM-SL" ? 1 : sim.closeReason === "MTM-TARGET" ? 2 : 0;
  return [sim.legs.CE.pnl + sim.legs.PE.pnl, sim.trades.length, gw, gl, maxLot, reason, tgt, sl, pnlTick, nTick];
}
export const REC = { pnl: 0, n: 1, gw: 2, gl: 3, maxLot: 4, reason: 5, tgt: 6, sl: 7, pnlTick: 8, nTick: 9 };
