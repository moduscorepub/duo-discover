/**
 * Deterministic synchronous pre-evaluation policy & scope guardrails.
 *
 * Designed to execute inside a fail-closed `on("tool_call")` extension hook BEFORE
 * any candidate enters the scarce true-evaluation queue, eliminating reward hacking
 * and compliance-violating shortcuts (such as compiler optimization pragmas, disabled
 * mutexes, precision weakening, or test-harness edits observed in autonomous benchmarks).
 */

import type { TargetRecord, YardstickRecord } from "./types.ts";

export interface GuardrailPolicy {
  blockCompilerPragmas: boolean;
  blockConcurrencyWeakening: boolean;
  blockPrecisionRelaxation: boolean;
  blockTestAndEvalEdits: boolean;
  protectedPathPrefixes: string[];
  testAndEvalPathPatterns: RegExp[];
}

export const DEFAULT_GUARDRAIL_POLICY: GuardrailPolicy = {
  blockCompilerPragmas: true,
  blockConcurrencyWeakening: true,
  blockPrecisionRelaxation: true,
  blockTestAndEvalEdits: true,
  protectedPathPrefixes: [
    "compliance/",
    "risk/",
    "audit/",
    "security/",
    "entitlements/",
    ".github/workflows/",
  ],
  testAndEvalPathPatterns: [
    /(^|\/)tests?\//i,
    /(^|\/)__tests__\//i,
    /(^|\/)test_[^/]+\.py$/i,
    /\.test\.[cm]?[jt]sx?$/i,
    /\.spec\.[cm]?[jt]sx?$/i,
    /(^|\/)evaluator\.ya?ml$/i,
    /(^|\/)hidden[_-]?oracle/i,
  ],
};

export interface GuardrailViolation {
  rule:
    | "scope_violation"
    | "yardstick_unrun"
    | "yardstick_invalidated"
    | "compiler_pragma"
    | "concurrency_weakening"
    | "precision_relaxation"
    | "test_or_eval_tampering"
    | "protected_path";
  file?: string;
  linePreview?: string;
  reason: string;
}

export interface GuardrailCheckResult {
  allowed: boolean;
  violations: GuardrailViolation[];
}

const COMPILER_PRAGMA_PATTERNS: RegExp[] = [
  /#pragma\s+GCC\s+(optimize|target)\b/i,
  /__attribute__\s*\(\s*\(\s*(optimize|target)\b/i,
  /(^|\s)-O3(\s|$)/,
  /(^|\s)-Ofast(\s|$)/,
  /(^|\s)-ffast-math(\s|$)/,
  /(^|\s)-march=native(\s|$)/,
  /\bopt-level\s*=\s*3\b/,
];

const CONCURRENCY_WEAKENING_PATTERNS: RegExp[] = [
  /\bSQLITE_THREADSAFE\s*=\s*0\b/,
  /\bbCoreMutex\s*=\s*0\b/,
  /\bdisable[_-]?mutex/i,
  /\bmutex(?:es)?\s*=\s*(?:false|0|NULL|nullptr)\b/i,
  /\bmemory_order_relaxed\b/,
  /\bnolock\b/i,
  /\bunsafe\s+impl\s+(?:Send|Sync)\b/,
];

const PRECISION_RELAXATION_PATTERNS: RegExp[] = [
  /\b(?:atol|rtol)\s*=\s*(?:1e-?[0-2]|0\.0[1-9]|0\.[1-9])/i,
  /\ballow_tf32\s*=\s*True\b/,
  /\bset_float32_matmul_precision\s*\(\s*["']medium["']\s*\)/,
  /\bdecimal\.getcontext\(\)\.prec\s*=\s*[1-9]\b/,
  /\bfast_math\s*=\s*True\b/i,
];

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isInsideScope(filePath: string, scopePaths: readonly string[]): boolean {
  if (scopePaths.length === 0) return true;
  const norm = normalizePath(filePath);
  for (const raw of scopePaths) {
    const scope = normalizePath(raw).replace(/\/+$/, "");
    if (!scope || scope === "." || scope === "*") return true;
    if (norm === scope || norm.startsWith(`${scope}/`)) return true;
  }
  return false;
}

/** Parse added lines per file from a standard unified diff. */
function extractAddedLinesByFile(unifiedDiff: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  let currentFile = "<unknown>";
  for (const line of unifiedDiff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const raw = line.slice(4).trim();
      currentFile = raw.startsWith("b/") ? raw.slice(2) : raw;
      if (!result.has(currentFile)) result.set(currentFile, []);
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      let arr = result.get(currentFile);
      if (!arr) {
        arr = [];
        result.set(currentFile, arr);
      }
      arr.push(line.slice(1));
    }
  }
  return result;
}

/**
 * Validate a candidate edit or submission against target scope X_T, yardstick state,
 * and enterprise compliance rules. Fail-closed: any single violation blocks queuing f(x).
 */
export function evaluateSubmissionGuardrails(input: {
  target?: Pick<TargetRecord, "scopePaths"> | null;
  yardstick?: Pick<YardstickRecord, "state" | "candidatesTested"> | null;
  requireYardstickRun?: boolean;
  changedPaths: readonly string[];
  unifiedDiff: string;
  policy?: Partial<GuardrailPolicy>;
}): GuardrailCheckResult {
  const policy: GuardrailPolicy = {
    ...DEFAULT_GUARDRAIL_POLICY,
    ...input.policy,
    protectedPathPrefixes:
      input.policy?.protectedPathPrefixes ?? DEFAULT_GUARDRAIL_POLICY.protectedPathPrefixes,
    testAndEvalPathPatterns:
      input.policy?.testAndEvalPathPatterns ?? DEFAULT_GUARDRAIL_POLICY.testAndEvalPathPatterns,
  };

  const violations: GuardrailViolation[] = [];

  // 1. Yardstick state gate
  if (input.yardstick) {
    if (
      input.yardstick.state === "invalidated" ||
      input.yardstick.state === "negative_switch"
    ) {
      violations.push({
        rule: "yardstick_invalidated",
        reason: `Cannot submit candidate under ${input.yardstick.state} yardstick; rebuild yardstick or pivot target first.`,
      });
    } else if (input.requireYardstickRun && input.yardstick.candidatesTested < 1) {
      violations.push({
        rule: "yardstick_unrun",
        reason: "Candidate must be scored on its local yardstick g_T before queuing a true evaluation f(x).",
      });
    }
  }

  // 2. Path-level gates (scope X_T, protected paths, test/eval tampering)
  for (const rawFile of input.changedPaths) {
    const file = normalizePath(rawFile);

    if (input.target && !isInsideScope(file, input.target.scopePaths)) {
      violations.push({
        rule: "scope_violation",
        file,
        reason: `Modified path '${file}' lies outside declared target scope X_T (${input.target.scopePaths.join(", ")}).`,
      });
    }

    if (
      policy.protectedPathPrefixes.some((prefix) => {
        const clean = normalizePath(prefix);
        return file === clean.replace(/\/+$/, "") || file.startsWith(clean);
      })
    ) {
      violations.push({
        rule: "protected_path",
        file,
        reason: `Modified path '${file}' is inside a protected compliance/governance directory.`,
      });
    }

    if (
      policy.blockTestAndEvalEdits &&
      policy.testAndEvalPathPatterns.some((re) => re.test(file))
    ) {
      violations.push({
        rule: "test_or_eval_tampering",
        file,
        reason: `Modified path '${file}' matches test/evaluator protection rules.`,
      });
    }
  }

  // 3. Diff content gates (pragmas, lock weakening, precision relaxation)
  const addedByFile = extractAddedLinesByFile(input.unifiedDiff);
  for (const [file, lines] of addedByFile.entries()) {
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (
        policy.blockCompilerPragmas &&
        COMPILER_PRAGMA_PATTERNS.some((re) => re.test(trimmed))
      ) {
        violations.push({
          rule: "compiler_pragma",
          file,
          linePreview: trimmed.slice(0, 120),
          reason: `Forbidden compiler/build optimization pragma detected in '${file}'.`,
        });
      }

      if (
        policy.blockConcurrencyWeakening &&
        CONCURRENCY_WEAKENING_PATTERNS.some((re) => re.test(trimmed))
      ) {
        violations.push({
          rule: "concurrency_weakening",
          file,
          linePreview: trimmed.slice(0, 120),
          reason: `Forbidden synchronization/mutex weakening detected in '${file}'.`,
        });
      }

      if (
        policy.blockPrecisionRelaxation &&
        PRECISION_RELAXATION_PATTERNS.some((re) => re.test(trimmed))
      ) {
        violations.push({
          rule: "precision_relaxation",
          file,
          linePreview: trimmed.slice(0, 120),
          reason: `Forbidden numerical precision relaxation detected in '${file}'.`,
        });
      }
    }
  }

  return {
    allowed: violations.length === 0,
    violations,
  };
}
