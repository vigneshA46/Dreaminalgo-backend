/**
 * Shared day MTM target / day SL (points or rupees) and the option-gap switch for the option strategies that trade two
 * legs (CE + PE) with one lot each. The sim keeps `legs` (each with position, entryPrice, ltp, lot, pts, pnl).
 *
 *   points : price points added over both legs (lots not counted)
 *   rupees : price x quantity over both legs
 * The limit fills at its level (the sims put a tick there while walking a bar), or at the open when the price gaps through.
 */

import { BacktestError, LOTSIZE } from "./backtest.service.js";

export const DAY_LIMIT_DEFAULTS = {
  limitUnit: "points",
  dayTarget: { enabled: false, value: 20 },
  daySl: { enabled: false, value: 20 },
  gapShift: false,
};

/** options -> { limitUnit, dayTarget (number | null), daySl, gapShift }; collects messages into `errors` */
export function parseDayLimits(raw, errors) {
  const o = raw && typeof raw === "object" ? raw : {};
  const limitUnit = o.limitUnit === undefined ? DAY_LIMIT_DEFAULTS.limitUnit : String(o.limitUnit).toLowerCase();
  if (!["points", "rupees"].includes(limitUnit)) errors.push("options.limitUnit must be points or rupees");
  const one = (name) => {
    const v = o[name] === undefined ? DAY_LIMIT_DEFAULTS[name] : o[name];
    if (!v || typeof v !== "object" || typeof v.enabled !== "boolean") {
      errors.push(`options.${name} must be { enabled: true | false, value: amount }`);
      return null;
    }
    if (!v.enabled) return null;
    const value = Number(v.value);
    if (!Number.isFinite(value) || value <= 0) {
      errors.push(`options.${name}.value must be an amount above 0 when enabled`);
      return null;
    }
    return value;
  };
  const dayTarget = one("dayTarget");
  const daySl = one("daySl");
  const gapShift = o.gapShift === undefined ? DAY_LIMIT_DEFAULTS.gapShift : o.gapShift;
  if (typeof gapShift !== "boolean") errors.push("options.gapShift must be true or false");
  return { limitUnit, dayTarget, daySl, gapShift };
}

/** parse + throw 400 (for the validate hooks) */
export function dayLimitRules(raw) {
  const errors = [];
  const r = parseDayLimits(raw, errors);
  if (errors.length) throw new BacktestError("Invalid options", 400, errors);
  return r;
}

// leg.dir = -1 for a sold (short) option: it gains when the price falls
const dirOf = (leg) => (leg.dir === -1 ? -1 : 1);
const unitsOf = (rules, leg, price) => dirOf(leg) * (rules.limitUnit === "points" ? price - leg.entryPrice : (price - leg.entryPrice) * (rules.lotSize ?? LOTSIZE) * leg.lot);
const running = (rules, leg) => (leg.position ? unitsOf(rules, leg, leg.ltp) : 0);
const realized = (rules, leg) => (rules.limitUnit === "points" ? leg.pts : leg.pnl);

/** combined CE + PE result so far today (realized + running), in the limit unit */
export const dayTotal = (rules, legs) => realized(rules, legs.CE) + realized(rules, legs.PE) + running(rules, legs.CE) + running(rules, legs.PE);

export const limitLabel = (rules, v) => (rules.limitUnit === "points" ? `${v} pts` : rules.moneySymbol ? `${rules.moneySymbol}${v}` : `Rs ${v}`);

/** null, or { kind, reason } when the combined result has reached the day target / day SL */
export function limitHit(rules, legs) {
  const tol = rules.limitUnit === "points" ? 0.001 : 0.1; // injected level prices are rounded to 4 decimals
  const total = dayTotal(rules, legs);
  if (rules.daySl !== null && total <= -rules.daySl + tol) return { kind: "DAY_SL", reason: `MTM -${limitLabel(rules, rules.daySl)}`, total };
  if (rules.dayTarget !== null && total >= rules.dayTarget - tol) return { kind: "DAY_TARGET", reason: `MTM +${limitLabel(rules, rules.dayTarget)}`, total };
  return null;
}

/** option prices of `leg` at which a day limit would trigger (a tick is put there while walking a bar) */
export function limitLevels(rules, legs, leg) {
  if (!leg.position || (rules.dayTarget === null && rules.daySl === null)) return [];
  const other = legs[leg.name === "CE" ? "PE" : "CE"];
  const rest = realized(rules, legs.CE) + realized(rules, legs.PE) + running(rules, other);
  const f = rules.limitUnit === "points" ? 1 : (rules.lotSize ?? LOTSIZE) * leg.lot;
  const out = [];
  const d = dirOf(leg);
  if (rules.dayTarget !== null) out.push(leg.entryPrice + (d * (rules.dayTarget - rest)) / f);
  if (rules.daySl !== null) out.push(leg.entryPrice + (d * (-rules.daySl - rest)) / f);
  return out;
}

/** rules -> the params block fields */
export function limitParams(rules) {
  const word = rules.limitUnit === "points" ? "points" : rules.moneySymbol === "$" ? "dollars" : "rupees";
  return {
    limitUnit: rules.limitUnit,
    dayTargetLimit: rules.dayTarget === null ? false : `${rules.dayTarget} ${word}`,
    daySlLimit: rules.daySl === null ? false : `${rules.daySl} ${word}`,
    gapShift: rules.gapShift ? "levels moved by the option's gap (09:15 open minus the previous close of the same strike)" : false,
    ...(rules.limitUnit === "rupees" ? { dayTarget: rules.dayTarget ?? undefined, dayMaxLoss: rules.daySl === null ? undefined : -rules.daySl } : {}),
  };
}
