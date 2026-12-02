import * as service from "./marketData.service.js";
import { BacktestError } from "../backtest/backtest.service.js";

const fail = (res, err) => {
  const status = err instanceof BacktestError ? err.status : 500;
  if (status >= 500) console.error("[market-data]", err);
  res.status(status).json({ success: false, message: status >= 500 && !(err instanceof BacktestError) ? "Something went wrong" : err.message });
};

const wrap = (fn) => async (req, res) => {
  try {
    res.status(200).json(await fn(req));
  } catch (err) {
    fail(res, err);
  }
};

export const access = wrap(async (req) => ({ allowed: await service.getAccess(req.user.id) }));
export const indices = wrap(() => service.listIndices().then((list) => ({ indices: list })));
export const days = wrap((req) => service.tradingDays(req.params.index));
export const expiries = wrap((req) => service.listExpiries(req.params.index, req.query));
export const strikes = wrap((req) => service.listStrikes(req.params.index, req.params.expiry));
export const optionChart = wrap((req) =>
  service.optionChart(req.params.index, {
    expiry: req.query.expiry,
    strike: req.query.strike,
    leg: String(req.query.leg || "").toUpperCase(),
    clean: req.query.clean !== "0",
  })
);
export const indexChart = wrap((req) => service.indexChart(req.params.index, req.query.date));
export const indexDaily = wrap((req) => service.indexDaily(req.params.index, req.query));
export const indexDays = wrap((req) => service.indexChartDays(req.params.index, { to: req.query.to, count: req.query.count }));
