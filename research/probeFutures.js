/**
 * Probe: does Dhan serve (expired) NIFTY futures 1-minute data, and in which shape?
 *
 *   node research/probeFutures.js
 *
 * Needs a FRESH Dhan token in the backend .env (DHAN_CLIENT_ID, DHAN_ACCESS_TOKEN: the token lasts a day).
 * It makes about ten read-only calls and prints only status codes, field names and bar counts: no credentials,
 * no data is stored. The answer decides how the futures downloader gets built.
 *
 * It tries, in order:
 *   1. the index intraday call, to prove the token works
 *   2. the intraday API for a currently listed NIFTY futures contract (from api-scrip-master.csv)
 *   3. the same API for an already expired contract id (an old contract kept in api-scrip-master.csv)
 *   4. the expired-options API with instrument FUTIDX (expiryFlag MONTH), a few parameter variants
 */

import "dotenv/config";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const H = {
  "access-token": process.env.DHAN_ACCESS_TOKEN || "",
  "client-id": process.env.DHAN_CLIENT_ID || "",
  "Content-Type": "application/json",
  Accept: "application/json",
};
if (!H["access-token"] || !H["client-id"]) {
  console.error("Missing DHAN_CLIENT_ID / DHAN_ACCESS_TOKEN in the backend .env");
  process.exit(2);
}

const post = async (url, body) => {
  const r = await fetch(`https://api.dhan.co/v2${url}`, { method: "POST", headers: H, body: JSON.stringify(body) });
  let j = null;
  try {
    j = await r.json();
  } catch {
    /* no body */
  }
  await new Promise((x) => setTimeout(x, 400));
  return { status: r.status, j };
};
const show = (name, r) => {
  const d = r.j?.data && !r.j?.timestamp ? r.j.data : r.j;
  const keys = d && typeof d === "object" ? Object.keys(d).slice(0, 12).join(",") : "";
  const bars = d?.timestamp?.length ?? d?.ce?.timestamp?.length ?? d?.pe?.timestamp?.length;
  console.log(`${name.padEnd(46)} ${r.status} ${r.j?.errorCode || ""} ${(r.j?.errorMessage || "").slice(0, 70)}${bars !== undefined ? ` | bars ${bars}` : ""}${keys ? ` | fields ${keys}` : ""}`);
  return { ok: r.status === 200 && bars > 0, bars, d };
};

// ----- contracts from the scrip master (NIFTY index futures) -----
const lines = fs.readFileSync(path.join(here, "..", "api-scrip-master.csv"), "utf8").split("\n");
const head = lines[0].split(",");
const col = (n) => head.indexOf(n);
const contracts = lines
  .slice(1)
  .map((l) => l.split(","))
  .filter((c) => c[col("SEM_EXM_EXCH_ID")] === "NSE" && c[col("SEM_INSTRUMENT_NAME")] === "FUTIDX" && /^NIFTY-/.test(c[col("SEM_TRADING_SYMBOL")] || ""))
  .map((c) => ({ id: c[col("SEM_SMST_SECURITY_ID")], symbol: c[col("SEM_TRADING_SYMBOL")], expiry: (c[col("SEM_EXPIRY_DATE")] || "").slice(0, 10) }))
  .sort((a, b) => (a.expiry < b.expiry ? -1 : 1));
console.log("NIFTY futures contracts in api-scrip-master.csv:", contracts.map((c) => `${c.symbol} (${c.id}, exp ${c.expiry})`).join("; "));

const today = new Date();
const iso = (d) => d.toISOString().slice(0, 10);
const lastWeekday = () => {
  const d = new Date(today);
  d.setUTCDate(d.getUTCDate() - 1);
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() - 1);
  return iso(d);
};
const recent = lastWeekday();

// 1. token
const t1 = show(`index intraday ${recent}`, await post("/charts/intraday", { securityId: "13", exchangeSegment: "IDX_I", instrument: "INDEX", interval: "1", fromDate: `${recent} 09:00:00`, toDate: `${recent} 15:30:00` }));
if (!t1.ok) {
  console.log("\nThe token does not work (expired?). Put a fresh one in .env and run again.");
  process.exit(1);
}

// 2. a contract that is still listed (expiry in the future)
const live = contracts.filter((c) => c.expiry >= iso(today));
const intraday = (c, day) => post("/charts/intraday", { securityId: c.id, exchangeSegment: "NSE_FNO", instrument: "FUTIDX", interval: "1", fromDate: `${day} 09:00:00`, toDate: `${day} 15:30:00` });
if (live.length) {
  const r = show(`listed futures ${live[0].symbol} ${recent}`, await intraday(live[0], recent));
  if (r.ok) console.log("   sample bar fields: open/high/low/close/volume present =", ["open", "high", "low", "close", "volume"].map((k) => !!r.d[k]).join(","));
} else console.log("no listed NIFTY futures contract in api-scrip-master.csv (the file is old): refresh it first");

// 3. an expired contract by its old id
const expired = contracts.filter((c) => c.expiry < iso(today));
for (const c of expired.slice(0, 2)) {
  const day = new Date(`${c.expiry}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - 12);
  while ([0, 6].includes(day.getUTCDay())) day.setUTCDate(day.getUTCDate() - 1);
  show(`expired futures ${c.symbol} ${iso(day)}`, await intraday(c, iso(day)));
}

// 4. the expired-options API with futures
const base = { exchangeSegment: "NSE_FNO", interval: "1", securityId: 13, instrument: "FUTIDX", expiryFlag: "MONTH", expiryCode: 1, requiredData: ["open", "high", "low", "close", "volume"], fromDate: recent, toDate: iso(new Date(new Date(`${recent}T00:00:00Z`).getTime() + 86400000)) };
for (const [label, extra] of [
  ["rolling FUTIDX (no strike)", {}],
  ["rolling FUTIDX strike ATM", { strike: "ATM" }],
  ["rolling FUTIDX strike ATM + CALL", { strike: "ATM", drvOptionType: "CALL" }],
]) show(label, await post("/charts/rollingoption", { ...base, ...extra }));

console.log("\nDone. Share the lines above (they contain no credentials).");
