/**
 * Canonical JSON serialization, timing-safe bearer auth, and HMAC-SHA256
 * receipt signing / verification for the isolated True-Evaluation Server.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { EvalReceiptPayload, SignedEvalReceipt } from "../types.ts";

/** Recursively sort object keys to produce deterministic RFC 8259 canonical JSON. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => (item === undefined || typeof item === "function" || typeof item === "symbol" ? "null" : canonicalJson(item)))
      .join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs = keys
    .filter((k) => obj[k] !== undefined && typeof obj[k] !== "function" && typeof obj[k] !== "symbol")
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${pairs.join(",")}}`;
}

/** Timing-safe comparison of two secrets via fixed-length SHA-256 digests. */
export function timingSafeSecretEqual(provided: string, expected: string): boolean {
  const hProvided = createHash("sha256").update(provided, "utf8").digest();
  const hExpected = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(hProvided, hExpected);
}

/** Sign an evaluation receipt payload using HMAC-SHA256. Rejects empty secret keys. */
export function signEvalReceipt(
  payload: EvalReceiptPayload,
  hmacSecret: string,
): SignedEvalReceipt {
  if (typeof hmacSecret !== "string" || hmacSecret.length === 0) {
    throw new Error("HMAC signing secret must be a non-empty string");
  }
  const mac = createHmac("sha256", hmacSecret)
    .update(canonicalJson(payload), "utf8")
    .digest("hex");
  return { payload, hmacSha256: mac };
}

/** Verify a signed evaluation receipt (timing-safe, fails closed on any tamper or binding mismatch). */
export function verifyEvalReceipt(
  receipt: SignedEvalReceipt,
  hmacSecret: string,
  expected?: {
    commitSha?: string;
    snapshotId?: string;
    manifestSha256?: string;
    runId?: string;
  },
): { valid: boolean; reason?: string } {
  if (typeof hmacSecret !== "string" || hmacSecret.length === 0) {
    return { valid: false, reason: "HMAC verification secret must be non-empty" };
  }
  if (!receipt || !receipt.payload || typeof receipt.hmacSha256 !== "string") {
    return { valid: false, reason: "Malformed receipt structure" };
  }
  const expectedMac = createHmac("sha256", hmacSecret)
    .update(canonicalJson(receipt.payload), "utf8")
    .digest("hex");

  if (!timingSafeSecretEqual(receipt.hmacSha256, expectedMac)) {
    return { valid: false, reason: "HMAC-SHA256 signature mismatch (possible tampering)" };
  }
  if (expected?.commitSha !== undefined && receipt.payload.commitSha !== expected.commitSha) {
    return {
      valid: false,
      reason: `Commit SHA mismatch: receipt=${receipt.payload.commitSha}, expected=${expected.commitSha}`,
    };
  }
  if (expected?.snapshotId !== undefined && receipt.payload.snapshotId !== expected.snapshotId) {
    return {
      valid: false,
      reason: `Snapshot ID mismatch: receipt=${receipt.payload.snapshotId}, expected=${expected.snapshotId}`,
    };
  }
  if (
    expected?.manifestSha256 !== undefined &&
    receipt.payload.manifestSha256 !== expected.manifestSha256
  ) {
    return {
      valid: false,
      reason: `Manifest digest mismatch: receipt=${receipt.payload.manifestSha256}, expected=${expected.manifestSha256}`,
    };
  }
  if (expected?.runId !== undefined && receipt.payload.runId !== expected.runId) {
    return {
      valid: false,
      reason: `Run ID mismatch: receipt=${receipt.payload.runId}, expected=${expected.runId}`,
    };
  }
  return { valid: true };
}
