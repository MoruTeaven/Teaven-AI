/**
 * 视频生成：OpenAI Videos API / Azure OpenAI v1 兼容契约。
 * - POST /v1/videos：创建视频任务
 * - GET /v1/videos/{id}：查询任务
 * - GET /v1/videos/{id}/content：读取视频内容
 * - DELETE /v1/videos/{id}：删除/取消任务
 *
 * 底层复用统一异步任务系统，任务类型为 video。
 */
import { findModel, findUpstream, loadGatewayConfig, pickAvailableCredential, selectRoute } from "../config";
import { conflict, invalidRequest, notFound, providerUnavailable } from "../http/errors";
import { jsonResponse } from "../http/response";
import { createProviderRegistry, resolveProviderCredential } from "../providers/registry";
import { appendTaskEvent } from "../tasks/events";
import { getTask, saveTask } from "../tasks/store";
import type { AsyncTaskRecord, AuthContext, Env, VideoJob } from "../types";
import { fileToBase64, readJsonObject, readMultipartRequest, requireString } from "../utils/request";
import { createTask } from "./tasks";

export async function handleCreateVideo(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const contentType = request.headers.get("Content-Type") || "";
  let body: Record<string, unknown>;
  const isMultipart = contentType.toLowerCase().includes("multipart/form-data");
  if (isMultipart) {
    const multipart = await readMultipartRequest(request);
    body = { ...multipart.fields };
    const reference = multipart.files.input_reference;
    if (reference) {
      body.input_reference = fileToBase64(reference);
    }
  } else {
    body = await readJsonObject(request);
  }

  const model = requireString(body.model, "model");
  const prompt = typeof body.prompt === "string" && body.prompt.trim() ? body.prompt : undefined;
  const inputReference = typeof body.input_reference === "string" && body.input_reference.trim()
    ? body.input_reference.trim()
    : undefined;
  if (!prompt && !inputReference) {
    throw invalidRequest("prompt or input_reference is required", "prompt");
  }
  if (body.prompt !== undefined && typeof body.prompt !== "string") {
    throw invalidRequest("prompt must be a string", "prompt");
  }
  if (body.seconds !== undefined) {
    if (typeof body.seconds !== "string" && typeof body.seconds !== "number") {
      throw invalidRequest("seconds must be a string or number", "seconds");
    }
    if (!/^\d+$/.test(String(body.seconds))) {
      throw invalidRequest("seconds must be a positive integer string", "seconds");
    }
  }
  if (body.size !== undefined && (typeof body.size !== "string" || !/^\d+x\d+$/.test(body.size))) {
    throw invalidRequest("size must be formatted as WIDTHxHEIGHT", "size");
  }
  if (body.input_reference !== undefined && typeof body.input_reference !== "string") {
    throw invalidRequest("input_reference must be a URL or data URI string", "input_reference");
  }

  // 可选：显式指定是否转存输出；未指定时由 createTask 按 API Key 设置兜底。
  let explicitStoreOutput: boolean | undefined;
  if (body.store_output !== undefined) {
    if (typeof body.store_output === "boolean") {
      explicitStoreOutput = body.store_output;
    } else if (isMultipart && (body.store_output === "true" || body.store_output === "false")) {
      explicitStoreOutput = body.store_output === "true";
    } else {
      throw invalidRequest("store_output must be a boolean", "store_output");
    }
  }

  const result = await createTask(env, auth, requestId, {
    type: "video",
    model,
    input: {
      ...(prompt ? { prompt } : {}),
      ...(body.seconds !== undefined ? { seconds: String(body.seconds) } : {}),
      ...(body.size ? { size: body.size } : {}),
      ...(inputReference ? { input_reference: inputReference } : {})
    },
    storeOutput: explicitStoreOutput,
    idempotencyKey: request.headers.get("Idempotency-Key") || undefined
  });

  return jsonResponse(videoJobFromTask(result.task), {
    status: 200,
    headers: { "X-Request-Id": requestId }
  });
}

export async function handleGetVideo(
  videoId: string,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const task = await getTask(env, videoId);
  if (!task || task.organization_id !== auth.organization_id) {
    throw notFound("Video not found");
  }
  return jsonResponse(videoJobFromTask(task), {
    headers: { "X-Request-Id": requestId }
  });
}

export async function handleDeleteVideo(
  videoId: string,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const task = await getTask(env, videoId);
  if (!task || task.organization_id !== auth.organization_id) {
    throw notFound("Video not found");
  }
  if (task.status === "queued" || task.status === "running") {
    const now = new Date().toISOString();
    task.status = "canceled";
    task.updated_at = now;
    task.completed_at = now;
    appendTaskEvent(task, {
      stage: "task.canceled",
      status: task.status,
      request_id: requestId,
      message: "Video canceled by DELETE /v1/videos"
    });
    await saveTask(env, task);
  }
  return jsonResponse(
    { id: task.id, object: "video.deleted", deleted: true },
    { headers: { "X-Request-Id": requestId } }
  );
}

export async function handleGetVideoContent(
  videoId: string,
  env: Env,
  auth: AuthContext,
  requestId: string,
  signal?: AbortSignal
): Promise<Response> {
  const task = await getTask(env, videoId);
  if (!task || task.organization_id !== auth.organization_id) {
    throw notFound("Video not found");
  }
  if (task.status !== "succeeded") {
    throw conflict(`Video is not ready: ${task.status}`);
  }

  const config = await loadGatewayConfig(env);
  const model = findModel(config, task.model);
  const route = model?.routes.find((item) => item.upstream_id === task.upstream_id) || (model ? selectRoute(model, false) : undefined);
  const upstream = route ? findUpstream(config, route.upstream_id) : undefined;
  const picked = upstream ? await pickAvailableCredential(env, upstream) : undefined;
  if (!route || !upstream || !picked) {
    throw providerUnavailable(`No active provider route for video task: ${task.id}`);
  }

  const registry = createProviderRegistry(env);
  const plugin = registry.get(route.plugin_id);
  const adapter = plugin.createAdapter(env);
  if (!adapter.videoContent) {
    const fallbackUrl = task.output?.find((item) => item.url)?.url;
    if (fallbackUrl) {
      return Response.redirect(fallbackUrl, 302);
    }
    throw providerUnavailable(`Provider plugin does not support video content: ${route.plugin_id}`);
  }

  const credential = resolveProviderCredential(env, route, picked.credential);
  const response = await adapter.videoContent(task.provider_task_id || task.id, task, {
    env,
    request_id: requestId,
    route,
    credential,
    signal
  });
  const headers = new Headers(response.headers);
  if (!headers.has("X-Request-Id")) {
    headers.set("X-Request-Id", requestId);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function videoJobFromTask(task: AsyncTaskRecord): VideoJob {
  const status: VideoJob["status"] =
    task.status === "succeeded"
      ? "completed"
      : task.status === "failed" || task.status === "canceled" || task.status === "expired"
        ? "failed"
        : task.status === "running"
          ? "in_progress"
          : "queued";
  const progress = typeof task.provider_context?._progress === "number"
    ? task.provider_context._progress
    : status === "completed"
      ? 100
      : status === "queued"
        ? 0
        : 50;
  const size = typeof task.input.size === "string" ? task.input.size : undefined;
  const seconds = typeof task.input.seconds === "string" ? task.input.seconds : undefined;
  return {
    id: task.id,
    object: "video",
    model: task.requested_model || task.model,
    status,
    progress,
    created_at: toUnixSeconds(task.created_at) ?? undefined,
    completed_at: toUnixSeconds(task.completed_at),
    expires_at: toUnixSeconds(task.output_expires_at),
    ...(size ? { size } : {}),
    ...(seconds ? { seconds } : {}),
    ...(task.error ? { error: task.error } : {})
  };
}

function toUnixSeconds(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}
