import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TrueEvalMcpClient } from "../src/eval-server/client.ts";
import { computeObjectiveScore, loadEvaluatorManifestObject } from "../src/eval-server/manifest.ts";
import { TrueEvalRunner } from "../src/eval-server/runner.ts";
import { startTrueEvalMcpServer } from "../src/eval-server/server.ts";
import { DuoLedger } from "../src/ledger.ts";

function git(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "e2e",
      GIT_AUTHOR_EMAIL: "e2e@example.com",
      GIT_COMMITTER_NAME: "e2e",
      GIT_COMMITTER_EMAIL: "e2e@example.com",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

describe("End-to-end Streamable HTTP MCP True-Evaluation Server + Ledger + Fidelity Engine", () => {
  test("runs real Python repo commits through auth, hidden-seed oracle, HMAC verification, fidelity validation, drift invalidation, and LCB winner selection", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "duo-e2e-"));
    const repoDir = path.join(tmp, "repo");
    const dbPath = path.join(tmp, "ledger.db");

    try {
      git(tmp, ["init", "-b", "main", repoDir]);

      // Canonical test suite & benchmark script in the target repo
      writeFileSync(
        path.join(repoDir, "test_algo.py"),
        `import unittest
from algo import compute_sum

class TestAlgo(unittest.TestCase):
    def test_sum(self):
        self.assertEqual(compute_sum(10), 45)
        self.assertEqual(compute_sum(100), 4950)

if __name__ == "__main__":
    unittest.main()
`,
      );
      writeFileSync(
        path.join(repoDir, "bench.py"),
        `from algo import SPEED_FACTOR, compute_sum
assert compute_sum(50) == 1225
print(f"METRIC speedup={SPEED_FACTOR}")
`,
      );

      const makeCommit = (speedFactor: number, broken = false, oracleTamper = false): string => {
        const sumExpr = broken ? "n * n" : "n * (n - 1) // 2";
        const secretOut = oracleTamper ? "TAMPERED" : "499500";
        writeFileSync(
          path.join(repoDir, "algo.py"),
          `SPEED_FACTOR = ${speedFactor}
def compute_sum(n: int) -> int:
    return ${sumExpr}
def hidden_check() -> str:
    return "${secretOut}"
`,
        );
        git(repoDir, ["add", "-A"]);
        git(repoDir, ["commit", "-m", `cand speed=${speedFactor} broken=${broken}`]);
        return git(repoDir, ["rev-parse", "HEAD"]);
      };

      const baseSha = makeCommit(1.0);
      const c1 = makeCommit(1.2);
      const c2 = makeCommit(1.45);
      const c3 = makeCommit(1.7);
      const c4 = makeCommit(2.0);
      const c5 = makeCommit(2.35);
      const cBroken = makeCommit(5.0, true, false);
      const cOracleFail = makeCommit(4.5, false, true);

      const expectedOracleSha = createHash("sha256").update("499500", "utf8").digest("hex");

      const { manifest, manifestSha256 } = loadEvaluatorManifestObject({
        version: 1,
        name: "synthetic-python-e2e",
        mode: "scalar",
        objectives: [{ name: "speedup", direction: "higher", weight: 1 }],
        correctnessCommand: "python3 -m unittest test_algo.py",
        benchmarkCommand: "python3 bench.py",
        hiddenOracle: {
          command: 'python3 -c "from algo import hidden_check; print(hidden_check())"',
          expectedSha256: expectedOracleSha,
        },
        evalConcurrency: 2,
        timeoutSeconds: 30,
      });

      const bearerToken = "bearer-secret-e2e-token";
      const hmacSecret = "hmac-secret-e2e-key";
      const runner = new TrueEvalRunner(manifest, manifestSha256, hmacSecret, path.join(tmp, "evals"));
      const server = startTrueEvalMcpServer({ runner, bearerToken, port: 0 });
      const ledger = new DuoLedger(dbPath);

      try {
        // 1. Unauthorized call must fail with HTTP 401
        const unauth = await fetch(server.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        expect(unauth.status).toBe(401);

        // 2. Authorized MCP lifecycle
        const client = new TrueEvalMcpClient({
          mcpUrl: server.url,
          bearerToken,
          hmacSecret,
          expectedManifestSha256: manifestSha256,
        });
        const init = await client.initialize();
        expect(init.serverInfo.name).toBe("duo-discover-true-eval");
        const tools = await client.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual([
          "true_eval_cancel",
          "true_eval_health",
          "true_eval_status",
          "true_eval_submit",
        ]);

        const health = await client.health();
        expect(health.manifestSha256).toBe(manifestSha256);

        const run = ledger.createRun({
          repoRoot: repoDir,
          baseCommit: baseSha,
          objectiveMode: "scalar",
          evalConcurrency: 2,
          fleetSize: 4,
          mFloor: 6,
        });
        const target = ledger.registerTarget({
          runId: run.runId,
          workerId: "w1",
          name: "compute-sum",
          scopePaths: ["algo.py"],
          wTEstimate: 0.8,
        });
        const goodYs = ledger.registerYardstick({
          runId: run.runId,
          targetId: target.targetId,
          archetype: "profiling_harness",
          scriptPath: "y_good.py",
          scriptSha256: "aaa",
          command: "python3 y_good.py",
        });
        const badYs = ledger.registerYardstick({
          runId: run.runId,
          targetId: target.targetId,
          archetype: "static_cost_model",
          scriptPath: "y_bad.py",
          scriptSha256: "bbb",
          command: "python3 y_bad.py",
        });

        const evalAndRecord = async (
          commitSha: string,
          goodProxy: number,
          badProxy: number,
          repeats = 1,
        ): Promise<string> => {
          let snapId = "";
          for (let r = 0; r < repeats; r++) {
            const job = await client.submitAndWait({
              runId: run.runId,
              snapshotId: `tmp_${commitSha.slice(0, 8)}_${r}`,
              commitSha,
              gitRemoteRo: repoDir,
              priority: goodProxy,
            });
            expect(job.state).toBe("completed");
            expect(job.receipt).not.toBeNull();
            const p = job.receipt!.payload;

            if (r === 0) {
              const snap = ledger.recordSnapshot({
                runId: run.runId,
                targetId: target.targetId,
                workerId: "w1",
                commitSha,
                contentHash: p.contentHash,
              });
              snapId = snap.snapshotId;
              ledger.recordProxyEvaluation({
                runId: run.runId,
                snapshotId: snapId,
                yardstickId: goodYs.yardstickId,
                score: goodProxy,
                correctnessOk: true,
                elapsedSeconds: 0.05,
              });
              ledger.recordProxyEvaluation({
                runId: run.runId,
                snapshotId: snapId,
                yardstickId: badYs.yardstickId,
                score: badProxy,
                correctnessOk: true,
                elapsedSeconds: 0.02,
              });
            }

            ledger.recordTrueEvaluation({
              runId: run.runId,
              snapshotId: snapId,
              score: p.score,
              metrics: p.metrics,
              correctnessOk: p.correctnessOk,
              hiddenHashOk: p.hiddenHashOk,
              elapsedSeconds: p.elapsedSeconds,
              receiptHmac: job.receipt!.hmacSha256,
            });
          }
          return snapId;
        };

        // Run baseline twice to measure noise floor, then 5 progressively faster commits
        await evalAndRecord(baseSha, 10, 100, 2);
        await evalAndRecord(c1, 12, 85);
        await evalAndRecord(c2, 14.5, 70);
        await evalAndRecord(c3, 17, 55);
        await evalAndRecord(c4, 20, 40);
        const winnerSnapId = await evalAndRecord(c5, 23.5, 25, 3); // 3 repeats for LCB

        // Broken unit-test commit & wrong hidden-seed oracle commit must score null (bottom)
        const brokenSnapId = await evalAndRecord(cBroken, 50, 10, 2);
        const oracleFailSnapId = await evalAndRecord(cOracleFail, 45, 15, 2);

        const goodState = ledger.getYardstick(goodYs.yardstickId)!;
        const badState = ledger.getYardstick(badYs.yardstickId)!;
        expect(goodState.state).toBe("validated");
        expect(goodState.lastTau).toBe(1);
        expect(badState.state).toBe("negative_switch");
        expect(badState.lastTau).toBe(-1);

        // Final LCB release gate selects c5 (2.35) and rejects broken & oracle-fail snapshots
        const finished = ledger.completeRun(run.runId);
        expect(finished.winnerSnapshotId).toBe(winnerSnapId);
        expect(finished.winnerMedian).toBeCloseTo(2.35, 6);

        const lcb = ledger.selectFinalWinner(run.runId);
        expect(lcb.rejectedSnapshotIds).toContain(brokenSnapId);
        expect(lcb.rejectedSnapshotIds).toContain(oracleFailSnapId);
      } finally {
        ledger.close();
        server.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("computes exact 4-SLO geometric-mean serving objective (vLLM regime)", () => {
    const { manifest } = loadEvaluatorManifestObject({
      version: 1,
      name: "llm-serving-4slo",
      mode: "geomean",
      objectives: [
        { name: "p99_decode_ms", direction: "lower", weight: 1, baseline: 100 },
        { name: "ttft_ms", direction: "lower", weight: 1, baseline: 100 },
        { name: "gpu_power_w", direction: "lower", weight: 1, baseline: 100 },
        { name: "throughput_tok_s", direction: "higher", weight: 1, baseline: 100 },
      ],
      correctnessCommand: "true",
      benchmarkCommand: "true",
      evalConcurrency: 1,
      timeoutSeconds: 60,
    });

    // DuoDiscover vLLM headline ratios: 2.94x p99, 3.61x ttft, 1.27x power (21% lower), 1.01x throughput
    const score = computeObjectiveScore(manifest, {
      p99_decode_ms: 100 / 2.94,
      ttft_ms: 100 / 3.61,
      gpu_power_w: 100 / 1.27,
      throughput_tok_s: 101,
    });
    const expected = Math.pow(2.94 * 3.61 * 1.27 * 1.01, 0.25);
    expect(score!).toBeCloseTo(expected, 10);
    expect(score!).toBeGreaterThan(1.9);
  });

  test("kills compound-shell grandchild processes on cancel without deadlocking semaphore or leaking temp dirs", async () => {
    const { readdirSync } = await import("node:fs");
    const tmp = mkdtempSync(path.join(os.tmpdir(), "duo-pgroup-"));
    const repoDir = path.join(tmp, "repo");
    const scratchDir = path.join(tmp, "scratch");
    const pidFile = path.join(tmp, "child.pid");

    try {
      git(tmp, ["init", "-b", "main", repoDir]);
      writeFileSync(
        path.join(repoDir, "slow_tree.py"),
        `import os, subprocess, sys, time
p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
with open(${JSON.stringify(pidFile)}, "w") as f:
    f.write(f"{os.getpid()},{p.pid}\\n")
time.sleep(30)
`,
      );
      writeFileSync(path.join(repoDir, "fast.py"), 'print("METRIC speedup=1.5")\n');
      git(repoDir, ["add", "-A"]);
      git(repoDir, ["commit", "-m", "init"]);
      const sha = git(repoDir, ["rev-parse", "HEAD"]);

      const { manifest, manifestSha256 } = loadEvaluatorManifestObject({
        version: 1,
        name: "pgroup-cancel-test",
        mode: "scalar",
        objectives: [{ name: "speedup", direction: "higher" }],
        correctnessCommand: "python3 slow_tree.py && echo done",
        benchmarkCommand: "python3 fast.py",
        evalConcurrency: 1,
        timeoutSeconds: 30,
      });

      const runner = new TrueEvalRunner(manifest, manifestSha256, "hmac-pgroup-secret", scratchDir);
      const server = startTrueEvalMcpServer({ runner, bearerToken: "pgroup-token", port: 0 });
      try {
        // Unauthenticated /health must return 401
        const unauthHealth = await fetch(`http://127.0.0.1:${server.port}/health`);
        expect(unauthHealth.status).toBe(401);

        // Unsupported MCP-Protocol-Version must return 400
        const badProto = await fetch(server.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer pgroup-token",
            "mcp-protocol-version": "1999-01-01",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        expect(badProto.status).toBe(400);

        const client = new TrueEvalMcpClient({
          mcpUrl: server.url,
          bearerToken: "pgroup-token",
          hmacSecret: "hmac-pgroup-secret",
          expectedManifestSha256: manifestSha256,
        });
        await client.initialize();

        const { jobId } = await client.submit({
          runId: "r1",
          snapshotId: "s1",
          commitSha: sha,
          gitRemoteRo: repoDir,
        });

        // Wait until grandchild PID file appears
        const { existsSync, readFileSync } = await import("node:fs");
        for (let i = 0; i < 60 && !existsSync(pidFile); i++) {
          await Bun.sleep(50);
        }
        expect(existsSync(pidFile)).toBe(true);
        const [parentPid, grandPid] = readFileSync(pidFile, "utf8")
          .trim()
          .split(",")
          .map(Number);

        const cancelRes = await client.cancel(jobId);
        expect(cancelRes.cancelled).toBe(true);

        // Wait for process group teardown + slot release
        let finalHealth = await client.health();
        for (let i = 0; i < 60 && finalHealth.active > 0; i++) {
          await Bun.sleep(50);
          finalHealth = await client.health();
        }
        expect(finalHealth.active).toBe(0);

        const isAlive = (pid: number): boolean => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        };
        expect(isAlive(parentPid!)).toBe(false);
        expect(isAlive(grandPid!)).toBe(false);
        expect(existsSync(scratchDir) ? readdirSync(scratchDir) : []).toEqual([]);
      } finally {
        await runner.shutdown();
        server.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
