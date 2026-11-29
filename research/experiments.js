/**
 * Phase 3 experiments: lists of { label, params } run by sweep.js. Params override engine.js DEFAULTS.
 * One-factor-at-a-time grids first (so each effect is visible on its own); combinations come in Phase 4.
 */
import { DEFAULTS } from "./engine.js";

const L = (label, params = {}) => ({ label, params });
const off = (v) => (v === null ? "off" : v);
const band = (t) => ({ targetLtp: t, rollLower: Math.round(t * 0.944), rollUpper: Math.round(t * 1.556) });

export const EXPERIMENTS = {
  // timeframe x day stop loss x day profit target (the three inputs of the strategy screen)
  tf_limits: () => {
    const out = [];
    for (const tf of [1, 3, 5, 15])
      for (const daySl of [null, 8000, 13000, 20000])
        for (const dayTarget of [null, 5000, 10000, 15000]) out.push(L(`tf${tf} SL${off(daySl)} T${off(dayTarget)}`, { tf, daySl, dayTarget }));
    return out;
  },

  // lot ladder: base lots, +1 lot every N-th stop loss in a row, max lots
  ladder: () => {
    const out = [];
    for (const baseLot of [1, 2, 3]) {
      out.push(L(`base${baseLot} flat`, { baseLot, lotStep: Infinity }));
      for (const lotStep of [1, 2, 3])
        for (const maxLot of [4, 6, 8, 15]) out.push(L(`base${baseLot} step${lotStep} max${maxLot}`, { baseLot, lotStep, maxLot }));
    }
    return out;
  },

  // cumulative side target (points x 65), first target and increment
  target: () =>
    [[25, 25], [35, 35], [50, 50], [75, 75], [100, 100], [150, 150], [200, 200], [50, 25], [50, 100], [25, 50], [100, 50]].map(([s, t]) =>
      L(`first${s} step${t}`, { sideStart: s, sideStep: t })
    ),

  // entry / stop mechanics
  entries: () => [
    L("both entries (production)"),
    L("tick only", { candleEntry: false }),
    L("candle only", { tickEntry: null }),
    ...[6, 8, 10, 15, 20, 25, 30].map((p) => L(`tick +${p}`, { tickEntry: p })),
    ...[0, 4, 12, 16, 20].map((b) => L(`tick SL -${b}`, { slBuffer: b })),
    L("no candle SL", { candleSl: false }),
    L("tick only + no candle SL", { candleEntry: false, candleSl: false }),
    L("tick only +20", { candleEntry: false, tickEntry: 20 }),
    L("tick only +20, SL -12", { candleEntry: false, tickEntry: 20, slBuffer: 12 }),
  ],

  // time windows for new entries (exits and the 15:14 square off unchanged)
  timewin: () => [
    L("production 09:17-15:14"),
    ...["09:30", "09:45", "10:00", "10:30"].map((s) => L(`start ${s}`, { entryStart: s })),
    ...["13:00", "13:30", "14:00", "14:30"].map((e) => L(`end ${e}`, { entryEnd: e })),
    L("09:30-14:30", { entryStart: "09:30", entryEnd: "14:30" }),
    L("09:45-14:00", { entryStart: "09:45", entryEnd: "14:00" }),
    L("10:00-14:30", { entryStart: "10:00", entryEnd: "14:30" }),
  ],

  // stress tests of the main findings: adverse intrabar path and slippage (points per fill)
  robust: () => {
    const sets = [
      ["production", {}],
      ["tick SL -0", { slBuffer: 0 }],
      ["tick +6", { tickEntry: 6 }],
      ["tick SL-0 +6", { slBuffer: 0, tickEntry: 6 }],
      ["tf5", { tf: 5 }],
      ["base3 flat", { baseLot: 3, lotStep: Infinity }],
      ["tick only no cSL", { candleEntry: false, candleSl: false }],
    ];
    const out = [];
    for (const [name, p] of sets)
      for (const pathMode of ["prod", "pess"])
        for (const slip of [0, 0.5, 1]) out.push(L(`${name} | ${pathMode} slip${slip}`, { ...p, pathMode, slip }));
    return out;
  },

  // Phase 4: candidates x 4 stress scenarios, see PHASE4_PLAN.md (labels are "<candidate> || <scenario>")
  phase4: () => {
    const T = { candleEntry: false, candleSl: false }; // TOCS: tick-only entries, no candle stop
    const cands = [
      ["production", {}],
      ["TOCS", T],
      ["tf5", { tf: 5 }],
      ["tf5 no candle SL", { tf: 5, candleSl: false }],
      ["tick only (candle SL)", { candleEntry: false }],
      ["TOCS flat2", { ...T, lotStep: Infinity }],
      ["TOCS flat3", { ...T, baseLot: 3, lotStep: Infinity }],
      ["TOCS day SL 20k", { ...T, daySl: 20000 }],
      ["TOCS day SL off", { ...T, daySl: null }],
      ["TOCS cooldown 5", { ...T, cooldown: 5 }],
      ["TOCS cooldown 10", { ...T, cooldown: 10 }],
      ["TOCS max4/side", { ...T, maxTrades: 4 }],
      ["TOCS max6/side", { ...T, maxTrades: 6 }],
      ["TOCS entry +16", { ...T, tickEntry: 16 }],
      ["TOCS entry +20", { ...T, tickEntry: 20 }],
      ["TOCS SL buffer 12", { ...T, slBuffer: 12 }],
      ["TOCS trail 20/10", { ...T, trailAfter: 20, trailGap: 10 }],
      ["TOCS trail 30/15", { ...T, trailAfter: 30, trailGap: 15 }],
      ["TOCS trail 15/8", { ...T, trailAfter: 15, trailGap: 8 }],
      ["COMBO1 TOCS cd5 daySL20k", { ...T, cooldown: 5, daySl: 20000 }],
      ["COMBO2 TOCS flat3 cd5", { ...T, baseLot: 3, lotStep: Infinity, cooldown: 5 }],
      ["COMBO3 TOCS trail20/10 cd5", { ...T, trailAfter: 20, trailGap: 10, cooldown: 5 }],
    ];
    const sc = [["A", { pathMode: "prod", slip: 0 }], ["B", { pathMode: "prod", slip: 0.5 }], ["C", { pathMode: "pess", slip: 0 }], ["D", { pathMode: "prod", slip: 1 }]];
    return cands.flatMap(([n, p]) => sc.map(([k, q]) => L(`${n} || ${k}`, { ...p, ...q })));
  },

  // which option price to trade (strike distance); roll band scaled in proportion
  strike: () => [100, 130, 150, 180, 220, 260, 320].map((t) => L(`strike ~Rs${t}`, band(t))),
};

export const baseParams = DEFAULTS;
