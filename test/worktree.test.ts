import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DuoWorktreeManager } from "../src/worktree.ts";

function git(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

describe("DuoWorktreeManager (real git worktrees, zero parent HEAD mutation)", () => {
  test("supports spawnFromRef (transfer), live snapshotToRef, overlap detection, and staging combine", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "duo-wt-test-"));
    const repoDir = path.join(root, "repo");
    const sandboxRoot = path.join(root, "sandboxes");

    try {
      git(root, ["init", "-b", "main", repoDir]);
      writeFileSync(path.join(repoDir, "alpha.py"), "def alpha():\n    return 1\n");
      writeFileSync(path.join(repoDir, "beta.py"), "def beta():\n    return 2\n");
      git(repoDir, ["add", "-A"]);
      git(repoDir, ["commit", "-m", "initial baseline"]);
      const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

      const mgr = new DuoWorktreeManager(repoDir, sandboxRoot);

      // Worker 1 edits alpha.py and snapshots live mid-run (without git commit inside sandbox)
      const w1 = mgr.spawnFromRef(baseSha, "worker-1");
      writeFileSync(path.join(w1.sandboxDir, "alpha.py"), "def alpha():\n    return 10\n");
      const snap1 = mgr.snapshotToRef(w1, "cand/w1-s1", "optimize alpha");
      expect(snap1.changedPaths).toEqual(["alpha.py"]);
      expect(snap1.commitSha).not.toBe(baseSha);
      expect(snap1.contentHash).toMatch(/^[0-9a-f]{64}$/);

      // Parent HEAD and working tree remain completely untouched
      expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(baseSha);
      expect(readFileSync(path.join(repoDir, "alpha.py"), "utf8")).toContain("return 1\n");

      // Worker 2 edits orthogonal beta.py
      const w2 = mgr.spawnFromRef(baseSha, "worker-2");
      writeFileSync(path.join(w2.sandboxDir, "beta.py"), "def beta():\n    return 20\n");
      const snap2 = mgr.snapshotToRef(w2, "cand/w2-s1", "optimize beta");
      expect(snap2.changedPaths).toEqual(["beta.py"]);

      // Transfer: Worker 3 spawns directly from Worker 1's confirmed snapshot commit!
      const w3 = mgr.spawnFromRef(snap1.commitSha, "worker-3-transfer");
      expect(readFileSync(path.join(w3.sandboxDir, "alpha.py"), "utf8")).toContain("return 10");

      // Combine: merge orthogonal snap1 + snap2 in a disposable staging sandbox
      const combined = mgr.createStagingCombineSandbox("combine-1", baseSha, [
        snap1.refName,
        snap2.refName,
      ]);
      expect(combined.conflictingRefs).toEqual([]);
      expect(combined.appliedRefs).toEqual([snap1.refName, snap2.refName]);
      expect(combined.overlappingPaths).toEqual({});
      expect(readFileSync(path.join(combined.sandbox.sandboxDir, "alpha.py"), "utf8")).toContain(
        "return 10",
      );
      expect(readFileSync(path.join(combined.sandbox.sandboxDir, "beta.py"), "utf8")).toContain(
        "return 20",
      );

      // Overlap + conflict detection when two branches modify the same line in alpha.py
      const w4 = mgr.spawnFromRef(baseSha, "worker-4-conflict");
      writeFileSync(path.join(w4.sandboxDir, "alpha.py"), "def alpha():\n    return 999\n");
      const snapConflict = mgr.snapshotToRef(w4, "cand/w4-conflict", "conflicting alpha");
      const conflictStage = mgr.createStagingCombineSandbox("combine-conflict", baseSha, [
        snap1.refName,
        snapConflict.refName,
      ]);
      expect(conflictStage.overlappingPaths["alpha.py"]).toEqual([
        snap1.refName,
        snapConflict.refName,
      ]);
      expect(conflictStage.conflictingRefs.length).toBe(1);
      expect(conflictStage.conflictingRefs[0]!.ref).toBe(snapConflict.refName);

      // Parent HEAD is STILL byte-for-byte untouched after all transfers & combines
      expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(baseSha);

      // Inner-loop atomic discard
      writeFileSync(path.join(w1.sandboxDir, "scratch.tmp"), "junk");
      mgr.discardUncommittedChanges(w1);
      expect(readFileSync(path.join(w1.sandboxDir, "alpha.py"), "utf8")).toContain("return 1\n");

      mgr.cleanupAll();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
