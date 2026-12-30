import { jsonResponse } from "../http/response";
import { upstreamError } from "../http/errors";
import type { ChatCompletionRequest, Env, ImageGenerationRequest } from "../types";
import type { ProviderConfigField, ProviderModelInfo, ProviderPlugin, ProviderPluginManifest, ProviderRequestContext } from "./types";
import { normalizeProviderModelInfo } from "./model-info";
import { joinUrl, mapUpstreamError } from "./upstream";

const CONFIG_SCHEMA: ProviderConfigField[] = [
  {
    key: "account_id",
    label: "Cloudflare 账号 ID",
    scope: "credential",
    type: "string",
    required: true,
    env_fallback: "CLOUDFLARE_ACCOUNT_ID",
    placeholder: "例如 0a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p",
    help: "与下方 API Token 配对的账号 ID；不同账号的 token 各填各的 ID。留空则走全局 CLOUDFLARE_ACCOUNT_ID。"
  }
];

const MANIFEST: ProviderPluginManifest = {
  id: "cloudflare-workers-ai",
  name: "Cloudflare Workers AI",
  version: "1.0.0",
  runtime: "in_process",
  capabilities: {
    "chat": {
      execution_mode: "stream_or_sync",
      supports_stream: true
    },
    "image": {
      execution_mode: "sync",
      parameters: [
        { name: "prompt", type: "string", required: true, description: "生图提示词", maps_to: "prompt" },
        { name: "steps", type: "integer", description: "采样步数，映射为 num_steps", maps_to: "num_steps" },
        { name: "guidance_scale", type: "number", description: "引导强度，映射为 guidance", maps_to: "guidance" }
      ]
    }
  },
  config_schema: CONFIG_SCHEMA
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
        async imageGenerations(request: ImageGenerationRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardImageGeneration(request, context);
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

/**
 * Workers AI 生图（含 openai/gpt-image-* 等 hosted 模型）：
 * `POST /accounts/{id}/ai/run`，body 为 `{ model, input: {...} }`，
 * 返回 `{ result: { image: "<url>" } }`（或 base64 data URI）。
 * 归一成 `{ data: [{ url }] }` 交给网关任务链转存 R2。
 */
async function forwardImageGeneration(request: ImageGenerationRequest, context: ProviderRequestContext): Promise<Response> {
  const apiToken = context.credential.api_key;
  if (!apiToken) {
    throw upstreamError("Cloudflare API token is missing", 503, "provider_unavailable");
  }

  const model = context.route.provider_model;
  if (!model) {
    throw upstreamError("Cloudflare image model is missing", 503, "provider_unavailable");
  }

  // 官方形态：/ai/run（不带 model 路径），model 与 input 都在 body 里。
  const baseUrl = resolveAccountBase(context).replace(/\/ai\/v1$/, "/ai");
  const upstreamUrl = joinUrl(baseUrl, "/run");

  const input: Record<string, unknown> = {
    prompt: request.prompt,
    ...objectParam(request.provider_params)
  };
  // 平台标准字段 → Workers AI 字段
  if (typeof request.steps === "number") input.num_steps = request.steps;
  if (typeof request.guidance_scale === "number") input.guidance = request.guidance_scale;
  if (typeof request.width === "number" && typeof request.height === "number") {
    input.size = `${request.width}x${request.height}`;
  }
  if (request.aspect_ratio) input.size = request.aspect_ratio;
  if (request.quality) input.quality = request.quality;
  if (request.negative_prompt) input.negative_prompt = request.negative_prompt;
  if (request.response_format === "b64_json") input.output_format = "b64_json";

  const count = Math.max(1, Math.min(4, request.image_count || request.n || 1));
  const data: Array<{ url: string }> = [];

  for (let i = 0; i < count; i++) {
    const upstream = await fetch(upstreamUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
        "X-Request-Id": context.request_id
      },
      body: JSON.stringify({ model, input }),
      signal: context.signal
    });

    if (!upstream.ok) {
      throw await mapUpstreamError(upstream, `Cloudflare Workers AI image generation returned ${upstream.status}`);
    }

    const body = (await upstream.json()) as { result?: { image?: unknown }; images?: unknown[] };
    const imageValue = body.result?.image ?? body.images?.[0];
    if (typeof imageValue !== "string" || !imageValue) {
      throw upstreamError("Cloudflare Workers AI returned no image", 502, "upstream_error");
    }
    // result.image 可能是 URL 或 base64 data URI，两者都能被任务链处理。
    data.push({ url: imageValue });
  }

  return jsonResponse({ data }, {
    status: 200,
    headers: { "X-Request-Id": context.request_id }
  });
}
function objectParam(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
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
  // 凭证级优先：每个 token 配自己的 account_id，凭证池才能混用多账号。
  const accountId = stringConfig(context.credential.config, "account_id")
    || stringConfig(context.route.config, "account_id")
    || context.env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId) {
    throw upstreamError("Cloudflare account_id is missing", 503, "provider_unavailable");
  }

  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1`;
}

/**
 * 拉取 Workers AI 模型列表（管理后台「一键拉取模型」）。
 * Cloudflare 官方 `GET .../ai/v1/models` 返回 `{ result: [{ id, ... }] }`，
 * 与 OpenAI 的 `{ data: [...] }` 不同，解析在这里归一；条目上的其他字段（名称、描述、价格等）原样保留。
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

  const body = (await upstream.json()) as { result?: unknown; data?: unknown };
  const items = Array.isArray(body.result) ? body.result : Array.isArray(body.data) ? body.data : [];
  return items
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    .map((item) => normalizeProviderModelInfo(item))
    .filter((item): item is ProviderModelInfo => Boolean(item));
}

function stringConfig(config: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = config?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
