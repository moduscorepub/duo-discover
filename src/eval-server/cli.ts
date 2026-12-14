#!/usr/bin/env bun
/**
 * Standalone CLI entrypoint for the OS-isolated Streamable HTTP MCP True-Evaluation Server.
 *
 * Secret delivery (in descending defense-in-depth order):
 *   1. `--secrets-stdin`: reads a single JSON object `{"bearerToken":"...","hmacSecret":"..."}`
 *      from stdin and closes stdin immediately (never touches disk or Linux /proc/$PPID/environ).
 *   2. `--token-file <path> --hmac-key-file <path>`: reads 0600 secret files.
 *   3. `DUO_EVAL_BEARER_TOKEN` / `DUO_EVAL_HMAC_SECRET` env vars (deleted from process.env on boot).
 */

import { readFileSync } from "node:fs";
import { loadEvaluatorManifestFile } from "./manifest.ts";
import { TrueEvalRunner } from "./runner.ts";
import { startTrueEvalMcpServer } from "./server.ts";

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return undefined;
  return process.argv[idx + 1];
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function readSecret(fileFlag: string, envName: string): string {
  const file = argValue(fileFlag);
  let value: string | undefined;
  if (file) {
    value = readFileSync(file, "utf8").trim();
  } else {
    value = process.env[envName]?.trim();
  }
  if (!value) {
    throw new Error(
      `Missing or empty required secret: pass --secrets-stdin, ${fileFlag}, or export ${envName}`,
    );
  }
  return value;
}

const manifestPath = argValue("--manifest");
if (!manifestPath) {
  console.error(
    "Usage: cli.ts --manifest <evaluator.yml> [--host 127.0.0.1] [--port 8790] [--secrets-stdin | --token-file <path> --hmac-key-file <path>]",
  );
  process.exit(2);
}

const hostname = argValue("--host") ?? "127.0.0.1";
const port = Number(argValue("--port") ?? "8790");
const scratchRoot = argValue("--scratch-root");

let bearerToken: string;
let hmacSecret: string;

if (hasFlag("--secrets-stdin")) {
  const raw = readFileSync(0, "utf8").trim();
  const parsed = JSON.parse(raw) as { bearerToken?: unknown; hmacSecret?: unknown };
  if (
    typeof parsed.bearerToken !== "string" ||
    !parsed.bearerToken.trim() ||
    typeof parsed.hmacSecret !== "string" ||
    !parsed.hmacSecret.trim()
  ) {
    throw new Error("--secrets-stdin requires non-empty JSON { bearerToken, hmacSecret }");
  }
  bearerToken = parsed.bearerToken.trim();
  hmacSecret = parsed.hmacSecret.trim();
} else {
  bearerToken = readSecret("--token-file", "DUO_EVAL_BEARER_TOKEN");
  hmacSecret = readSecret("--hmac-key-file", "DUO_EVAL_HMAC_SECRET");
}

// Scrub env vars immediately after reading so child processes never inherit them.
delete process.env.DUO_EVAL_BEARER_TOKEN;
delete process.env.DUO_EVAL_HMAC_SECRET;

const { manifest, manifestSha256 } = loadEvaluatorManifestFile(manifestPath);
const runner = new TrueEvalRunner(manifest, manifestSha256, hmacSecret, scratchRoot);
const running = startTrueEvalMcpServer({ runner, bearerToken, hostname, port });

console.log(
  JSON.stringify({
    event: "true_eval_server_started",
    url: running.url,
    manifestName: manifest.name,
    manifestSha256,
    mode: manifest.mode,
    evalConcurrency: manifest.evalConcurrency,
  }),
);

let shuttingDown = false;
const shutdown = async (): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  running.stop();
  await runner.shutdown();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
