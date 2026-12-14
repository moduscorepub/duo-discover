#!/usr/bin/env bash
# Clean-room scrub verifier for public repository hygiene.
# Checks for personal workstation paths, AI commit trailers, and secret patterns.
# Operators may also supply an untracked local denylist via SCRUB_DENYLIST_FILE
# (one case-insensitive ERE pattern per line) to assert zero org-specific leaks.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

GENERIC_REGEX='(/Users/[a-zA-Z0-9._-]+|/home/[a-zA-Z0-9._-]+|Co-Authored-By:|Generated with (Claude|Codex)|BEGIN (RSA|OPENSSH|EC|PGP) PRIVATE KEY|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,})'

scan_pattern() {
  local label="$1"
  local pattern="$2"
  if rg -n -i --hidden --glob '!.git/**' --glob '!scripts/verify-scrub.sh' -e "$pattern" .; then
    echo "[scrub] FAIL (${label}): disallowed match in working tree." >&2
    exit 1
  fi
  if git rev-parse --verify HEAD >/dev/null 2>&1; then
    if git log --all --format='%an <%ae> %cn <%ce> %B' | rg -i -e "$pattern"; then
      echo "[scrub] FAIL (${label}): disallowed match in git history." >&2
      exit 1
    fi
  fi
}

echo "[scrub] Checking generic hygiene rules..."
scan_pattern "generic" "$GENERIC_REGEX"

if [[ -n "${SCRUB_DENYLIST_FILE:-}" ]]; then
  if [[ ! -f "$SCRUB_DENYLIST_FILE" ]]; then
    echo "[scrub] FAIL: SCRUB_DENYLIST_FILE not found: $SCRUB_DENYLIST_FILE" >&2
    exit 1
  fi
  echo "[scrub] Checking operator denylist file..."
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    scan_pattern "denylist" "$line"
  done < "$SCRUB_DENYLIST_FILE"
fi

echo "[scrub] PASS: Repository and git history are clean."
