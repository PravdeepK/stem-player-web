// Cloudflare R2 through its S3 API. The browser uploads and downloads straight
// from the bucket with presigned URLs, so no audio passes through a function.
// SigV4 query signing is a few HMACs, which beats pulling in the AWS SDK for
// three kinds of URL.
import { createHash, createHmac } from "node:crypto";
import { STEM_CONTENT_TYPE, STEM_EXT, STEM_NAMES, demoStemKey, stemKey } from "@stem-player-web/core";

export interface Storage {
  // No bucket behind it: uploads are skipped and stems point at the demo song.
  mock: boolean;
  /** A PUT URL that only accepts exactly `size` bytes of `contentType`, or null when there is nowhere to upload. */
  uploadUrl(key: string, size: number, contentType: string, expiresIn: number): string | null;
  downloadUrl(key: string, expiresIn: number): string;
  /** The object's size in bytes and its type, or null when it doesn't exist. */
  head(key: string, signal?: AbortSignal): Promise<ObjectInfo | null>;
}

export interface ObjectInfo {
  size: number;
  contentType: string;
}

export class StorageError extends Error {}

// encodeURIComponent leaves these alone, but SigV4 wants them escaped.
const encode = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

export interface PresignOptions {
  method: "GET" | "PUT" | "HEAD";
  // Path segments already percent-encoded.
  url: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  expiresIn: number;
  now: number;
  // Headers the caller has to send with exactly these values, or the URL is refused.
  headers?: Record<string, string>;
}

/** An S3 presigned URL (SigV4, query string auth, unsigned payload). */
export function presign({ method, url, region, accessKeyId, secretAccessKey, expiresIn, now, headers = {} }: PresignOptions) {
  const target = new URL(url);
  const amzDate = new Date(now).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;

  const signed: Record<string, string> = { host: target.host };
  for (const [name, value] of Object.entries(headers)) signed[name.toLowerCase()] = value.trim();
  const names = Object.keys(signed).sort();

  const query = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${accessKeyId}/${scope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresIn)],
    ["X-Amz-SignedHeaders", names.join(";")],
  ]
    .map(([name, value]) => `${encode(name)}=${encode(value)}`)
    .sort()
    .join("&");

  const canonical = [
    method,
    target.pathname,
    query,
    names.map((name) => `${name}:${signed[name]}\n`).join(""),
    names.join(";"),
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), "s3"), "aws4_request");
  const signature = createHmac("sha256", key).update(stringToSign).digest("hex");
  return `${target.origin}${target.pathname}?${query}&X-Amz-Signature=${signature}`;
}

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

// A HEAD is signed for a moment, since it's used straight away.
const HEAD_URL_TTL_SECONDS = 60;

export function r2Storage({ accountId, accessKeyId, secretAccessKey, bucket, fetch = globalThis.fetch, now = Date.now }: R2Config): Storage {
  const objectUrl = (key: string) =>
    `https://${accountId}.r2.cloudflarestorage.com/${encode(bucket)}/${key.split("/").map(encode).join("/")}`;
  const sign = (method: PresignOptions["method"], key: string, expiresIn: number, headers?: Record<string, string>) =>
    presign({ method, url: objectUrl(key), region: "auto", accessKeyId, secretAccessKey, expiresIn, now: now(), headers });

  return {
    mock: false,
    uploadUrl: (key, size, contentType, expiresIn) =>
      sign("PUT", key, expiresIn, { "content-length": String(size), "content-type": contentType }),
    downloadUrl: (key, expiresIn) => sign("GET", key, expiresIn),
    async head(key, signal) {
      let res: Response;
      try {
        res = await fetch(sign("HEAD", key, HEAD_URL_TTL_SECONDS), { method: "HEAD", signal });
      } catch (err) {
        throw new StorageError(`R2 unreachable: ${err instanceof Error ? err.message : err}`);
      }
      if (res.status === 404) return null;
      if (!res.ok) throw new StorageError(`R2 answered ${res.status} to HEAD ${key}`);
      const length = Number(res.headers.get("content-length"));
      if (!res.headers.has("content-length") || !Number.isFinite(length)) throw new StorageError(`R2 sent no size for ${key}`);
      return { size: length, contentType: res.headers.get("content-type") ?? "" };
    },
  };
}

// The released mp3's hash, the same one lib/stemApi/demo.ts builds its id from,
// so picking that file exercises the cache-hit path against the mock.
export const DEMO_HASH = "8dadfc64562b8234f5bf3b3c2ea536cb";

/**
 * Stands in for the bucket where there are no R2 keys. Nothing is uploaded, and
 * every song's stems are the demo song's, served from NEXT_PUBLIC_DEMO_BASE_URL.
 */
export function mockStorage(demoBaseUrl = ""): Storage {
  const base = demoBaseUrl && !demoBaseUrl.endsWith("/") ? `${demoBaseUrl}/` : demoBaseUrl;
  return {
    mock: true,
    uploadUrl: () => null,
    downloadUrl(key) {
      const stem = STEM_NAMES.find((name) => key.endsWith(`/${name}.${STEM_EXT}`));
      return stem ? `${base}${demoStemKey(stem)}` : `${base}${key}`;
    },
    async head(key) {
      return STEM_NAMES.some((name) => key === stemKey(DEMO_HASH, name)) ? { size: 1, contentType: STEM_CONTENT_TYPE } : null;
    },
  };
}

/** Real R2 only on the production deploy with every key set; the mock anywhere else. */
export function storageFromEnv(env: Record<string, string | undefined>, fetch?: typeof globalThis.fetch): Storage {
  const { R2_ACCOUNT_ID: accountId, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey, R2_BUCKET: bucket } = env;
  if (env.VERCEL_ENV !== "production" || !accountId || !accessKeyId || !secretAccessKey || !bucket) {
    return mockStorage(env.NEXT_PUBLIC_DEMO_BASE_URL);
  }
  return r2Storage({ accountId, accessKeyId, secretAccessKey, bucket, fetch });
}
