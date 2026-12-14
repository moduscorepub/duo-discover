/**
 * Host-owned `duo` EvalPrelude adapter matching coding-harness's `EvalPreludeDefinition`
 * architecture (generalizing `src/ratchet/prelude-definition.ts`).
 *
 * Exposes a clean, serialized action dispatcher so an outer-loop orchestrator running in
 * a persistent Python or JS kernel can query and update the SQLite Discovery Ledger,
 * evaluate submission guardrails, trigger fidelity rechecks, and export audit bundles
 * with zero fork/exec overhead while keeping the SQLite DB isolated from workers.
 */

import { evaluateSubmissionGuardrails, type GuardrailPolicy } from "./guardrails.ts";
import { DuoLedger } from "./ledger.ts";
import type {
  BriefKind,
  ObjectiveMode,
  TargetStatus,
  YardstickArchetype,
} from "./types.ts";

export type DuoPreludeAction =
  | "run_create"
  | "run_status"
  | "run_complete"
  | "target_register"
  | "target_status"
  | "yardstick_register"
  | "snapshot_record"
  | "proxy_record"
  | "true_record"
  | "brief_append"
  | "brief_list"
  | "guardrail_check"
  | "export_audit";

export interface DuoPreludeCall {
  action: DuoPreludeAction;
  params: Record<string, unknown>;
}

export interface DuoPreludeResponse {
  ok: boolean;
  text: string;
  details: unknown;
}

export function createDuoPreludeHandler(
  ledger: DuoLedger,
  guardrailPolicy?: Partial<GuardrailPolicy>,
): (call: DuoPreludeCall) => Promise<DuoPreludeResponse> {
  // Serialize read-modify-write operations per ledger instance (mirrors ratchet withFlowLock).
  let queue: Promise<void> = Promise.resolve();

  const serialize = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    const prev = queue;
    let release!: () => void;
    queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  return (call) =>
    serialize(async () => {
      const p = call.params;
      switch (call.action) {
        case "run_create": {
          const run = ledger.createRun({
            runId: p.runId as string | undefined,
            repoRoot: String(p.repoRoot),
            baseCommit: String(p.baseCommit),
            objectiveMode: (p.objectiveMode as ObjectiveMode) ?? "scalar",
            evalConcurrency: p.evalConcurrency !== undefined ? Number(p.evalConcurrency) : 1,
            fleetSize: p.fleetSize !== undefined ? Number(p.fleetSize) : 4,
            mFloor: p.mFloor !== undefined ? (p.mFloor as number | null) : null,
            alpha: p.alpha !== undefined ? Number(p.alpha) : 0.05,
            tauMin: p.tauMin !== undefined ? Number(p.tauMin) : 0.5,
          });
          return { ok: true, text: `Created DuoDiscover run ${run.runId}`, details: run };
        }

        case "run_status": {
          const runId = String(p.runId);
          const run = ledger.getRun(runId);
          if (!run) return { ok: false, text: `Unknown run ${runId}`, details: null };
          const noise = ledger.recomputeRunNoiseFloor(runId);
          const targets = ledger.listTargets(runId);
          const yardsticks = ledger.listYardsticks(runId);
          const lcb = ledger.selectFinalWinner(runId);
          return {
            ok: true,
            text: `Run ${runId} (${run.status}): ${targets.length} targets, ${yardsticks.length} yardsticks, noise_measured=${noise.measured}`,
            details: { run, noise, targets, yardsticks, lcb },
          };
        }

        case "run_complete": {
          const run = ledger.completeRun(
            String(p.runId),
            (p.status as "completed" | "aborted") ?? "completed",
          );
          return {
            ok: true,
            text: `Completed run ${run.runId}: winner=${run.winnerSnapshotId ?? "none"} median=${run.winnerMedian ?? "n/a"}`,
            details: run,
          };
        }

        case "target_register": {
          const target = ledger.registerTarget({
            runId: String(p.runId),
            workerId: String(p.workerId),
            name: String(p.name),
            scopePaths: (p.scopePaths as string[]) ?? [],
            symbolIds: (p.symbolIds as string[]) ?? [],
            wTEstimate: Number(p.wTEstimate),
          });
          return {
            ok: true,
            text: `Registered target ${target.targetId} (${target.name}, w_T=${target.wTEstimate})`,
            details: target,
          };
        }

        case "target_status": {
          const target = ledger.updateTargetStatus(
            String(p.targetId),
            p.status as TargetStatus,
          );
          return {
            ok: true,
            text: `Updated target ${target.targetId} -> ${target.status}`,
            details: target,
          };
        }

        case "yardstick_register": {
          const ys = ledger.registerYardstick({
            runId: String(p.runId),
            targetId: String(p.targetId),
            archetype: p.archetype as YardstickArchetype,
            scriptPath: String(p.scriptPath),
            scriptSha256: String(p.scriptSha256),
            command: String(p.command),
          });
          return {
            ok: true,
            text: `Registered yardstick ${ys.yardstickId} (${ys.archetype})`,
            details: ys,
          };
        }

        case "snapshot_record": {
          const snap = ledger.recordSnapshot({
            runId: String(p.runId),
            targetId: (p.targetId as string | null) ?? null,
            workerId: String(p.workerId),
            commitSha: String(p.commitSha),
            parentShas: (p.parentShas as string[]) ?? [],
            contentHash: String(p.contentHash),
            diffFiles: Number(p.diffFiles ?? 0),
            diffLines: Number(p.diffLines ?? 0),
            isCombine: Boolean(p.isCombine),
          });
          return {
            ok: true,
            text: `Recorded snapshot ${snap.snapshotId} (${snap.commitSha.slice(0, 10)})`,
            details: snap,
          };
        }

        case "proxy_record": {
          const ev = ledger.recordProxyEvaluation({
            runId: String(p.runId),
            snapshotId: String(p.snapshotId),
            yardstickId: String(p.yardstickId),
            score: p.score === null || p.score === undefined ? null : Number(p.score),
            metrics: (p.metrics as Record<string, number>) ?? {},
            correctnessOk: Boolean(p.correctnessOk),
            elapsedSeconds: Number(p.elapsedSeconds),
            errorSummary: (p.errorSummary as string | null) ?? null,
          });
          return { ok: true, text: `Recorded proxy eval ${ev.evalId}`, details: ev };
        }

        case "true_record": {
          const out = ledger.recordTrueEvaluation({
            runId: String(p.runId),
            snapshotId: String(p.snapshotId),
            score: p.score === null || p.score === undefined ? null : Number(p.score),
            metrics: (p.metrics as Record<string, number>) ?? {},
            correctnessOk: Boolean(p.correctnessOk),
            hiddenHashOk: Boolean(p.hiddenHashOk),
            elapsedSeconds: Number(p.elapsedSeconds),
            receiptHmac: (p.receiptHmac as string | null) ?? null,
            errorSummary: (p.errorSummary as string | null) ?? null,
          });
          return {
            ok: true,
            text: `Recorded true eval ${out.evaluation.evalId}; rechecked ${out.fidelityUpdates.length} yardsticks`,
            details: out,
          };
        }

        case "brief_append": {
          const brief = ledger.appendBrief({
            runId: String(p.runId),
            kind: p.kind as BriefKind,
            payload: (p.payload as Record<string, unknown>) ?? {},
          });
          return { ok: true, text: `Appended brief #${brief.seq} (${brief.kind})`, details: brief };
        }

        case "brief_list": {
          const briefs = ledger.listBriefs(String(p.runId), Number(p.sinceSeq ?? 0));
          return { ok: true, text: `Listed ${briefs.length} briefs`, details: briefs };
        }

        case "guardrail_check": {
          const target = p.targetId ? ledger.getTarget(String(p.targetId)) : null;
          const yardstick = p.yardstickId ? ledger.getYardstick(String(p.yardstickId)) : null;
          const res = evaluateSubmissionGuardrails({
            target,
            yardstick,
            requireYardstickRun: Boolean(p.requireYardstickRun),
            changedPaths: (p.changedPaths as string[]) ?? [],
            unifiedDiff: String(p.unifiedDiff ?? ""),
            policy: guardrailPolicy,
          });
          return {
            ok: res.allowed,
            text: res.allowed
              ? "Guardrail check passed"
              : `Blocked (${res.violations.length} violation(s)): ${res.violations.map((v) => v.rule).join(", ")}`,
            details: res,
          };
        }

        case "export_audit": {
          const bundle = ledger.exportAuditBundle(String(p.runId));
          return {
            ok: true,
            text: `Exported audit bundle (sha256=${bundle.bundleSha256.slice(0, 12)})`,
            details: bundle,
          };
        }
      }
    });
}
