import * as service from "./forexData.service.js";
import { BacktestError } from "../backtest/backtest.service.js";

const fail = (res, err) => {
  const status = err instanceof BacktestError ? err.status : 500;
  if (status >= 500 && !(err instanceof BacktestError)) console.error("[forex-data]", err);
  res.status(status).json({ success: false, message: status >= 500 && !(err instanceof BacktestError) ? "Something went wrong" : err.message });
};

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

export const instruments = wrap(() => service.listForexInstruments().then((list) => ({ instruments: list })), 300);
/* a block that ends before the last stored minute never changes; the newest block can still grow */
export const bars = wrap((req) => service.forexBars(req.params.symbol, req.query), (o) => (o.candles.length && o.candles.at(-1)[0] < o.last - 86400000 ? 86400 : 60));
export const daily = wrap((req) => service.forexDaily(req.params.symbol, req.query), 300);
