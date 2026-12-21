/**
 * Gold (XAUUSD) data for the backtests, in the same interface as CloudflareData (same result shapes), so the strategies run
 * unchanged:
 *   day(date, code)   { holiday, spot: {hhmm: close}, CE: Map(strike -> bars), PE: Map(strike -> bars) }
 *   indexDay(date)    { hhmm: [o,h,l,c,ticks] } of the trading window
 *   indexDaily(f, t)  [{ date, close }]
 *
 * There are no options: CE and PE each hold ONE series that answers to any strike. CE = the gold price (BUY side). PE = its
 * mirror K - price (SELL side): it rises when gold falls, so a long trade on it earns what a short trade on gold earns. K is
 * twice the open of the day being tested (the same K for the previous days it asks for), which keeps the mirror near the gold
 * price level so percentage rules behave the same on both sides.
 * Only the bars inside the trading window are returned (marketSettings.windowStart ... windowEnd, UTC).
 */

import { BacktestError, addDays, isWeekend } from "./backtest.service.js";
import { forexDayBars } from "../marketdata/forexData.service.js";

const MIN_BARS = 10; // fewer minutes inside the window = the market was closed (holiday) or the data has a hole

/** a Map with one entry that answers get / has for ANY strike */
class OneSeries extends Map {
  constructor(key, bars) {
    super([[key, bars]]);
    this.only = bars;
  }
  get() {
    return this.only;
  }
  has() {
    return true;
  }
}

export class ForexData {
  constructor({ log, mk }) {
    this.log = log;
    this.mk = mk;
    this.calls = 0;
    this.mem = new Map();
    this.anchor = null; // { day, k }: the newest day asked for, its K is used for the days before it too
  }

  window(all) {
    const out = {};
    for (const [t, b] of Object.entries(all)) if (t >= this.mk.open && t <= this.mk.dataEnd) out[t] = b;
    return out;
  }

  /** one stored UTC day (cached) */
  async utcDay(day) {
    const key = `u${day}`;
    if (!this.mem.has(key)) {
      this.calls += 1;
      this.mem.set(key, await forexDayBars("xauusd", day));
    }
    return this.mem.get(key);
  }

  /** one day of the run's clock: the stored UTC bars shifted by the timezone, keyed by local HH:MM, inside the window */
  async bars(day) {
    const key = `w${day}`;
    if (!this.mem.has(key)) {
      const off = this.mk.tzOffset || 0;
      let all;
      if (!off) all = await this.utcDay(day);
      else {
        // local day D = UTC [D 00:00 - off, D 24:00 - off): the evening of one UTC day and the start of the next
        const earlier = off > 0 ? addDays(day, -1) : day;
        const later = off > 0 ? day : addDays(day, 1);
        const a = await this.utcDay(earlier);
        const b = await this.utcDay(later);
        all = {};
        const put = (src, shiftDays) => {
          for (const [t, bar] of Object.entries(src)) {
            const m = Number(t.slice(0, 2)) * 60 + Number(t.slice(3)) + shiftDays * 1440 + off;
            if (m < 0 || m >= 1440) continue;
            all[`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`] = bar;
          }
        };
        put(a, off > 0 ? -1 : 0);
        put(b, off > 0 ? 0 : 1);
      }
      this.mem.set(key, this.window(all));
    }
    return this.mem.get(key);
  }

  warm() {}

  async day(day) {
    if (isWeekend(day)) return { holiday: true };
    const bars = await this.bars(day);
    const keys = Object.keys(bars).sort();
    if (keys.length < MIN_BARS) return { holiday: true };
    if (!this.anchor || day > this.anchor.day) this.anchor = { day, k: Math.round(bars[keys[0]][0] * 2) };
    const K = this.anchor.k;
    const ck = `d${day}|${K}`;
    if (this.mem.has(ck)) return this.mem.get(ck);
    const spot = {};
    const mirror = {};
    for (const t of keys) {
      const [o, h, l, c, v] = bars[t];
      spot[t] = c;
      mirror[t] = [K - o, K - l, K - h, K - c, v];
    }
    const out = { holiday: false, market: "xauusd", spot, CE: new OneSeries(K, bars), PE: new OneSeries(K, mirror) };
    this.mem.set(ck, out);
    return out;
  }

  async indexDay(day) {
    if (isWeekend(day)) return {};
    const bars = await this.bars(day);
    return Object.keys(bars).length < MIN_BARS ? {} : bars;
  }

  async indexDaily(fromDate, toDate) {
    const out = [];
    for (let d = fromDate; d <= toDate; d = addDays(d, 1)) {
      if (isWeekend(d)) continue;
      const bars = await this.bars(d);
      const keys = Object.keys(bars).sort();
      if (keys.length >= MIN_BARS) out.push({ date: d, close: bars[keys.at(-1)][3] });
    }
    return out;
  }

  async futuresDay() {
    throw new BacktestError("Futures data is not available for gold", 400);
  }
}
