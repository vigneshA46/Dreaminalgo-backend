/**
 * Read-only access to the FOREX data bucket on Cloudflare R2 (a different bucket and different keys than the NIFTY data).
 *
 * .env (use a token with Object Read permission only):
 *   FOREX_R2_ACCOUNT_ID         account id, builds https://<id>.r2.cloudflarestorage.com   (or set FOREX_R2_ENDPOINT yourself)
 *   FOREX_R2_BUCKET             bucket name
 *   FOREX_R2_ACCESS_KEY_ID      read key id
 *   FOREX_R2_SECRET_ACCESS_KEY  read key secret
 *   FOREX_R2_PREFIX             optional, folder in front of market/ (default none)
 *
 * Requests are signed with AWS SigV4 using node:crypto, like backtest/cloudflareData.js (no SDK).
 */

import crypto from "crypto";
import { BacktestError } from "../backtest/backtest.service.js";

const cfg = () => {
  const endpoint = (process.env.FOREX_R2_ENDPOINT || (process.env.FOREX_R2_ACCOUNT_ID ? `https://${process.env.FOREX_R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : "")).replace(/\/+$/, "");
  let prefix = (process.env.FOREX_R2_PREFIX || "").replace(/^\/+/, "");
  if (prefix && !prefix.endsWith("/")) prefix += "/";
  return {
    endpoint,
    bucket: process.env.FOREX_R2_BUCKET || "",
    keyId: process.env.FOREX_R2_ACCESS_KEY_ID || "",
    secret: process.env.FOREX_R2_SECRET_ACCESS_KEY || "",
    prefix,
  };
};

export const forexConfigured = () => {
  const c = cfg();
  return !!(c.endpoint && c.bucket && c.keyId && c.secret);
};

export const forexPrefix = () => cfg().prefix;

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const hmac = (key, s) => crypto.createHmac("sha256", key).update(s).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

/** SigV4 headers for a GET of `path` with an already canonical query string */
function sign(c, host, path, query) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8);
  const payloadHash = sha256("");
  const headers = { host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  const names = Object.keys(headers).sort();
  const canonical = ["GET", path, query, ...names.map((n) => `${n}:${headers[n]}`), "", names.join(";"), payloadHash].join("\n");
  const scope = `${date}/auto/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  let k = hmac("AWS4" + c.secret, date);
  k = hmac(k, "auto");
  k = hmac(k, "s3");
  k = hmac(k, "aws4_request");
  const signature = crypto.createHmac("sha256", k).update(toSign).digest("hex");
  return {
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${c.keyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}

async function get(pathSuffix, queryPairs = []) {
  const c = cfg();
  if (!forexConfigured()) throw new BacktestError("Forex data is not configured on this server", 503);
  const url = new URL(c.endpoint);
  const path = `/${c.bucket}${pathSuffix}`;
  const query = queryPairs
    .map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${c.endpoint}${path}${query ? `?${query}` : ""}`, { headers: sign(c, url.host, path, query), signal: AbortSignal.timeout(60000) });
      if (res.status === 404) return null;
      if (res.status === 200) return Buffer.from(await res.arrayBuffer());
      lastErr = new Error(`Cloudflare R2 answered ${res.status}`);
      if (res.status === 403 || res.status === 401) break;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
  }
  console.error("[forex-data]", pathSuffix, lastErr?.message);
  throw new BacktestError("Forex data is temporarily unavailable. Please try again later.", 503);
}

/** bytes of one object (key relative to FOREX_R2_PREFIX), null when it does not exist */
export const getForexObject = (key) => get(`/${`${cfg().prefix}${key}`.split("/").map(enc).join("/")}`);

/** every object key under a prefix (relative to FOREX_R2_PREFIX), ListObjectsV2 */
export async function listForexKeys(prefix) {
  const base = cfg().prefix;
  const keys = [];
  let token = null;
  for (let page = 0; page < 50; page++) {
    const q = [["list-type", "2"], ["prefix", `${base}${prefix}`]];
    if (token) q.push(["continuation-token", token]);
    const buf = await get("", q);
    if (!buf) break;
    const xml = buf.toString("utf8");
    for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(m[1].slice(base.length));
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] : null;
    if (!token) break;
  }
  return keys;
}
