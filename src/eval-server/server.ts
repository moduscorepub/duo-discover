/**
 * OS-isolated Streamable HTTP MCP True-Evaluation Server (MCP 2025-11-25).
 *
 * Exposes four strict JSON-RPC 2.0 MCP tools strictly to the root orchestrator
 * (never mounted on inner-loop workers):
 *   - true_eval_submit
 *   - true_eval_status
 *   - true_eval_cancel
 *   - true_eval_health
 */

import { timingSafeSecretEqual } from "./crypto.ts";
import { TrueEvalRunner } from "./runner.ts";

export const MCP_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

export interface EvalServerConfig {
  runner: TrueEvalRunner;
  bearerToken: string;
  hostname?: string;
  port?: number;
}

export interface RunningEvalServer {
  url: string;
  port: number;
  stop: () => void;
}

const TOOL_DEFINITIONS = [
  {
    name: "true_eval_submit",
    description:
      "Queue an isolated true evaluation f(x) for a candidate commit SHA. Returns jobId and queue depth.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId", "snapshotId", "commitSha", "gitRemoteRo"],
      properties: {
        runId: { type: "string" },
        snapshotId: { type: "string" },
        commitSha: { type: "string", pattern: "^[0-9a-fA-F]{7,64}$" },
        gitRemoteRo: { type: "string" },
        priority: { type: "number" },
        baselineMetrics: {
          type: "object",
          additionalProperties: { type: "number" },
        },
      },
    },
  },
  {
    name: "true_eval_status",
    description:
      "Inspect a queued, running, or completed true-evaluation job and fetch its HMAC-SHA256 signed receipt.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["jobId"],
      properties: {
        jobId: { type: "string" },
      },
    },
  },
  {
    name: "true_eval_cancel",
    description: "Cancel a queued or running true-evaluation job.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["jobId"],
      properties: {
        jobId: { type: "string" },
      },
    },
  },
  {
    name: "true_eval_health",
    description: "Return eval_concurrency, queue saturation, and immutable manifest SHA-256.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
];

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function jsonRpcOk(id: string | number | null | undefined, result: unknown): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: id ?? null, result }),
    {
      status: 200,
      headers: {
        "content-type": "application/json",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      },
    },
  );
}

function jsonRpcError(
  id: string | number | null | undefined,
  code: number,
  message: string,
  httpStatus = 200,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code, message },
    }),
    {
      status: httpStatus,
      headers: {
        "content-type": "application/json",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      },
    },
  );
}

function checkBearerAuth(req: Request, expectedToken: string): boolean {
  const header = req.headers.get("authorization");
  if (!header || !header.startsWith("Bearer ")) return false;
  const token = header.slice("Bearer ".length).trim();
  if (!token) return false;
  return timingSafeSecretEqual(token, expectedToken);
}

export function startTrueEvalMcpServer(config: EvalServerConfig): RunningEvalServer {
  const { runner, bearerToken } = config;
  if (typeof bearerToken !== "string" || bearerToken.length === 0) {
    throw new Error("startTrueEvalMcpServer requires a non-empty bearerToken");
  }
  const hostname = config.hostname ?? "127.0.0.1";
  const port = config.port ?? 0;

  const server = Bun.serve({
    hostname,
    port,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);

      if (req.method === "GET" && url.pathname === "/health") {
        if (!checkBearerAuth(req, bearerToken)) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: {
              "content-type": "application/json",
              "www-authenticate": 'Bearer realm="duo-true-eval"',
            },
          });
        }
        return new Response(JSON.stringify({ ok: true, ...runner.getHealth() }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname !== "/mcp") {
        return new Response(JSON.stringify({ error: "Not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }

      if (!checkBearerAuth(req, bearerToken)) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            "www-authenticate": 'Bearer realm="duo-true-eval"',
          },
        });
      }

      const clientProto = req.headers.get("mcp-protocol-version");
      if (clientProto !== null && !SUPPORTED_MCP_PROTOCOL_VERSIONS.has(clientProto.trim())) {
        return new Response(
          JSON.stringify({ error: `Unsupported MCP-Protocol-Version: ${clientProto}` }),
          {
            status: 400,
            headers: {
              "content-type": "application/json",
              "mcp-protocol-version": MCP_PROTOCOL_VERSION,
            },
          },
        );
      }

      if (req.method !== "POST") {
        return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
          status: 405,
          headers: { "content-type": "application/json", allow: "POST" },
        });
      }

      let body: JsonRpcRequest;
      try {
        body = (await req.json()) as JsonRpcRequest;
      } catch {
        return jsonRpcError(null, -32700, "Parse error", 400);
      }

      if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
        return jsonRpcError(body?.id, -32600, "Invalid Request", 400);
      }

      if (body.method === "notifications/initialized") {
        return new Response(null, {
          status: 202,
          headers: { "mcp-protocol-version": MCP_PROTOCOL_VERSION },
        });
      }

      if (body.method === "initialize") {
        return jsonRpcOk(body.id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: "duo-discover-true-eval",
            version: "0.1.0",
          },
        });
      }

      if (body.method === "tools/list") {
        return jsonRpcOk(body.id, { tools: TOOL_DEFINITIONS });
      }

      if (body.method === "tools/call") {
        const params = body.params ?? {};
        const name = String(params.name ?? "");
        const args = (params.arguments ?? {}) as Record<string, unknown>;

        try {
          let payload: unknown;
          switch (name) {
            case "true_eval_submit": {
              payload = runner.submit({
                runId: String(args.runId ?? ""),
                snapshotId: String(args.snapshotId ?? ""),
                commitSha: String(args.commitSha ?? ""),
                gitRemoteRo: String(args.gitRemoteRo ?? ""),
                priority: args.priority !== undefined ? Number(args.priority) : 0,
                baselineMetrics: args.baselineMetrics as Record<string, number> | undefined,
              });
              break;
            }
            case "true_eval_status": {
              const jobId = String(args.jobId ?? "");
              const status = runner.getStatus(jobId);
              if (!status) {
                return jsonRpcOk(body.id, {
                  isError: true,
                  content: [{ type: "text", text: `Unknown jobId: ${jobId}` }],
                });
              }
              payload = status;
              break;
            }
            case "true_eval_cancel": {
              const jobId = String(args.jobId ?? "");
              payload = { jobId, cancelled: runner.cancel(jobId) };
              break;
            }
            case "true_eval_health": {
              payload = runner.getHealth();
              break;
            }
            default:
              return jsonRpcError(body.id, -32601, `Unknown tool: ${name}`);
          }

          return jsonRpcOk(body.id, {
            isError: false,
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return jsonRpcOk(body.id, {
            isError: true,
            content: [{ type: "text", text: msg }],
          });
        }
      }

      return jsonRpcError(body.id, -32601, `Method not found: ${body.method}`);
    },
  });

  return {
    url: `http://${hostname}:${server.port}/mcp`,
    port: server.port!,
    stop: () => server.stop(true),
  };
}
