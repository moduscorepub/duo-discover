/**
 * Ref-targeted isolated sandbox manager for DuoDiscover fleet orchestration.
 *
 * Supplies the four worktree primitives missing from hub-and-spoke coding harnesses:
 *  1. spawnFromRef(baseRef, workerId) — materialize a sandbox at any confirmed frontier SHA (transfer)
 *  2. snapshotToRef(sandbox, targetRef) — commit & hash a live worker's changes mid-run without
 *     stopping the worker or mutating parent HEAD
 *  3. createStagingCombineSandbox(baseRef, candidateRefs) — disposable multi-branch integration
 *     sandbox never touching parent HEAD until true evaluation + LCB confirms
 *  4. detectPathOverlaps(baseRef, candidateRefs) — pre-merge conflict manifest for combine workers
 *
 * Uses git detached worktrees + shared object database; inside coding-harness, the companion
 * patch (`harness-patches/01-worktree-base-ref.patch`) layers the exact same contract over
 * native `pi-iso` CoW backends (apfs clonefile, btrfs, zfs, reflink, overlayfs).
 */

import { mkdirSync, rmSync, existsSync } from "node:fs";
import path from "node:path";
import { computeSourceContentHash, type ContentHashOptions } from "./content-hash.ts";

export interface SandboxHandle {
  sandboxId: string;
  repoRoot: string;
  sandboxDir: string;
  baseSha: string;
  isCombine: boolean;
}

export interface LiveSnapshotResult {
  commitSha: string;
  refName: string;
  contentHash: string;
  changedPaths: string[];
  diffFiles: number;
  diffLines: number;
}

export interface CombineStagingResult {
  sandbox: SandboxHandle;
  appliedRefs: string[];
  conflictingRefs: Array<{ ref: string; error: string }>;
  overlappingPaths: Record<string, string[]>;
}

function runGit(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "duo-discover",
      GIT_AUTHOR_EMAIL: "duo-discover@local",
      GIT_COMMITTER_NAME: "duo-discover",
      GIT_COMMITTER_EMAIL: "duo-discover@local",
    },
  });
  if (proc.exitCode !== 0) {
    const stderr = new TextDecoder().decode(proc.stderr).trim();
    const stdout = new TextDecoder().decode(proc.stdout).trim();
    throw new Error(`git ${args.join(" ")} failed (exit ${proc.exitCode}): ${stderr || stdout}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

export class DuoWorktreeManager {
  public readonly repoRoot: string;
  public readonly sandboxRoot: string;
  private readonly activeSandboxes = new Map<string, SandboxHandle>();

  constructor(repoRoot: string, sandboxRoot: string) {
    this.repoRoot = path.resolve(repoRoot);
    this.sandboxRoot = path.resolve(sandboxRoot);
    mkdirSync(this.sandboxRoot, { recursive: true });
  }

  resolveRef(ref: string): string {
    return runGit(this.repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`]);
  }

  /**
   * Spawn an isolated detached worktree checked out at `baseRef` (any commit SHA or branch).
   * Parent repo HEAD and working tree are never modified.
   */
  spawnFromRef(baseRef: string, sandboxId: string, isCombine = false): SandboxHandle {
    const baseSha = this.resolveRef(baseRef);
    const safeId = sandboxId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const sandboxDir = path.join(this.sandboxRoot, safeId);
    if (existsSync(sandboxDir)) {
      this.cleanup(sandboxId);
    }

    runGit(this.repoRoot, ["worktree", "add", "--detach", "--force", sandboxDir, baseSha]);
    const handle: SandboxHandle = {
      sandboxId,
      repoRoot: this.repoRoot,
      sandboxDir,
      baseSha,
      isCombine,
    };
    this.activeSandboxes.set(sandboxId, handle);
    return handle;
  }

  /**
   * Capture a live worker's uncommitted + committed state onto `targetRef` (e.g.
   * `refs/duo/cand/<snapshotId>`) without stopping the worker or mutating parent HEAD.
   *
   * Uses a temporary git index file inside the sandbox so the worker's own staged index
   * and working tree remain completely intact.
   */
  snapshotToRef(
    sandbox: SandboxHandle,
    targetRef: string,
    message: string,
    hashOptions?: ContentHashOptions,
  ): LiveSnapshotResult {
    const fullRef = targetRef.startsWith("refs/") ? targetRef : `refs/duo/${targetRef}`;
    const currentHead = runGit(sandbox.sandboxDir, ["rev-parse", "HEAD"]);
    const tempIndex = path.join(
      this.sandboxRoot,
      `.idx-${sandbox.sandboxId.replace(/[^a-zA-Z0-9._-]/g, "_")}-${Date.now()}`,
    );

    const runWithTempIndex = (args: string[]): string => {
      const proc = Bun.spawnSync(["git", ...args], {
        cwd: sandbox.sandboxDir,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          GIT_INDEX_FILE: tempIndex,
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "duo-discover",
          GIT_AUTHOR_EMAIL: "duo-discover@local",
          GIT_COMMITTER_NAME: "duo-discover",
          GIT_COMMITTER_EMAIL: "duo-discover@local",
        },
      });
      if (proc.exitCode !== 0) {
        const stderr = new TextDecoder().decode(proc.stderr).trim();
        throw new Error(`git ${args.join(" ")} (temp index) failed: ${stderr}`);
      }
      return new TextDecoder().decode(proc.stdout).trim();
    };

    let commitSha: string;
    try {
      runWithTempIndex(["read-tree", currentHead]);
      runWithTempIndex(["add", "-A"]);
      const treeSha = runWithTempIndex(["write-tree"]);
      const headTree = runGit(sandbox.sandboxDir, ["rev-parse", `${currentHead}^{tree}`]);
      if (treeSha === headTree) {
        commitSha = currentHead;
      } else {
        commitSha = runGit(sandbox.sandboxDir, [
          "commit-tree",
          treeSha,
          "-p",
          currentHead,
          "-m",
          message,
        ]);
      }
      runGit(this.repoRoot, ["update-ref", fullRef, commitSha]);
    } finally {
      rmSync(tempIndex, { force: true });
    }

    const diffNamesRaw = runGit(this.repoRoot, [
      "diff",
      "--name-only",
      sandbox.baseSha,
      commitSha,
    ]);
    const changedPaths = diffNamesRaw ? diffNamesRaw.split("\n").filter(Boolean) : [];
    const numstatRaw = runGit(this.repoRoot, [
      "diff",
      "--numstat",
      sandbox.baseSha,
      commitSha,
    ]);
    let diffLines = 0;
    for (const line of numstatRaw.split("\n")) {
      if (!line.trim()) continue;
      const [added, deleted] = line.split("\t");
      const a = Number(added);
      const d = Number(deleted);
      if (Number.isFinite(a)) diffLines += a;
      if (Number.isFinite(d)) diffLines += d;
    }

    const { sha256 } = computeSourceContentHash(sandbox.sandboxDir, hashOptions);

    return {
      commitSha,
      refName: fullRef,
      contentHash: sha256,
      changedPaths,
      diffFiles: changedPaths.length,
      diffLines,
    };
  }

  /**
   * Detect file paths modified by >= 2 candidate commits relative to `baseRef`.
   * Gives the combine worker an upfront conflict manifest before touching code.
   */
  detectPathOverlaps(
    baseRef: string,
    candidateRefs: readonly string[],
  ): Record<string, string[]> {
    const baseSha = this.resolveRef(baseRef);
    const touchesByPath = new Map<string, string[]>();

    for (const ref of candidateRefs) {
      const sha = this.resolveRef(ref);
      const out = runGit(this.repoRoot, ["diff", "--name-only", baseSha, sha]);
      for (const file of out.split("\n").filter(Boolean)) {
        let list = touchesByPath.get(file);
        if (!list) {
          list = [];
          touchesByPath.set(file, list);
        }
        list.push(ref);
      }
    }

    const overlaps: Record<string, string[]> = {};
    for (const [file, refs] of touchesByPath.entries()) {
      if (refs.length >= 2) overlaps[file] = refs;
    }
    return overlaps;
  }

  /**
   * Create a disposable staging sandbox at `baseRef` and attempt clean 3-way cherry-picks
   * of each candidate ref. Any conflicting ref is aborted cleanly and reported so a
   * synthesis/combine worker can reconcile semantic or shared-buffer interactions inside
   * the sandbox without ever mutating parent HEAD.
   */
  createStagingCombineSandbox(
    sandboxId: string,
    baseRef: string,
    candidateRefs: readonly string[],
  ): CombineStagingResult {
    const overlappingPaths = this.detectPathOverlaps(baseRef, candidateRefs);
    const sandbox = this.spawnFromRef(baseRef, sandboxId, true);
    const appliedRefs: string[] = [];
    const conflictingRefs: Array<{ ref: string; error: string }> = [];

    for (const ref of candidateRefs) {
      const sha = this.resolveRef(ref);
      try {
        runGit(sandbox.sandboxDir, ["cherry-pick", "--allow-empty", sha]);
        appliedRefs.push(ref);
      } catch (err) {
        try {
          runGit(sandbox.sandboxDir, ["cherry-pick", "--abort"]);
        } catch {
          // Best-effort abort cleanup
        }
        conflictingRefs.push({
          ref,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      sandbox,
      appliedRefs,
      conflictingRefs,
      overlappingPaths,
    };
  }

  /**
   * Atomically revert uncommitted mutations inside a worker sandbox (fast inner-loop discard).
   */
  discardUncommittedChanges(sandbox: SandboxHandle): void {
    runGit(sandbox.sandboxDir, ["reset", "--hard", "HEAD"]);
    runGit(sandbox.sandboxDir, ["clean", "-fd"]);
  }

  cleanup(sandboxId: string): void {
    const existing = this.activeSandboxes.get(sandboxId);
    const safeId = sandboxId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const sandboxDir = existing?.sandboxDir ?? path.join(this.sandboxRoot, safeId);
    try {
      runGit(this.repoRoot, ["worktree", "remove", "--force", sandboxDir]);
    } catch {
      rmSync(sandboxDir, { recursive: true, force: true });
      try {
        runGit(this.repoRoot, ["worktree", "prune"]);
      } catch {
        // Ignore prune error if already clean
      }
    }
    this.activeSandboxes.delete(sandboxId);
  }

  cleanupAll(): void {
    for (const id of Array.from(this.activeSandboxes.keys())) {
      this.cleanup(id);
    }
  }
}
