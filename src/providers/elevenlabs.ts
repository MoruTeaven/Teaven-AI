/**
 * ElevenLabs 音乐生成适配：POST /v1/music（compose）。
 * 认证使用 `xi-api-key` 请求头，响应为音频二进制。
 */
import { upstreamError } from "../http/errors";
import type { Env, MusicGenerationRequest } from "../types";
import type { ProviderPlugin, ProviderPluginManifest, ProviderRequestContext } from "./types";
import { joinUrl, mapUpstreamError } from "./upstream";

const MANIFEST: ProviderPluginManifest = {
  id: "elevenlabs",
  name: "ElevenLabs",
  version: "1.0.0",
  runtime: "in_process",
  capabilities: {
    music: {
      execution_mode: "sync"
    }
  },
  uses_base_url: true,
  uses_custom_fields: true
};

export function createElevenLabsPlugin(_env: Env): ProviderPlugin {
  return {
    manifest: MANIFEST,
    createAdapter() {
      return {
        manifest: MANIFEST,
        async musicGenerations(request: MusicGenerationRequest, context: ProviderRequestContext): Promise<Response> {
          const apiKey = context.credential.api_key;
          if (!apiKey) {
            throw upstreamError("ElevenLabs API key is missing", 503, "provider_unavailable");
          }
          const baseUrl = context.credential.base_url || "https://api.elevenlabs.io/v1";
          const upstreamUrl = joinUrl(baseUrl, "/music");
          const { model: _model, provider_params: providerParams, ...rest } = request;
          const upstreamRequest: Record<string, unknown> = {
            ...(providerParams && typeof providerParams === "object" && !Array.isArray(providerParams)
              ? providerParams as Record<string, unknown>
              : {}),
            ...rest
          };
          if (!upstreamRequest.model_id && context.route.provider_model) {
            upstreamRequest.model_id = context.route.provider_model;
          }
          const url = new URL(upstreamUrl);
          if (typeof upstreamRequest.output_format === "string" && upstreamRequest.output_format) {
            url.searchParams.set("output_format", upstreamRequest.output_format);
          }
          const upstream = await fetch(url.toString(), {
            method: "POST",
            headers: {
              "xi-api-key": apiKey,
              "Content-Type": "application/json",
              "X-Request-Id": context.request_id
            },
            body: JSON.stringify(upstreamRequest),
            signal: context.signal
          });
          if (!upstream.ok) {
            throw await mapUpstreamError(upstream);
          }
          const headers = new Headers({
            "Content-Type": upstream.headers.get("Content-Type") || "audio/mpeg",
            "X-Request-Id": context.request_id
          });
          const contentLength = upstream.headers.get("Content-Length");
          if (contentLength) {
            headers.set("Content-Length", contentLength);
          }
          return new Response(upstream.body, { status: 200, headers });
        }
      };
    }
  };
}
