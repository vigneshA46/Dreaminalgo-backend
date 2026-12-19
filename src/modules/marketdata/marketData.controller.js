import * as service from "./marketData.service.js";
import { BacktestError } from "../backtest/backtest.service.js";

const fail = (res, err) => {
  const status = err instanceof BacktestError ? err.status : 500;
  if (status >= 500) console.error("[market-data]", err);
  res.status(status).json({ success: false, message: status >= 500 && !(err instanceof BacktestError) ? "Something went wrong" : err.message });
};

/**
 * ttl (seconds) says how long the browser may reuse the answer without asking again; `private` keeps it out of shared caches.
 * Stored history never changes, so finished expiries and past days get a day; anything that can still grow gets 5 minutes.
 * Express adds an ETag, so an expired answer is revalidated with a cheap 304.
 */
const SHORT = 300;
const LONG = 86400;
const wrap = (fn, ttl = 0) => async (req, res) => {
  try {
    const out = await fn(req);
    const secs = typeof ttl === "function" ? ttl(out) : ttl;
    if (secs > 0) res.set("Cache-Control", `private, max-age=${secs}`);
    res.status(200).json(out);
  } catch (err) {
    fail(res, err);
  }
};

export const access = wrap(async (req) => {
  const f = await service.getAccessFlags(req.user.id);
  /* allowed = may open the Market Charts page at all; marketData = NIFTY / SENSEX data; forex = gold data */
  return { allowed: f.marketData || f.forex, marketData: f.marketData, forex: f.forex };
});
export const indices = wrap(() => service.listIndices().then((list) => ({ indices: list })));
export const days = wrap((req) => service.tradingDays(req.params.index), SHORT);
export const expiries = wrap((req) => service.listExpiries(req.params.index, req.query), (o) => (o.search && !o.search.ready ? 0 : SHORT));
export const strikes = wrap((req) => service.listStrikes(req.params.index, req.params.expiry), (o) => (o.expiry === "current" ? SHORT : LONG));
export const optionChart = wrap((req) =>
  service.optionChart(req.params.index, {
    expiry: req.query.expiry,
    strike: req.query.strike,
    leg: String(req.query.leg || "").toUpperCase(),
    clean: req.query.clean !== "0",
  }),
  (o) => (o.expiry === "current" ? SHORT : LONG)
);
export const indexChart = wrap((req) => service.indexChart(req.params.index, req.query.date), (o) => (o.date < o.last ? LONG : SHORT));
export const indexDaily = wrap((req) => service.indexDaily(req.params.index, req.query), SHORT);
export const indexDays = wrap((req) => service.indexChartDays(req.params.index, { to: req.query.to, count: req.query.count }), (o) => (o.days.length && o.days.at(-1).date < o.last ? LONG : SHORT));
