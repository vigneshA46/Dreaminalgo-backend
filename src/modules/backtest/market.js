/**
 * MARKET PROFILE of a backtest run: which market the strategies trade and the clock / contract numbers they use.
 *
 * Every strategy reads its times, contract size and money format from the profile (`ctx.market`) instead of constants, so the
 * same strategy code runs on NIFTY options and on gold (XAUUSD). The request picks the market:
 *   { market: "xauusd", marketSettings: { windowStart: "07:00", windowEnd: "20:00", lots: 0.1, spread: { enabled, value } } }
 * `market` left out = NIFTY, exactly as before.
 *
 * Gold has no options. The data adapter (forexBacktestData.js) hands the strategies one price series in the shape of an option
 * chain: the CE leg is the gold price (a long trade = BUY) and the PE leg is its mirror (a trade on it = SELL), so every
 * "price rises = profit" rule works for both directions unchanged.
 */

import pool from "../../config/db.js";
import { BacktestError } from "./backtest.service.js";
import { forexRange } from "../marketdata/forexData.service.js";

const OUNCES_PER_LOT = 100; // 1 standard lot of gold = 100 oz, so $1 of price = $100 per lot
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const toHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export const NIFTY_MARKET = Object.freeze({
  key: "nifty",
  gold: false,
  label: "NIFTY",
  open: "09:15",
  select: "09:16",
  tradeEnd: "15:14",
  dataEnd: "15:29",
  lotSize: 65,
  lots: null, // each strategy keeps its own lot logic
  currency: "INR",
  symbol: "₹",
  spread: 0,
});

/** markets a request may name; `needs` = the user flag (users.isforexallowed) */
export const MARKET_KEYS = ["nifty", "xauusd"];

/** body.market + body.marketSettings -> the profile; pushes messages into `errors` */
export function parseMarket(body, errors) {
  const key = body?.market === undefined || body.market === null || body.market === "" ? "nifty" : String(body.market).toLowerCase();
  if (key === "nifty") return NIFTY_MARKET;
  if (key !== "xauusd") {
    errors.push(`market must be one of ${MARKET_KEYS.join(", ")}`);
    return NIFTY_MARKET;
  }
  const s = body.marketSettings && typeof body.marketSettings === "object" ? body.marketSettings : {};
  const start = s.windowStart;
  const end = s.windowEnd;
  if (typeof start !== "string" || !HHMM.test(start)) errors.push("marketSettings.windowStart is required as HH:MM (UTC)");
  if (typeof end !== "string" || !HHMM.test(end)) errors.push("marketSettings.windowEnd is required as HH:MM (UTC)");
  if (HHMM.test(start || "") && HHMM.test(end || "")) {
    if (toMin(end) - toMin(start) < 30) errors.push("the trading window must be at least 30 minutes (windowEnd after windowStart, same UTC day)");
  }
  const lots = s.lots === undefined ? 0.1 : Number(s.lots);
  if (!Number.isFinite(lots) || lots < 0.01 || lots > 100 || Math.abs(lots * 100 - Math.round(lots * 100)) > 1e-9) errors.push("marketSettings.lots must be from 0.01 to 100 in steps of 0.01");
  const sp = s.spread === undefined ? { enabled: false } : s.spread;
  let spread = 0;
  if (!sp || typeof sp !== "object" || typeof sp.enabled !== "boolean") errors.push("marketSettings.spread must be { enabled: true | false, value: points }");
  else if (sp.enabled) {
    spread = Number(sp.value);
    if (!Number.isFinite(spread) || spread < 0 || spread > 100) errors.push("marketSettings.spread.value must be from 0 to 100 (price points per trade)");
  }
  if (errors.length) return NIFTY_MARKET;
  return Object.freeze({
    key: "xauusd",
    gold: true,
    label: "Gold (XAUUSD)",
    open: start,
    select: toHHMM(toMin(start) + 1),
    tradeEnd: end,
    dataEnd: end,
    lotSize: OUNCES_PER_LOT,
    lots,
    currency: "USD",
    symbol: "$",
    spread, // price points paid on every trade (the broker's spread), 0 = off
  });
}

/** money text in the currency of the market: ₹1,23,456 / $1,234 */
export const money = (x, mk = NIFTY_MARKET) => {
  const n = Math.abs(Math.round(x)); // same rounding as the old NIFTY text
  return `${x < 0 ? "-" : ""}${mk.symbol}${n.toLocaleString(mk.gold ? "en-US" : "en-IN")}`;
};

/** the spread cost of one trade in money: points x contract size x lots (0 when the spread is off) */
export const spreadCost = (mk, lots) => (mk.spread > 0 ? mk.spread * mk.lotSize * lots : 0);

/** minutes of the window, "HH:MM" -> index; strategies anchor their candles at mk.open */
export const minutesOf = toMin;

/** only users with the forex flag (users.isforexallowed) may run a non-NIFTY market; a super admin always may */
export async function assertMarketAllowed(input, key, req, strategies) {
  const mk = input.mk;
  if (!mk?.gold) return;
  const strategy = strategies?.[key];
  if (strategy && !(strategy.markets || ["nifty"]).includes(mk.key)) {
    throw new BacktestError("This strategy is not available on this market yet", 400, [`${strategy.title || key} cannot run on ${mk.label} yet`]);
  }
  if (req?.user?.role === "superadmin") return;
  const { rows } = await pool.query("SELECT isforexallowed FROM users WHERE id = $1", [req?.user?.id]);
  if (!rows[0]?.isforexallowed) throw new BacktestError("Forex backtests are not enabled for this account", 400);
}

/** the dates a run may use: the Cloudflare NIFTY data, or the stored gold bars */
export async function assertForexRange(input) {
  const { from, to } = await forexRange("xauusd");
  if (!from) throw new BacktestError("Gold data is not available yet", 503);
  const first = new Date(Date.parse(`${from}T00:00:00Z`) + 4 * 86400000).toISOString().slice(0, 10); // a few days of warm-up / previous session
  if (input.fromDate < first || input.toDate > to) throw new BacktestError("Dates are outside the stored gold data", 400, [`Gold data is available from ${first} to ${to}`]);
}
