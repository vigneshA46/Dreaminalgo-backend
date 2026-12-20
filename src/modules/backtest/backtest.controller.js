import * as backtestService from "./backtest.service.js";
import * as pivotBufferService from "./pivotBuffer.service.js";
import * as pivotFixedTargetService from "./pivotFixedTarget.service.js";
import * as levelBreakoutService from "./levelBreakout.service.js";
import * as hourlyRangeService from "./hourlyRange.service.js";
import * as bearishBreakoutService from "./bearishBreakout.service.js";
import * as hullMaService from "./hullMa.service.js";
import * as emaRetestService from "./emaRetest.service.js";
import * as emaSupertrendService from "./emaSupertrend.service.js";
import * as emaRejectionService from "./emaSupertrendRejection.service.js";
import * as supertrendEma1minService from "./supertrendEma1min.service.js";
import * as pivotCumService from "./pivotCumulative.service.js";
import * as rangeTracingService from "./rangeTracing.service.js";
import * as supertrendStrategyService from "./supertrendStrategy.service.js";
import * as heikinAshiService from "./heikinAshi.service.js";
import * as reversalStrategyService from "./reversalStrategy.service.js";
import * as sdFibService from "./sdFibBuyAbove.service.js";
import * as futuresPvService from "./futuresPivotVwap.service.js";
import * as firstLineService from "./firstCandleLine.service.js";
import * as rsiEmaService from "./rsiEmaCrossover.service.js";
import * as rangeLinesService from "./rangeLinesSelling.service.js";
import * as multiIndicatorService from "./multiIndicatorHolding.service.js";
import * as gannService from "./gannLevels.service.js";
import * as vasService from "./vasLevels.service.js";
import { startJob, getJob, cancelJob, getJobCharts } from "./backtestJobs.js";
import { assertCloudflareRange, cloudflareRange, cloudflareFuturesRange } from "./cloudflareData.js";
import { assertMarketAllowed, assertForexRange } from "./market.js";
import { BACKTEST_STRATEGIES } from "./backtest.registry.js";

/** the date check of a run: NIFTY data from Cloudflare, or the stored gold bars */
const assertDataRange = async (input) => {
  if (input.mk?.gold) return assertForexRange(input);
  if (input.dataSource === "cloudflare") await assertCloudflareRange(input.fromDate, input.toDate);
};
import { withAnalytics } from "./analytics.js";

// GET /api/backtest/cloudflare-range -> { from, to } the dates the Cloudflare data covers
export const cloudflareRangeHandler = async (req, res) => {
  try {
    res.status(200).json({ success: true, ...(await cloudflareRange()), futures: await cloudflareFuturesRange() });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, message: err.message });
  }
};

// same input checks, status codes and error shape for every backtest endpoint
const runBacktest = (runner) => async (req, res) => {
  let input;
  try {
    input = backtestService.validateBacktestInput(req.body);
    await assertMarketAllowed(input, req.path.split("/").filter(Boolean)[0], req, BACKTEST_STRATEGIES);
    await assertDataRange(input);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      message: err.message,
      errors: err.details || [err.message],
    });
  }

  try {
    const result = withAnalytics(await runner(input));
    res.status(result.success ? 200 : 502).json(
      result.success ? result : { ...result, message: "Backtest failed for every trading day — see errors / logs" }
    );
  } catch (err) {
    const status = err instanceof backtestService.BacktestError ? err.status : 500;
    console.error("[backtest] failed:", err);
    res.status(status).json({
      success: false,
      message: err.message,
      // invalid strategy options come back as a list of messages
      errors: status === 400 && Array.isArray(err.details)
        ? err.details
        : [{ stage: "run", message: err.message, details: err.details?.dhanError || null }],
      logs: err.details?.logs || [],
    });
  }
};

// POST /api/backtest/pivot_option_buying_cum
// body adds: options { timeframe, dayTarget, daySl }
export const pivotOptionBuyingCum = runBacktest(pivotCumService.runPivotOptionBuyingCumRangeBacktest);

// POST /api/backtest/nifty_option_pivot_buffer
export const niftyOptionPivotBuffer = runBacktest(pivotBufferService.runNiftyOptionPivotBufferBacktest);

// POST /api/backtest/nifty_option_pivot_fixed_target
export const niftyOptionPivotFixedTarget = runBacktest(pivotFixedTargetService.runNiftyOptionPivotFixedTargetBacktest);

// POST /api/backtest/nifty_option_level_breakout
export const niftyOptionLevelBreakout = runBacktest(levelBreakoutService.runNiftyOptionLevelBreakoutBacktest);

// POST /api/backtest/nifty_hourly_range_touch
export const niftyHourlyRangeTouch = runBacktest(hourlyRangeService.runNiftyHourlyRangeTouchBacktest);

// POST /api/backtest/nifty_hourly_range_touch_1m
export const niftyHourlyRangeTouch1m = runBacktest(hourlyRangeService.runNiftyHourlyRangeTouch1mBacktest);

// POST /api/backtest/nifty_hourly_range_touch_custom   body adds: options { timeframe, daySl, cycleSl, dayProfit, cycleProfit }
export const niftyHourlyRangeTouchCustom = runBacktest(hourlyRangeService.runNiftyHourlyRangeTouchCustomBacktest);

// POST /api/backtest/nifty_hourly_open_close_touch   same body as the custom hourly strategy
export const niftyHourlyOpenCloseTouch = runBacktest(hourlyRangeService.runNiftyHourlyOpenCloseTouchBacktest);

// POST /api/backtest/nifty_bearish_breakout_option_buying
export const niftyBearishBreakoutOptionBuying = runBacktest(bearishBreakoutService.runNiftyBearishBreakoutOptionBuyingBacktest);

// POST /api/backtest/nifty_hull_ma_option_buying   options: { timeframe, strike, dayTarget, daySl }
export const niftyHullMaOptionBuying = runBacktest(hullMaService.runNiftyHullMaOptionBuyingBacktest);

// POST /api/backtest/nifty_ema_crossover_retest_option_buying   options: { timeframe, strike, dayTarget, daySl }
export const niftyEmaCrossoverRetest = runBacktest(emaRetestService.runNiftyEmaCrossoverRetestBacktest);

// POST /api/backtest/nifty_ema_supertrend_option_buying   options: { timeframe, strike, dayTarget, daySl }
export const niftyEmaSupertrend = runBacktest(emaSupertrendService.runNiftyEmaSupertrendBacktest);

// POST /api/backtest/nifty_ema_supertrend_rejection_option_buying   options: { timeframe, strike, dayTarget, daySl }
export const niftyEmaSupertrendRejection = runBacktest(emaRejectionService.runNiftyEmaSupertrendRejectionBacktest);

// POST /api/backtest/nifty_supertrend_ema_buying_1min   options: { timeframe, dayTarget, daySl }
export const niftySupertrendEmaBuying1min = runBacktest(supertrendEma1minService.runNiftySupertrendEmaBuying1minBacktest);

// POST /api/backtest/nifty_futures_pivot_vwap_option_buying   (no options; Cloudflare data only: body dataSource "cloudflare")
export const niftyFuturesPivotVwap = runBacktest(futuresPvService.runNiftyFuturesPivotVwapBacktest);

// POST /api/backtest/nifty_first_candle_line_option_buying   options: { timeframe, strike, slType, limitUnit, dayTarget, daySl }
export const niftyFirstCandleLine = runBacktest(firstLineService.runNiftyFirstCandleLineBacktest);

// POST /api/backtest/nifty_rsi_ema_crossover_option_buying   options: { timeframe, strikeMode, ltpMode, ltpValue, strike, tradeTarget, tradeSl, maxTrades, limitUnit, dayTarget, daySl }
export const niftyRsiEmaCrossover = runBacktest(rsiEmaService.runNiftyRsiEmaCrossoverBacktest);

// POST /api/backtest/nifty_range_lines_option_selling   options: { timeframe, strike, trail, limitUnit, dayTarget, daySl }
export const niftyRangeLinesSelling = runBacktest(rangeLinesService.runNiftyRangeLinesSellingBacktest);

// POST /api/backtest/nifty_sd_fib_buy_above_st   (no options)
export const niftySdFibBuyAboveSt = runBacktest(sdFibService.runNiftySdFibBuyAboveStBacktest);

// ---------- background date-range runs (custom hourly strategy) ----------

// strategies that can run a date range as a background job: runner + option check (400 before any job starts)
const noOptions = () => {}; // strategies without settings: nothing to check
const RANGE_JOBS = {
  nifty_option_pivot_buffer: { run: pivotBufferService.runNiftyOptionPivotBufferBacktest, validate: pivotBufferService.validatePivotBufferGold },
  nifty_option_pivot_fixed_target: { run: pivotFixedTargetService.runNiftyOptionPivotFixedTargetBacktest, validate: pivotFixedTargetService.validatePivotFixedTargetGold },
  nifty_hourly_range_touch: { run: hourlyRangeService.runNiftyHourlyRangeTouchBacktest, validate: noOptions },
  nifty_hourly_range_touch_1m: { run: hourlyRangeService.runNiftyHourlyRangeTouch1mBacktest, validate: noOptions },
  nifty_bearish_breakout_option_buying: { run: bearishBreakoutService.runNiftyBearishBreakoutOptionBuyingBacktest, validate: bearishBreakoutService.validateBearishBreakoutOptions },
  nifty_option_level_breakout: { run: levelBreakoutService.runNiftyOptionLevelBreakoutBacktest, validate: levelBreakoutService.validateLevelBreakoutOptions },
  nifty_sd_fib_buy_above_st: { run: sdFibService.runNiftySdFibBuyAboveStBacktest, validate: sdFibService.validateSdFibOptions },
  nifty_range_lines_option_selling: { run: rangeLinesService.runNiftyRangeLinesSellingBacktest, validate: rangeLinesService.validateRangeLinesOptions },
  nifty_rsi_ema_crossover_option_buying: { run: rsiEmaService.runNiftyRsiEmaCrossoverBacktest, validate: rsiEmaService.validateRsiEmaOptions },
  nifty_first_candle_line_option_buying: { run: firstLineService.runNiftyFirstCandleLineBacktest, validate: firstLineService.validateFirstCandleLineOptions },
  nifty_futures_pivot_vwap_option_buying: { run: futuresPvService.runNiftyFuturesPivotVwapBacktest, validate: futuresPvService.validateFuturesPivotVwapOptions },
  range_tracing_strategy: { run: rangeTracingService.runRangeTracingBacktest, validate: rangeTracingService.validateRangeTracingOptions },
  nifty_heikin_ashi_option_buying: { run: heikinAshiService.runHeikinAshiBacktest, validate: heikinAshiService.validateHeikinAshiOptions },
  nifty_gann_levels_strategy: { run: gannService.runGannLevelsBacktest, validate: gannService.validateGannOptions },
  nifty_vas_levels_strategy: { run: vasService.runVasLevelsBacktest, validate: vasService.validateVasOptions },
  multi_indicator_holding_strategy: { run: multiIndicatorService.runMultiIndicatorHoldingBacktest, validate: multiIndicatorService.validateMultiIndicatorOptions },
  nifty_supertrend_option_buying: { run: supertrendStrategyService.runSupertrendStrategyBacktest, validate: supertrendStrategyService.validateSupertrendOptions },
  nifty_reversal_levels_option_buying: { run: reversalStrategyService.runReversalLevelsBacktest, validate: reversalStrategyService.validateLevelsOptions },
  pivot_option_buying_cum: { run: pivotCumService.runPivotOptionBuyingCumRangeBacktest, validate: pivotCumService.validateCumOptions },
  nifty_hourly_range_touch_custom: { run: hourlyRangeService.runNiftyHourlyRangeTouchCustomBacktest, validate: hourlyRangeService.validateCustomOptions },
  nifty_hourly_open_close_touch: { run: hourlyRangeService.runNiftyHourlyOpenCloseTouchBacktest, validate: hourlyRangeService.validateCustomOptions },
  nifty_hull_ma_option_buying: { run: hullMaService.runNiftyHullMaOptionBuyingBacktest, validate: hullMaService.validateHullOptions },
  nifty_ema_crossover_retest_option_buying: { run: emaRetestService.runNiftyEmaCrossoverRetestBacktest, validate: emaRetestService.validateEmaOptions },
  nifty_ema_supertrend_option_buying: { run: emaSupertrendService.runNiftyEmaSupertrendBacktest, validate: emaSupertrendService.validateEmaStOptions },
  nifty_ema_supertrend_rejection_option_buying: { run: emaRejectionService.runNiftyEmaSupertrendRejectionBacktest, validate: emaRejectionService.validateEmaStRejectionOptions },
  nifty_supertrend_ema_buying_1min: { run: supertrendEma1minService.runNiftySupertrendEmaBuying1minBacktest, validate: supertrendEma1minService.validateSt1mOptions },
};

const startRangeJob = (key) => async (req, res) => {
  try {
    const input = backtestService.validateBacktestInput(req.body);
    RANGE_JOBS[key].validate(input.options, input.mk);
    await assertMarketAllowed(input, key, req, BACKTEST_STRATEGIES);
    await assertDataRange(input);
    // the Dhan client id is the owner: one running range job per account (Cloudflare runs: one per admin)
    const owner = input.dataSource === "cloudflare" || input.mk?.gold ? `cloudflare:${req.user?.id ?? "admin"}` : `dhan:${input.clientId}`;
    const jobId = startJob({ owner, key, input, run: RANGE_JOBS[key].run });
    res.status(202).json({ success: true, jobId });
  } catch (err) {
    const status = err.status || 400;
    res.status(status).json({
      success: false,
      message: err.message,
      errors: Array.isArray(err.details) ? err.details : [err.message],
    });
  }
};

// POST /api/backtest/<strategy>/start for the strategies that had a single day only
export const startPivotBufferJob = startRangeJob("nifty_option_pivot_buffer");
export const startPivotFixedTargetJob = startRangeJob("nifty_option_pivot_fixed_target");
export const startHourlyRangeJob = startRangeJob("nifty_hourly_range_touch");
export const startHourlyRange1mJob = startRangeJob("nifty_hourly_range_touch_1m");
export const startBearishBreakoutJob = startRangeJob("nifty_bearish_breakout_option_buying");

// POST /api/backtest/nifty_hourly_range_touch_custom/start   same body as the plain run -> { jobId }
export const startHourlyCustomJob = startRangeJob("nifty_hourly_range_touch_custom");

// POST /api/backtest/nifty_hourly_open_close_touch/start
export const startHourlyOpenCloseJob = startRangeJob("nifty_hourly_open_close_touch");

// POST /api/backtest/nifty_hull_ma_option_buying/start
export const startHullMaJob = startRangeJob("nifty_hull_ma_option_buying");

// POST /api/backtest/nifty_ema_crossover_retest_option_buying/start
export const startEmaRetestJob = startRangeJob("nifty_ema_crossover_retest_option_buying");

// POST /api/backtest/nifty_ema_supertrend_option_buying/start
export const startEmaSupertrendJob = startRangeJob("nifty_ema_supertrend_option_buying");

// POST /api/backtest/nifty_ema_supertrend_rejection_option_buying/start
export const startEmaRejectionJob = startRangeJob("nifty_ema_supertrend_rejection_option_buying");

// POST /api/backtest/nifty_supertrend_ema_buying_1min/start
export const startSupertrendEma1minJob = startRangeJob("nifty_supertrend_ema_buying_1min");

// POST /api/backtest/pivot_option_buying_cum/start
export const startPivotCumJob = startRangeJob("pivot_option_buying_cum");

// POST /api/backtest/range_tracing_strategy and /start
export const rangeTracingStrategy = runBacktest(rangeTracingService.runRangeTracingBacktest);
export const startRangeTracingJob = startRangeJob("range_tracing_strategy");

// POST /api/backtest/nifty_supertrend_option_buying and /start
export const niftySupertrendOptionBuying = runBacktest(supertrendStrategyService.runSupertrendStrategyBacktest);
export const startSupertrendStrategyJob = startRangeJob("nifty_supertrend_option_buying");

// POST /api/backtest/nifty_heikin_ashi_option_buying and /start
export const niftyHeikinAshiOptionBuying = runBacktest(heikinAshiService.runHeikinAshiBacktest);
export const startHeikinAshiJob = startRangeJob("nifty_heikin_ashi_option_buying");

// POST /api/backtest/nifty_gann_levels_strategy and /start
export const niftyGannLevels = runBacktest(gannService.runGannLevelsBacktest);
export const startGannLevelsJob = startRangeJob("nifty_gann_levels_strategy");

// POST /api/backtest/nifty_vas_levels_strategy and /start
export const niftyVasLevels = runBacktest(vasService.runVasLevelsBacktest);
export const startVasLevelsJob = startRangeJob("nifty_vas_levels_strategy");

// POST /api/backtest/multi_indicator_holding_strategy and /start
export const multiIndicatorHolding = runBacktest(multiIndicatorService.runMultiIndicatorHoldingBacktest);
export const startMultiIndicatorJob = startRangeJob("multi_indicator_holding_strategy");

// POST /api/backtest/nifty_reversal_levels_option_buying and /start
export const niftyReversalLevelsOptionBuying = runBacktest(reversalStrategyService.runReversalLevelsBacktest);
export const startReversalLevelsJob = startRangeJob("nifty_reversal_levels_option_buying");

// POST /api/backtest/nifty_futures_pivot_vwap_option_buying/start
export const startFuturesPivotVwapJob = startRangeJob("nifty_futures_pivot_vwap_option_buying");

// POST /api/backtest/nifty_first_candle_line_option_buying/start
export const startFirstCandleLineJob = startRangeJob("nifty_first_candle_line_option_buying");

// POST /api/backtest/nifty_rsi_ema_crossover_option_buying/start
export const startRsiEmaJob = startRangeJob("nifty_rsi_ema_crossover_option_buying");

// POST /api/backtest/nifty_range_lines_option_selling/start
export const startRangeLinesJob = startRangeJob("nifty_range_lines_option_selling");

// POST /api/backtest/nifty_sd_fib_buy_above_st/start
export const startSdFibJob = startRangeJob("nifty_sd_fib_buy_above_st");

// POST /api/backtest/nifty_option_level_breakout/start
export const startLevelBreakoutJob = startRangeJob("nifty_option_level_breakout");

// GET /api/backtest/jobs/:id
export const getBacktestJob = (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ success: false, message: "Backtest job not found (finished a long time ago, or the server restarted)" });
  res.status(200).json({ success: true, ...job });
};

// GET /api/backtest/jobs/:id/charts/:date
export const getBacktestJobCharts = (req, res) => {
  const charts = getJobCharts(req.params.id, undefined, req.params.date);
  if (charts === null) return res.status(404).json({ success: false, message: "Backtest job not found" });
  res.status(200).json({ success: true, charts });
};

// POST /api/backtest/jobs/:id/cancel
export const cancelBacktestJob = (req, res) => {
  if (!cancelJob(req.params.id)) return res.status(404).json({ success: false, message: "Backtest job not found" });
  res.status(200).json({ success: true });
};
