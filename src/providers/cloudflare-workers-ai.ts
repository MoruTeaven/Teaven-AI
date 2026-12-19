import { jsonResponse } from "../http/response";
import { upstreamError } from "../http/errors";
import type { ChatCompletionRequest, Env } from "../types";
import type { ProviderModelInfo, ProviderPlugin, ProviderPluginManifest, ProviderRequestContext } from "./types";
import { joinUrl, mapUpstreamError } from "./upstream";

const MANIFEST: ProviderPluginManifest = {
  id: "cloudflare-workers-ai",
  name: "Cloudflare Workers AI",
  version: "1.0.0",
  runtime: "in_process",
  capabilities: {
    "chat": {
      execution_mode: "stream_or_sync",
      supports_stream: true
    }
  }
};

export function createCloudflareWorkersAIPlugin(_env: Env): ProviderPlugin {
  return {
    manifest: MANIFEST,
    createAdapter() {
      return {
        manifest: MANIFEST,
        async chatCompletions(request: ChatCompletionRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardChatCompletion(request, context);
        },
        async listModels(context: ProviderRequestContext): Promise<ProviderModelInfo[]> {
          return fetchWorkersAIModels(context);
        }
      };
    }
  };
}

async function forwardChatCompletion(request: ChatCompletionRequest, context: ProviderRequestContext): Promise<Response> {
  const apiToken = context.credential.api_key;
  if (!apiToken) {
    throw upstreamError("Cloudflare API token is missing", 503, "provider_unavailable");
  }

  const upstreamUrl = buildChatCompletionsUrl(context);
  const upstreamRequest = {
    ...request,
    model: context.route.provider_model
  };

  const upstream = await fetch(upstreamUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
      "X-Request-Id": context.request_id
    },
    body: JSON.stringify(upstreamRequest),
    signal: context.signal
  });

  if (!upstream.ok) {
    throw await mapUpstreamError(upstream, `Cloudflare Workers AI returned ${upstream.status}`);
  }

  if (request.stream) {
    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Request-Id": context.request_id
      }
    });
  }

  const data = (await upstream.json()) as Record<string, unknown>;
  data.model = request.model;
  return jsonResponse(data, {
    status: 200,
    headers: {
      "X-Request-Id": context.request_id
    }
  });
}

function buildChatCompletionsUrl(context: ProviderRequestContext): string {
  if (context.credential.base_url) {
    return joinUrl(context.credential.base_url, "/chat/completions");
  }

  return joinUrl(resolveAccountBase(context), "/chat/completions");
}

/**
 * 解析账号级基址 `https://api.cloudflare.com/client/v4/accounts/{id}/ai/v1`。
 * 显式配置 base_url 时不走这里（自定义代理整体替换官方端点）。
 */
function resolveAccountBase(context: ProviderRequestContext): string {
  const accountId = stringConfig(context.route.config, "account_id") || context.env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId) {
    throw upstreamError("Cloudflare account_id is missing", 503, "provider_unavailable");
  }

  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1`;
}

/**
 * 拉取 Workers AI 模型列表（管理后台「一键拉取模型」）。
 * Cloudflare 官方 `GET .../ai/v1/models` 返回 `{ result: [{ id }] }`，
 * 与 OpenAI 的 `{ data: [...] }` 不同，解析在这里归一。
 */
async function fetchWorkersAIModels(context: ProviderRequestContext): Promise<ProviderModelInfo[]> {
  const apiToken = context.credential.api_key;
  if (!apiToken) {
    throw upstreamError("Cloudflare API token is missing", 503, "provider_unavailable");
  }

  const upstream = await fetch(joinUrl(resolveAccountBase(context), "/models"), {
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "X-Request-Id": context.request_id
    },
    signal: context.signal
  });

  if (!upstream.ok) {
    throw await mapUpstreamError(upstream, `Cloudflare Workers AI models list returned ${upstream.status}`);
  }

  const body = (await upstream.json()) as { result?: Array<{ id?: unknown }> };
  return (body.result ?? [])
    .filter((item) => typeof item.id === "string" && item.id.length > 0)
    .map((item) => ({ id: item.id as string }));
}

function stringConfig(config: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = config?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
