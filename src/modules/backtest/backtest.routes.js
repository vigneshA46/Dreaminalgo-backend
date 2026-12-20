import express from "express";
import authenticate from "../../middlewares/authenticate.js";
import authorize from "../../middlewares/authorize.js";
import { pivotOptionBuyingCum, niftyOptionPivotBuffer, niftyOptionPivotFixedTarget, niftyOptionLevelBreakout, niftyHourlyRangeTouch, niftyHourlyRangeTouch1m, niftyHourlyRangeTouchCustom, niftyHourlyOpenCloseTouch, startHourlyOpenCloseJob, cloudflareRangeHandler, niftyBearishBreakoutOptionBuying, niftyHullMaOptionBuying, niftyEmaCrossoverRetest, niftyEmaSupertrend, niftyEmaSupertrendRejection, niftySupertrendEmaBuying1min, startSupertrendEma1minJob, startPivotCumJob, rangeTracingStrategy, startRangeTracingJob, niftySupertrendOptionBuying, startSupertrendStrategyJob, niftyHeikinAshiOptionBuying, startHeikinAshiJob, multiIndicatorHolding, startMultiIndicatorJob, niftyGannLevels, startGannLevelsJob, niftyVasLevels, startVasLevelsJob, niftyReversalLevelsOptionBuying, startReversalLevelsJob, niftySdFibBuyAboveSt, startSdFibJob, niftyFuturesPivotVwap, startFuturesPivotVwapJob, niftyFirstCandleLine, startFirstCandleLineJob, startPivotBufferJob, startPivotFixedTargetJob, startHourlyRangeJob, startHourlyRange1mJob, startBearishBreakoutJob, niftyRsiEmaCrossover, startRsiEmaJob, niftyRangeLinesSelling, startRangeLinesJob, startLevelBreakoutJob, startHourlyCustomJob, startHullMaJob, startEmaRetestJob, startEmaSupertrendJob, startEmaRejectionJob, getBacktestJob, getBacktestJobCharts, cancelBacktestJob } from "./backtest.controller.js";

const router = express.Router();

// data from the Cloudflare copy needs no Dhan login, so it is only for a logged-in super admin here
// (users go through /api/backtest-access with their own Cloudflare permission)
router.use((req, res, next) => {
  const gold = !!req.body?.market && String(req.body.market).toLowerCase() !== "nifty"; // other markets use the stored data too
  if (req.method !== "POST" || (req.body?.dataSource !== "cloudflare" && !gold)) return next();
  authenticate(req, res, (err) => (err ? next(err) : authorize("superadmin")(req, res, next)));
});
router.get("/cloudflare-range", authenticate, authorize("superadmin"), cloudflareRangeHandler);

// RUN BACKTEST — body: { clientId, accessToken, fromDate, toDate, includeEvents?, options? (custom strategies) }
router.post("/pivot_option_buying_cum", pivotOptionBuyingCum);
router.post("/range_tracing_strategy", rangeTracingStrategy);
router.post("/nifty_supertrend_option_buying", niftySupertrendOptionBuying);
router.post("/nifty_heikin_ashi_option_buying", niftyHeikinAshiOptionBuying);
router.post("/multi_indicator_holding_strategy", multiIndicatorHolding);
router.post("/nifty_gann_levels_strategy", niftyGannLevels);
router.post("/nifty_vas_levels_strategy", niftyVasLevels);
router.post("/nifty_reversal_levels_option_buying", niftyReversalLevelsOptionBuying);
router.post("/nifty_option_pivot_buffer", niftyOptionPivotBuffer);
router.post("/nifty_option_pivot_fixed_target", niftyOptionPivotFixedTarget);
router.post("/nifty_option_level_breakout", niftyOptionLevelBreakout);
router.post("/nifty_hourly_range_touch", niftyHourlyRangeTouch);
router.post("/nifty_hourly_range_touch_1m", niftyHourlyRangeTouch1m);
router.post("/nifty_hourly_range_touch_custom", niftyHourlyRangeTouchCustom);
router.post("/nifty_hourly_open_close_touch", niftyHourlyOpenCloseTouch);
router.post("/nifty_first_candle_line_option_buying", niftyFirstCandleLine);
router.post("/nifty_rsi_ema_crossover_option_buying", niftyRsiEmaCrossover);
router.post("/nifty_range_lines_option_selling", niftyRangeLinesSelling);
router.post("/nifty_futures_pivot_vwap_option_buying", niftyFuturesPivotVwap);
router.post("/nifty_bearish_breakout_option_buying", niftyBearishBreakoutOptionBuying);
router.post("/nifty_hull_ma_option_buying", niftyHullMaOptionBuying);
router.post("/nifty_ema_crossover_retest_option_buying", niftyEmaCrossoverRetest);
router.post("/nifty_ema_supertrend_option_buying", niftyEmaSupertrend);
router.post("/nifty_ema_supertrend_rejection_option_buying", niftyEmaSupertrendRejection);
router.post("/nifty_supertrend_ema_buying_1min", niftySupertrendEmaBuying1min);
router.post("/nifty_sd_fib_buy_above_st", niftySdFibBuyAboveSt);

// BACKGROUND RANGE RUN (custom hourly strategy): start -> poll -> (cancel)
router.post("/nifty_hourly_range_touch_custom/start", startHourlyCustomJob);
router.post("/nifty_hourly_open_close_touch/start", startHourlyOpenCloseJob);
router.post("/nifty_first_candle_line_option_buying/start", startFirstCandleLineJob);
router.post("/nifty_option_pivot_buffer/start", startPivotBufferJob);
router.post("/nifty_option_pivot_fixed_target/start", startPivotFixedTargetJob);
router.post("/nifty_hourly_range_touch/start", startHourlyRangeJob);
router.post("/nifty_hourly_range_touch_1m/start", startHourlyRange1mJob);
router.post("/nifty_bearish_breakout_option_buying/start", startBearishBreakoutJob);
router.post("/nifty_rsi_ema_crossover_option_buying/start", startRsiEmaJob);
router.post("/nifty_range_lines_option_selling/start", startRangeLinesJob);
router.post("/nifty_futures_pivot_vwap_option_buying/start", startFuturesPivotVwapJob);
router.post("/nifty_hull_ma_option_buying/start", startHullMaJob);
router.post("/nifty_ema_crossover_retest_option_buying/start", startEmaRetestJob);
router.post("/nifty_ema_supertrend_option_buying/start", startEmaSupertrendJob);
router.post("/nifty_ema_supertrend_rejection_option_buying/start", startEmaRejectionJob);
router.post("/nifty_supertrend_ema_buying_1min/start", startSupertrendEma1minJob);
router.post("/pivot_option_buying_cum/start", startPivotCumJob);
router.post("/range_tracing_strategy/start", startRangeTracingJob);
router.post("/nifty_supertrend_option_buying/start", startSupertrendStrategyJob);
router.post("/nifty_heikin_ashi_option_buying/start", startHeikinAshiJob);
router.post("/multi_indicator_holding_strategy/start", startMultiIndicatorJob);
router.post("/nifty_gann_levels_strategy/start", startGannLevelsJob);
router.post("/nifty_vas_levels_strategy/start", startVasLevelsJob);
router.post("/nifty_reversal_levels_option_buying/start", startReversalLevelsJob);
router.post("/nifty_sd_fib_buy_above_st/start", startSdFibJob);
router.post("/nifty_option_level_breakout/start", startLevelBreakoutJob);
router.get("/jobs/:id", getBacktestJob);
router.get("/jobs/:id/charts/:date", getBacktestJobCharts);
router.post("/jobs/:id/cancel", cancelBacktestJob);

export default router;
