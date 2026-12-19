/**
 * Support / resistance levels from swing pivots of the NIFTY index on 4H and 1H candles
 * (a port of the "Dreamin - Historical Reversal MTF" TradingView indicator, without the drawing).
 *
 *  - candles are the exchange session candles of TradingView on NSE: 1H = 09:15, 10:15 ... 15:15 (the last one is 15 min),
 *    4H = 09:15 - 13:15 and 13:15 - 15:30; they run across days without a break
 *  - a pivot is a swing high / low of the chosen source (close, or high / low) with `left` weaker candles before it and
 *    `right` after it; it is only KNOWN when the `right`-th candle after it has closed (availableAt) - never earlier
 *  - the zig-zag state of the indicator: a pivot is valid when it is at least `minSwing` points away from the last
 *    pivot, and major when it is at least `major` points away (the first pivot is always valid, never major)
 *  - the state starts at the first candle that is loaded, so a level only depends on the data since that start
 */

import { minutesBetween } from "./backtest.service.js";

const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

export const LEVEL_TFS = ["4H", "1H"];

/** one day of 1-min bars { hhmm: [o,h,l,c] } -> session candles of the timeframe */
export function sessionCandles(bars, tf, date, mk = null) {
  const out = [];
  // NIFTY: the NSE session (09:15 - 15:30). Gold: your trading window, 1H candles from its start and 4H candles likewise
  const open = mk?.gold ? toMin(mk.open) : 555;
  const last = mk?.gold ? mk.dataEnd : "15:29";
  const close = mk?.gold ? toMin(mk.dataEnd) + 1 : 930;
  for (const hhmm of minutesBetween(mk?.gold ? mk.open : "09:15", last)) {
    const b = bars?.[hhmm];
    if (!b) continue;
    const m = toMin(hhmm);
    let k;
    let start;
    let end;
    if (mk?.gold) {
      const size = tf === "1H" ? 60 : 240;
      k = Math.floor((m - open) / size);
      start = open + k * size;
      end = Math.min(start + size, close);
    } else if (tf === "1H") {
      k = Math.floor((m - 555) / 60);
      start = 555 + k * 60;
      end = Math.min(start + 60, 930);
    } else {
      k = m < 795 ? 0 : 1; // 13:15
      start = k === 0 ? 555 : 795;
      end = k === 0 ? 795 : 930;
    }
    let c = out[out.length - 1];
    if (!c || c.k !== k) {
      c = { k, date, start: toHHMM(start), end: toHHMM(end), open: b[0], high: b[1], low: b[2], close: b[3] };
      out.push(c);
    } else {
      c.high = Math.max(c.high, b[1]);
      c.low = Math.min(c.low, b[2]);
      c.close = b[3];
    }
  }
  return out;
}

/**
 * pivots of a candle series (oldest first), in the order the indicator finds them.
 * opts: { left, right, source: "close" | "wick", minSwing, major }
 * returns [{ price, kind: "high" | "low", major, tf, date, time, availableAt }]
 */
export function findPivots(candles, tf, opts) {
  const { left, right, source, minSwing, major } = opts;
  const hi = candles.map((c) => (source === "wick" ? c.high : c.close));
  const lo = candles.map((c) => (source === "wick" ? c.low : c.close));
  const out = [];
  let lastPrice = null;
  let lastType = 0;
  for (let t = left + right; t < candles.length; t++) {
    const i = t - right;
    const avail = `${candles[t].date} ${candles[t].end}`;
    let isHigh = true;
    let isLow = true;
    for (let j = 1; j <= left; j++) {
      if (!(hi[i] >= hi[i - j])) isHigh = false;
      if (!(lo[i] <= lo[i - j])) isLow = false;
    }
    for (let j = 1; j <= right; j++) {
      if (!(hi[i] > hi[i + j])) isHigh = false;
      if (!(lo[i] < lo[i + j])) isLow = false;
    }
    if (isHigh) {
      const price = hi[i];
      const movement = lastPrice === null ? null : Math.abs(price - lastPrice);
      const valid = movement === null || movement >= minSwing;
      const isMajor = movement !== null && movement >= major;
      if (valid) out.push({ price, kind: "high", major: isMajor, tf, date: candles[i].date, time: `${candles[i].date} ${candles[i].start}`, availableAt: avail });
      if (lastType !== 1 || lastPrice === null || price > lastPrice) {
        lastPrice = price;
        lastType = 1;
      }
    }
    if (isLow) {
      const price = lo[i];
      const movement = lastPrice === null ? null : Math.abs(price - lastPrice);
      const valid = movement === null || movement >= minSwing;
      const isMajor = movement !== null && movement >= major;
      if (valid) out.push({ price, kind: "low", major: isMajor, tf, date: candles[i].date, time: `${candles[i].date} ${candles[i].start}`, availableAt: avail });
      if (lastType !== -1 || lastPrice === null || price < lastPrice) {
        lastPrice = price;
        lastType = -1;
      }
    }
  }
  return out;
}

/** pivots within `merge` points of the lowest one of a group become one level: { price, pivots, tfs: ["4H", "1H"], majors } */
export function mergeLevels(pivots, merge) {
  const sorted = [...pivots].sort((a, b) => a.price - b.price);
  const out = [];
  let group = [];
  const close = () => {
    if (!group.length) return;
    const price = Math.round((group.reduce((s, p) => s + p.price, 0) / group.length) * 100) / 100;
    out.push({ price, pivots: group.length, tfs: LEVEL_TFS.filter((tf) => group.some((p) => p.tf === tf)), majors: group.filter((p) => p.major).length });
    group = [];
  };
  for (const p of sorted) {
    if (group.length && p.price - group[0].price > merge) close();
    group.push(p);
  }
  close();
  return out;
}
