# DuoDiscover (`@moduscore/duo-discover`)

Clean-room Phase 1 implementation of the dual-loop autonomous discovery control plane from **DuoDiscover: Scaling Autonomous Discovery Beyond the Evaluation Bottleneck** (`arXiv:2610.17184v1`), engineered as a drop-in companion package and portable core patch set for `coding-harness` / OMP-family coding agents.

## What Phase 1 Ships

| Module | File | Purpose |
|---|---|---|
| **Exact Fidelity Engine** | `src/fidelity.ts` | Machine-precision special functions (`chi2Inv`, `studentTCrit`), online content-hash noise floor (`σ̂` 95% UCB + 1% separation floor), Eq. 1 noise-resolved restricted Kendall `τ`, exact & seeded Monte Carlo bi-directional one-sided permutation test (`α = 0.05`), auto `m = 6 / 2` regime selector, and Student-t LCB final candidate selection. |
| **SQLite WAL Discovery Ledger** | `src/ledger.ts` | Host-owned 6-table WAL store (`runs`, `targets`, `yardsticks`, `snapshots`, `evaluations`, `briefs`) with automatic cross-agent state pooling, zero-extra-eval fidelity rechecks after every true evaluation, and SHA-256-sealed compliance audit bundles. |
| **Ref-Targeted Worktree Manager** | `src/worktree.ts` | `spawnFromRef` (frontier transfer), live mid-run `snapshotToRef` (temporary git index, zero parent `HEAD` mutation), disposable `createStagingCombineSandbox`, and `detectPathOverlaps`. |
| **OS-Isolated HTTP MCP True-Eval Server** | `src/eval-server/` | Standalone Streamable HTTP MCP (`2025-11-25`) server with timing-safe bearer auth, priority-ordered `eval_concurrency` semaphore, read-only `commitSha` checkout, scalar & multi-objective geometric-mean scoring, hidden-seed SHA-256 oracle verification, and HMAC-SHA256 signed receipts. |
| **Pre-Eval Policy Guardrails** | `src/guardrails.ts` | Fail-closed synchronous gate blocking out-of-scope edits (`X_T`), unrun/invalidated yardsticks, compiler optimization pragmas, mutex/lock weakening, numerical precision relaxation, test/evaluator tampering, and protected paths. |
| **1-Hour Prompt-Cache Gateway Probe** | `src/cache-probe.ts` | Live runtime probe detecting whether a custom LLM gateway forwards `ttl: "1h"` (`ephemeral_1h_input_tokens`) or silently downgrades to 5m, automatically selecting `long_ttl` vs. `cache_warming_fallback`. |
| **Host `duo` EvalPrelude Adapter** | `src/prelude.ts` | Serialized action dispatcher matching `coding-harness`'s `EvalPreludeDefinition` pattern for orchestrator Python/JS kernels. |
| **Portable `coding-harness` Patches** | `harness-patches/` | Three verified unified diffs adding CoW `baseRef` + live snapshot hooks, compaction-surviving multi-slot `pinned_context`, and agent frontmatter `restrict-tool-names: true`, plus generic evaluator/gateway/worker templates. |

## Quickstart

Requires **Bun >= 1.2** and **Git** (zero third-party runtime dependencies).

```sh
# Run the full zero-mock verification suite
bun test

# Strict TypeScript check
bun run typecheck

# Verify clean-room scrub hygiene
bun run verify-scrub
```

## Running the Isolated True-Evaluation MCP Server

```sh
# Generate 256-bit bearer token and HMAC signing key (held strictly outside worker sandboxes)
mkdir -p ./eval-secrets && chmod 700 ./eval-secrets
openssl rand -hex 32 > ./eval-secrets/bearer.token
openssl rand -hex 32 > ./eval-secrets/hmac.key
chmod 600 ./eval-secrets/bearer.token ./eval-secrets/hmac.key

# Start locally (or use scripts/run-eval-container.sh for full container/UID isolation)
bun run src/eval-server/cli.ts \
  --manifest harness-patches/config-templates/evaluator.python-ml.yml \
  --host 127.0.0.1 \
  --port 8790 \
  --token-file ./eval-secrets/bearer.token \
  --hmac-key-file ./eval-secrets/hmac.key
```

## Porting into `coding-harness`

See [`harness-patches/README.md`](harness-patches/README.md) for the exact `git apply` workflow, `models.yml` 1-hour cache compatibility setup, and 9-tool `duo-worker` agent manifest.

## License

MIT — see [`LICENSE`](LICENSE).
