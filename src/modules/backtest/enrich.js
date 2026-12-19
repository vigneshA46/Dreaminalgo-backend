/**
 * Per-trade and per-day detail for the analysis, recorded once per simulated day from the option bars the run
 * already holds. Nothing here changes a trade, its price or its P&L: it only adds observations.
 *
 *   trade.ex = { mae, mfe, tm, hold, spot, mny, d5, d15, d30, pk }
 *     mae   worst unrealised P&L during the trade (Rs, 0 or negative)   mfe  best unrealised P&L (Rs, 0 or positive)
 *     tm    minutes from entry to the best point                          hold minutes from entry to exit
 *     spot  NIFTY at the entry minute                                     mny  moneyness in strike steps (+ = in the money)
 *     d5 / d15 / d30  where the option closed 5 / 15 / 30 minutes after the exit, against the exit price (Rs, + = kept rising)
 *     pk    best price reached in the 30 minutes after the exit, against the exit price (Rs)
 *   day.mkt   = { o, h, l, c } of NIFTY (1-minute closes of the option feed), day.intra = { peak, trough } of the day's
 *   running P&L (closed trades + open trades marked at each minute's close), both rounded.
 *
 * Bars are 1-minute, so inside a minute the order of high and low is not known: a trade's best and worst points use the
 * whole of its entry and exit minutes, then are clamped so they never sit inside the realised result.
 */

let LOT = 65;
const STEP = 50;

const toMin = (t) => {
  const [h, m] = String(t || "").split(":").map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
};
const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const r2 = (x) => Math.round(x * 100) / 100;
let OPEN = 9 * 60 + 15;
let LAST = 15 * 60 + 29;

/** the value of the bar map at a minute, or the latest earlier one (null before the first bar) */
const closeAt = (bars, min) => {
  for (let m = Math.min(min, LAST); m >= OPEN; m--) {
    const b = bars[hhmm(m)];
    if (b) return b[3];
  }
  return null;
};

export function enrichDay(out, options, mk) {
  try {
    // the clock and contract of the market (gold: its trading window); the default is NIFTY
    LOT = mk?.lotSize || 65;
    OPEN = toMin(mk?.open || "09:15");
    LAST = toMin(mk?.dataEnd || "15:29");
    if (!options || options.holiday) return;
    const spot = options.spot || {};
    const spotAt = (min) => {
      for (let m = Math.min(min, LAST); m >= OPEN; m--) if (spot[hhmm(m)]) return spot[hhmm(m)];
      return null;
    };

    // ----- per trade -----
    const marks = []; // for the day's running P&L
    for (const t of out.trades || []) {
      const bars = options[t.side]?.get(Number(t.strike));
      const carried = !!t.entryDate && !!out.date && t.entryDate !== out.date; // held from an earlier day
      const eMin = carried ? OPEN : toMin(t.entryTime);
      const xMin = toMin(t.exitTime);
      const entry = Number(t.entryPrice);
      const exit = Number(t.exitPrice);
      const qty = Number(t.quantity) || LOT * (Number(t.lot) || 1);
      if (!bars || eMin === null || xMin === null || !Number.isFinite(entry) || !Number.isFinite(exit)) continue;

      const sg = t.dir === -1 ? -1 : 1; // -1: a sold (short) option, the P&L runs the other way
      let hi = Math.max(entry, exit);
      let lo = Math.min(entry, exit);
      let hiAt = exit >= entry ? xMin : eMin;
      let loAt = exit <= entry ? xMin : eMin;
      for (let m = eMin; m <= xMin; m++) {
        const b = bars[hhmm(m)];
        if (!b) continue;
        if (b[1] > hi) {
          hi = b[1];
          hiAt = m;
        }
        if (b[2] < lo) {
          lo = b[2];
          loAt = m;
        }
      }
      const s = spotAt(eMin);
      let mny = null;
      if (s) {
        const atm = Math.round(s / STEP) * STEP;
        mny = t.side === "CE" ? (atm - Number(t.strike)) / STEP : (Number(t.strike) - atm) / STEP;
      }
      // after the exit: where it closed 5 / 15 / 30 minutes later, and the best price in those 30 minutes
      const after = (n) => {
        const m = xMin + n;
        if (m > LAST) return null;
        const c = closeAt(bars, m);
        return c === null ? null : r2(sg * (c - exit) * qty);
      };
      let pk = null; // the best price for the position (highest for a buy, lowest for a sell)
      for (let m = xMin + 1; m <= Math.min(xMin + 30, LAST); m++) {
        const b = bars[hhmm(m)];
        if (!b) continue;
        const v = sg === 1 ? b[1] : b[2];
        if (pk === null || (sg === 1 ? v > pk : v < pk)) pk = v;
      }
      marks.push({ bars, eMin, xMin, entry, qty, sg, pnl: Number(t.pnl) || 0 });
      if (carried) continue; // best / worst / holding time would only cover today
      t.ex = {
        mae: r2(sg === 1 ? (lo - entry) * qty : (entry - hi) * qty),
        mfe: r2(sg === 1 ? (hi - entry) * qty : (entry - lo) * qty),
        tm: (sg === 1 ? hiAt : loAt) - eMin,
        hold: xMin - eMin,
        spot: s,
        mny,
        d5: after(5),
        d15: after(15),
        d30: after(30),
        pk: pk === null ? null : r2(sg * (pk - exit) * qty),
      };
    }

    // ----- the day: NIFTY and the running P&L -----
    const sp = Object.keys(spot).filter((k) => k >= hhmm(OPEN) && k <= hhmm(LAST)).sort().map((k) => Number(spot[k])).filter(Number.isFinite);
    if (sp.length) out.mkt = { o: r2(sp[0]), h: r2(Math.max(...sp)), l: r2(Math.min(...sp)), c: r2(sp[sp.length - 1]) };

    if (marks.length) {
      let peak = 0;
      let trough = 0;
      for (let m = OPEN; m <= LAST; m++) {
        let run = 0;
        for (const k of marks) {
          if (m >= k.xMin) run += k.pnl;
          else if (m >= k.eMin) {
            const c = closeAt(k.bars, m);
            if (c !== null) run += k.sg * (c - k.entry) * k.qty;
          }
        }
        if (run > peak) peak = run;
        if (run < trough) trough = run;
      }
      const fin = Number(out.dayPnl) || 0;
      out.intra = { peak: r2(Math.max(peak, fin)), trough: r2(Math.min(trough, fin)) };
    } else {
      out.intra = { peak: 0, trough: 0 };
    }
  } catch (err) {
    console.error("[backtest-enrich]", err.message);
  }
}
