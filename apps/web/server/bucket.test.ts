// Checks infra/r2, the bucket rules applied by hand with infra/r2/apply.sh,
// against the keys and lifetimes the code uses.
import { readFileSync } from "node:fs";
import { DEMO_PREFIX, JOB_TTL_SECONDS, stemKey, uploadKey } from "@stem-player-web/core";
import { describe, expect, test } from "vitest";

interface Condition {
  type: string;
  maxAge?: number;
}

interface LifecycleRule {
  id: string;
  enabled: boolean;
  conditions: { prefix: string };
  deleteObjectsTransition?: { condition: Condition };
  abortMultipartUploadsTransition?: { condition: Condition };
}

interface CorsRule {
  allowed: { origins: string[]; methods: string[]; headers?: string[] };
}

const read = <T>(name: string): T => JSON.parse(readFileSync(new URL(`../../../infra/r2/${name}`, import.meta.url), "utf8"));
const lifecycle = read<{ rules: LifecycleRule[] }>("lifecycle.json").rules;
const cors = read<{ rules: CorsRule[] }>("cors.json").rules;

const deletes = lifecycle.filter((rule) => rule.enabled && rule.deleteObjectsTransition);
const deletesAt = (key: string) => deletes.filter((rule) => key.startsWith(rule.conditions.prefix));

describe("lifecycle", () => {
  const hash = "0123456789abcdef0123456789abcdef";

  test.each([
    ["an upload", uploadKey(crypto.randomUUID())],
    ["a stem", stemKey(hash, "vocals")],
  ])("deletes %s once its job record has expired", (_case, key) => {
    const rules = deletesAt(key);
    expect(rules).not.toHaveLength(0);
    for (const rule of rules) expect(rule.deleteObjectsTransition?.condition).toEqual({ type: "Age", maxAge: JOB_TTL_SECONDS });
  });

  test("never deletes the demo song", () => {
    expect(deletesAt(`${DEMO_PREFIX}vocals.m4a`)).toEqual([]);
  });

  test("only abandoned multipart uploads are cleared bucket-wide", () => {
    for (const rule of lifecycle.filter((r) => r.conditions.prefix === "")) {
      expect(rule.deleteObjectsTransition).toBeUndefined();
      expect(rule.abortMultipartUploadsTransition?.condition.type).toBe("Age");
    }
  });
});

describe("cors", () => {
  const origins = cors.flatMap((rule) => rule.allowed.origins);

  test("names exact https origins, never a wildcard or a local one", () => {
    expect(origins).not.toHaveLength(0);
    for (const origin of origins) {
      expect(new URL(origin).origin).toBe(origin);
      expect(origin).toMatch(/^https:\/\//);
      expect(origin).not.toMatch(/\*|localhost|127\.0\.0\.1/);
    }
  });

  test("allows the signed upload and download and nothing else", () => {
    for (const rule of cors) expect(["GET", "HEAD", "PUT"]).toEqual(expect.arrayContaining(rule.allowed.methods));
    expect(cors.some((rule) => rule.allowed.methods.includes("PUT") && rule.allowed.headers?.includes("content-type"))).toBe(true);
  });
});
