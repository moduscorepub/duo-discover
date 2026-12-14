#!/usr/bin/env bash
# Launch the OS-isolated Streamable HTTP MCP True-Evaluation Server inside a hardened
# container (Docker or Podman).
#
# Defense-in-depth properties:
#  - Secrets are piped once over stdin (`--secrets-stdin`) and NEVER written to a temp
#    file, bind-mounted into the container, or placed in initial process `envp`
#    (preventing Linux `/proc/$PPID/environ` reads by candidate code).
#  - Port binding is restricted to host loopback `127.0.0.1:${PORT}`. Set
#    `CONTAINER_NETWORK` to an egress-firewalled bridge network in production.
set -euo pipefail

RUNTIME="${CONTAINER_RUNTIME:-docker}"
CONTAINER_NETWORK="${CONTAINER_NETWORK:-bridge}"
MANIFEST_HOST_PATH="${1:?Usage: run-eval-container.sh <manifest.yml> <repo_ro_dir> <secrets_dir> [port]}"
REPO_HOST_DIR="${2:?Missing read-only repository directory}"
SECRETS_HOST_DIR="${3:?Missing secrets directory containing bearer.token and hmac.key}"
PORT="${4:-8790}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

BEARER_TOKEN="$(tr -d '\r\n' < "${SECRETS_HOST_DIR}/bearer.token")"
HMAC_SECRET="$(tr -d '\r\n' < "${SECRETS_HOST_DIR}/hmac.key")"
if [[ -z "$BEARER_TOKEN" || -z "$HMAC_SECRET" ]]; then
  echo "Refusing to start: bearer.token and hmac.key must be non-empty." >&2
  exit 1
fi

SECRET_JSON="$(printf '{"bearerToken":"%s","hmacSecret":"%s"}\n' "$BEARER_TOKEN" "$HMAC_SECRET")"
unset BEARER_TOKEN HMAC_SECRET

printf '%s' "$SECRET_JSON" | "$RUNTIME" run --rm -i \
  --name duo-true-eval-server \
  --user 65534:65534 \
  --network "${CONTAINER_NETWORK}" \
  --read-only \
  --cap-drop=ALL \
  --security-opt=no-new-privileges:true \
  --tmpfs /tmp:rw,nosuid,nodev,size=4g \
  -p "127.0.0.1:${PORT}:${PORT}" \
  -v "${PKG_ROOT}:/opt/duo-discover:ro" \
  -v "${MANIFEST_HOST_PATH}:/etc/duo-eval/evaluator.yml:ro" \
  -v "${REPO_HOST_DIR}:/workspace/repo:ro" \
  oven/bun:1.3-alpine \
  bun run /opt/duo-discover/src/eval-server/cli.ts \
    --manifest /etc/duo-eval/evaluator.yml \
    --host 0.0.0.0 \
    --port "${PORT}" \
    --secrets-stdin \
    --scratch-root /tmp/duo-eval-checkouts
