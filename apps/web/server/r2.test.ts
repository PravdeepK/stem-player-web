import { stemKey } from "@stem-player-web/core";
import { describe, expect, test, vi } from "vitest";
import { DEMO_HASH, StorageError, mockStorage, presign, r2Storage, storageFromEnv } from "./r2";

const NOW = Date.parse("2026-11-30T12:00:00Z");
const CONFIG = { accountId: "acct", accessKeyId: "key-id", secretAccessKey: "secret", bucket: "stems-bucket", now: () => NOW };

describe("presign", () => {
  test("matches the presigned GET example in Amazon's S3 docs", () => {
    const url = presign({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      expiresIn: 86400,
      now: Date.parse("2013-05-24T00:00:00Z"),
    });
    expect(url).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt" +
        "?X-Amz-Algorithm=AWS4-HMAC-SHA256" +
        "&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request" +
        "&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host" +
        "&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });
});

describe("r2Storage", () => {
  test("signs the size and type into an upload URL on the account's endpoint", () => {
    const url = new URL(r2Storage(CONFIG).uploadUrl("uploads/job", 1234, "audio/mpeg", 300)!);
    expect(`${url.origin}${url.pathname}`).toBe("https://acct.r2.cloudflarestorage.com/stems-bucket/uploads/job");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(url.searchParams.get("X-Amz-Credential")).toBe("key-id/20261130/auto/s3/aws4_request");
  });

  test("a different size gives a different signature", () => {
    const storage = r2Storage(CONFIG);
    const sig = (size: number) => new URL(storage.uploadUrl("uploads/job", size, "audio/mpeg", 300)!).searchParams.get("X-Amz-Signature");
    expect(sig(1234)).not.toBe(sig(1235));
  });

  test("reads an object's size with a signed HEAD", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200, headers: { "Content-Length": "4321", "Content-Type": "audio/mpeg" } }));
    await expect(r2Storage({ ...CONFIG, fetch }).head("uploads/job")).resolves.toEqual({ size: 4321, contentType: "audio/mpeg" });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe("HEAD");
    expect(url).toContain("/stems-bucket/uploads/job?");
    expect(url).toContain("X-Amz-Signature=");
  });

  test("a missing object has no size", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 404 }));
    await expect(r2Storage({ ...CONFIG, fetch }).head("uploads/job")).resolves.toBeNull();
  });

  test("an R2 error or outage throws rather than reading as missing", async () => {
    const failing = vi.fn(async () => new Response(null, { status: 500 }));
    await expect(r2Storage({ ...CONFIG, fetch: failing }).head("uploads/job")).rejects.toThrow(StorageError);
    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(r2Storage({ ...CONFIG, fetch: down }).head("uploads/job")).rejects.toThrow(StorageError);
  });
});

describe("mockStorage", () => {
  test("has nowhere to upload and serves the demo song's stems", async () => {
    const storage = mockStorage("/demo-base");
    expect(storage.uploadUrl("uploads/job", 1, "audio/mpeg", 300)).toBeNull();
    expect(storage.downloadUrl(stemKey("0".repeat(32), "drums"), 600)).toBe("/demo-base/demo/drums.m4a");
    await expect(storage.head(stemKey(DEMO_HASH, "vocals"))).resolves.toMatchObject({ size: 1 });
    await expect(storage.head(stemKey("0".repeat(32), "vocals"))).resolves.toBeNull();
  });
});

describe("storageFromEnv", () => {
  const keys = { R2_ACCOUNT_ID: "a", R2_ACCESS_KEY_ID: "b", R2_SECRET_ACCESS_KEY: "c", R2_BUCKET: "d" };

  test("uses the bucket only in production with every key", () => {
    expect(storageFromEnv({ ...keys, VERCEL_ENV: "production" }).mock).toBe(false);
    expect(storageFromEnv({ ...keys, VERCEL_ENV: "preview" }).mock).toBe(true);
    expect(storageFromEnv(keys).mock).toBe(true);
    expect(storageFromEnv({ ...keys, R2_BUCKET: "", VERCEL_ENV: "production" }).mock).toBe(true);
  });
});
