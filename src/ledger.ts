/**
 * Host-owned SQLite WAL Discovery Ledger for DuoDiscover.
 *
 * Designed to live outside all worker sandboxes (e.g. ~/.harness/duodiscover/<repo-hash>.db)
 * so inner-loop workers cannot inspect or tamper with confirmed scores, noise pools,
 * fidelity decisions, or audit lineage.
 */

import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  estimateNoiseFloor,
  evaluateYardstickFidelity,
  median,
  selectMFloor,
  selectWinnerByLcb,
} from "./fidelity.ts";
import type {
  AuditBundle,
  BriefKind,
  BriefRecord,
  EvaluationKind,
  EvaluationRecord,
  FidelityDecision,
  FidelityOptions,
  LcbCandidateInput,
  LcbSelection,
  NoiseEstimate,
  ObjectiveMode,
  PooledStateScore,
  RunRecord,
  RunStatus,
  SnapshotRecord,
  TargetRecord,
  TargetStatus,
  YardstickArchetype,
  YardstickRecord,
  YardstickState,
} from "./types.ts";

export const LEDGER_SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  repo_root TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  objective_mode TEXT NOT NULL CHECK(objective_mode IN ('scalar', 'geomean')),
  eval_concurrency INTEGER NOT NULL CHECK(eval_concurrency >= 1),
  fleet_size INTEGER NOT NULL CHECK(fleet_size >= 1),
  m_floor INTEGER,
  alpha REAL NOT NULL DEFAULT 0.05,
  tau_min REAL NOT NULL DEFAULT 0.5,
  noise_sigma_hat REAL,
  noise_df INTEGER NOT NULL DEFAULT 0,
  winner_snapshot_id TEXT,
  winner_lcb REAL,
  winner_median REAL,
  status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'aborted')) DEFAULT 'running',
  created_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE TABLE IF NOT EXISTS targets (
  target_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  worker_id TEXT NOT NULL,
  name TEXT NOT NULL,
  scope_paths_json TEXT NOT NULL,
  symbol_ids_json TEXT NOT NULL,
  w_t_estimate REAL NOT NULL CHECK(w_t_estimate >= 0.0 AND w_t_estimate <= 1.0),
  status TEXT NOT NULL CHECK(status IN ('active', 'saturated', 'retired', 'dropped')) DEFAULT 'active',
  created_at TEXT NOT NULL,
  retired_at TEXT
);

CREATE TABLE IF NOT EXISTS yardsticks (
  yardstick_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES targets(target_id) ON DELETE CASCADE,
  archetype TEXT NOT NULL CHECK(archetype IN ('profiling_harness', 'reduced_inputs', 'filtered_tests', 'static_cost_model')),
  script_path TEXT NOT NULL,
  script_sha256 TEXT NOT NULL,
  command TEXT NOT NULL,
  median_cost_s REAL,
  speed_ratio_r REAL,
  state TEXT NOT NULL CHECK(state IN ('untested', 'validated', 'invalidated', 'negative_switch')) DEFAULT 'untested',
  last_tau REAL,
  last_p_pos REAL,
  last_p_neg REAL,
  resolved_states_n INTEGER NOT NULL DEFAULT 0,
  candidates_tested INTEGER NOT NULL DEFAULT 0,
  invalidated_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS snapshots (
  snapshot_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  target_id TEXT REFERENCES targets(target_id) ON DELETE SET NULL,
  worker_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  parent_shas_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  diff_files INTEGER NOT NULL DEFAULT 0,
  diff_lines INTEGER NOT NULL DEFAULT 0,
  is_combine INTEGER NOT NULL DEFAULT 0 CHECK(is_combine IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS evaluations (
  eval_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  snapshot_id TEXT NOT NULL REFERENCES snapshots(snapshot_id) ON DELETE CASCADE,
  yardstick_id TEXT REFERENCES yardsticks(yardstick_id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK(kind IN ('proxy', 'true')),
  score REAL,
  metrics_json TEXT NOT NULL,
  correctness_ok INTEGER NOT NULL CHECK(correctness_ok IN (0, 1)),
  hidden_hash_ok INTEGER NOT NULL CHECK(hidden_hash_ok IN (0, 1)),
  elapsed_s REAL NOT NULL,
  receipt_hmac TEXT,
  error_summary TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS briefs (
  brief_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_targets_run ON targets(run_id, status);
CREATE INDEX IF NOT EXISTS idx_yardsticks_run ON yardsticks(run_id, target_id, state);
CREATE INDEX IF NOT EXISTS idx_snapshots_run_hash ON snapshots(run_id, content_hash);
CREATE INDEX IF NOT EXISTS idx_evals_run_kind ON evaluations(run_id, kind, snapshot_id);
CREATE INDEX IF NOT EXISTS idx_evals_yardstick ON evaluations(yardstick_id, kind);
CREATE INDEX IF NOT EXISTS idx_briefs_run_seq ON briefs(run_id, seq);
`;

function nowIso(): string {
  return new Date().toISOString();
}

export class DuoLedger {
  private readonly db: Database;
  public readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(SCHEMA_SQL);
    this.db
      .prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)")
      .run(String(LEDGER_SCHEMA_VERSION));
  }

  close(): void {
    this.db.close();
  }

  // -------------------------------------------------------------------------
  // Runs
  // -------------------------------------------------------------------------

  createRun(input: {
    runId?: string;
    repoRoot: string;
    baseCommit: string;
    objectiveMode: ObjectiveMode;
    evalConcurrency?: number;
    fleetSize?: number;
    mFloor?: number | null;
    alpha?: number;
    tauMin?: number;
  }): RunRecord {
    const runId = input.runId ?? `run_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const createdAt = nowIso();
    const evalConcurrency = input.evalConcurrency ?? 1;
    const fleetSize = input.fleetSize ?? 4;
    const mFloor = input.mFloor ?? null;
    const alpha = input.alpha ?? 0.05;
    const tauMin = input.tauMin ?? 0.5;

    this.db
      .prepare(
        `INSERT INTO runs (
          run_id, repo_root, base_commit, objective_mode, eval_concurrency,
          fleet_size, m_floor, alpha, tau_min, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
      )
      .run(
        runId,
        input.repoRoot,
        input.baseCommit,
        input.objectiveMode,
        evalConcurrency,
        fleetSize,
        mFloor,
        alpha,
        tauMin,
        createdAt,
      );

    return this.getRun(runId)!;
  }

  getRun(runId: string): RunRecord | null {
    const row = this.db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as
      | Record<string, unknown>
      | null;
    return row ? this.mapRun(row) : null;
  }

  completeRun(runId: string, status: Exclude<RunStatus, "running"> = "completed"): RunRecord {
    const selection = this.selectFinalWinner(runId);
    const endedAt = nowIso();
    this.db
      .prepare(
        `UPDATE runs
           SET status = ?, winner_snapshot_id = ?, winner_lcb = ?, winner_median = ?, ended_at = ?
         WHERE run_id = ?`,
      )
      .run(
        status,
        selection.winnerSnapshotId,
        selection.winnerLcb,
        selection.winnerMedian,
        endedAt,
        runId,
      );
    return this.getRun(runId)!;
  }

  // -------------------------------------------------------------------------
  // Targets
  // -------------------------------------------------------------------------

  registerTarget(input: {
    targetId?: string;
    runId: string;
    workerId: string;
    name: string;
    scopePaths: string[];
    symbolIds?: string[];
    wTEstimate: number;
  }): TargetRecord {
    const targetId = input.targetId ?? `tgt_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO targets (
          target_id, run_id, worker_id, name, scope_paths_json, symbol_ids_json,
          w_t_estimate, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      )
      .run(
        targetId,
        input.runId,
        input.workerId,
        input.name,
        JSON.stringify(input.scopePaths),
        JSON.stringify(input.symbolIds ?? []),
        input.wTEstimate,
        createdAt,
      );
    return this.getTarget(targetId)!;
  }

  getTarget(targetId: string): TargetRecord | null {
    const row = this.db.prepare("SELECT * FROM targets WHERE target_id = ?").get(targetId) as
      | Record<string, unknown>
      | null;
    return row ? this.mapTarget(row) : null;
  }

  listTargets(runId: string): TargetRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM targets WHERE run_id = ? ORDER BY created_at ASC")
      .all(runId) as Record<string, unknown>[];
    return rows.map((r) => this.mapTarget(r));
  }

  updateTargetStatus(targetId: string, status: TargetStatus): TargetRecord {
    const retiredAt = status === "active" ? null : nowIso();
    this.db
      .prepare("UPDATE targets SET status = ?, retired_at = ? WHERE target_id = ?")
      .run(status, retiredAt, targetId);
    return this.getTarget(targetId)!;
  }

  // -------------------------------------------------------------------------
  // Yardsticks
  // -------------------------------------------------------------------------

  registerYardstick(input: {
    yardstickId?: string;
    runId: string;
    targetId: string;
    archetype: YardstickArchetype;
    scriptPath: string;
    scriptSha256: string;
    command: string;
  }): YardstickRecord {
    const yardstickId =
      input.yardstickId ?? `ys_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO yardsticks (
          yardstick_id, run_id, target_id, archetype, script_path, script_sha256,
          command, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'untested', ?, ?)`,
      )
      .run(
        yardstickId,
        input.runId,
        input.targetId,
        input.archetype,
        input.scriptPath,
        input.scriptSha256,
        input.command,
        ts,
        ts,
      );
    return this.getYardstick(yardstickId)!;
  }

  getYardstick(yardstickId: string): YardstickRecord | null {
    const row = this.db
      .prepare("SELECT * FROM yardsticks WHERE yardstick_id = ?")
      .get(yardstickId) as Record<string, unknown> | null;
    return row ? this.mapYardstick(row) : null;
  }

  listYardsticks(runId: string): YardstickRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM yardsticks WHERE run_id = ? ORDER BY created_at ASC")
      .all(runId) as Record<string, unknown>[];
    return rows.map((r) => this.mapYardstick(r));
  }

  // -------------------------------------------------------------------------
  // Snapshots
  // -------------------------------------------------------------------------

  recordSnapshot(input: {
    snapshotId?: string;
    runId: string;
    targetId?: string | null;
    workerId: string;
    commitSha: string;
    parentShas?: string[];
    contentHash: string;
    diffFiles?: number;
    diffLines?: number;
    isCombine?: boolean;
  }): SnapshotRecord {
    const snapshotId =
      input.snapshotId ?? `snap_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO snapshots (
          snapshot_id, run_id, target_id, worker_id, commit_sha, parent_shas_json,
          content_hash, diff_files, diff_lines, is_combine, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        snapshotId,
        input.runId,
        input.targetId ?? null,
        input.workerId,
        input.commitSha,
        JSON.stringify(input.parentShas ?? []),
        input.contentHash,
        input.diffFiles ?? 0,
        input.diffLines ?? 0,
        input.isCombine ? 1 : 0,
        createdAt,
      );
    return this.getSnapshot(snapshotId)!;
  }

  getSnapshot(snapshotId: string): SnapshotRecord | null {
    const row = this.db
      .prepare("SELECT * FROM snapshots WHERE snapshot_id = ?")
      .get(snapshotId) as Record<string, unknown> | null;
    return row ? this.mapSnapshot(row) : null;
  }

  listSnapshots(runId: string): SnapshotRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM snapshots WHERE run_id = ? ORDER BY created_at ASC")
      .all(runId) as Record<string, unknown>[];
    return rows.map((r) => this.mapSnapshot(r));
  }

  // -------------------------------------------------------------------------
  // Evaluations + Automatic Online Noise & Fidelity Rechecks
  // -------------------------------------------------------------------------

  recordProxyEvaluation(input: {
    evalId?: string;
    runId: string;
    snapshotId: string;
    yardstickId: string;
    score: number | null;
    metrics?: Record<string, number>;
    correctnessOk: boolean;
    elapsedSeconds: number;
    errorSummary?: string | null;
  }): EvaluationRecord {
    const evalId = input.evalId ?? `ev_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO evaluations (
          eval_id, run_id, snapshot_id, yardstick_id, kind, score, metrics_json,
          correctness_ok, hidden_hash_ok, elapsed_s, receipt_hmac, error_summary, created_at
        ) VALUES (?, ?, ?, ?, 'proxy', ?, ?, ?, 1, ?, NULL, ?, ?)`,
      )
      .run(
        evalId,
        input.runId,
        input.snapshotId,
        input.yardstickId,
        input.score,
        JSON.stringify(input.metrics ?? {}),
        input.correctnessOk ? 1 : 0,
        input.elapsedSeconds,
        input.errorSummary ?? null,
        createdAt,
      );

    this.refreshYardstickTimingStats(input.runId, input.yardstickId);
    return this.getEvaluation(evalId)!;
  }

  /**
   * Record a confirmed true evaluation f(x), recompute the run's pooled noise
   * floor sigma_hat, and re-run the fidelity test for EVERY yardstick in the run
   * that has scored any snapshot (zero extra true evaluations; cross-agent state reuse).
   */
  recordTrueEvaluation(
    input: {
      evalId?: string;
      runId: string;
      snapshotId: string;
      score: number | null;
      metrics?: Record<string, number>;
      correctnessOk: boolean;
      hiddenHashOk: boolean;
      elapsedSeconds: number;
      receiptHmac?: string | null;
      errorSummary?: string | null;
    },
    fidelityOverrides?: FidelityOptions,
  ): {
    evaluation: EvaluationRecord;
    noise: NoiseEstimate;
    fidelityUpdates: Array<{ yardstickId: string; decision: FidelityDecision }>;
  } {
    const evalId = input.evalId ?? `ev_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO evaluations (
          eval_id, run_id, snapshot_id, yardstick_id, kind, score, metrics_json,
          correctness_ok, hidden_hash_ok, elapsed_s, receipt_hmac, error_summary, created_at
        ) VALUES (?, ?, ?, NULL, 'true', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        evalId,
        input.runId,
        input.snapshotId,
        input.score,
        JSON.stringify(input.metrics ?? {}),
        input.correctnessOk ? 1 : 0,
        input.hiddenHashOk ? 1 : 0,
        input.elapsedSeconds,
        input.receiptHmac ?? null,
        input.errorSummary ?? null,
        createdAt,
      );

    const noise = this.recomputeRunNoiseFloor(input.runId);
    const fidelityUpdates = this.recheckAllYardsticks(input.runId, noise, fidelityOverrides);
    return {
      evaluation: this.getEvaluation(evalId)!,
      noise,
      fidelityUpdates,
    };
  }

  getEvaluation(evalId: string): EvaluationRecord | null {
    const row = this.db.prepare("SELECT * FROM evaluations WHERE eval_id = ?").get(evalId) as
      | Record<string, unknown>
      | null;
    return row ? this.mapEvaluation(row) : null;
  }

  listEvaluations(runId: string, kind?: EvaluationKind): EvaluationRecord[] {
    const rows = kind
      ? (this.db
          .prepare("SELECT * FROM evaluations WHERE run_id = ? AND kind = ? ORDER BY created_at ASC")
          .all(runId, kind) as Record<string, unknown>[])
      : (this.db
          .prepare("SELECT * FROM evaluations WHERE run_id = ? ORDER BY created_at ASC")
          .all(runId) as Record<string, unknown>[]);
    return rows.map((r) => this.mapEvaluation(r));
  }

  recomputeRunNoiseFloor(runId: string): NoiseEstimate {
    const rows = this.db
      .prepare(
        `SELECT s.content_hash, e.score, e.correctness_ok, e.hidden_hash_ok
           FROM evaluations e
           JOIN snapshots s ON s.snapshot_id = e.snapshot_id
          WHERE e.run_id = ? AND e.kind = 'true'`,
      )
      .all(runId) as Array<{
      content_hash: string;
      score: number | null;
      correctness_ok: number;
      hidden_hash_ok: number;
    }>;

    const noise = estimateNoiseFloor(
      rows.map((r) => ({
        contentHash: r.content_hash,
        score: r.score,
        correctnessOk: r.correctness_ok === 1,
        hiddenHashOk: r.hidden_hash_ok === 1,
      })),
    );

    this.db
      .prepare("UPDATE runs SET noise_sigma_hat = ?, noise_df = ? WHERE run_id = ?")
      .run(noise.measured ? noise.sigmaHatUcb95 : null, noise.df, runId);

    return noise;
  }

  /**
   * Gather pooled (yardstick_score, true_score) pairs for a yardstick across ALL
   * snapshots (and ALL agents sharing the same yardstick or content_hash).
   */
  getPooledStatesForYardstick(runId: string, yardstickId: string): PooledStateScore[] {
    const proxyRows = this.db
      .prepare(
        `SELECT s.content_hash, e.score
           FROM evaluations e
           JOIN snapshots s ON s.snapshot_id = e.snapshot_id
          WHERE e.run_id = ? AND e.kind = 'proxy' AND e.yardstick_id = ?
            AND e.correctness_ok = 1 AND e.score IS NOT NULL`,
      )
      .all(runId, yardstickId) as Array<{ content_hash: string; score: number }>;

    const trueRows = this.db
      .prepare(
        `SELECT s.content_hash, e.score
           FROM evaluations e
           JOIN snapshots s ON s.snapshot_id = e.snapshot_id
          WHERE e.run_id = ? AND e.kind = 'true'
            AND e.correctness_ok = 1 AND e.hidden_hash_ok = 1 AND e.score IS NOT NULL`,
      )
      .all(runId) as Array<{ content_hash: string; score: number }>;

    const proxyByHash = new Map<string, number[]>();
    for (const r of proxyRows) {
      let arr = proxyByHash.get(r.content_hash);
      if (!arr) {
        arr = [];
        proxyByHash.set(r.content_hash, arr);
      }
      arr.push(r.score);
    }

    const trueByHash = new Map<string, number[]>();
    for (const r of trueRows) {
      let arr = trueByHash.get(r.content_hash);
      if (!arr) {
        arr = [];
        trueByHash.set(r.content_hash, arr);
      }
      arr.push(r.score);
    }

    const pooled: PooledStateScore[] = [];
    for (const [contentHash, gVals] of proxyByHash.entries()) {
      const fVals = trueByHash.get(contentHash);
      if (!fVals || fVals.length === 0) continue;
      pooled.push({
        stateId: contentHash,
        yardstickScore: median(gVals),
        trueScore: median(fVals),
      });
    }
    return pooled;
  }

  recheckAllYardsticks(
    runId: string,
    noise?: NoiseEstimate,
    overrides?: FidelityOptions,
  ): Array<{ yardstickId: string; decision: FidelityDecision }> {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Unknown runId: ${runId}`);

    const currentNoise = noise ?? this.recomputeRunNoiseFloor(runId);
    const medianTrueCost = this.getMedianTrueEvalSeconds(runId);
    const effectiveMFloor =
      overrides?.mFloor ?? run.mFloor ?? selectMFloor(medianTrueCost, run.evalConcurrency);

    const yardsticks = this.listYardsticks(runId);
    const updates: Array<{ yardstickId: string; decision: FidelityDecision }> = [];

    for (const ys of yardsticks) {
      this.refreshYardstickTimingStats(runId, ys.yardstickId, medianTrueCost);
      const pooled = this.getPooledStatesForYardstick(runId, ys.yardstickId);
      const decision = evaluateYardstickFidelity(pooled, currentNoise, {
        ...overrides,
        mFloor: effectiveMFloor,
        alpha: overrides?.alpha ?? run.alpha,
        tauMin: overrides?.tauMin ?? run.tauMin,
      });

      const reason =
        decision.state === "invalidated" || decision.state === "negative_switch"
          ? decision.guidance
          : null;

      this.db
        .prepare(
          `UPDATE yardsticks
              SET state = ?, last_tau = ?, last_p_pos = ?, last_p_neg = ?,
                  resolved_states_n = ?, invalidated_reason = ?, updated_at = ?
            WHERE yardstick_id = ?`,
        )
        .run(
          decision.state,
          decision.tau,
          decision.pPositive,
          decision.pNegative,
          decision.resolvedStates,
          reason,
          nowIso(),
          ys.yardstickId,
        );

      updates.push({ yardstickId: ys.yardstickId, decision });
    }

    return updates;
  }

  getMedianTrueEvalSeconds(runId: string): number | null {
    const rows = this.db
      .prepare("SELECT elapsed_s FROM evaluations WHERE run_id = ? AND kind = 'true'")
      .all(runId) as Array<{ elapsed_s: number }>;
    if (rows.length === 0) return null;
    return median(rows.map((r) => r.elapsed_s));
  }

  private refreshYardstickTimingStats(
    runId: string,
    yardstickId: string,
    precomputedTrueMedian?: number | null,
  ): void {
    const proxyRows = this.db
      .prepare(
        "SELECT elapsed_s FROM evaluations WHERE run_id = ? AND kind = 'proxy' AND yardstick_id = ?",
      )
      .all(runId, yardstickId) as Array<{ elapsed_s: number }>;

    const candidatesTested = proxyRows.length;
    const medianProxy = candidatesTested > 0 ? median(proxyRows.map((r) => r.elapsed_s)) : null;
    const medianTrue =
      precomputedTrueMedian !== undefined
        ? precomputedTrueMedian
        : this.getMedianTrueEvalSeconds(runId);

    const speedRatioR =
      medianProxy !== null && medianProxy > 0 && medianTrue !== null && medianTrue > 0
        ? medianTrue / medianProxy
        : null;

    this.db
      .prepare(
        `UPDATE yardsticks
            SET median_cost_s = ?, speed_ratio_r = ?, candidates_tested = ?, updated_at = ?
          WHERE yardstick_id = ?`,
      )
      .run(medianProxy, speedRatioR, candidatesTested, nowIso(), yardstickId);
  }

  // -------------------------------------------------------------------------
  // Durable Fleet Briefs
  // -------------------------------------------------------------------------

  appendBrief(input: {
    runId: string;
    kind: BriefKind;
    payload: Record<string, unknown>;
  }): BriefRecord {
    const briefId = `brf_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM briefs WHERE run_id = ?")
      .get(input.runId) as { max_seq: number };
    const seq = row.max_seq + 1;
    const createdAt = nowIso();

    this.db
      .prepare(
        `INSERT INTO briefs (brief_id, run_id, seq, kind, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(briefId, input.runId, seq, input.kind, JSON.stringify(input.payload), createdAt);

    return {
      briefId,
      runId: input.runId,
      seq,
      kind: input.kind,
      payload: input.payload,
      createdAt,
    };
  }

  listBriefs(runId: string, sinceSeq = 0): BriefRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM briefs WHERE run_id = ? AND seq > ? ORDER BY seq ASC")
      .all(runId, sinceSeq) as Record<string, unknown>[];
    return rows.map((r) => ({
      briefId: String(r.brief_id),
      runId: String(r.run_id),
      seq: Number(r.seq),
      kind: r.kind as BriefKind,
      payload: JSON.parse(String(r.payload_json)),
      createdAt: String(r.created_at),
    }));
  }

  // -------------------------------------------------------------------------
  // Student-t LCB Final Selection & Audit Bundle Export
  // -------------------------------------------------------------------------

  selectFinalWinner(
    runId: string,
    options?: { alphaOneSided?: number; minReEvaluations?: number },
  ): LcbSelection {
    const rows = this.db
      .prepare(
        `SELECT snapshot_id, score, correctness_ok, hidden_hash_ok
           FROM evaluations
          WHERE run_id = ? AND kind = 'true'`,
      )
      .all(runId) as Array<{
      snapshot_id: string;
      score: number | null;
      correctness_ok: number;
      hidden_hash_ok: number;
    }>;

    const grouped = new Map<string, LcbCandidateInput>();
    for (const r of rows) {
      let item = grouped.get(r.snapshot_id);
      if (!item) {
        item = { snapshotId: r.snapshot_id, scores: [], allCorrect: true };
        grouped.set(r.snapshot_id, item);
      }
      if (r.correctness_ok !== 1 || r.hidden_hash_ok !== 1 || r.score === null) {
        item.allCorrect = false;
      } else {
        item.scores.push(r.score);
      }
    }

    return selectWinnerByLcb(Array.from(grouped.values()), options);
  }

  exportAuditBundle(runId: string): AuditBundle {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Unknown runId: ${runId}`);
    const noise = this.recomputeRunNoiseFloor(runId);
    const targets = this.listTargets(runId);
    const yardsticks = this.listYardsticks(runId);
    const snapshots = this.listSnapshots(runId);
    const evaluations = this.listEvaluations(runId);
    const briefs = this.listBriefs(runId);
    const lcbSelection = this.selectFinalWinner(runId);

    const body = {
      schemaVersion: 1 as const,
      exportedAt: nowIso(),
      run,
      noise,
      targets,
      yardsticks,
      snapshots,
      evaluations,
      briefs,
      lcbSelection,
    };
    const bundleSha256 = createHash("sha256")
      .update(JSON.stringify(body))
      .digest("hex");

    return { ...body, bundleSha256 };
  }

  // -------------------------------------------------------------------------
  // Row Mappers
  // -------------------------------------------------------------------------

  private mapRun(row: Record<string, unknown>): RunRecord {
    return {
      runId: String(row.run_id),
      repoRoot: String(row.repo_root),
      baseCommit: String(row.base_commit),
      objectiveMode: row.objective_mode as ObjectiveMode,
      evalConcurrency: Number(row.eval_concurrency),
      fleetSize: Number(row.fleet_size),
      mFloor: row.m_floor === null ? null : Number(row.m_floor),
      alpha: Number(row.alpha),
      tauMin: Number(row.tau_min),
      noiseSigmaHat: row.noise_sigma_hat === null ? null : Number(row.noise_sigma_hat),
      noiseDf: Number(row.noise_df),
      winnerSnapshotId: row.winner_snapshot_id === null ? null : String(row.winner_snapshot_id),
      winnerLcb: row.winner_lcb === null ? null : Number(row.winner_lcb),
      winnerMedian: row.winner_median === null ? null : Number(row.winner_median),
      status: row.status as RunStatus,
      createdAt: String(row.created_at),
      endedAt: row.ended_at === null ? null : String(row.ended_at),
    };
  }

  private mapTarget(row: Record<string, unknown>): TargetRecord {
    return {
      targetId: String(row.target_id),
      runId: String(row.run_id),
      workerId: String(row.worker_id),
      name: String(row.name),
      scopePaths: JSON.parse(String(row.scope_paths_json)),
      symbolIds: JSON.parse(String(row.symbol_ids_json)),
      wTEstimate: Number(row.w_t_estimate),
      status: row.status as TargetStatus,
      createdAt: String(row.created_at),
      retiredAt: row.retired_at === null ? null : String(row.retired_at),
    };
  }

  private mapYardstick(row: Record<string, unknown>): YardstickRecord {
    return {
      yardstickId: String(row.yardstick_id),
      runId: String(row.run_id),
      targetId: String(row.target_id),
      archetype: row.archetype as YardstickArchetype,
      scriptPath: String(row.script_path),
      scriptSha256: String(row.script_sha256),
      command: String(row.command),
      medianCostSeconds: row.median_cost_s === null ? null : Number(row.median_cost_s),
      speedRatioR: row.speed_ratio_r === null ? null : Number(row.speed_ratio_r),
      state: row.state as YardstickState,
      lastTau: row.last_tau === null ? null : Number(row.last_tau),
      lastPPos: row.last_p_pos === null ? null : Number(row.last_p_pos),
      lastPNeg: row.last_p_neg === null ? null : Number(row.last_p_neg),
      resolvedStatesN: Number(row.resolved_states_n),
      candidatesTested: Number(row.candidates_tested),
      invalidatedReason: row.invalidated_reason === null ? null : String(row.invalidated_reason),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapSnapshot(row: Record<string, unknown>): SnapshotRecord {
    return {
      snapshotId: String(row.snapshot_id),
      runId: String(row.run_id),
      targetId: row.target_id === null ? null : String(row.target_id),
      workerId: String(row.worker_id),
      commitSha: String(row.commit_sha),
      parentShas: JSON.parse(String(row.parent_shas_json)),
      contentHash: String(row.content_hash),
      diffFiles: Number(row.diff_files),
      diffLines: Number(row.diff_lines),
      isCombine: Number(row.is_combine) === 1,
      createdAt: String(row.created_at),
    };
  }

  private mapEvaluation(row: Record<string, unknown>): EvaluationRecord {
    return {
      evalId: String(row.eval_id),
      runId: String(row.run_id),
      snapshotId: String(row.snapshot_id),
      yardstickId: row.yardstick_id === null ? null : String(row.yardstick_id),
      kind: row.kind as EvaluationKind,
      score: row.score === null ? null : Number(row.score),
      metrics: JSON.parse(String(row.metrics_json)),
      correctnessOk: Number(row.correctness_ok) === 1,
      hiddenHashOk: Number(row.hidden_hash_ok) === 1,
      elapsedSeconds: Number(row.elapsed_s),
      receiptHmac: row.receipt_hmac === null ? null : String(row.receipt_hmac),
      errorSummary: row.error_summary === null ? null : String(row.error_summary),
      createdAt: String(row.created_at),
    };
  }
}
