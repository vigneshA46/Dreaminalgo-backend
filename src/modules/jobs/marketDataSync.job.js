import cron from "node-cron";
import { syncMarketData, syncConfigured } from "../backtest/dataSync.js";

/**
 * Daily Dhan -> Cloudflare R2 data sync (see backtest/dataSync.js).
 * Weekdays 16:05 IST, with retries at 17:30 and 20:00 in case Dhan publishes late or a call fails.
 * A run that finds nothing to add is cheap (one manifest read), so the retries cost nothing on a good day.
 * Turn off with MARKET_DATA_SYNC=off (for example on a second server or in local development).
 */
if (process.env.MARKET_DATA_SYNC === "off") {
  console.log("[data-sync] disabled (MARKET_DATA_SYNC=off)");
} else {
  for (const expr of ["5 16 * * 1-5", "30 17 * * 1-5", "0 20 * * 1-5"]) {
    cron.schedule(
      expr,
      () => {
        if (!syncConfigured()) return console.warn("[data-sync] skipped: missing Dhan or R2 write credentials in .env");
        syncMarketData().catch((e) => console.error("[data-sync]", e));
      },
      { timezone: "Asia/Kolkata" }
    );
  }
  console.log("[data-sync] scheduled: weekdays 16:05, 17:30, 20:00 IST");
}
