/**
 * NIFTY current-month FUTURES data for the strategies that read futures candles (pivot + VWAP).
 *
 * A "futures day" is { expiry: "YYYY-MM-DD" | null, bars: { "HH:MM": [open, high, low, close, volume] } } (1-minute bars of the
 * current-month contract on that date), or null on a market holiday. code 1 = the contract that is current-month that day,
 * code 2 = the next contract (stored on the days around a monthly expiry, like the option files).
 *
 * The previous day's high / low / close must come from the SAME contract the strategy trades today: on the day after a
 * monthly expiry the contract changes, so the previous day's "next contract" file is used then.
 */

import { addDays, isWeekend } from "./backtest.service.js";

/** today's futures day plus the previous trading day's data of the same contract: { today, prev } (nulls when missing) */
export async function futuresForDay(dh, day) {
  const today = await dh.futuresDay(day, 1);
  if (!today) return { today: null, prev: null };
  let d = addDays(day, -1);
  for (let i = 0; i < 12; i++, d = addDays(d, -1)) {
    if (isWeekend(d)) continue;
    const c1 = await dh.futuresDay(d, 1);
    if (!c1) continue; // holiday
    if (!today.expiry || !c1.expiry || c1.expiry === today.expiry) return { today, prev: c1 };
    const c2 = await dh.futuresDay(d, 2); // the contract rolled since that day
    return { today, prev: c2 && (!c2.expiry || c2.expiry === today.expiry) ? c2 : null };
  }
  return { today, prev: null };
}

/** high / low / close of a futures day (close = the last bar of the session) */
export function dayHlc(f) {
  const keys = Object.keys(f?.bars || {}).filter((k) => k >= "09:15" && k <= "15:30").sort();
  if (!keys.length) return null;
  const bars = keys.map((k) => f.bars[k]);
  return { high: Math.max(...bars.map((b) => b[1])), low: Math.min(...bars.map((b) => b[2])), close: bars[bars.length - 1][3] };
}
