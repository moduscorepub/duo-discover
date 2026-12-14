/**
 * Priority-scheduled, POSIX process-group-isolated True-Evaluation runner.
 *
 * Security & durability invariants:
 *  - Every child command runs in its own detached POSIX process group (`detached: true`)
 *    and is torn down via `process.kill(-pid, "SIGTERM")` -> `"SIGKILL"`, guaranteeing
 *    compound shells and grandchild worker processes cannot orphan or deadlock slots.
 *  - Git checkout runs with a minimal allowlisted environment (zero host/HMAC/bearer
 *    secret leakage) and `--` argument separation to block git option injection.
 *  - Incoming RPC parameters (`runId`, `snapshotId`, `commitSha`, `gitRemoteRo`,
 *    `priority`, `baselineMetrics`) are strictly validated before enqueuing.
 */

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeSourceContentHash } from "../content-hash.ts";
import type { EvalReceiptPayload, EvaluatorManifest, SignedEvalReceipt } from "../types.ts";
import { signEvalReceipt } from "./crypto.ts";
import { computeObjectiveScore, parseBenchmarkMetrics } from "./manifest.ts";

export type EvalJobState = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface SubmitEvalJobInput {
  runId: string;
  snapshotId: string;
  commitSha: string;
  gitRemoteRo: string;
  /** Higher numeric priority runs earlier when jobs queue behind eval_concurrency. */
  priority?: number;
  /** Optional baseline metrics map for runtime normalization (validated > 0 and signed into receipt). */
  baselineMetrics?: Record<string, number>;
}

export interface EvalJobRecord {
  jobId: string;
  runId: string;
  snapshotId: string;
  commitSha: string;
  priority: number;
  state: EvalJobState;
  queuedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  elapsedSeconds: number | null;
  receipt: SignedEvalReceipt | null;
  error: string | null;
  stdoutTail: string | null;
}

interface QueuedWaiter {
  jobId: string;
  priority: number;
  seq: number;
  resolve: () => void;
  reject: (err: Error) => void;
}

class PrioritySemaphore {
  private active = 0;
  private seq = 0;
  private readonly waiters: QueuedWaiter[] = [];

  constructor(public readonly capacity: number) {}

  get activeCount(): number {
    return this.active;
  }

  get queuedCount(): number {
    return this.waiters.length;
  }

  /**
   * Synchronously reserve a slot or insert into the priority queue, returning both the
   * exact 0-based queue position (0 = starts immediately or front of queue) and readiness promise.
   */
  acquireWithPosition(jobId: string, priority: number): {
    queuedPosition: number;
    ready: Promise<void>;
  } {
    if (this.active < this.capacity) {
      this.active += 1;
      return { queuedPosition: 0, ready: Promise.resolve() };
    }
    let resolveFn!: () => void;
    let rejectFn!: (err: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    const waiter: QueuedWaiter = {
      jobId,
      priority,
      seq: ++this.seq,
      resolve: resolveFn,
      reject: rejectFn,
    };
    this.waiters.push(waiter);
    this.waiters.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
    const queuedPosition = this.waiters.findIndex((w) => w.jobId === jobId) + 1;
    return { queuedPosition, ready };
  }

  cancelQueued(jobId: string): boolean {
    const idx = this.waiters.findIndex((w) => w.jobId === jobId);
    if (idx === -1) return false;
    const [removed] = this.waiters.splice(idx, 1);
    removed!.reject(new Error("Job cancelled while queued"));
    return true;
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      next.resolve();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }
}

interface CommandOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  elapsedSeconds: number;
}

function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 1) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited
    }
  }
}

async function runIsolatedShellCommand(
  command: string,
  cwd: string,
  env: Record<string, string | undefined>,
  timeoutMs: number,
  abortSignal: AbortSignal,
): Promise<CommandOutcome> {
  if (abortSignal.aborted) {
    return {
      exitCode: -1,
      stdout: "",
      stderr: "Aborted before spawn",
      timedOut: false,
      cancelled: true,
      elapsedSeconds: 0,
    };
  }

  const start = performance.now();
  const child = spawn("/bin/sh", ["-c", command], {
    cwd,
    env: env as NodeJS.ProcessEnv,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let timedOut = false;
  let cancelled = false;
  let settled = false;
  let stdout = "";
  let stderr = "";
  let sigkillTimer: ReturnType<typeof setTimeout> | null = null;
  let forceResolveTimer: ReturnType<typeof setTimeout> | null = null;

  const MAX_CAPTURE_CHARS = 256_000;
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (stdout.length < MAX_CAPTURE_CHARS) stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    if (stderr.length < MAX_CAPTURE_CHARS) stderr += chunk;
  });

  return new Promise<CommandOutcome>((resolve) => {
    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      if (forceResolveTimer) clearTimeout(forceResolveTimer);
      abortSignal.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        stdout,
        stderr,
        timedOut,
        cancelled,
        elapsedSeconds: (performance.now() - start) / 1000,
      });
    };

    const killGroup = (): void => {
      signalProcessGroup(child.pid, "SIGTERM");
      if (!sigkillTimer) {
        sigkillTimer = setTimeout(() => {
          signalProcessGroup(child.pid, "SIGKILL");
          child.stdout?.destroy();
          child.stderr?.destroy();
          forceResolveTimer = setTimeout(() => finish(-1), 250);
        }, 750);
      }
    };

    const onAbort = (): void => {
      cancelled = true;
      killGroup();
    };
    abortSignal.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);

    child.once("error", (err) => {
      stderr += err.message;
      finish(-1);
    });

    child.once("exit", (code) => {
      // If killed/timed out, do not wait indefinitely on inherited pipe FDs.
      if (cancelled || timedOut) {
        signalProcessGroup(child.pid, "SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code ?? -1);
      }
    });

    child.once("close", (code) => {
      finish(code ?? -1);
    });
  });
}

function checkoutCommitReadOnly(gitRemoteRo: string, commitSha: string, destDir: string): void {
  // Minimal allowlist env: NEVER inherit host secrets (DUO_EVAL_HMAC_SECRET, DUO_EVAL_BEARER_TOKEN, etc.).
  const minimalGitEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: os.tmpdir(),
    LANG: process.env.LANG ?? "en_US.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
  };

  const execGit = (cwd: string, args: string[]): void => {
    const res = Bun.spawnSync(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: minimalGitEnv,
    });
    if (res.exitCode !== 0) {
      const err = new TextDecoder().decode(res.stderr).trim();
      throw new Error(`git ${args.join(" ")} failed: ${err}`);
    }
  };

  const isLocalPath =
    !gitRemoteRo.includes("://") &&
    !gitRemoteRo.startsWith("git@") &&
    existsSync(gitRemoteRo);

  if (isLocalPath) {
    execGit(path.dirname(destDir), [
      "clone",
      "--no-checkout",
      "--shared",
      "--",
      gitRemoteRo,
      destDir,
    ]);
    execGit(destDir, ["checkout", "--detach", "--force", commitSha, "--"]);
  } else {
    execGit(destDir, ["init", "--quiet"]);
    execGit(destDir, ["remote", "add", "origin", "--", gitRemoteRo]);
    execGit(destDir, ["fetch", "--depth", "1", "origin", commitSha]);
    execGit(destDir, ["checkout", "--detach", "--force", "FETCH_HEAD"]);
  }
}

function validateBaselineMetrics(
  raw: Record<string, number> | undefined,
): Record<string, number> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("baselineMetrics must be a record of positive finite numbers");
  }
  const clean: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!k || k === "__proto__" || k === "constructor" || k === "prototype") {
      throw new Error(`Invalid baselineMetrics key '${k}'`);
    }
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
      throw new Error(`baselineMetrics['${k}'] must be finite and > 0, got ${String(v)}`);
    }
    clean[k] = v;
  }
  return clean;
}

export class TrueEvalRunner {
  private readonly semaphore: PrioritySemaphore;
  private readonly jobs = new Map<string, EvalJobRecord>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly activePromises = new Set<Promise<void>>();
  private readonly scratchRoot: string;

  constructor(
    public readonly manifest: EvaluatorManifest,
    public readonly manifestSha256: string,
    private readonly hmacSecret: string,
    scratchRoot?: string,
  ) {
    if (typeof hmacSecret !== "string" || hmacSecret.length === 0) {
      throw new Error("TrueEvalRunner requires a non-empty HMAC secret");
    }
    this.semaphore = new PrioritySemaphore(manifest.evalConcurrency);
    this.scratchRoot = scratchRoot ?? path.join(os.tmpdir(), "duo-eval-checkouts");
  }

  getHealth(): {
    manifestName: string;
    manifestSha256: string;
    mode: EvaluatorManifest["mode"];
    evalConcurrency: number;
    active: number;
    queued: number;
    totalJobs: number;
  } {
    return {
      manifestName: this.manifest.name,
      manifestSha256: this.manifestSha256,
      mode: this.manifest.mode,
      evalConcurrency: this.manifest.evalConcurrency,
      active: this.semaphore.activeCount,
      queued: this.semaphore.queuedCount,
      totalJobs: this.jobs.size,
    };
  }

  submit(input: SubmitEvalJobInput): { jobId: string; queuedPosition: number } {
    if (typeof input.runId !== "string" || !input.runId.trim()) {
      throw new Error("runId must be a non-empty string");
    }
    if (typeof input.snapshotId !== "string" || !input.snapshotId.trim()) {
      throw new Error("snapshotId must be a non-empty string");
    }
    if (typeof input.commitSha !== "string" || !/^[0-9a-f]{7,64}$/i.test(input.commitSha)) {
      throw new Error(`Invalid commitSha '${String(input.commitSha)}'`);
    }
    if (
      typeof input.gitRemoteRo !== "string" ||
      !input.gitRemoteRo.trim() ||
      input.gitRemoteRo.trim().startsWith("-")
    ) {
      throw new Error(`Invalid gitRemoteRo '${String(input.gitRemoteRo)}'`);
    }
    const priority = input.priority === undefined ? 0 : Number(input.priority);
    if (!Number.isFinite(priority)) {
      throw new Error(`priority must be a finite number, got ${String(input.priority)}`);
    }
    const baselineMetrics = validateBaselineMetrics(input.baselineMetrics);

    const jobId = `job_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const record: EvalJobRecord = {
      jobId,
      runId: input.runId.trim(),
      snapshotId: input.snapshotId.trim(),
      commitSha: input.commitSha,
      priority,
      state: "queued",
      queuedAt: new Date().toISOString(),
      startedAt: null,
      endedAt: null,
      elapsedSeconds: null,
      receipt: null,
      error: null,
      stdoutTail: null,
    };
    this.jobs.set(jobId, record);

    const ac = new AbortController();
    this.abortControllers.set(jobId, ac);

    const { queuedPosition, ready } = this.semaphore.acquireWithPosition(jobId, priority);
    const task = this.executeJob(
      record,
      { ...input, runId: record.runId, snapshotId: record.snapshotId, gitRemoteRo: input.gitRemoteRo.trim(), priority, baselineMetrics },
      ac,
      ready,
    );
    this.activePromises.add(task);
    void task.finally(() => this.activePromises.delete(task));

    return { jobId, queuedPosition };
  }

  getStatus(jobId: string): EvalJobRecord | null {
    return this.jobs.get(jobId) ?? null;
  }

  cancel(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    if (job.state === "completed" || job.state === "failed" || job.state === "cancelled") {
      return false;
    }
    const ac = this.abortControllers.get(jobId);
    ac?.abort();
    if (this.semaphore.cancelQueued(jobId)) {
      job.state = "cancelled";
      job.endedAt = new Date().toISOString();
      job.error = "Cancelled while queued";
      this.abortControllers.delete(jobId);
      return true;
    }
    job.state = "cancelled";
    return true;
  }

  /** Cancel every active/queued job and wait for process groups & temp dirs to clean up. */
  async shutdown(): Promise<void> {
    for (const jobId of Array.from(this.abortControllers.keys())) {
      this.cancel(jobId);
    }
    await Promise.allSettled(Array.from(this.activePromises));
  }

  private async executeJob(
    record: EvalJobRecord,
    input: SubmitEvalJobInput,
    ac: AbortController,
    slotReady: Promise<void>,
  ): Promise<void> {
    try {
      await slotReady;
    } catch {
      record.state = "cancelled";
      record.endedAt = new Date().toISOString();
      this.abortControllers.delete(record.jobId);
      return;
    }

    const totalStart = performance.now();
    let workRoot: string | null = null;

    try {
      if (ac.signal.aborted || (record.state as EvalJobState) === "cancelled") {
        record.state = "cancelled";
        record.endedAt = new Date().toISOString();
        record.error = "Cancelled before execution";
        return;
      }

      record.state = "running";
      record.startedAt = new Date().toISOString();

      const parentDir = path.resolve(this.scratchRoot);
      mkdirSync(parentDir, { recursive: true });
      workRoot = mkdtempSync(path.join(parentDir, `${record.jobId}-`));
      const checkoutDir = path.join(workRoot, "repo");

      const isLocal =
        !input.gitRemoteRo.includes("://") &&
        !input.gitRemoteRo.startsWith("git@") &&
        existsSync(input.gitRemoteRo);
      if (!isLocal) {
        mkdirSync(checkoutDir, { recursive: true });
      }

      checkoutCommitReadOnly(input.gitRemoteRo, input.commitSha, checkoutDir);
      const { sha256: contentHash } = computeSourceContentHash(checkoutDir);

      // Sanitized child environment (zero host/HMAC/bearer secrets).
      const evalEnv: Record<string, string | undefined> = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: workRoot,
        TMPDIR: workRoot,
        LANG: process.env.LANG ?? "en_US.UTF-8",
        ...(this.manifest.env ?? {}),
      };

      const timeoutMs = this.manifest.timeoutSeconds * 1000;

      // Step 1: Canonical correctness suite
      const corr = await runIsolatedShellCommand(
        this.manifest.correctnessCommand,
        checkoutDir,
        evalEnv,
        timeoutMs,
        ac.signal,
      );
      if (corr.cancelled || ac.signal.aborted) {
        throw new Error("Job cancelled during correctness check");
      }

      const correctnessOk = !corr.timedOut && corr.exitCode === 0;
      let hiddenHashOk = true;
      let metrics: Record<string, number> = {};
      let score: number | null = null;
      let errorSummary: string | null = null;
      let stdoutTail = corr.stdout.slice(-1200);

      if (!correctnessOk) {
        errorSummary = corr.timedOut
          ? `Correctness check timed out after ${this.manifest.timeoutSeconds}s`
          : `Correctness check exited with code ${corr.exitCode}: ${(corr.stderr || corr.stdout).slice(-400)}`;
      } else {
        // Step 2: True benchmark evaluation
        const bench = await runIsolatedShellCommand(
          this.manifest.benchmarkCommand,
          checkoutDir,
          evalEnv,
          timeoutMs,
          ac.signal,
        );
        if (bench.cancelled || ac.signal.aborted) {
          throw new Error("Job cancelled during benchmark");
        }
        stdoutTail = bench.stdout.slice(-1200);

        if (bench.timedOut || bench.exitCode !== 0) {
          errorSummary = bench.timedOut
            ? `Benchmark timed out after ${this.manifest.timeoutSeconds}s`
            : `Benchmark exited with code ${bench.exitCode}: ${(bench.stderr || bench.stdout).slice(-400)}`;
        } else {
          metrics = parseBenchmarkMetrics(bench.stdout);
          score = computeObjectiveScore(this.manifest, metrics, input.baselineMetrics);
          if (score === null) {
            errorSummary = `Could not compute valid score from benchmark metrics: ${JSON.stringify(metrics)}`;
          }
        }

        // Step 3: Optional hidden-seed / determinism oracle
        if (score !== null && this.manifest.hiddenOracle) {
          const ho = this.manifest.hiddenOracle;
          const hoTimeout = (ho.timeoutSeconds ?? this.manifest.timeoutSeconds) * 1000;
          const oracle = await runIsolatedShellCommand(
            ho.command,
            checkoutDir,
            evalEnv,
            hoTimeout,
            ac.signal,
          );
          if (oracle.cancelled || ac.signal.aborted) {
            throw new Error("Job cancelled during hidden oracle");
          }
          const outTrim = oracle.stdout.trim();
          const digest = createHash("sha256").update(outTrim, "utf8").digest("hex");
          const matched =
            !oracle.timedOut &&
            oracle.exitCode === 0 &&
            (ho.expectedSha256 !== undefined
              ? digest === ho.expectedSha256
              : outTrim === ho.expectedExact);

          if (!matched) {
            hiddenHashOk = false;
            score = null;
            errorSummary = `Hidden-seed oracle verification failed (exit=${oracle.exitCode}, sha256=${digest.slice(0, 16)})`;
          }
        }
      }

      if (ac.signal.aborted || (record.state as EvalJobState) === "cancelled") {
        record.elapsedSeconds = (performance.now() - totalStart) / 1000;
        record.endedAt = new Date().toISOString();
        record.state = "cancelled";
        record.error = "Cancelled before receipt finalization";
        return;
      }

      const elapsedSeconds = (performance.now() - totalStart) / 1000;
      const payload: EvalReceiptPayload = {
        runId: input.runId,
        snapshotId: input.snapshotId,
        commitSha: input.commitSha,
        contentHash,
        manifestSha256: this.manifestSha256,
        ...(input.baselineMetrics ? { baselineMetrics: input.baselineMetrics } : {}),
        score,
        metrics,
        correctnessOk,
        hiddenHashOk,
        elapsedSeconds,
        evaluatedAt: new Date().toISOString(),
      };

      record.receipt = signEvalReceipt(payload, this.hmacSecret);
      record.elapsedSeconds = elapsedSeconds;
      record.error = errorSummary;
      record.stdoutTail = stdoutTail;
      record.endedAt = new Date().toISOString();
      record.state = "completed";
    } catch (err) {
      record.elapsedSeconds = (performance.now() - totalStart) / 1000;
      record.endedAt = new Date().toISOString();
      record.error = err instanceof Error ? err.message : String(err);
      record.state = ac.signal.aborted || record.state === "cancelled" ? "cancelled" : "failed";
    } finally {
      if (workRoot) {
        rmSync(workRoot, { recursive: true, force: true });
      }
      this.abortControllers.delete(record.jobId);
      this.semaphore.release();
    }
  }
}
