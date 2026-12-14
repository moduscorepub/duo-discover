import { describe, expect, test } from "bun:test";
import { probeAnthropicGateway1hCache } from "../src/cache-probe.ts";

describe("Gateway 1-hour prompt-cache runtime probe (live loopback HTTP)", () => {
  test("recommends long_ttl when gateway returns ephemeral_1h_input_tokens > 0", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const beta = req.headers.get("anthropic-beta");
        expect(beta).toContain("extended-cache-ttl-2025-04-11");
        return Response.json({
          id: "msg_1",
          usage: {
            input_tokens: 10,
            output_tokens: 1,
            cache_creation_input_tokens: 2400,
            cache_creation: {
              ephemeral_1h_input_tokens: 2400,
              ephemeral_5m_input_tokens: 0,
            },
          },
        });
      },
    });

    try {
      const res = await probeAnthropicGateway1hCache({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "test-key",
        model: "claude-sonnet-5-5",
      });
      expect(res.ok).toBe(true);
      expect(res.supports1hTtl).toBe(true);
      expect(res.recommendation).toBe("long_ttl");
      expect(res.ephemeral1hTokens).toBe(2400);
    } finally {
      server.stop(true);
    }
  });

  test("falls back to cache_warming_fallback when gateway silently downgrades to 5m TTL", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({
          id: "msg_2",
          usage: {
            input_tokens: 10,
            output_tokens: 1,
            cache_creation_input_tokens: 2400,
            cache_creation: {
              ephemeral_1h_input_tokens: 0,
              ephemeral_5m_input_tokens: 2400,
            },
          },
        });
      },
    });

    try {
      const res = await probeAnthropicGateway1hCache({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "test-key",
        model: "claude-sonnet-5-5",
      });
      expect(res.ok).toBe(true);
      expect(res.supports1hTtl).toBe(false);
      expect(res.supports5mCache).toBe(true);
      expect(res.recommendation).toBe("cache_warming_fallback");
    } finally {
      server.stop(true);
    }
  });

  test("falls back safely on HTTP 400 when gateway rejects beta header", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(JSON.stringify({ error: "unsupported beta header" }), { status: 400 });
      },
    });

    try {
      const res = await probeAnthropicGateway1hCache({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "test-key",
        model: "claude-sonnet-5-5",
      });
      expect(res.ok).toBe(false);
      expect(res.httpStatus).toBe(400);
      expect(res.recommendation).toBe("cache_warming_fallback");
    } finally {
      server.stop(true);
    }
  });
});
