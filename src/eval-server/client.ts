/**
 * Typed Streamable HTTP MCP client for the OS-isolated True-Evaluation Server.
 *
 * Automatically verifies HMAC-SHA256 receipts on every completed evaluation so
 * tampered payloads, swapped commit SHAs, or stale evaluator manifests fail closed.
 */

import { verifyEvalReceipt } from "./crypto.ts";
import type { EvalJobRecord, SubmitEvalJobInput } from "./runner.ts";
import { MCP_PROTOCOL_VERSION } from "./server.ts";

export interface TrueEvalClientOptions {
  mcpUrl: string;
  bearerToken: string;
  hmacSecret: string;
  expectedManifestSha256?: string;
}

export class TrueEvalMcpClient {
  private nextId = 1;

  constructor(private readonly opts: TrueEvalClientOptions) {}

  private async rpc<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    const resp = await fetch(this.opts.mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.opts.bearerToken}`,
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      }),
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`MCP HTTP ${resp.status}: ${text}`);
    }

    const body = (await resp.json()) as {
      result?: T;
      error?: { code: number; message: string };
    };
    if (body.error) {
      throw new Error(`MCP RPC error ${body.error.code}: ${body.error.message}`);
    }
    return body.result as T;
  }

  async initialize(): Promise<{ protocolVersion: string; serverInfo: { name: string; version: string } }> {
    const init = await this.rpc<{
      protocolVersion: string;
      serverInfo: { name: string; version: string };
    }>("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "duo-discover-orchestrator", version: "0.1.0" },
    });

    await fetch(this.opts.mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.opts.bearerToken}`,
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    return init;
  }

  async listTools(): Promise<Array<{ name: string; description: string }>> {
    const res = await this.rpc<{ tools: Array<{ name: string; description: string }> }>(
      "tools/list",
    );
    return res.tools;
  }

  private async callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const res = await this.rpc<{
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: T;
    }>("tools/call", { name, arguments: args });

    if (res.isError) {
      const msg = res.content?.[0]?.text ?? `Tool ${name} failed`;
      throw new Error(msg);
    }
    if (res.structuredContent !== undefined) {
      return res.structuredContent;
    }
    const text = res.content?.[0]?.text ?? "{}";
    return JSON.parse(text) as T;
  }

  async health(): Promise<{
    manifestName: string;
    manifestSha256: string;
    mode: string;
    evalConcurrency: number;
    active: number;
    queued: number;
    totalJobs: number;
  }> {
    return this.callTool("true_eval_health", {});
  }

  async submit(input: SubmitEvalJobInput): Promise<{ jobId: string; queuedPosition: number }> {
    return this.callTool("true_eval_submit", input as unknown as Record<string, unknown>);
  }

  async status(
    jobId: string,
    expected?: { commitSha?: string; snapshotId?: string; runId?: string },
  ): Promise<EvalJobRecord> {
    const rec = await this.callTool<EvalJobRecord>("true_eval_status", { jobId });
    if (rec.state === "completed" && !rec.receipt) {
      throw new Error(`Completed job ${jobId} is missing required signed receipt (fail-closed)`);
    }
    if (rec.receipt) {
      const check = verifyEvalReceipt(rec.receipt, this.opts.hmacSecret, {
        commitSha: expected?.commitSha ?? rec.commitSha,
        snapshotId: expected?.snapshotId ?? rec.snapshotId,
        runId: expected?.runId ?? rec.runId,
        manifestSha256: this.opts.expectedManifestSha256,
      });
      if (!check.valid) {
        throw new Error(`Receipt verification failed for ${jobId}: ${check.reason}`);
      }
    }
    return rec;
  }

  async cancel(jobId: string): Promise<{ jobId: string; cancelled: boolean }> {
    return this.callTool("true_eval_cancel", { jobId });
  }

  async submitAndWait(
    input: SubmitEvalJobInput,
    options?: { pollIntervalMs?: number; timeoutMs?: number },
  ): Promise<EvalJobRecord> {
    const { jobId } = await this.submit(input);
    const pollMs = options?.pollIntervalMs ?? 50;
    const deadline = Date.now() + (options?.timeoutMs ?? 600_000);

    while (Date.now() < deadline) {
      const rec = await this.status(jobId, {
        commitSha: input.commitSha,
        snapshotId: input.snapshotId,
        runId: input.runId,
      });
      if (rec.state === "completed" || rec.state === "failed" || rec.state === "cancelled") {
        return rec;
      }
      await Bun.sleep(pollMs);
    }
    await this.cancel(jobId);
    throw new Error(`Timed out waiting for true-eval job ${jobId}`);
  }
}
