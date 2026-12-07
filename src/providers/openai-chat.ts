/**
 * OpenAI 兼容文本接口的共用转发实现。
 *
 * 凡是上游实现了 OpenAI 兼容 `/chat/completions` 的 Provider（openai-compatible、
 * ModelScope 等）都复用这段逻辑，只有默认 base_url 和缺失凭证时的文案不同，
 * 避免每个插件各自维护一份流式透传和自定义字段注入。
 */
import { jsonResponse } from "../http/response";
import { upstreamError } from "../http/errors";
import type { ChatCompletionRequest } from "../types";
import { mergeCustomFields } from "./custom-fields";
import type { ProviderRequestContext } from "./types";
import { joinUrl, mapUpstreamError } from "./upstream";

export interface OpenAICompatibleChatOptions {
  /** 未配置 base_url 时使用的默认地址，需包含版本段，例如 https://api.openai.com/v1 */
  defaultBaseUrl: string;
  /** 缺失凭证时的提示文案，默认使用通用文案 */
  missingKeyMessage?: string;
}

export async function forwardOpenAICompatibleChat(
  request: ChatCompletionRequest,
  context: ProviderRequestContext,
  options: OpenAICompatibleChatOptions
): Promise<Response> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError(options.missingKeyMessage || "Provider API key is missing", 503, "provider_unavailable");
  }

  const baseUrl = context.credential.base_url || options.defaultBaseUrl;
  const upstreamUrl = joinUrl(baseUrl, "/chat/completions");
  const upstreamRequest = mergeCustomFields(
    request,
    context.route.upstream_custom_fields,
    context.route.model_custom_fields
  );
  // model 由路由阶段决定：无论配置/用户传了什么，都以 provider_model 为准。
  upstreamRequest.model = context.route.provider_model;

  const upstream = await fetch(upstreamUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "X-Request-Id": context.request_id
    },
    body: JSON.stringify(upstreamRequest),
    signal: context.signal
  });

  if (!upstream.ok) {
    throw await mapUpstreamError(upstream);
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