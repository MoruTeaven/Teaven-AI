import { jsonResponse } from "../http/response";
import { upstreamError } from "../http/errors";
import type { AsyncTaskRecord, AudioSpeechRequest, AudioTranscriptionRequest, ChatCompletionRequest, DecisionRequest, EmbeddingRequest, Env, ImageEditRequest, ImageGenerationRequest, ImageVariationRequest, MusicGenerationRequest, OcrRequest, SystemOneRequest, TranslationRequest, VideoGenerationRequest } from "../types";
import type { ProviderModelInfo, ProviderPlugin, ProviderPluginManifest, ProviderRequestContext, TaskPollResult } from "./types";
import { forwardOpenAICompatibleChat } from "./openai-chat";
import { normalizeProviderModelInfo } from "./model-info";
import { joinUrl, mapUpstreamError } from "./upstream";

const MANIFEST: ProviderPluginManifest = {
  id: "openai-compatible",
  name: "OpenAI Compatible",
  version: "1.0.0",
  runtime: "in_process",
  capabilities: {
    "chat": {
      execution_mode: "stream_or_sync",
      supports_stream: true
    },
    "image": {
      execution_mode: "sync",
      supports_image_input: true,
      supports_mask: true,
      supports_strength: true,
      supported_image_modes: ["image-to-image", "inpaint"],
      parameters: [
        { name: "prompt", type: "string", required: true, description: "生图提示词", maps_to: "prompt" },
        { name: "image", type: "string", description: "参考图片 URL 或 base64", maps_to: "image" },
        { name: "mask", type: "string", description: "局部重绘遮罩", maps_to: "mask" },
        { name: "strength", type: "number", description: "重绘强度 0~1", maps_to: "strength" },
        { name: "width", type: "integer", description: "图片宽度（像素）", maps_to: "width" },
        { name: "height", type: "integer", description: "图片高度（像素）", maps_to: "height" },
        { name: "image_count", type: "integer", default: 1, description: "生成图片数量", maps_to: "n", aliases: ["n"] },
        { name: "response_format", type: "string", default: "url", description: "图片返回格式", maps_to: "response_format" },
        { name: "quality", type: "string", description: "图片质量，具体取值由上游模型决定", maps_to: "quality" },
        { name: "style", type: "string", description: "图片风格，具体取值由上游模型决定", maps_to: "style" },
        { name: "watermark", type: "boolean", description: "水印开关，由模型配置注入或用户显式传入", maps_to: "watermark" },
        { name: "provider_params", type: "object", description: "OpenAI 兼容上游原生参数透传区" }
      ]
    },
    "embeddings": {
      execution_mode: "sync",
      parameters: [
        { name: "input", type: "string", required: true, description: "待向量化文本", maps_to: "input" },
        { name: "dimensions", type: "integer", description: "向量维度", maps_to: "dimensions" },
        { name: "encoding_format", type: "string", default: "float", description: "输出格式 float/base64", maps_to: "encoding_format" }
      ]
    },
    "audio": {
      execution_mode: "sync",
      parameters: [
        { name: "input", type: "string", required: true, description: "TTS 合成文本", maps_to: "input" },
        { name: "voice", type: "string", required: true, description: "说话人声音", maps_to: "voice" },
        { name: "response_format", type: "string", default: "mp3", description: "音频格式", maps_to: "response_format" },
        { name: "speed", type: "number", description: "语速", maps_to: "speed" }
      ]
    },
    "audio_transcription": {
      execution_mode: "sync",
      parameters: [
        { name: "model", type: "string", required: true, description: "转写模型", maps_to: "model" },
        { name: "file", type: "string", required: true, description: "音频文件（multipart）", maps_to: "file" },
        { name: "language", type: "string", description: "响应语言", maps_to: "language" },
        { name: "prompt", type: "string", description: "提示词", maps_to: "prompt" }
      ]
    },
    "image_edit": {
      execution_mode: "sync",
      supports_image_input: true,
      supports_mask: true,
      supports_strength: true,
      parameters: [
        { name: "prompt", type: "string", required: true, description: "编辑提示词", maps_to: "prompt" },
        { name: "image", type: "string", required: true, description: "待编辑图片（multipart）", maps_to: "image" },
        { name: "mask", type: "string", description: "局部重绘遮罩", maps_to: "mask" },
        { name: "strength", type: "number", description: "重绘强度 0~1", maps_to: "strength" },
        { name: "n", type: "integer", default: 1, description: "生成数量", maps_to: "n" },
        { name: "size", type: "string", description: "尺寸，如 1024x1024", maps_to: "size" },
        { name: "response_format", type: "string", default: "url", description: "返回格式", maps_to: "response_format" }
      ]
    },
    "image_variation": {
      execution_mode: "sync",
      parameters: [
        { name: "image", type: "string", required: true, description: "源图片（multipart）", maps_to: "image" },
        { name: "n", type: "integer", default: 1, description: "生成数量", maps_to: "n" },
        { name: "size", type: "string", description: "尺寸，如 1024x1024", maps_to: "size" },
        { name: "response_format", type: "string", default: "url", description: "返回格式", maps_to: "response_format" }
      ]
    },
    "translate": {
      execution_mode: "sync"
    },
    "ocr": {
      execution_mode: "sync"
    },
    "music": {
      execution_mode: "sync"
    },
    "video": {
      execution_mode: "async_polling",
      result_delivery: "polling",
      poll_interval_seconds: 5
    },
    "decision": {
      execution_mode: "sync"
    }
  },
  uses_base_url: true,
  uses_custom_fields: true
};

export function createOpenAICompatiblePlugin(_env: Env): ProviderPlugin {
  return {
    manifest: MANIFEST,
    createAdapter() {
      return {
        manifest: MANIFEST,
        async chatCompletions(request: ChatCompletionRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardOpenAICompatibleChat(request, context, {
            defaultBaseUrl: "https://api.openai.com/v1"
          });
        },
        async imageGenerations(request: ImageGenerationRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardImageGeneration(request, context);
        },
        async embeddings(request: EmbeddingRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardEmbeddings(request, context);
        },
        async audioSpeech(request: AudioSpeechRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardAudioSpeech(request, context);
        },
        async audioTranscriptions(request: AudioTranscriptionRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardAudioTranscription(request, context, "/audio/transcriptions");
        },
        async audioTranslations(request: AudioTranscriptionRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardAudioTranscription(request, context, "/audio/translations");
        },
        async imageEdits(request: ImageEditRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardImageEditMultipart(request, context, "/images/edits");
        },
        async imageVariations(request: ImageVariationRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardImageVariations(request, context);
        },
        async translate(request: TranslationRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardTranslation(request, context);
        },
        async ocr(request: OcrRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardOcr(request, context);
        },
        async musicGenerations(request: MusicGenerationRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardMusicGeneration(request, context);
        },
        async videoGenerations(request: VideoGenerationRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardVideoGeneration(request, context);
        },
        async pollTask(providerTaskId: string, taskRecord: AsyncTaskRecord, context: ProviderRequestContext): Promise<TaskPollResult> {
          return pollVideoTask(providerTaskId, taskRecord, context);
        },
        async videoContent(providerTaskId: string, _taskRecord: AsyncTaskRecord, context: ProviderRequestContext): Promise<Response> {
          return forwardVideoContent(providerTaskId, context);
        },
        async decisions(request: DecisionRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardDecisionRequest(request, context, "/decisions");
        },
        async systemOne(request: SystemOneRequest, context: ProviderRequestContext): Promise<Response> {
          return forwardDecisionRequest(request, context, "/systemone");
        },
        async listModels(context: ProviderRequestContext): Promise<ProviderModelInfo[]> {
          return fetchOpenAIModels(context);
        }
      };
    }
  };
}

async function forwardImageGeneration(request: ImageGenerationRequest, context: ProviderRequestContext): Promise<Response> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("Provider API key is missing", 503, "provider_unavailable");
  }

  const hasImageInput = request.image || request.mask;

  if (hasImageInput) {
    return forwardImageEdit(request, context, apiKey);
  }

  const baseUrl = context.credential.base_url || "https://api.openai.com/v1";
  const upstreamUrl = joinUrl(baseUrl, "/images/generations");
  const upstreamRequest = buildOpenAIImageRequest(request, context.route.provider_model);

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

  const data = (await upstream.json()) as Record<string, unknown>;
  return jsonResponse(data, {
    status: 200,
    headers: {
      "X-Request-Id": context.request_id
    }
  });
}

async function forwardImageEdit(
  request: ImageGenerationRequest,
  context: ProviderRequestContext,
  apiKey: string
): Promise<Response> {
  const baseUrl = context.credential.base_url || "https://api.openai.com/v1";
  const upstreamUrl = joinUrl(baseUrl, "/images/edits");

  const formData = new FormData();
  formData.append("model", context.route.provider_model);
  formData.append("prompt", request.prompt);

  // 处理参考图片
  const imageValue = Array.isArray(request.image) ? request.image[0] : request.image;
  if (imageValue) {
    const imageBlob = await resolveToBlob(imageValue, "image");
    formData.append("image", imageBlob, "image.png");
  }

  // 处理遮罩
  if (request.mask) {
    const maskBlob = await resolveToBlob(request.mask, "mask");
    formData.append("mask", maskBlob, "mask.png");
  }

  // 构造 size 参数（width x height）
  if (request.width && request.height) {
    formData.append("size", `${request.width}x${request.height}`);
  }
  const count = request.image_count || request.n;
  if (count) formData.append("n", String(count));
  if (request.response_format) formData.append("response_format", request.response_format);
  if (typeof request.strength === "number") formData.append("strength", String(request.strength));
  if (typeof request.watermark === "boolean") formData.append("watermark", String(request.watermark));

  const upstream = await fetch(upstreamUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "X-Request-Id": context.request_id
    },
    body: formData,
    signal: context.signal
  });

  if (!upstream.ok) {
    throw await mapUpstreamError(upstream);
  }

  const data = (await upstream.json()) as Record<string, unknown>;
  return jsonResponse(data, {
    status: 200,
    headers: {
      "X-Request-Id": context.request_id
    }
  });
}

/**
 * 将图片输入（URL 或 base64）解析为 Blob。
 */
async function resolveToBlob(input: string, paramName: string): Promise<Blob> {
  if (input.startsWith("data:")) {
    const match = input.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) {
      throw upstreamError(`Invalid base64 data URI for ${paramName}`, 400, "invalid_request");
    }
    const mimeType = match[1];
    const base64 = match[2];
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mimeType });
  }

  if (input.startsWith("http://") || input.startsWith("https://")) {
    const response = await fetch(input);
    if (!response.ok) {
      throw upstreamError(`Failed to download ${paramName} from URL: ${response.status}`, 400, "invalid_request");
    }
    return await response.blob();
  }

  throw upstreamError(`${paramName} must be a URL or base64 data URI`, 400, "invalid_request");
}

function buildOpenAIImageRequest(request: ImageGenerationRequest, providerModel: string): Record<string, unknown> {
  const providerParams = objectParam(request.provider_params);
  const upstreamRequest: Record<string, unknown> = {
    ...providerParams,
    ...request,
    model: providerModel
  };
  const imageCount = numberParam(request.image_count, request.n, providerParams.n);
  const width = numberParam(request.width);
  const height = numberParam(request.height);

  if (imageCount !== undefined) {
    upstreamRequest.n = imageCount;
  }
  if (width !== undefined && height !== undefined) {
    upstreamRequest.size = `${width}x${height}`;
  }
  delete upstreamRequest.image_count;
  delete upstreamRequest.provider_params;
  if (request.width !== undefined) {
    delete upstreamRequest.width;
  }
  if (request.height !== undefined) {
    delete upstreamRequest.height;
  }

  return upstreamRequest;
}

function objectParam(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
}

function numberParam(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

/**
 * 拉取上游模型列表（管理后台「一键拉取模型」）。
 * OpenAI 兼容协议统一是 `GET {base}/models`，标准返回 `{ data: [{ id, owned_by }] }`；
 * 聚合网关（如 OpenRouter）还会带回 `name / description / context_length / pricing` 等字段，
 * 这里原样保留，供后台展示与添加模型时落库。
 */
async function fetchOpenAIModels(context: ProviderRequestContext): Promise<ProviderModelInfo[]> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("Provider API key is missing", 503, "provider_unavailable");
  }

  const baseUrl = context.credential.base_url || "https://api.openai.com/v1";
  const upstream = await fetch(joinUrl(baseUrl, "/models"), {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "X-Request-Id": context.request_id
    },
    signal: context.signal
  });

  if (!upstream.ok) {
    throw await mapUpstreamError(upstream, `Provider models list returned ${upstream.status}`);
  }

  const body = (await upstream.json()) as { data?: unknown };
  const items = Array.isArray(body.data) ? body.data : [];
  return items
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    .map((item) => normalizeProviderModelInfo(item))
    .filter((item): item is ProviderModelInfo => Boolean(item));
}

// ─────────────────────────────────────────────────────────────────────────────
// OpenAI Embeddings / Audio / Images Edits / Variations 透传
// ─────────────────────────────────────────────────────────────────────────────

async function forwardEmbeddings(request: EmbeddingRequest, context: ProviderRequestContext): Promise<Response> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("Provider API key is missing", 503, "provider_unavailable");
  }

  const baseUrl = context.credential.base_url || "https://api.openai.com/v1";
  const upstreamUrl = joinUrl(baseUrl, "/embeddings");
  const upstreamRequest: Record<string, unknown> = {
    ...objectParam((request as Record<string, unknown>).provider_params),
    ...request,
    model: context.route.provider_model
  };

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

  const data = (await upstream.json()) as Record<string, unknown>;
  return jsonResponse(data, {
    status: 200,
    headers: {
      "X-Request-Id": context.request_id
    }
  });
}

async function forwardAudioSpeech(request: AudioSpeechRequest, context: ProviderRequestContext): Promise<Response> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("Provider API key is missing", 503, "provider_unavailable");
  }

  const baseUrl = context.credential.base_url || "https://api.openai.com/v1";
  const upstreamUrl = joinUrl(baseUrl, "/audio/speech");
  const upstreamRequest: Record<string, unknown> = {
    ...objectParam((request as Record<string, unknown>).provider_params),
    ...request,
    model: context.route.provider_model
  };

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

  // 音频二进制透传：保留上游 Content-Type 与 Content-Length
  const contentType = upstream.headers.get("Content-Type") || "audio/mpeg";
  const headers = new Headers({
    "Content-Type": contentType,
    "X-Request-Id": context.request_id
  });
  const contentLength = upstream.headers.get("Content-Length");
  if (contentLength) {
    headers.set("Content-Length", contentLength);
  }
  return new Response(upstream.body, { status: 200, headers });
}

async function forwardAudioTranscription(
  request: AudioTranscriptionRequest,
  context: ProviderRequestContext,
  pathSuffix: "/audio/transcriptions" | "/audio/translations"
): Promise<Response> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("Provider API key is missing", 503, "provider_unavailable");
  }

  const baseUrl = context.credential.base_url || "https://api.openai.com/v1";
  const upstreamUrl = joinUrl(baseUrl, pathSuffix);

  const formData = new FormData();
  formData.append("model", context.route.provider_model);
  formData.append("file", request.file, request.filename || "audio.mp3");
  if (request.prompt) formData.append("prompt", request.prompt);
  if (request.language) formData.append("language", request.language);
  if (request.response_format) formData.append("response_format", request.response_format);
  if (request.timestamp_granularities) {
    formData.append("timestamp_granularities[]", request.timestamp_granularities.join(","));
  }

  const providerParams = objectParam((request as Record<string, unknown>).provider_params);
  for (const [key, value] of Object.entries(providerParams)) {
    formData.append(key, typeof value === "string" ? value : JSON.stringify(value));
  }

  const upstream = await fetch(upstreamUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "X-Request-Id": context.request_id
    },
    body: formData,
    signal: context.signal
  });

  if (!upstream.ok) {
    throw await mapUpstreamError(upstream);
  }

  const data = (await upstream.json()) as Record<string, unknown>;
  return jsonResponse(data, {
    status: 200,
    headers: {
      "X-Request-Id": context.request_id
    }
  });
}

async function forwardImageEditMultipart(
  request: ImageEditRequest,
  context: ProviderRequestContext,
  pathSuffix: "/images/edits"
): Promise<Response> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("Provider API key is missing", 503, "provider_unavailable");
  }

  const baseUrl = context.credential.base_url || "https://api.openai.com/v1";
  const upstreamUrl = joinUrl(baseUrl, pathSuffix);

  const formData = new FormData();
  formData.append("model", context.route.provider_model);
  formData.append("prompt", request.prompt);
  formData.append("image", request.image, "image.png");
  if (request.mask) formData.append("mask", request.mask, "mask.png");
  if (request.strength !== undefined) formData.append("strength", String(request.strength));
  if (request.n !== undefined) formData.append("n", String(request.n));
  if (request.size) formData.append("size", request.size);
  if (request.response_format) formData.append("response_format", request.response_format);

  const providerParams = objectParam((request as unknown as Record<string, unknown>).provider_params);
  for (const [key, value] of Object.entries(providerParams)) {
    formData.append(key, typeof value === "string" ? value : JSON.stringify(value));
  }

  const upstream = await fetch(upstreamUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "X-Request-Id": context.request_id
    },
    body: formData,
    signal: context.signal
  });

  if (!upstream.ok) {
    throw await mapUpstreamError(upstream);
  }

  const data = (await upstream.json()) as Record<string, unknown>;
  return jsonResponse(data, {
    status: 200,
    headers: {
      "X-Request-Id": context.request_id
    }
  });
}

async function forwardImageVariations(request: ImageVariationRequest, context: ProviderRequestContext): Promise<Response> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("Provider API key is missing", 503, "provider_unavailable");
  }

  const baseUrl = context.credential.base_url || "https://api.openai.com/v1";
  const upstreamUrl = joinUrl(baseUrl, "/images/variations");

  const formData = new FormData();
  formData.append("model", context.route.provider_model);
  formData.append("image", request.image, "image.png");
  if (request.n !== undefined) formData.append("n", String(request.n));
  if (request.size) formData.append("size", request.size);
  if (request.response_format) formData.append("response_format", request.response_format);

  const providerParams = objectParam((request as unknown as Record<string, unknown>).provider_params);
  for (const [key, value] of Object.entries(providerParams)) {
    formData.append(key, typeof value === "string" ? value : JSON.stringify(value));
  }

  const upstream = await fetch(upstreamUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "X-Request-Id": context.request_id
    },
    body: formData,
    signal: context.signal
  });

  if (!upstream.ok) {
    throw await mapUpstreamError(upstream);
  }

  const data = (await upstream.json()) as Record<string, unknown>;
  return jsonResponse(data, {
    status: 200,
    headers: {
      "X-Request-Id": context.request_id
    }
  });
}

function providerBaseUrl(context: ProviderRequestContext, fallback: string): string {
  return context.credential.base_url || fallback;
}

async function forwardTranslation(request: TranslationRequest, context: ProviderRequestContext): Promise<Response> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("Provider API key is missing", 503, "provider_unavailable");
  }
  const baseUrl = providerBaseUrl(context, "https://api.openai.com/v1");
  const configuredPath = typeof context.route.config?.translate_path === "string"
    ? context.route.config.translate_path
    : "/translate";
  const { model: _model, provider_params: _providerParams, ...rest } = request;
  const upstreamRequest = {
    ...objectParam(request.provider_params),
    ...rest
  };
  const upstream = await fetch(joinUrl(baseUrl, configuredPath), {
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
  const data = (await upstream.json()) as Record<string, unknown>;
  return jsonResponse(data, { status: 200, headers: { "X-Request-Id": context.request_id } });
}

async function forwardOcr(request: OcrRequest, context: ProviderRequestContext): Promise<Response> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("Provider API key is missing", 503, "provider_unavailable");
  }
  const baseUrl = providerBaseUrl(context, "https://api.openai.com/v1");
  const upstreamRequest = {
    ...objectParam(request.provider_params),
    ...request,
    model: context.route.provider_model
  };
  delete upstreamRequest.provider_params;
  const upstream = await fetch(joinUrl(baseUrl, "/ocr"), {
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
  const data = (await upstream.json()) as Record<string, unknown>;
  return jsonResponse(data, { status: 200, headers: { "X-Request-Id": context.request_id } });
}

async function forwardMusicGeneration(request: MusicGenerationRequest, context: ProviderRequestContext): Promise<Response> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("Provider API key is missing", 503, "provider_unavailable");
  }
  const baseUrl = providerBaseUrl(context, "https://api.openai.com/v1");
  const upstreamRequest = {
    ...objectParam(request.provider_params),
    ...request,
    model: context.route.provider_model
  };
  delete upstreamRequest.provider_params;
  const upstream = await fetch(joinUrl(baseUrl, "/music"), {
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

async function forwardVideoGeneration(request: VideoGenerationRequest, context: ProviderRequestContext): Promise<Response> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("Provider API key is missing", 503, "provider_unavailable");
  }
  const baseUrl = providerBaseUrl(context, "https://api.openai.com/v1");
  const upstreamRequest = {
    ...objectParam(request.provider_params),
    ...request,
    model: context.route.provider_model
  };
  delete upstreamRequest.provider_params;
  const upstream = await fetch(joinUrl(baseUrl, "/videos"), {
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
  const data = (await upstream.json()) as Record<string, unknown>;
  return jsonResponse(data, { status: upstream.status, headers: { "X-Request-Id": context.request_id } });
}

async function pollVideoTask(
  providerTaskId: string,
  taskRecord: AsyncTaskRecord,
  context: ProviderRequestContext
): Promise<TaskPollResult> {
  if (taskRecord.type !== "video") {
    return {
      status: "failed",
      error: { message: `Provider plugin openai-compatible does not support polling task type: ${taskRecord.type}` }
    };
  }
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("Provider API key is missing", 503, "provider_unavailable");
  }
  const baseUrl = providerBaseUrl(context, "https://api.openai.com/v1");
  const pollUrl = joinUrl(baseUrl, `/videos/${encodeURIComponent(providerTaskId)}`);
  const upstream = await fetch(pollUrl, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "X-Request-Id": context.request_id
    }
  });
  if (!upstream.ok) {
    const message = `Video poll returned ${upstream.status}`;
    return {
      status: "failed",
      provider_status: "http_error",
      http_status: upstream.status,
      message,
      poll_url: pollUrl,
      error: { message }
    };
  }
  const data = (await upstream.json()) as Record<string, unknown>;
  const rawStatus = typeof data.status === "string" ? data.status : "";
  const status: TaskPollResult["status"] =
    rawStatus === "queued"
      ? "queued"
      : rawStatus === "in_progress"
        ? "running"
        : rawStatus === "completed"
          ? "succeeded"
          : rawStatus === "canceled" || rawStatus === "cancelled"
            ? "canceled"
            : rawStatus === "failed"
              ? "failed"
              : "running";
  if (typeof data.progress === "number" && Number.isFinite(data.progress)) {
    taskRecord.provider_context = { ...(taskRecord.provider_context || {}), _progress: data.progress };
  }
  return {
    status,
    provider_status: rawStatus || undefined,
    http_status: upstream.status,
    poll_url: pollUrl,
    ...(status === "failed" ? { error: data.error || { message: `Video generation failed: ${rawStatus || "unknown"}` } } : {}),
    ...(status === "succeeded" ? { output: [] } : {})
  };
}

async function forwardVideoContent(providerTaskId: string, context: ProviderRequestContext): Promise<Response> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("Provider API key is missing", 503, "provider_unavailable");
  }
  const baseUrl = providerBaseUrl(context, "https://api.openai.com/v1");
  const upstream = await fetch(joinUrl(baseUrl, `/videos/${encodeURIComponent(providerTaskId)}/content`), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "X-Request-Id": context.request_id
    },
    signal: context.signal
  });
  if (!upstream.ok) {
    throw await mapUpstreamError(upstream);
  }
  const headers = new Headers({
    "Content-Type": upstream.headers.get("Content-Type") || "video/mp4",
    "X-Request-Id": context.request_id
  });
  const contentLength = upstream.headers.get("Content-Length");
  if (contentLength) {
    headers.set("Content-Length", contentLength);
  }
  return new Response(upstream.body, { status: 200, headers });
}

async function forwardDecisionRequest(
  request: DecisionRequest | SystemOneRequest,
  context: ProviderRequestContext,
  pathSuffix: "/decisions" | "/systemone"
): Promise<Response> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("Provider API key is missing", 503, "provider_unavailable");
  }
  const baseUrl = providerBaseUrl(context, "https://api.openai.com/v1");
  const upstreamRequest = {
    ...objectParam(request.provider_params),
    ...request,
    model: context.route.provider_model
  };
  delete upstreamRequest.provider_params;
  const upstream = await fetch(joinUrl(baseUrl, pathSuffix), {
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
  const data = (await upstream.json()) as Record<string, unknown>;
  return jsonResponse(data, { status: 200, headers: { "X-Request-Id": context.request_id } });
}
