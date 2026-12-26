/**
 * Every strategy that has a backtest engine.
 * key = the admin API route name (/api/backtest/<key>) and the id used for user access.
 * title / description seed the backtest_strategies table; admins can edit them there.
 */

import { runPivotOptionBuyingCumRangeBacktest } from "./pivotCumulative.service.js";
import { runRangeTracingBacktest } from "./rangeTracing.service.js";
import { runSupertrendStrategyBacktest } from "./supertrendStrategy.service.js";
import { runHeikinAshiBacktest } from "./heikinAshi.service.js";
import { runMultiIndicatorHoldingBacktest } from "./multiIndicatorHolding.service.js";
import { runGannLevelsBacktest } from "./gannLevels.service.js";
import { runVasLevelsBacktest } from "./vasLevels.service.js";
import { runReversalLevelsBacktest } from "./reversalStrategy.service.js";
import { runNiftyOptionPivotBufferBacktest } from "./pivotBuffer.service.js";
import { runNiftyOptionPivotFixedTargetBacktest } from "./pivotFixedTarget.service.js";
import { runNiftyOptionLevelBreakoutBacktest } from "./levelBreakout.service.js";
import { runNiftyBearishBreakoutOptionBuyingBacktest } from "./bearishBreakout.service.js";
import { runNiftyHullMaOptionBuyingBacktest } from "./hullMa.service.js";
import { runNiftyEmaCrossoverRetestBacktest } from "./emaRetest.service.js";
import { runNiftyEmaSupertrendBacktest } from "./emaSupertrend.service.js";
import { runNiftyEmaSupertrendRejectionBacktest } from "./emaSupertrendRejection.service.js";
import { runNiftySupertrendEmaBuying1minBacktest } from "./supertrendEma1min.service.js";
import { runNiftySdFibBuyAboveStBacktest } from "./sdFibBuyAbove.service.js";
import {
  runNiftyHourlyRangeTouchBacktest,
  runNiftyHourlyRangeTouch1mBacktest,
  runNiftyHourlyRangeTouchCustomBacktest,
  runNiftyHourlyOpenCloseTouchBacktest,
} from "./hourlyRange.service.js";
import { runNiftyFuturesPivotVwapBacktest } from "./futuresPivotVwap.service.js";
import { runNiftyFirstCandleLineBacktest } from "./firstCandleLine.service.js";
import { runNiftyRsiEmaCrossoverBacktest } from "./rsiEmaCrossover.service.js";
import { runNiftyRangeLinesSellingBacktest } from "./rangeLinesSelling.service.js";

export const BACKTEST_STRATEGIES = {
  nifty_vas_levels_strategy: {
    title: "VAS_levels_strategy",
    description:
      "Lines from the first 5-minute candle (09:15-09:20): ENTRY = its close rounded, target = ENTRY + points, SL = ENTRY - points (25 / 25). Option based: each option's candle closing above its own ENTRY buys it. Index based: a NIFTY close above ENTRY buys a CE, below ENTRY a PE. " +
      "Entry and exit timeframes, close or tick based SL, trailing SL, point based entry / exit, retest entry, Supertrend / EMA entry confirmations, day-open rule for later entries, strike, trades per side, max trades per day, day MTM target / SL. Square off 15:14.",
    run: runVasLevelsBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_gann_levels_strategy: {
    title: "Gann_levels_strategy",
    description:
      "Gann lines from the day's first price (GANN BULLISH = open + 0.01%, GANN BEARISH = open - 0.154%). Option based: at 09:16 the CE and PE strikes are picked and a candle of the option closing above its own bullish line buys it. " +
      "Index based: a NIFTY candle closing above the bullish line buys a CE, below the bearish line buys a PE. Candle timeframe, strike, trade target / SL in option points, day MTM target / SL, max trades per day. Square off 15:14.",
    run: runGannLevelsBacktest,
    markets: ["nifty", "xauusd"],
  },
  multi_indicator_holding_strategy: {
    title: "multi_indicator_holding_strategy",
    description:
      "Signals from the NIFTY chart, trades in options: an EMA 5 / 10 crossover, then the first candle close where EMA, MACD (12, 26, 9), Supertrend (10, 1.5) and RSI (50) all agree buys a CE (up) or a PE (down). " +
      "Exit when any one indicator turns opposite. Held over days (closed on expiry at the latest) or intraday; lots alternate 2 / 4 on every entry; optional max trades per day and no-entry weekdays.",
    run: runMultiIndicatorHoldingBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_heikin_ashi_option_buying: {
    title: "Heikin_ashi_strategy",
    description:
      "NIFTY intraday option buying on the Heikin Ashi chart of each option (1 / 3 / 5 / 15-min), strike picked at 09:16 (ATM / ITM / OTM / LTP): a green candle with open = low buys at the next candle's open. " +
      "Stop = the low of the last red candle with open = high before it; a later red candle with open = high exits at the next candle's open. 1 lot, one position at a time, trade start and square-off time, day MTM target / SL. " +
      "Signals from each option chart or from the NIFTY chart (mirrored for PE), trades per day / per side, Supertrend / RSI / Hull MA / EMA / VWAP confirmation, per-trade SL and target, points / money / candle-low trailing, optional range breakout filter (candle or time range) with retest / colour re-arm and a range-line stop.",
    run: runHeikinAshiBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_reversal_levels_option_buying: {
    title: "Reversal_levels_strategy",
    description:
      "NIFTY option buying on support / resistance levels from 4H and 1H swing pivots of the NIFTY index (Dreamin Historical Reversal MTF indicator): pivots of the last 1–6 months, merged and kept within a price range, known only after confirmation. " +
      "Three modes (any combination): bounce (rejection wick at a level), breakout (candle close or tick through a level) and break and retest. Separate entry and exit timeframes, EMA / Supertrend confirmation, stop beyond the level, " +
      "target = next level or R multiple, per-trade SL / target, trailing, re-entry switches, max entries per level and per day, lots, strike chosen at entry, day MTM target / SL.",
    run: runReversalLevelsBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_supertrend_option_buying: {
    title: "Supertrend_strategy",
    description:
      "NIFTY option buying on the Supertrend (period / factor are inputs) of the NIFTY index (1 / 3 / 5 / 15-min candles): bullish buys a CE, bearish buys a PE, strike chosen at entry (ATM / ITM / OTM / LTP). " +
      "Candle-close and / or tick-through-the-line entry, optional first-entry rule (close beyond the first candle's close), exit when the Supertrend turns, per-trade SL / target (points or money), " +
      "trailing (points / money / Heikin Ashi), re-entry switches after a stop / target, max trades per day, lots with +N after M stops (or targets), day MTM target / SL.",
    run: runSupertrendStrategyBacktest,
    markets: ["nifty", "xauusd"],
  },
  range_tracing_strategy: {
    title: "Range_tracing_strategy",
    description:
      "NIFTY CE + PE range breakout. The range is drawn once a day from a tracked candle or a time window (high / low, open / close, or one line: close / open / high / low); " +
      "nothing trades before it is complete. Option mode: each option on its own chart, buying a break above its range (the lower line or the broken line is the stop). " +
      "Index mode: a break above the NIFTY range buys a CE, below buys a PE (strike chosen at entry). Candle-close and / or tick-with-buffer entry, close / tick SL, " +
      "re-arm, lots with +N after M stops (or targets), per-trade SL and target (fixed or recover loss), trailing (points / money / Heikin Ashi), EMA / VWAP confirmation, " +
      "no-entry time ranges, no-trade weekdays, day MTM target / SL. Also: normal or Heikin Ashi candles (or no range, colour entry only), 1 or 2 candle confirmation, Supertrend / RSI / Hull MA / EMA confirmation, " +
      "previous-candle trailing with a buffer, colour change exit (or as the Heikin Ashi stop loss), per-side trade limit, trade start / square-off time and an optional stop for tick entries (a tick N points beyond the line or a candle close beyond it).",
    run: runRangeTracingBacktest,
    markets: ["nifty", "xauusd"],
  },
  pivot_option_buying_cum: {
    title: "Pivot_based_buying_strategy",
    description:
      "NIFTY CE + PE option buying on pivot levels (P, R1–R3, S1–S3) of the previous day or the day before. Option mode: each option on its own chart " +
      "(strike by ATM / ITM / LTP, strike change, buffer entry, candle-close entry with the average-price rule); index mode: the NIFTY chart gives the signals " +
      "(close above a pivot buys a CE, close below buys a PE, strike chosen at entry). Lots start / max with +N after every M stops, per-trade SL and target " +
      "(fixed or recover loss), cumulative side target, trailing (points / money / Heikin Ashi), EMA / VWAP confirmation, re-arm, close or tick based SL, " +
      "day MTM target / SL. Defaults reproduce the old cumulative strategy.",
    run: runPivotOptionBuyingCumRangeBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_option_pivot_buffer: {
    title: "nifty_option_pivot_buffer",
    description:
      "NIFTY CE + PE option buying, all tick based. Pivot touch arms it, entry at pivot + 25% of the gap to the next pivot, " +
      "target entry + 30% of the gap, SL back at the pivot. 1 lot.",
    run: runNiftyOptionPivotBufferBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_option_pivot_fixed_target: {
    title: "nifty_option_pivot_fixed_target",
    description:
      "NIFTY CE + PE option buying. Pivot touch arms it, entry on a candle close above the pivot or a tick at pivot + 8. " +
      "Fixed +10 point target, SL candle close below the pivot. 1 lot.",
    run: runNiftyOptionPivotFixedTargetBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_option_level_breakout: {
    title: "nifty_option_level_breakout",
    description:
      "NIFTY ATM CE + PE. range = prev-day (H − L) × 26.11%, buy above = open + range, targets up to T11. " +
      "5-min close above buy above → 1 lot. Exit: the Supertrend (10, 3) of the option's 5-min chart turning sell (square off 15:14), plus an optional buffer exit on a tick a set number of points below the entry level and max trades per day and no-entry time ranges. Optional day MTM target / day SL (points or rupees) and an option-gap shift of every level.",
    run: runNiftyOptionLevelBreakoutBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_hourly_range_touch: {
    title: "nifty_hourly_range_touch",
    description:
      "NIFTY hourly High / Low of the first 5 hours, each traded in the next hour. Line touch + 3-min NIFTY close beyond it " +
      "with avg-price confirmation → ATM CE / PE, 1 lot. SL 3-min close back through the line, cycle limits −₹3,500 / +₹5,000, max 2 entries per cycle.",
    run: runNiftyHourlyRangeTouchBacktest,
  },
  nifty_hourly_range_touch_1m: {
    title: "nifty_hourly_range_touch_1m",
    description:
      "Same as nifty_hourly_range_touch with 1-min NIFTY candles: line touch + 1-min close beyond it with avg-price confirmation → " +
      "ATM CE / PE, 1 lot. SL 1-min close back through the line, cycle limits −₹3,500 / +₹5,000, max 2 entries per cycle.",
    run: runNiftyHourlyRangeTouch1mBacktest,
  },
  nifty_hourly_range_touch_custom: {
    title: "nifty_hourly_range_touch_custom",
    description:
      "NIFTY hourly High / Low touch strategy with your settings: 1 / 3 / 5-min candles, strike (default ITM2), day / cycle SL and profit, per-trade profit. " +
      "Exits on a candle close back through the entry line or when NIFTY touches the cycle's other line. A touch stays valid until an entry uses it; after a stop loss the same line stays armed, after a target a fresh touch is needed. No entry limit.",
    run: runNiftyHourlyRangeTouchCustomBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_futures_pivot_vwap_option_buying: {
    title: "nifty_futures_pivot_vwap_option_buying",
    description:
      "Low-budget, always 1 lot (65 qty). Signals from 5-min candles of the current-month NIFTY futures with two lines: the daily pivot P (futures' previous-day high, low, close) and the futures' intraday VWAP. " +
      "At 09:20 the CE and PE nearest Rs. 200 are picked for the day. A close above both P and VWAP buys CE (exits on a later close below either), a close below both buys PE (exits on a later close above either). " +
      "One overall MTM for both legs: +Rs. 3,000 or -Rs. 3,000 closes everything for the day; open trades are closed at 15:14. Runs on the Cloudflare data only (needs NIFTY futures history).",
    run: runNiftyFuturesPivotVwapBacktest,
  },
  nifty_first_candle_line_option_buying: {
    title: "nifty_first_candle_line_option_buying",
    description: "NIFTY option buying on 1-minute data (timeframe is an input). The first NIFTY candle's close gives ATM (shifted by the strike input) for both CE and PE, traded independently. The close of each option's first candle is its reference line. A candle closing above the line with the average price above the line and below the close buys; the entry fills at the next candle. Exit on a candle close below the line (or a tick down to the line, your choice); re-entries can be switched off. Inputs also cover the strike (ATM / ITM / OTM or by premium), starting lot, lot increase after losing stops, an optional trade target (fixed or recovering earlier losses) and the lot after a target. Day target / day SL can be switched on or off (points or rupees, default +8 points); all trades close at 15:20.",
    run: runNiftyFirstCandleLineBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_rsi_ema_crossover_option_buying: {
    title: "nifty_rsi_ema_crossover_option_buying",
    description:
      "NIFTY option buying, CE and PE traded independently on their own charts. At 09:16 the strike is chosen by LTP (nearest 180 by default; above / below / ATM / ITM are options). EMA 9 and EMA 21 plus RSI 14 on each option's candles (timeframe is an input): after a fresh EMA 9 over EMA 21 crossover, a candle close with RSI above 50 buys 1 lot, before the reverse crossover; one entry per crossover. Per-trade target / SL in points (default 20 / 20), trades per day, day MTM target / SL (points or rupees); all trades close at 15:14.",
    run: runNiftyRsiEmaCrossoverBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_range_lines_option_selling: {
    title: "nifty_range_lines_option_selling",
    description:
      "NIFTY option SELLING. The 5-min NIFTY candle 09:55-10:00 gives a top line (larger of open / close), a bottom line and the ATM; CE = ATM - 400 and PE = ATM + 400 (strike is an input). From 10:01 an index candle (timeframe is an input) closing above the top line (average between the line and the close) sells PE, closing below the bottom line sells CE; bought back when the index closes back over its line. Profit lock: nothing until the price falls 30 points, then SL locks 15 points and both trail in steps of 10. Day target 38 points (points or rupees, day SL optional).",
    run: runNiftyRangeLinesSellingBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_hourly_open_close_touch: {
    title: "nifty_hourly_open_close_touch",
    description:
      "Same as nifty_hourly_range_touch_custom, but each hour's range is its OPEN and CLOSE (upper = larger, lower = smaller) instead of High / Low. " +
      "Touch a line, candle close beyond it with line < avg < close → CE / PE; settings for timeframe, strike, day / cycle SL and profit, trade profit.",
    run: runNiftyHourlyOpenCloseTouchBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_bearish_breakout_option_buying: {
    title: "nifty_bearish_breakout_option_buying",
    description:
      "NIFTY CE + PE, each side one strike priced at or just above 200 at 09:30. Latest bearish 15-min candle marks its high; a tick above high + 4 buys 1 lot, " +
      "SL = low of that 15-min candle, then trail on the low − 2 of each completed 5-min Heikin Ashi candle. A fresh bearish candle is needed after every exit. Square off 15:14.",
    run: runNiftyBearishBreakoutOptionBuyingBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_hull_ma_option_buying: {
    title: "nifty_hull_ma_option_buying",
    description:
      "NIFTY Hull MA (24) on 1 / 3 / 5 / 15-min candles. From 09:30 every colour change is a signal: green buys CE, red buys PE (ATM or ITM1–ITM5), the other side is closed. " +
      "1 lot, optional per-trade target and SL in points, optional day MTM target and day MTM SL, square off 15:14.",
    run: runNiftyHullMaOptionBuyingBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_ema_crossover_retest_option_buying: {
    title: "nifty_ema_crossover_retest_option_buying",
    description:
      "NIFTY EMA 5 / EMA 10 crossover with retest on 1 / 3 / 5 / 15-min candles. Crossover → a candle closes beyond EMA 10 → a candle retests EMA 5 → buy CE (bullish) or PE (bearish), ATM or ITM1–ITM4. " +
      "Exit on the reverse crossover. 1 lot, optional day MTM target and day MTM SL, square off 15:14.",
    run: runNiftyEmaCrossoverRetestBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_ema_supertrend_option_buying: {
    title: "nifty_ema_supertrend_option_buying",
    description:
      "NIFTY EMA 5 / EMA 10 crossover with retest, filtered by Supertrend (10, 1.5), on 1 / 3 / 5 / 15-min candles. A candle must close beyond EMA 10 and the retest of EMA 5 must happen with the Supertrend on the trade's side → buy CE (bullish) or PE (bearish), ATM or ITM1–ITM4. " +
      "Exit when the Supertrend turns against the trade. 1 lot, optional day MTM target and day MTM SL, square off 15:14.",
    run: runNiftyEmaSupertrendBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_ema_supertrend_rejection_option_buying: {
    title: "nifty_ema_supertrend_rejection_option_buying",
    description:
      "NIFTY EMA 5 / EMA 10 crossover with Supertrend (10, 1.5) confirmation, entered on a Supertrend LINE retest with rejection: a candle touches the line and closes on the trade's side of it → buy CE (bullish) or PE (bearish) at the next candle open, ATM or ITM1–ITM4. " +
      "Exit at the close of the candle where the Supertrend turns against the trade. 1 lot, optional day MTM target and day MTM SL, square off 15:14.",
    run: runNiftyEmaSupertrendRejectionBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_supertrend_ema_buying_1min: {
    title: "nifty_supertrend_ema_buying_1min",
    description:
      "NIFTY option buying on EMA 5 / EMA 10 + Supertrend (10, 1.5) of the NIFTY index (1 / 3 / 5 / 15-min candles). First entry needs the close beyond the 09:16 reference line, later entries only Supertrend + EMA order. " +
      "ITM4 strike, lots 2, 4, 2, 4 ..., half the lots booked at Rs 3,000 trade profit, rest rides till the Supertrend flips. Day MTM target / SL (each on or off), square off 15:14.",
    run: runNiftySupertrendEmaBuying1minBacktest,
    markets: ["nifty", "xauusd"],
  },
  nifty_sd_fib_buy_above_st: {
    title: "nifty_sd_fib_buy_above_st",
    description:
      "NIFTY ATM CE + PE, each on its own chart. Levels from a one-year NIFTY daily volatility (average + 1 SD of the log returns) times the option's 09:15 open; only BUY ABOVE (0.2611 of the 1SD range) trades. " +
      "Entry on a tick through BUY ABOVE + 8 or a 5-min close above it, with the option's Supertrend (10, 3) bullish. Exits: Supertrend bearish on a 5-min close, 15:14, and an optional buffer exit on a tick a set number of points below the entry level. Optional max trades per day and no-entry time ranges. 1 lot, re-entries allowed; optional day MTM target / day SL (points or rupees) and an option-gap shift of every level.",
    run: runNiftySdFibBuyAboveStBacktest,
    markets: ["nifty", "xauusd"],
  },
};
