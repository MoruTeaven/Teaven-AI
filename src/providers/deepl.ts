/**
 * DeepL 翻译适配：上游 DeepL 原生 POST /v2/translate（仅上游路径；网关入口为 /v1/translate）。
 * 请求/响应与 DeepL API v2 兼容，认证使用 `Authorization: DeepL-Auth-Key <key>`。
 */
import { jsonResponse } from "../http/response";
import { upstreamError } from "../http/errors";
import type { Env, TranslationRequest } from "../types";
import type { ProviderPlugin, ProviderPluginManifest, ProviderRequestContext } from "./types";
import { joinUrl, mapUpstreamError } from "./upstream";

const MANIFEST: ProviderPluginManifest = {
  id: "deepl",
  name: "DeepL",
  version: "1.0.0",
  runtime: "in_process",
  capabilities: {
    translate: {
      execution_mode: "sync"
    }
  },
  uses_base_url: true,
  uses_custom_fields: true
};

export function createDeepLPlugin(_env: Env): ProviderPlugin {
  return {
    manifest: MANIFEST,
    createAdapter() {
      return {
        manifest: MANIFEST,
        async translate(request: TranslationRequest, context: ProviderRequestContext): Promise<Response> {
          const apiKey = context.credential.api_key;
          if (!apiKey) {
            throw upstreamError("DeepL API key is missing", 503, "provider_unavailable");
          }
          const configuredBase = context.credential.base_url || "https://api.deepl.com";
          const configuredPath = typeof context.route.config?.translate_path === "string"
            ? context.route.config.translate_path
            : "/v2/translate";
          const upstreamUrl = joinUrl(configuredBase.replace(/\/v2$/, ""), configuredPath);
          const { model: _model, provider_params: providerParams, ...rest } = request;
          const upstreamRequest = {
            ...(providerParams && typeof providerParams === "object" && !Array.isArray(providerParams)
              ? providerParams as Record<string, unknown>
              : {}),
            ...rest
          };
          const upstream = await fetch(upstreamUrl, {
            method: "POST",
            headers: {
              Authorization: `DeepL-Auth-Key ${apiKey}`,
              "Content-Type": "application/json",
              "X-Request-Id": context.request_id
            },
            body: JSON.stringify(upstreamRequest),
            signal: context.signal
          });
          if (!upstream.ok) {
            throw await mapUpstreamError(upstream);
          }
          const data = (await upstream.json()) as Record<string, unknown>;
          return jsonResponse(data, { status: 200, headers: { "X-Request-Id": context.request_id } });
        }
      };
    }
  };
}
