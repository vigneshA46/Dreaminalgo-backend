/**
 * Small R2 writer for the derived files of the market charts (daily.json.gz, strikes.json.gz).
 * Uses the READ+WRITE key that the data sync already uses (R2_READ_WRITE_ACCESS_KEY_ID / R2_READ_WRITE_ACCESS_KEY).
 * When that key is missing, writing is simply skipped and the data is rebuilt after a restart instead.
 */
import crypto from "crypto";
import zlib from "zlib";
import { promisify } from "util";

const gzip = promisify(zlib.gzip);

const cfg = () => ({
  endpoint: (process.env.R2_S3_ENDPOINT || "").replace(/\/+$/, ""),
  bucket: process.env.R2_BUCKET_NAME || process.env.R2_BUCKET || "",
  keyId: process.env.R2_READ_WRITE_ACCESS_KEY_ID || "",
  secret: process.env.R2_READ_WRITE_ACCESS_KEY || "",
});

export const writeConfigured = () => {
  const c = cfg();
  return !!(c.endpoint && c.bucket && c.keyId && c.secret);
};

const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
const hmac = (key, s) => crypto.createHmac("sha256", key).update(s).digest();

/** PUT <key> with the gzipped JSON of `obj` (AWS SigV4, node:crypto only) */
export async function putGzJson(key, obj) {
  const c = cfg();
  const body = await gzip(JSON.stringify(obj));
  const url = new URL(c.endpoint);
  const path = `/${c.bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8);
  const payloadHash = sha256(body);
  const headers = { host: url.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  const names = Object.keys(headers).sort();
  const canonical = ["PUT", path, "", ...names.map((n) => `${n}:${headers[n]}`), "", names.join(";"), payloadHash].join("\n");
  const scope = `${date}/auto/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  let k = hmac("AWS4" + c.secret, date);
  k = hmac(k, "auto");
  k = hmac(k, "s3");
  k = hmac(k, "aws4_request");
  const signature = crypto.createHmac("sha256", k).update(toSign).digest("hex");
  const res = await fetch(`${c.endpoint}${path}`, {
    method: "PUT",
    headers: {
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      "content-type": "application/octet-stream",
      Authorization: `AWS4-HMAC-SHA256 Credential=${c.keyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
    },
    body,
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`R2 PUT ${key} answered ${res.status}`);
  return body.length;
}
