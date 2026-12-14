/**
 * Runtime prompt-cache 1-hour TTL capability probe for custom LLM gateways.
 *
 * DuoDiscover runs frequently idle workers past 5-minute prompt-cache windows during
 * multi-minute true evaluations (arXiv:2610.17184v1, Appendix F.3). Custom enterprise
 * gateways default `supportsLongCacheRetention` to `false` in coding-harness unless
 * explicitly enabled. This probe tests whether the active gateway preserves Anthropic's
 * `ttl: "1h"` cache control (ephemeral_1h_input_tokens) and automatically recommends
 * either:
 *   - `long_ttl`: set `compat.supportsLongCacheRetention: true` + `providers.cacheRetention: "long"`
 *   - `cache_warming_fallback`: enable opt-in subagent 4.5m keepalive warming when locked to 5m TTL
 */

export type CacheProbeRecommendation = "long_ttl" | "cache_warming_fallback" | "no_cache";

export interface GatewayCacheProbeInput {
  /** Base URL of the Anthropic-compatible LLM gateway (e.g. https://llm-gateway.example.com). */
  baseUrl: string;
  apiKey: string;
  model: string;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
  /** Optional custom fetch implementation (defaults to global fetch). */
  fetchFn?: typeof fetch;
}

export interface GatewayCacheProbeResult {
  ok: boolean;
  supports1hTtl: boolean;
  supports5mCache: boolean;
  recommendation: CacheProbeRecommendation;
  httpStatus: number | null;
  cacheCreationInputTokens: number;
  ephemeral1hTokens: number;
  ephemeral5mTokens: number;
  error?: string;
}

/**
 * Build a deterministic >= 2,048-token static system prefix so Anthropic's minimum
 * prompt-cache threshold (1,024 / 2,048 tokens depending on model family) is satisfied.
 */
function buildCacheableProbePrefix(): string {
  const unit =
    "DuoDiscover prompt-cache capability verification block for multi-minute autonomous evaluation workflows. ";
  return unit.repeat(180);
}

/**
 * Send a single minimal 1-output-token request with Anthropic's `extended-cache-ttl-2025-04-11`
 * beta header and `cache_control: { type: "ephemeral", ttl: "1h" }` to detect live gateway support.
 */
export async function probeAnthropicGateway1hCache(
  input: GatewayCacheProbeInput,
): Promise<GatewayCacheProbeResult> {
  const fetchFn = input.fetchFn ?? fetch;
  const endpoint = `${input.baseUrl.replace(/\/+$/, "")}/v1/messages`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 20_000);

  try {
    const resp = await fetchFn(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": input.apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "extended-cache-ttl-2025-04-11",
        ...(input.extraHeaders ?? {}),
      },
      body: JSON.stringify({
        model: input.model,
        max_tokens: 1,
        system: [
          {
            type: "text",
            text: buildCacheableProbePrefix(),
            cache_control: { type: "ephemeral", ttl: "1h" },
          },
        ],
        messages: [{ role: "user", content: "Reply with OK." }],
      }),
    });

    if (!resp.ok) {
      const bodyText = await resp.text().catch(() => "");
      return {
        ok: false,
        supports1hTtl: false,
        supports5mCache: false,
        recommendation: "cache_warming_fallback",
        httpStatus: resp.status,
        cacheCreationInputTokens: 0,
        ephemeral1hTokens: 0,
        ephemeral5mTokens: 0,
        error: `HTTP ${resp.status}: ${bodyText.slice(0, 300)}`,
      };
    }

    const data = (await resp.json()) as {
      usage?: {
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation?: {
          ephemeral_1h_input_tokens?: number;
          ephemeral_5m_input_tokens?: number;
        };
      };
    };

    const usage = data.usage ?? {};
    const totalCreated = Number(usage.cache_creation_input_tokens ?? 0);
    const totalRead = Number(usage.cache_read_input_tokens ?? 0);
    const eph1h = Number(usage.cache_creation?.ephemeral_1h_input_tokens ?? 0);
    const eph5m = Number(usage.cache_creation?.ephemeral_5m_input_tokens ?? 0);

    const supports1hTtl = eph1h > 0;
    const supports5mCache = eph5m > 0 || totalCreated > 0 || totalRead > 0;

    let recommendation: CacheProbeRecommendation;
    if (supports1hTtl) {
      recommendation = "long_ttl";
    } else if (supports5mCache) {
      recommendation = "cache_warming_fallback";
    } else {
      recommendation = "no_cache";
    }

    return {
      ok: true,
      supports1hTtl,
      supports5mCache,
      recommendation,
      httpStatus: resp.status,
      cacheCreationInputTokens: totalCreated,
      ephemeral1hTokens: eph1h,
      ephemeral5mTokens: eph5m,
    };
  } catch (err) {
    return {
      ok: false,
      supports1hTtl: false,
      supports5mCache: false,
      recommendation: "cache_warming_fallback",
      httpStatus: null,
      cacheCreationInputTokens: 0,
      ephemeral1hTokens: 0,
      ephemeral5mTokens: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
