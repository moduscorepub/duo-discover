/**
 * Canonical types and wire contracts for DuoDiscover Phase 1.
 *
 * Implements the dual-loop discovery abstractions from arXiv:2610.17184v1:
 *  - Target-yardstick co-discovery with Amdahl share estimation (w_T)
 *  - Continuous nonparametric fidelity testing (restricted Kendall's tau + permutation test)
 *  - Host-owned SQLite WAL discovery ledger
 *  - OS-isolated Streamable HTTP MCP true-evaluation plane with HMAC-SHA256 receipts
 */

export type ObjectiveMode = "scalar" | "geomean";

export type MetricDirection = "higher" | "lower";

export type YardstickArchetype =
  | "profiling_harness"
  | "reduced_inputs"
  | "filtered_tests"
  | "static_cost_model";

export type YardstickState =
  | "untested"
  | "validated"
  | "invalidated"
  | "negative_switch";

export type TargetStatus = "active" | "saturated" | "retired" | "dropped";

export type RunStatus = "running" | "completed" | "aborted";

export type EvaluationKind = "proxy" | "true";

export type BriefKind =
  | "bottleneck_shift"
  | "target_retired"
  | "yardstick_invalidated"
  | "transfer_available"
  | "combine_confirmed"
  | "fleet_summary";

export interface ObjectiveMetricSpec {
  name: string;
  direction: MetricDirection;
  weight?: number;
  /** Optional explicit baseline value for normalization; if omitted, computed from baseline evaluation. */
  baseline?: number;
}

export interface HiddenOracleSpec {
  /** Command executed inside the isolated checkout; stdout (trimmed) is hashed with SHA-256. */
  command: string;
  /** Expected SHA-256 hex digest of canonical oracle output, or literal expected token if matchMode === "exact". */
  expectedSha256?: string;
  expectedExact?: string;
  timeoutSeconds?: number;
}

export interface EvaluatorManifest {
  version: 1;
  name: string;
  mode: ObjectiveMode;
  objectives: ObjectiveMetricSpec[];
  /** Command that must exit 0 for candidate correctness; non-zero maps score to bottom (null). */
  correctnessCommand: string;
  /** Command that prints JSON or `METRIC <name>=<value>` lines for objective metrics. */
  benchmarkCommand: string;
  /** Optional held-out hidden-seed / determinism oracle inaccessible to workers. */
  hiddenOracle?: HiddenOracleSpec;
  /** Maximum concurrent true evaluations (1 = dedicated single-node timing fidelity). */
  evalConcurrency: number;
  /** Hard process-group timeout per true evaluation step. */
  timeoutSeconds: number;
  /** Optional extra environment variables injected into the isolated eval process. */
  env?: Record<string, string>;
}

export interface NoiseEstimate {
  /** False until at least one content-hashed snapshot has >= 2 passing true evaluations. */
  measured: boolean;
  /** Pooled degrees of freedom: sum_k (n_k - 1) over repeated snapshots. */
  df: number;
  /** Pooled sample standard deviation of log(f) residuals. */
  pooledLogSd: number;
  /** 95% upper confidence bound on sigma: pooledLogSd * sqrt(df / chi2Inv(0.05, df)). */
  sigmaHatUcb95: number;
  /** Relative pair resolution threshold: max(2 * sigmaHatUcb95, minSeparation). */
  effectiveSeparation: number;
  /** Number of distinct content hashes that contributed repeated evaluations. */
  repeatedSnapshots: number;
}

export interface PooledStateScore {
  /** Stable state identifier (snapshotId or contentHash). */
  stateId: string;
  /** Yardstick scalar score g_T(x) (higher is better). */
  yardstickScore: number;
  /** Confirmed true objective score f(x) (higher is better, strictly > 0). */
  trueScore: number;
}

export interface FidelityOptions {
  /** Minimum distinct resolved states required to validate or invalidate (6 default; 2 for >=10m single-node). */
  mFloor?: number;
  /** Minimum Kendall's tau required for validation (default 0.5). */
  tauMin?: number;
  /** Significance level for one-sided permutation tests (default 0.05). */
  alpha?: number;
  /** Minimum relative score separation floor (default 0.01 = 1%). */
  minSeparation?: number;
  /** Monte Carlo permutation iterations when n! exceeds exactEnumerationLimit (default 10_000). */
  permutations?: number;
  /** Exact permutation enumeration threshold (default 7 => 5,040 permutations). */
  exactEnumerationMaxStates?: number;
  /** Deterministic PRNG seed for Monte Carlo permutations. */
  seed?: bigint;
}

export interface FidelityDecision {
  state: YardstickState;
  tau: number | null;
  resolvedPairs: number;
  nonTiedResolvedPairs: number;
  resolvedStates: number;
  concordant: number;
  discordant: number;
  yardstickTiesExcluded: number;
  pPositive: number | null;
  pNegative: number | null;
  exactPermutation: boolean;
  /** True when mFloor < 4 and low-sample directional confirmation governed validation. */
  usedDirectionalLowSampleGate: boolean;
  mFloorUsed: number;
  guidance: string;
}

export interface LcbCandidateInput {
  snapshotId: string;
  /** Repeated passing true-evaluation scores for this snapshot. */
  scores: number[];
  /** True only if ALL evaluations for this snapshot passed correctness and hidden-seed checks. */
  allCorrect: boolean;
}

export interface LcbCandidateSummary {
  snapshotId: string;
  sampleCount: number;
  mean: number;
  median: number;
  sd: number;
  tCritical: number;
  lcb: number;
}

export interface LcbSelection {
  winnerSnapshotId: string | null;
  winnerMedian: number | null;
  winnerLcb: number | null;
  alpha: number;
  candidates: LcbCandidateSummary[];
  rejectedSnapshotIds: string[];
}

export interface RunRecord {
  runId: string;
  repoRoot: string;
  baseCommit: string;
  objectiveMode: ObjectiveMode;
  evalConcurrency: number;
  fleetSize: number;
  mFloor: number | null;
  alpha: number;
  tauMin: number;
  noiseSigmaHat: number | null;
  noiseDf: number;
  winnerSnapshotId: string | null;
  winnerLcb: number | null;
  winnerMedian: number | null;
  status: RunStatus;
  createdAt: string;
  endedAt: string | null;
}

export interface TargetRecord {
  targetId: string;
  runId: string;
  workerId: string;
  name: string;
  scopePaths: string[];
  symbolIds: string[];
  wTEstimate: number;
  status: TargetStatus;
  createdAt: string;
  retiredAt: string | null;
}

export interface YardstickRecord {
  yardstickId: string;
  runId: string;
  targetId: string;
  archetype: YardstickArchetype;
  scriptPath: string;
  scriptSha256: string;
  command: string;
  medianCostSeconds: number | null;
  speedRatioR: number | null;
  state: YardstickState;
  lastTau: number | null;
  lastPPos: number | null;
  lastPNeg: number | null;
  resolvedStatesN: number;
  candidatesTested: number;
  invalidatedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SnapshotRecord {
  snapshotId: string;
  runId: string;
  targetId: string | null;
  workerId: string;
  commitSha: string;
  parentShas: string[];
  contentHash: string;
  diffFiles: number;
  diffLines: number;
  isCombine: boolean;
  createdAt: string;
}

export interface EvaluationRecord {
  evalId: string;
  runId: string;
  snapshotId: string;
  yardstickId: string | null;
  kind: EvaluationKind;
  score: number | null;
  metrics: Record<string, number>;
  correctnessOk: boolean;
  hiddenHashOk: boolean;
  elapsedSeconds: number;
  receiptHmac: string | null;
  errorSummary: string | null;
  createdAt: string;
}

export interface BriefRecord {
  briefId: string;
  runId: string;
  seq: number;
  kind: BriefKind;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface EvalReceiptPayload {
  runId: string;
  snapshotId: string;
  commitSha: string;
  contentHash: string;
  manifestSha256: string;
  baselineMetrics?: Record<string, number>;
  score: number | null;
  metrics: Record<string, number>;
  correctnessOk: boolean;
  hiddenHashOk: boolean;
  elapsedSeconds: number;
  evaluatedAt: string;
}

export interface SignedEvalReceipt {
  payload: EvalReceiptPayload;
  hmacSha256: string;
}

export interface AuditBundle {
  schemaVersion: 1;
  exportedAt: string;
  run: RunRecord;
  noise: NoiseEstimate;
  targets: TargetRecord[];
  yardsticks: YardstickRecord[];
  snapshots: SnapshotRecord[];
  evaluations: EvaluationRecord[];
  briefs: BriefRecord[];
  lcbSelection: LcbSelection;
  bundleSha256: string;
}
