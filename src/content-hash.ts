/**
 * Deterministic SHA-256 source-tree content hashing.
 *
 * Used by DuoDiscover's online noise-floor estimator (Appendix A.1) to identify
 * identical code snapshots across commits and workers so repeated true evaluations
 * pool their log(f) residuals accurately without being perturbed by git metadata,
 * build caches, or temporary yardstick scripts.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, lstatSync, readlinkSync } from "node:fs";
import path from "node:path";

export const DEFAULT_EXCLUDED_SEGMENTS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".venv",
  "venv",
  ".tox",
  "target",
  "dist",
  "build",
  ".duo-yardsticks",
  ".harness",
]);

export interface ContentHashOptions {
  /** Extra top-level or relative directory/file names to exclude (e.g., yardstick scratch files). */
  excludePaths?: readonly string[];
  /** Extra directory segment names to ignore anywhere in the tree. */
  excludeSegments?: readonly string[];
  /** Optional allowlist of relative path prefixes; when non-empty, only files under these prefixes are hashed. */
  includePrefixes?: readonly string[];
}

export interface ContentHashResult {
  sha256: string;
  fileCount: number;
  totalBytes: number;
}

function normalizeRel(p: string): string {
  return p.split(path.sep).join("/").replace(/^\.\//, "");
}

function matchesPrefix(rel: string, prefixes: readonly string[]): boolean {
  for (const raw of prefixes) {
    const clean = normalizeRel(raw).replace(/\/+$/, "");
    if (!clean) continue;
    if (rel === clean || rel.startsWith(`${clean}/`)) return true;
  }
  return false;
}

/**
 * Compute a canonical SHA-256 over all non-excluded files and symlinks under `rootDir`.
 * Format per entry: `F\0<rel-posix-path>\0<byte-length>\0<raw-bytes>\n`
 * or for symlinks:  `L\0<rel-posix-path>\0<target>\n`
 * Entries are sorted lexicographically by UTF-8 code unit order for cross-platform determinism.
 */
export function computeSourceContentHash(
  rootDir: string,
  options?: ContentHashOptions,
): ContentHashResult {
  const excludedSegments = new Set(DEFAULT_EXCLUDED_SEGMENTS);
  for (const seg of options?.excludeSegments ?? []) excludedSegments.add(seg);

  const excludedRelPaths = (options?.excludePaths ?? []).map((p) =>
    normalizeRel(p).replace(/\/+$/, ""),
  );
  const includePrefixes = (options?.includePrefixes ?? []).filter(Boolean);

  const entries: Array<{ rel: string; full: string; kind: "file" | "symlink" }> = [];

  const walk = (absDir: string, relDir: string): void => {
    const dirents = readdirSync(absDir, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const d of dirents) {
      if (excludedSegments.has(d.name)) continue;
      if (d.name.endsWith(".pyc") || d.name.endsWith(".pyo") || d.name === ".DS_Store") {
        continue;
      }
      const rel = relDir ? `${relDir}/${d.name}` : d.name;
      if (excludedRelPaths.some((ex) => rel === ex || rel.startsWith(`${ex}/`))) {
        continue;
      }
      const full = path.join(absDir, d.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        if (includePrefixes.length === 0 || matchesPrefix(rel, includePrefixes)) {
          entries.push({ rel, full, kind: "symlink" });
        }
      } else if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        if (includePrefixes.length === 0 || matchesPrefix(rel, includePrefixes)) {
          entries.push({ rel, full, kind: "file" });
        }
      }
    }
  };

  walk(path.resolve(rootDir), "");
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const hash = createHash("sha256");
  let totalBytes = 0;

  for (const entry of entries) {
    if (entry.kind === "symlink") {
      const target = readlinkSync(entry.full);
      hash.update(`L\0${entry.rel}\0${target}\n`);
    } else {
      const buf = readFileSync(entry.full);
      totalBytes += buf.byteLength;
      hash.update(`F\0${entry.rel}\0${buf.byteLength}\0`);
      hash.update(buf);
      hash.update("\n");
    }
  }

  return {
    sha256: hash.digest("hex"),
    fileCount: entries.length,
    totalBytes,
  };
}
