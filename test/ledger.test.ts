import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DuoLedger } from "../src/ledger.ts";
import { createDuoPreludeHandler } from "../src/prelude.ts";

describe("DuoLedger (real SQLite WAL) & host EvalPrelude handler", () => {
  test("pools states across agents sharing a yardstick, computes r=c_f/c_g, and exports sealed audit bundle", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "duo-ledger-test-"));
    const dbPath = path.join(tmp, "ledger.db");
    const ledger = new DuoLedger(dbPath);

    try {
      const prelude = createDuoPreludeHandler(ledger);
      const runResp = await prelude({
        action: "run_create",
        params: {
          repoRoot: "/workspace/sample",
          baseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          objectiveMode: "scalar",
          evalConcurrency: 1,
          fleetSize: 4,
          mFloor: 6,
        },
      });
      expect(runResp.ok).toBe(true);
      const runId = (runResp.details as { runId: string }).runId;

      const t = ledger.registerTarget({
        runId,
        workerId: "worker-1",
        name: "hot-loop",
        scopePaths: ["src/hot.py"],
        symbolIds: ["hot_compute"],
        wTEstimate: 0.65,
      });

      const ys = ledger.registerYardstick({
        runId,
        targetId: t.targetId,
        archetype: "profiling_harness",
        scriptPath: ".duo-yardsticks/hot.py",
        scriptSha256: "deadbeef",
        command: "python3 .duo-yardsticks/hot.py",
      });

      // Seed noise floor with two identical baseline true evals (same contentHash)
      const s0a = ledger.recordSnapshot({
        runId,
        targetId: t.targetId,
        workerId: "worker-1",
        commitSha: "1000000000000000000000000000000000000000",
        contentHash: "hash_base",
      });
      const s0b = ledger.recordSnapshot({
        runId,
        targetId: t.targetId,
        workerId: "worker-2",
        commitSha: "1000000000000000000000000000000000000000",
        contentHash: "hash_base",
      });

      ledger.recordProxyEvaluation({
        runId,
        snapshotId: s0a.snapshotId,
        yardstickId: ys.yardstickId,
        score: 10,
        correctnessOk: true,
        elapsedSeconds: 2.0,
      });
      ledger.recordTrueEvaluation({
        runId,
        snapshotId: s0a.snapshotId,
        score: 1.0,
        correctnessOk: true,
        hiddenHashOk: true,
        elapsedSeconds: 100.0,
      });
      const noiseCheck = ledger.recordTrueEvaluation({
        runId,
        snapshotId: s0b.snapshotId,
        score: 1.005,
        correctnessOk: true,
        hiddenHashOk: true,
        elapsedSeconds: 100.0,
      });
      expect(noiseCheck.noise.measured).toBe(true);
      expect(noiseCheck.noise.df).toBe(1);

      // Pool 5 more states across worker-1 AND worker-2 sharing the same yardstick
      const gains = [1.15, 1.32, 1.55, 1.78, 2.05];
      let bestSnapId = s0a.snapshotId;
      for (let i = 0; i < gains.length; i++) {
        const snap = ledger.recordSnapshot({
          runId,
          targetId: t.targetId,
          workerId: i % 2 === 0 ? "worker-1" : "worker-2",
          commitSha: `200000000000000000000000000000000000000${i}`,
          contentHash: `hash_cand_${i}`,
          diffFiles: 1,
          diffLines: 25 + i * 5,
        });
        ledger.recordProxyEvaluation({
          runId,
          snapshotId: snap.snapshotId,
          yardstickId: ys.yardstickId,
          score: 10 * gains[i]!,
          correctnessOk: true,
          elapsedSeconds: 2.0,
        });
        ledger.recordTrueEvaluation({
          runId,
          snapshotId: snap.snapshotId,
          score: gains[i]!,
          correctnessOk: true,
          hiddenHashOk: true,
          elapsedSeconds: 100.0,
        });
        bestSnapId = snap.snapshotId;
      }

      const updatedYs = ledger.getYardstick(ys.yardstickId)!;
      expect(updatedYs.state).toBe("validated");
      expect(updatedYs.lastTau).toBe(1);
      expect(updatedYs.speedRatioR).toBeCloseTo(50, 5); // 100s / 2s
      expect(updatedYs.candidatesTested).toBe(6);

      // Re-evaluate winner for Student-t LCB release gate
      ledger.recordTrueEvaluation({
        runId,
        snapshotId: bestSnapId,
        score: 2.04,
        correctnessOk: true,
        hiddenHashOk: true,
        elapsedSeconds: 100.0,
      });
      ledger.recordTrueEvaluation({
        runId,
        snapshotId: bestSnapId,
        score: 2.06,
        correctnessOk: true,
        hiddenHashOk: true,
        elapsedSeconds: 100.0,
      });

      const brief = ledger.appendBrief({
        runId,
        kind: "transfer_available",
        payload: { snapshotId: bestSnapId, gain: 2.05 },
      });
      expect(brief.seq).toBe(1);

      const completed = ledger.completeRun(runId);
      expect(completed.status).toBe("completed");
      expect(completed.winnerSnapshotId).toBe(bestSnapId);
      expect(completed.winnerMedian).toBeCloseTo(2.05, 6);

      const bundle = ledger.exportAuditBundle(runId);
      expect(bundle.schemaVersion).toBe(1);
      expect(bundle.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(bundle.briefs.length).toBe(1);
      expect(bundle.lcbSelection.winnerSnapshotId).toBe(bestSnapId);
    } finally {
      ledger.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
