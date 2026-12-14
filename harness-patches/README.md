# Porting Patches for `coding-harness`

These three minimal, backward-compatible patches add the core seams required by `@moduscore/duo-discover` without changing default `coding-harness` behavior.

## Patch Inventory

1. **`01-worktree-base-ref.patch`** (`packages/coding-agent/src/task/worktree.ts`, `isolation-runner.ts`)
   - Extends `ensureIsolation()` with optional `{ baseRef }` to materialize a detached CoW sandbox (`pi-iso` + `pi-vcs`) from any confirmed frontier commit SHA (`transfer`).
   - Adds `onHandleReady` callback to `IsolatedRunOptions` so the orchestrator can snapshot a live worker sandbox mid-run without stopping the worker or mutating parent `HEAD`.
2. **`02-pinned-context.patch`** (`packages/coding-agent/src/session/session-context.ts`)
   - Adds multi-slot `pinned_context` (`customType: "pinned_context"`, `{ version: 1, slot, text }`, capped at 16 KB) in `buildSessionContext()`.
   - Survives all 5 compaction methods (`remote`, `snapcompact`, `handoff`, `shake`, `soft`), respects Anthropic's native compaction block + retained assistant/toolResult fold, and does not disable `compaction.asyncEnabled`.
3. **`03-restrict-tool-names.patch`** (`packages/coding-agent/src/task/types.ts`, `discovery/helpers.ts`, `task/structured-subagent.ts`)
   - Exposes `restrict-tool-names: true` in `.md` agent frontmatter so inner-loop workers strictly lock their declared tool allowlist (preventing silent `resolveBuiltinToolPlan()` widening and eliminating MCP/extension schema overhead).

## Applying to `coding-harness`

```sh
cd /path/to/coding-harness
git apply --check /path/to/duo-discover/harness-patches/01-worktree-base-ref.patch
git apply --check /path/to/duo-discover/harness-patches/02-pinned-context.patch
git apply --check /path/to/duo-discover/harness-patches/03-restrict-tool-names.patch

git apply /path/to/duo-discover/harness-patches/0*.patch
```

## Gateway Prompt-Cache & Role Setup

1. Run `probeAnthropicGateway1hCache()` against your LLM gateway URL.
2. If it returns `recommendation: "long_ttl"`, enable `compat.supportsLongCacheRetention: true` in your deployment `models.yml` (see `config-templates/gateway-models.example.yml`) and set `providers.cacheRetention: "long"`.
3. Ensure an explicit `judge` role is configured in your deployment `config.yml` so calibrated reward-hacking checks never fall through to an unreachable default endpoint.
