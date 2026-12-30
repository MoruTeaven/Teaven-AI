/**
 * ModelScope（魔搭社区）API-Inference 适配。
 *
 * 上游协议对照（https://www.modelscope.cn/docs/model-service/API-Inference/intro）：
 *
 * | 能力 | 上游接口 | 说明 |
 * | --- | --- | --- |
 * | 文本 | `POST /v1/chat/completions` | OpenAI 兼容，支持 SSE 流式 |
 * | 图片 | `POST /v1/images/generations` | 必须带 `X-ModelScope-Async-Mode: true`，返回 `task_id` |
 * | 图片轮询 | `GET /v1/tasks/{task_id}` | 必须带 `X-ModelScope-Task-Type: image_generation` |
 *
 * 魔搭只以异步任务出图：创建响应只给 `task_id`，结果在轮询到 `task_status: SUCCEED`
 * 后从 `output_images` 取 URL。因此对外仍由网关任务系统托管生命周期，
 * 用户在 `/v1/async/images/generations` 拿到平台 `task_id`，不感知上游差异。
 *
 * 未在本插件覆盖的上游能力：视频（`/v1/videos/generations`）、音频
 * （`/v1/audios/generations`）。两者协议结构相同，但网关任务处理目前只实现了
 * `image` 类型，等任务层支持对应类型后再补齐。
 */
import { jsonResponse } from "../http/response";
import { upstreamError } from "../http/errors";
import type { AsyncTaskOutputItem, AsyncTaskRecord, Env, ImageGenerationRequest } from "../types";
import type { ProviderModelInfo, ProviderPlugin, ProviderPluginManifest, ProviderRequestContext, TaskPollResult } from "./types";
import { forwardOpenAICompatibleChat } from "./openai-chat";
import { normalizeProviderModelInfo } from "./model-info";
import { joinUrl, mapUpstreamError, readUpstreamError } from "./upstream";

const MANIFEST: ProviderPluginManifest = {
  id: "modelscope",
  name: "ModelScope (魔搭社区)",
  version: "1.0.0",
  runtime: "in_process",
  capabilities: {
    "chat": {
      execution_mode: "stream_or_sync",
      supports_stream: true
    },
    "image": {
      execution_mode: "async_polling",
      result_delivery: "polling",
      poll_interval_seconds: 5,
      supports_image_input: true,
      // 魔搭图片编辑只接收 image_url，没有遮罩和重绘强度参数。
      supports_mask: false,
      supports_strength: false,
      supported_image_modes: ["image-to-image"],
      parameters: [
        { name: "prompt", type: "string", required: true, description: "生图提示词，英文效果通常更好", maps_to: "prompt" },
        { name: "negative_prompt", type: "string", description: "反向提示词", maps_to: "negative_prompt" },
        { name: "size", type: "string", description: "图片尺寸，格式 WxH，如 1024x1024", maps_to: "size" },
        { name: "steps", type: "integer", description: "采样步数，上游范围 1~100", maps_to: "steps" },
        {
          name: "guidance_scale",
          type: "number",
          description: "提示词引导系数，上游范围 1.5~20",
          maps_to: "guidance",
          aliases: ["guidance"]
        },
        { name: "seed", type: "integer", description: "随机种子", maps_to: "seed" },
        { name: "watermark", type: "boolean", description: "水印开关，由模型配置注入或用户显式传入", maps_to: "watermark" },
        {
          name: "image",
          type: "string",
          description: "参考图片 URL 或 base64 data URI，仅图片编辑模型支持",
          maps_to: "image_url"
        },
        { name: "loras", type: "object", description: "LoRA 配置，最多 6 个且权重之和为 1.0", maps_to: "loras" },
        { name: "provider_params", type: "object", description: "ModelScope 原生参数透传区" }
      ]
    }
  },
  uses_base_url: true,
  uses_custom_fields: true
};

/** 官方 API-Inference 服务根地址，路径前缀由插件按能力拼接 */
const DEFAULT_SERVICE_ROOT = "https://api-inference.modelscope.cn";
const API_VERSION_PREFIX = "/v1";
const DEFAULT_CREATE_PATH = `${API_VERSION_PREFIX}/images/generations`;
const DEFAULT_POLL_PATH = `${API_VERSION_PREFIX}/tasks/{task_id}`;
const DEFAULT_TASK_TYPE = "image_generation";

export function createModelScopePlugin(_env: Env): ProviderPlugin {
  return {
    manifest: MANIFEST,
    createAdapter() {
      return {
        manifest: MANIFEST,
        async chatCompletions(request, context): Promise<Response> {
          // 文本统一走 <service_root>/v1，兼容用户只填根域名或填了完整端点的情况。
          const serviceRoot = resolveServiceRoot(context);
          return forwardOpenAICompatibleChat(
            request,
            {
              ...context,
              credential: { ...context.credential, base_url: `${serviceRoot}${API_VERSION_PREFIX}` }
            },
            {
              defaultBaseUrl: `${DEFAULT_SERVICE_ROOT}${API_VERSION_PREFIX}`,
              missingKeyMessage: "ModelScope access token is missing"
            }
          );
        },
        async imageGenerations(request: ImageGenerationRequest, context: ProviderRequestContext): Promise<Response> {
          return submitImageTask(request, context);
        },
        async pollTask(providerTaskId: string, _taskRecord: AsyncTaskRecord, context: ProviderRequestContext): Promise<TaskPollResult> {
          return pollImageTask(providerTaskId, context);
        },
        async listModels(context: ProviderRequestContext): Promise<ProviderModelInfo[]> {
          return fetchModelScopeModels(context);
        }
      };
    }
  };
}

/** 提交异步生图任务，返回 202 让任务处理器转入轮询 */
async function submitImageTask(request: ImageGenerationRequest, context: ProviderRequestContext): Promise<Response> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("ModelScope access token is missing", 503, "provider_unavailable");
  }

  const upstreamUrl = getCreateUrl(context);
  const upstreamRequest = buildImageRequest(request, context.route.provider_model);

  const upstream = await fetch(upstreamUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "X-ModelScope-Async-Mode": "true",
      "X-Request-Id": context.request_id
    },
    body: JSON.stringify(upstreamRequest),
    signal: context.signal
  });

  if (!upstream.ok) {
    throw await mapUpstreamError(upstream);
  }

  const data = (await upstream.json()) as ModelScopeCreateResponse;
  const providerStatus = firstString(data.task_status, data.status);

  // 提交阶段就被判失败（额度不足、模型不可用等），不要返回 202 让任务空转。
  if (providerStatus && providerStatus.toUpperCase() === "FAILED") {
    throw upstreamError(
      errorText(data) || "ModelScope rejected the image task",
      502,
      firstString(data.code) || "upstream_error"
    );
  }

  const providerTaskId = firstString(data.task_id, data.id);
  if (!providerTaskId) {
    throw upstreamError(
      `ModelScope response did not include task_id: ${JSON.stringify(data).slice(0, 200)}`,
      502,
      "upstream_error"
    );
  }

  return jsonResponse(
    {
      id: providerTaskId,
      object: "task",
      status: "queued",
      provider_task_id: providerTaskId,
      provider_execution_mode: "async_polling",
      provider_status: providerStatus,
      request_id: firstString(data.request_id)
    },
    {
      status: 202,
      headers: {
        "X-Request-Id": context.request_id
      }
    }
  );
}

interface ModelScopeCreateResponse {
  task_id?: string;
  id?: string;
  task_status?: string;
  status?: string;
  request_id?: string;
  code?: string | number;
  message?: string;
  error?: string;
  errors?: unknown;
}

interface ModelScopeTaskResponse {
  task_id?: string;
  task_status?: string;
  status?: string;
  /** 图片任务结果 */
  output_images?: string[] | string;
  /** 音频/视频任务结果 */
  outputs?: { url?: string } | Array<{ url?: string }>;
  output?: { url?: string } | string;
  code?: string | number;
  message?: string;
  error?: string;
  errors?: unknown;
  input?: { seed?: number };
}

const STATUS_MAP: Record<string, TaskPollResult["status"]> = {
  PENDING: "queued",
  QUEUED: "queued",
  WAITING: "queued",
  RUNNING: "running",
  PROCESSING: "running",
  GENERATING: "running",
  SUCCEED: "succeeded",
  SUCCEEDED: "succeeded",
  COMPLETED: "succeeded",
  FAILED: "failed",
  ERROR: "failed",
  CANCELED: "canceled",
  CANCELLED: "canceled"
};

async function pollImageTask(providerTaskId: string, context: ProviderRequestContext): Promise<TaskPollResult> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("ModelScope access token is missing", 503, "provider_unavailable");
  }

  const pollUrl = getPollUrl(context, providerTaskId);
  const taskType = getConfigString(context, "task_type") || DEFAULT_TASK_TYPE;

  const upstream = await fetch(pollUrl, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "X-ModelScope-Task-Type": taskType,
      "X-Request-Id": context.request_id
    }
  });

  if (!upstream.ok) {
    const summary = await readUpstreamError(upstream, `ModelScope poll returned ${upstream.status}`);
    const base = {
      provider_status: "http_error",
      provider_response_code: summary.code,
      http_status: upstream.status,
      message: summary.message,
      poll_url: pollUrl,
      upstream_raw_body: summary.raw_body
    } as const;

    // 4xx 视为不可恢复（凭证错误、任务不存在），5xx 继续轮询等待上游恢复。
    if (upstream.status >= 400 && upstream.status < 500) {
      return {
        ...base,
        status: "failed",
        error: {
          message: summary.message || `ModelScope poll returned ${upstream.status}`,
          code: summary.code,
          http_status: upstream.status,
          poll_url: pollUrl
        }
      };
    }
    return { ...base, status: "running" };
  }

  const data = (await upstream.json()) as ModelScopeTaskResponse;
  const providerStatus = firstString(data.task_status, data.status);
  const mappedStatus = STATUS_MAP[(providerStatus || "").toUpperCase()] || "running";
  const base = {
    provider_status: providerStatus,
    provider_response_code: firstString(data.code),
    http_status: upstream.status,
    message: firstString(data.message),
    poll_url: pollUrl,
    provider_task_id: firstString(data.task_id)
  } as const;

  if (mappedStatus === "succeeded") {
    const output = normalizeOutput(data);
    if (output.length === 0) {
      // 状态成功但拿不到文件地址，按失败处理，避免任务成功却没有任何产物。
      return {
        ...base,
        status: "failed",
        error: {
          message: "ModelScope task succeeded but returned no output file URL",
          code: "missing_output",
          poll_url: pollUrl
        }
      };
    }
    return { ...base, status: "succeeded", output };
  }

  if (mappedStatus === "failed") {
    return {
      ...base,
      status: "failed",
      error: {
        message: errorText(data) || "ModelScope task failed",
        code: firstString(data.code),
        errors: data.errors,
        poll_url: pollUrl
      }
    };
  }

  if (mappedStatus === "canceled") {
    return { ...base, status: "canceled" };
  }

  return { ...base, status: mappedStatus };
}

function buildImageRequest(request: ImageGenerationRequest, providerModel: string): Record<string, unknown> {
  const providerParams = objectParam(request.provider_params);
  // provider_params 先铺底，平台标准字段后覆盖，保证 model/prompt 不被透传区改写。
  const upstreamRequest: Record<string, unknown> = { ...providerParams };

  upstreamRequest.model = providerModel;
  upstreamRequest.prompt = request.prompt;

  const negativePrompt = stringParam(request.negative_prompt, providerParams.negative_prompt);
  if (negativePrompt) {
    upstreamRequest.negative_prompt = negativePrompt;
  }

  const size = resolveSize(request);
  if (size) {
    upstreamRequest.size = size;
  }

  const steps = numberParam(request.steps, providerParams.steps);
  if (steps !== undefined) {
    upstreamRequest.steps = steps;
  }

  // 魔搭使用 guidance，平台标准字段是 guidance_scale。
  const guidance = numberParam(request.guidance_scale, providerParams.guidance, providerParams.guidance_scale);
  if (guidance !== undefined) {
    upstreamRequest.guidance = guidance;
    delete upstreamRequest.guidance_scale;
  }

  const seed = numberParam(request.seed, providerParams.seed);
  if (seed !== undefined) {
    upstreamRequest.seed = seed;
  }

  const watermark = request.watermark ?? providerParams.watermark;
  if (typeof watermark === "boolean") {
    upstreamRequest.watermark = watermark;
  }

  const loras = request.loras ?? providerParams.loras;
  if (loras !== undefined) {
    upstreamRequest.loras = loras;
  }

  const images = normalizeImages(request.image);
  if (images.length === 1) {
    upstreamRequest.image_url = images[0];
  } else if (images.length > 1) {
    upstreamRequest.image_url = images;
  }

  // 网关标准字段不被上游识别，避免透传后被判 400。
  delete upstreamRequest.image_count;
  delete upstreamRequest.n;
  delete upstreamRequest.response_format;
  delete upstreamRequest.provider_params;
  delete upstreamRequest.width;
  delete upstreamRequest.height;
  delete upstreamRequest.mask;
  delete upstreamRequest.strength;

  Object.keys(upstreamRequest).forEach((key) => {
    if (upstreamRequest[key] === undefined) {
      delete upstreamRequest[key];
    }
  });

  return upstreamRequest;
}

/** 平台标准尺寸优先用 size 字符串，其次 width×height，都没有则不传（由上游取默认值） */
function resolveSize(request: ImageGenerationRequest): string | undefined {
  const explicit = stringParam(request.size);
  if (explicit) {
    const matched = explicit.match(/^(\d+)\s*[x×]\s*(\d+)$/i);
    if (matched) {
      return `${matched[1]}x${matched[2]}`;
    }
  }

  const width = numberParam(request.width);
  const height = numberParam(request.height);
  if (width && height) {
    return `${Math.round(width)}x${Math.round(height)}`;
  }

  return undefined;
}

function normalizeImages(image: ImageGenerationRequest["image"]): string[] {
  const values = Array.isArray(image) ? image : image ? [image] : [];
  return values.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function normalizeOutput(data: ModelScopeTaskResponse): AsyncTaskOutputItem[] {
  const output: AsyncTaskOutputItem[] = [];

  const images = Array.isArray(data.output_images) ? data.output_images : data.output_images ? [data.output_images] : [];
  for (const url of images) {
    if (typeof url === "string" && url.length > 0) {
      output.push({ type: "image", url, index: output.length, source: "upstream" as const });
    }
  }
  if (output.length > 0) {
    return output;
  }

  // 音频/视频任务使用 outputs.url，这里一并兼容，便于后续扩展任务类型。
  const outputs = data.outputs ? (Array.isArray(data.outputs) ? data.outputs : [data.outputs]) : [];
  for (const item of outputs) {
    if (item && typeof item.url === "string" && item.url.length > 0) {
      output.push({ type: "image", url: item.url, index: output.length, source: "upstream" as const });
    }
  }
  if (output.length > 0) {
    return output;
  }

  const single = typeof data.output === "string" ? data.output : data.output?.url;
  if (single) {
    output.push({ type: "image", url: single, index: 0, source: "upstream" as const });
  }

  return output;
}

function errorText(data: { code?: string | number; message?: string; error?: string; errors?: unknown }): string {
  const parts: string[] = [];

  const errors = data.errors;
  if (typeof errors === "string" && errors) {
    parts.push(errors);
  } else if (Array.isArray(errors)) {
    for (const item of errors) {
      const text = typeof item === "string" ? item : extractMessage(item);
      if (text) parts.push(text);
    }
  } else {
    const text = extractMessage(errors);
    if (text) parts.push(text);
  }

  const direct = firstString(data.message, data.error);
  if (direct && !parts.includes(direct)) {
    parts.push(direct);
  }

  if (parts.length === 0 && data.code !== undefined) {
    return `ModelScope task failed: ${String(data.code)}`;
  }
  return parts.join(": ");
}

function extractMessage(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value || undefined;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    return firstString(record.message, record.error, record.msg);
  }
  return undefined;
}

function getCreateUrl(context: ProviderRequestContext): string {
  const explicitUrl = getConfigString(context, "create_url") || getConfigString(context, "api_url");
  if (explicitUrl) {
    return explicitUrl;
  }
  const serviceRoot = resolveServiceRoot(context);
  return joinUrl(serviceRoot, getConfigString(context, "create_path") || DEFAULT_CREATE_PATH);
}

function getPollUrl(context: ProviderRequestContext, providerTaskId: string): string {
  const explicitUrl = getConfigString(context, "poll_url") || getConfigString(context, "status_url");
  if (explicitUrl) {
    return interpolateTaskId(explicitUrl, providerTaskId);
  }
  const serviceRoot = resolveServiceRoot(context);
  return joinUrl(serviceRoot, interpolateTaskId(getConfigString(context, "poll_path") || DEFAULT_POLL_PATH, providerTaskId));
}

/**
 * 拉取魔搭模型列表（管理后台「一键拉取模型」）。
 * 走 OpenAI 兼容的 `GET /v1/models`，与文本链路同一个服务根地址。
 * 上游返回的额外字段（名称、描述、价格等，若存在）原样保留。
 */
async function fetchModelScopeModels(context: ProviderRequestContext): Promise<ProviderModelInfo[]> {
  const apiKey = context.credential.api_key;
  if (!apiKey) {
    throw upstreamError("ModelScope access token is missing", 503, "provider_unavailable");
  }

  const serviceRoot = resolveServiceRoot(context);
  const upstream = await fetch(joinUrl(serviceRoot, `${API_VERSION_PREFIX}/models`), {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "X-Request-Id": context.request_id
    },
    signal: context.signal
  });

  if (!upstream.ok) {
    throw await mapUpstreamError(upstream, `ModelScope models list returned ${upstream.status}`);
  }

  const body = (await upstream.json()) as { data?: unknown };
  const items = Array.isArray(body.data) ? body.data : [];
  return items
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    .map((item) => normalizeProviderModelInfo(item))
    .filter((item): item is ProviderModelInfo => Boolean(item));
}

/**
 * 归一服务根地址：去掉用户可能误填的版本段或具体端点，
 * 让根域名、`/v1`、完整生图地址三种写法都能工作。
 */
function resolveServiceRoot(context: ProviderRequestContext): string {
  const configured = getConfigString(context, "service_root") || getConfigString(context, "api_root");
  return normalizeServiceRoot(configured || context.credential.base_url || DEFAULT_SERVICE_ROOT);
}

function normalizeServiceRoot(value: string): string {
  let root = value.trim().replace(/\/+$/, "");
  root = root.replace(/\/v1\/(?:images|videos|audios)\/generations$/i, "");
  root = root.replace(/\/v1\/tasks(?:\/[^/]+)?\/?$/i, "");
  root = root.replace(/\/v1\/chat\/completions$/i, "");
  root = root.replace(/\/v1$/i, "");
  return root || DEFAULT_SERVICE_ROOT;
}

function getConfigString(context: ProviderRequestContext, key: string): string | undefined {
  const value = context.credential.config?.[key] ?? context.route.config?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function interpolateTaskId(value: string, providerTaskId: string): string {
  return value.replace(/\{task_id\}/g, encodeURIComponent(providerTaskId));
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

function stringParam(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return undefined;
}
