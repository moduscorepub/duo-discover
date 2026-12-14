/**
 * Evaluator manifest loader, validator, metric parser, and scalar / multi-objective
 * geometric-mean scorer for the OS-isolated True-Evaluation Server.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { EvaluatorManifest, ObjectiveMetricSpec } from "../types.ts";
import { canonicalJson } from "./crypto.ts";

export interface LoadedEvaluatorManifest {
  manifest: EvaluatorManifest;
  manifestSha256: string;
}

const METRIC_LINE_RE = /^METRIC\s+([\w.µ-]+)=(\S+)\s*$/;
const FORBIDDEN_METRIC_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseYamlOrJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed);
  }
  // Bun >= 1.2 ships native YAML parser on Bun.YAML
  const bunYaml = (Bun as unknown as { YAML?: { parse: (s: string) => unknown } }).YAML;
  if (bunYaml && typeof bunYaml.parse === "function") {
    return bunYaml.parse(raw);
  }
  throw new Error("YAML parser unavailable; supply JSON or run under Bun >= 1.2");
}

export function validateEvaluatorManifest(raw: unknown): EvaluatorManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Evaluator manifest must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    throw new Error(`Unsupported evaluator manifest version: ${String(obj.version)}`);
  }
  if (typeof obj.name !== "string" || !obj.name.trim()) {
    throw new Error("Evaluator manifest requires non-empty string 'name'");
  }
  if (obj.mode !== "scalar" && obj.mode !== "geomean") {
    throw new Error(`Invalid manifest mode '${String(obj.mode)}' (expected 'scalar' or 'geomean')`);
  }
  if (!Array.isArray(obj.objectives) || obj.objectives.length === 0) {
    throw new Error("Evaluator manifest requires non-empty 'objectives' array");
  }
  const objectives: ObjectiveMetricSpec[] = obj.objectives.map((item, idx) => {
    if (!item || typeof item !== "object") {
      throw new Error(`Objective at index ${idx} must be an object`);
    }
    const o = item as Record<string, unknown>;
    if (typeof o.name !== "string" || !o.name.trim() || FORBIDDEN_METRIC_KEYS.has(o.name)) {
      throw new Error(`Objective at index ${idx} has invalid name`);
    }
    if (o.direction !== "higher" && o.direction !== "lower") {
      throw new Error(`Objective '${o.name}' direction must be 'higher' or 'lower'`);
    }
    const weight = o.weight === undefined ? 1 : Number(o.weight);
    if (!Number.isFinite(weight) || weight <= 0) {
      throw new Error(`Objective '${o.name}' weight must be finite and > 0`);
    }
    const baseline = o.baseline === undefined ? undefined : Number(o.baseline);
    if (baseline !== undefined && (!Number.isFinite(baseline) || baseline <= 0)) {
      throw new Error(`Objective '${o.name}' baseline must be finite and > 0`);
    }
    return { name: o.name.trim(), direction: o.direction, weight, baseline };
  });

  if (typeof obj.correctnessCommand !== "string" || !obj.correctnessCommand.trim()) {
    throw new Error("Evaluator manifest requires non-empty 'correctnessCommand'");
  }
  if (typeof obj.benchmarkCommand !== "string" || !obj.benchmarkCommand.trim()) {
    throw new Error("Evaluator manifest requires non-empty 'benchmarkCommand'");
  }

  const evalConcurrency =
    obj.evalConcurrency === undefined ? 1 : Number(obj.evalConcurrency);
  if (!Number.isInteger(evalConcurrency) || evalConcurrency < 1) {
    throw new Error(`Invalid evalConcurrency: ${String(obj.evalConcurrency)}`);
  }

  const timeoutSeconds =
    obj.timeoutSeconds === undefined ? 3600 : Number(obj.timeoutSeconds);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1) {
    throw new Error(`Invalid timeoutSeconds: ${String(obj.timeoutSeconds)}`);
  }

  let hiddenOracle: EvaluatorManifest["hiddenOracle"];
  if (obj.hiddenOracle !== undefined && obj.hiddenOracle !== null) {
    if (typeof obj.hiddenOracle !== "object") {
      throw new Error("hiddenOracle must be an object");
    }
    const ho = obj.hiddenOracle as Record<string, unknown>;
    if (typeof ho.command !== "string" || !ho.command.trim()) {
      throw new Error("hiddenOracle requires non-empty 'command'");
    }
    if (typeof ho.expectedSha256 !== "string" && typeof ho.expectedExact !== "string") {
      throw new Error("hiddenOracle requires 'expectedSha256' or 'expectedExact'");
    }
    const hoTimeout =
      ho.timeoutSeconds === undefined ? undefined : Number(ho.timeoutSeconds);
    if (hoTimeout !== undefined && (!Number.isFinite(hoTimeout) || hoTimeout < 1)) {
      throw new Error(`Invalid hiddenOracle.timeoutSeconds: ${String(ho.timeoutSeconds)}`);
    }
    hiddenOracle = {
      command: ho.command,
      expectedSha256:
        typeof ho.expectedSha256 === "string" ? ho.expectedSha256.trim().toLowerCase() : undefined,
      expectedExact: typeof ho.expectedExact === "string" ? ho.expectedExact : undefined,
      timeoutSeconds: hoTimeout,
    };
  }

  let env: Record<string, string> | undefined;
  if (obj.env !== undefined && obj.env !== null) {
    if (typeof obj.env !== "object" || Array.isArray(obj.env)) {
      throw new Error("manifest.env must be a string record");
    }
    env = {};
    for (const [k, v] of Object.entries(obj.env as Record<string, unknown>)) {
      env[k] = String(v);
    }
  }

  return {
    version: 1,
    name: obj.name.trim(),
    mode: obj.mode,
    objectives,
    correctnessCommand: obj.correctnessCommand,
    benchmarkCommand: obj.benchmarkCommand,
    hiddenOracle,
    evalConcurrency,
    timeoutSeconds,
    env,
  };
}

export function loadEvaluatorManifestFile(manifestPath: string): LoadedEvaluatorManifest {
  const raw = readFileSync(manifestPath, "utf8");
  const parsed = parseYamlOrJson(raw);
  const manifest = validateEvaluatorManifest(parsed);
  const manifestSha256 = createHash("sha256")
    .update(canonicalJson(manifest), "utf8")
    .digest("hex");
  return { manifest, manifestSha256 };
}

export function loadEvaluatorManifestObject(raw: unknown): LoadedEvaluatorManifest {
  const manifest = validateEvaluatorManifest(raw);
  const manifestSha256 = createHash("sha256")
    .update(canonicalJson(manifest), "utf8")
    .digest("hex");
  return { manifest, manifestSha256 };
}

/**
 * Parse benchmark output into a metric dictionary.
 * Supports:
 *   1. `METRIC <name>=<number>` lines anywhere in stdout (matching coding-harness autoresearch), OR
 *   2. A JSON object (last non-empty JSON line or full JSON stdout) mapping metric names to numbers.
 */
export function parseBenchmarkMetrics(stdout: string): Record<string, number> {
  const metrics: Record<string, number> = {};
  const lines = stdout.split(/\r?\n/);

  for (const line of lines) {
    const m = METRIC_LINE_RE.exec(line.trim());
    if (!m) continue;
    const key = m[1]!;
    const val = Number(m[2]!);
    if (!FORBIDDEN_METRIC_KEYS.has(key) && Number.isFinite(val)) {
      metrics[key] = val;
    }
  }

  if (Object.keys(metrics).length > 0) {
    return metrics;
  }

  // Fallback: try JSON stdout or last JSON object line
  const tryParseJson = (text: string): Record<string, number> | null => {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out: Record<string, number> = {};
        const src =
          parsed.metrics && typeof parsed.metrics === "object"
            ? (parsed.metrics as Record<string, unknown>)
            : (parsed as Record<string, unknown>);
        for (const [k, v] of Object.entries(src)) {
          if (FORBIDDEN_METRIC_KEYS.has(k)) continue;
          if (typeof v === "number" && Number.isFinite(v)) {
            out[k] = v;
          }
        }
        return Object.keys(out).length > 0 ? out : null;
      }
    } catch {
      // Not JSON
    }
    return null;
  };

  const full = tryParseJson(stdout.trim());
  if (full) return full;

  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i]!.trim();
    if (!trimmed.startsWith("{")) continue;
    const lineObj = tryParseJson(trimmed);
    if (lineObj) return lineObj;
  }

  return metrics;
}

/**
 * Compute scalar true objective f(x) where HIGHER IS ALWAYS BETTER.
 * Returns null (bottom) if any required objective metric is missing, non-finite, or <= 0.
 */
export function computeObjectiveScore(
  manifest: EvaluatorManifest,
  metrics: Record<string, number>,
  runtimeBaselines?: Record<string, number>,
): number | null {
  if (manifest.mode === "scalar") {
    const spec = manifest.objectives[0]!;
    const val = metrics[spec.name];
    if (val === undefined || !Number.isFinite(val) || val <= 0) return null;
    const base = spec.baseline ?? runtimeBaselines?.[spec.name];
    if (base !== undefined && (!Number.isFinite(base) || base <= 0)) return null;
    if (spec.direction === "higher") {
      return base !== undefined ? val / base : val;
    }
    return base !== undefined ? base / val : 1 / val;
  }

  // Multi-objective weighted geometric mean
  let weightSum = 0;
  let logSum = 0;
  for (const spec of manifest.objectives) {
    const val = metrics[spec.name];
    if (val === undefined || !Number.isFinite(val) || val <= 0) return null;
    const base = spec.baseline ?? runtimeBaselines?.[spec.name] ?? 1;
    if (!Number.isFinite(base) || base <= 0) return null;
    const ratio = spec.direction === "higher" ? val / base : base / val;
    if (!(ratio > 0) || !Number.isFinite(ratio)) return null;
    const w = spec.weight ?? 1;
    weightSum += w;
    logSum += w * Math.log(ratio);
  }
  if (!(weightSum > 0)) return null;
  const score = Math.exp(logSum / weightSum);
  return Number.isFinite(score) && score > 0 ? score : null;
}
