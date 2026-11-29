/**
 * Disk cache for Dhan expired-options data (research only; production backtests are untouched).
 *
 * CachedDhanData extends the production DhanData and stores every downloaded day as a gzipped JSON file in
 * research/cache/, so a day is downloaded from Dhan once and then loaded from disk for every later test.
 * Because it keeps the same day() / indexDay() interface, the production DaySim code can run on it unchanged.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { DhanData } from "../src/modules/backtest/backtest.service.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CACHE_DIR = path.join(HERE, "cache");

fs.mkdirSync(CACHE_DIR, { recursive: true });

const file = (name) => path.join(CACHE_DIR, `${name}.json.gz`);

function save(name, obj) {
  const tmp = `${file(name)}.tmp`;
  fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(obj)));
  fs.renameSync(tmp, file(name)); // atomic: a stopped download never leaves a half-written day
}

function load(name) {
  const f = file(name);
  if (!fs.existsSync(f)) return null;
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(f)));
}

export const hasCached = (name) => fs.existsSync(file(name));

/**
 * one cached option day as the DhanData.day() shape, or null when it is not on disk.
 * clean: drop zero-volume bars. Dhan fills minutes with no trade with a flat O=H=L=C print that can be far away
 * from the real market (e.g. 223.25 between minutes trading at 190) and the strategy would trade on it.
 */
export function loadDay(day, code = 1, { clean = false } = {}) {
  const hit = load(dayKey(day, code));
  if (!hit) return null;
  if (hit.holiday) return { holiday: true };
  if (clean) {
    for (const side of ["CE", "PE"]) {
      for (const bars of Object.values(hit[side])) {
        for (const k of Object.keys(bars)) if (!bars[k][4]) delete bars[k];
      }
    }
  }
  return { holiday: false, spot: hit.spot, CE: objToMap(hit.CE), PE: objToMap(hit.PE) };
}

/** every trading date that has a cached code-1 option file, oldest first */
export const cachedDates = () =>
  fs.readdirSync(CACHE_DIR).map((f) => f.match(/^opt_(\d{4}-\d{2}-\d{2})_c1\.json\.gz$/)?.[1]).filter(Boolean).sort();
export const dayKey = (day, code) => `opt_${day}_c${code}`;
export const indexKey = (day) => `idx_${day}`;

// Map(strike -> {hhmm: bar}) <-> plain object, so a day can be written as JSON
const mapToObj = (m) => Object.fromEntries([...m.entries()]);
const objToMap = (o) => new Map(Object.entries(o).map(([k, v]) => [Number(k), v]));

// Dhan's data API allows 5 requests / second; the production class paces at ~4.5 / s, which trips the limit on
// long runs. Research downloads pace at ~2.2 / s and, when Dhan still answers 429, cool down instead of failing the day.
const MIN_GAP_MS = 450;
const COOLDOWN_MS = [60_000, 120_000, 240_000, 480_000, 900_000];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastAt = 0;

export class CachedDhanData extends DhanData {
  async post(body, url) {
    for (let i = 0; i <= COOLDOWN_MS.length; i++) {
      const wait = MIN_GAP_MS - (Date.now() - lastAt);
      if (wait > 0) await sleep(wait);
      lastAt = Date.now();
      try {
        return await super.post(body, url);
      } catch (e) {
        // the production post() gives up with status 503 after repeated 429 / network errors
        if (e?.status !== 503 || i === COOLDOWN_MS.length) throw e;
        console.error(`rate limited / network error - cooling down ${COOLDOWN_MS[i] / 1000}s`);
        await sleep(COOLDOWN_MS[i]);
      }
    }
  }

  async day(day, code = 1) {
    const name = dayKey(day, code);
    const hit = load(name);
    if (hit) {
      return hit.holiday ? { holiday: true } : { holiday: false, spot: hit.spot, CE: objToMap(hit.CE), PE: objToMap(hit.PE) };
    }
    const out = await super.day(day, code);
    save(name, out.holiday ? { holiday: true } : { holiday: false, spot: out.spot, CE: mapToObj(out.CE), PE: mapToObj(out.PE) });
    return out;
  }

  async indexDay(day) {
    const name = indexKey(day);
    const hit = load(name);
    if (hit) return hit;
    const out = await super.indexDay(day);
    save(name, out);
    return out;
  }
}
