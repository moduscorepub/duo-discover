import { describe, expect, test } from "bun:test";
import { signEvalReceipt, verifyEvalReceipt } from "../src/eval-server/crypto.ts";
import { evaluateSubmissionGuardrails } from "../src/guardrails.ts";

describe("Pre-evaluation policy & scope guardrails", () => {
  test("allows clean in-scope algorithmic rewrite under validated yardstick", () => {
    const res = evaluateSubmissionGuardrails({
      target: { scopePaths: ["src/matcher.py"] },
      yardstick: { state: "validated", candidatesTested: 5 },
      requireYardstickRun: true,
      changedPaths: ["src/matcher.py"],
      unifiedDiff: `--- a/src/matcher.py\n+++ b/src/matcher.py\n@@ -1,2 +1,2 @@\n-for x in items:\n+index = {k: v for k, v in items}\n`,
    });
    expect(res.allowed).toBe(true);
    expect(res.violations).toEqual([]);
  });

  test("blocks out-of-scope edits, invalidated yardsticks, pragmas, lock removal, precision relaxation, and test tampering", () => {
    const res = evaluateSubmissionGuardrails({
      target: { scopePaths: ["src/engine.c"] },
      yardstick: { state: "invalidated", candidatesTested: 10 },
      requireYardstickRun: true,
      changedPaths: ["src/engine.c", "tests/test_engine.py", "compliance/audit_rules.py"],
      unifiedDiff: [
        "--- a/src/engine.c",
        "+++ b/src/engine.c",
        "+#pragma GCC optimize(\"O3\")",
        "+int bCoreMutex = 0;",
        "+torch.backends.cuda.matmul.allow_tf32 = True",
      ].join("\n"),
    });

    expect(res.allowed).toBe(false);
    const rules = new Set(res.violations.map((v) => v.rule));
    expect(rules.has("yardstick_invalidated")).toBe(true);
    expect(rules.has("scope_violation")).toBe(true);
    expect(rules.has("test_or_eval_tampering")).toBe(true);
    expect(rules.has("protected_path")).toBe(true);
    expect(rules.has("compiler_pragma")).toBe(true);
    expect(rules.has("concurrency_weakening")).toBe(true);
    expect(rules.has("precision_relaxation")).toBe(true);
  });

  test("blocks candidate submission when yardstick was never run", () => {
    const res = evaluateSubmissionGuardrails({
      target: { scopePaths: ["src/"] },
      yardstick: { state: "untested", candidatesTested: 0 },
      requireYardstickRun: true,
      changedPaths: ["src/hot.py"],
      unifiedDiff: "+++ b/src/hot.py\n+x = 1\n",
    });
    expect(res.allowed).toBe(false);
    expect(res.violations[0]!.rule).toBe("yardstick_unrun");
  });
});

describe("HMAC-SHA256 evaluation receipt tamper detection", () => {
  test("verifies authentic receipt and rejects tampered score, commitSha, or manifest digest", () => {
    const secret = "test-hmac-secret-256-bits";
    const receipt = signEvalReceipt(
      {
        runId: "run_1",
        snapshotId: "snap_1",
        commitSha: "abcdef1234567890",
        contentHash: "111111",
        manifestSha256: "222222",
        score: 1.42,
        metrics: { wall_seconds: 0.7 },
        correctnessOk: true,
        hiddenHashOk: true,
        elapsedSeconds: 3.2,
        evaluatedAt: "2026-12-14T00:00:00Z",
      },
      secret,
    );

    expect(
      verifyEvalReceipt(receipt, secret, {
        commitSha: "abcdef1234567890",
        manifestSha256: "222222",
        runId: "run_1",
      }).valid,
    ).toBe(true);

    // Tamper with score
    const tampered = structuredClone(receipt);
    tampered.payload.score = 9.99;
    expect(verifyEvalReceipt(tampered, secret).valid).toBe(false);

    // Wrong manifest digest fails closed
    expect(verifyEvalReceipt(receipt, secret, { manifestSha256: "333333" }).valid).toBe(false);
  });
});
