import express from "express";
import authenticate from "../../middlewares/authenticate.js";
import requireForex from "../../middlewares/requireForex.js";
import requireMarketData from "../../middlewares/requireMarketData.js";
import * as c from "./marketData.controller.js";
import * as f from "./forexData.controller.js";

const router = express.Router();

/* is the feature enabled for me (used to show / hide the menu entry) */
router.get("/access", authenticate, c.access);

/* everything else: only users with users.ismarketdataallowed */
/* forex (gold) 1-minute bars from the separate forex bucket */
router.get("/forex/instruments", authenticate, requireForex, f.instruments);
router.get("/forex/:symbol/bars", authenticate, requireForex, f.bars);
router.get("/forex/:symbol/daily", authenticate, requireForex, f.daily);

router.get("/indices", authenticate, requireMarketData, c.indices);
router.get("/:index/days", authenticate, requireMarketData, c.days);
router.get("/:index/expiries", authenticate, requireMarketData, c.expiries);
router.get("/:index/expiries/:expiry/strikes", authenticate, requireMarketData, c.strikes);
router.get("/:index/option-chart", authenticate, requireMarketData, c.optionChart);
router.get("/:index/index-chart", authenticate, requireMarketData, c.indexChart);
router.get("/:index/index-days", authenticate, requireMarketData, c.indexDays);
router.get("/:index/daily", authenticate, requireMarketData, c.indexDaily);

export default router;
