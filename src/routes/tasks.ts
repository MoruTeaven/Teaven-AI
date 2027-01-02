import { findModel, findUpstream, loadGatewayConfig, pickAvailableCredential, resolvePublicModelAlias, resolveTaskModelNames, selectRoute, selectRouteForResolved } from "../config";
import { loadSiteSettings } from "../admin/store";
import { resolveModelVersionFallbackMode } from "../utils/model-version";
import { conflict, invalidRequest, notFound, permissionDenied, providerUnavailable } from "../http/errors";
import { jsonResponse } from "../http/response";
import { recordTaskUsage } from "../admin/store";
import { resolveTaskSpecKey } from "../admin/latency-spec";
import { getLatencyEstimate } from "../admin/latency-stats";
import { appendTaskEvent, taskDiagnostics } from "../tasks/events";
import { publicTaskOutput } from "../tasks/output";
import { getTask, getTaskByIdempotencyKey, listTasksByOrganization, saveTask } from "../tasks/store";
import type { AsyncTaskRecord, AuthContext, Env } from "../types";
import { createId } from "../utils/ids";
import { optionalHttpsUrl, readJsonObject, requireObject, requireString } from "../utils/request";
import { taskRawModelName } from "../utils/model-name";
import { userEnabledModelAllows } from "../utils/model-access";
import { processTask } from "../tasks/processor";
import { resolveStoreOutput } from "../tasks/store-output";

const DEFAULT_STORAGE_TTL_SECONDS = 24 * 60 * 60;

export interface CreateTaskParams {
  type: string;
  model: string;
  input: Record<string, unknown>;
  callbackUrl?: string;
  metadata?: Record<string, unknown>;
  storeOutput?: boolean;
  storageTtlSeconds?: number;
  idempotencyKey?: string;
}

export interface CreateTaskResult {
  task: AsyncTaskRecord;
  replayed: boolean;
}

export async function handleCreateTask(request: Request, env: Env, auth: AuthContext, requestId: string): Promise<Response> {
  const body = await readJsonObject(request);
  const type = requireString(body.type, "type");
  const model = requireString(body.model, "model");
  const input = requireObject(body.input, "input");
  const callbackUrl = optionalHttpsUrl(body.callback_url, "callback_url");
  const metadata = body.metadata === undefined ? undefined : requireObject(body.metadata, "metadata");
  if (body.store_output !== undefined && typeof body.store_output !== "boolean") {
    throw invalidRequest("store_output must be a boolean", "store_output");
  }
  // 优先级：请求显式 store_output > API Key 转存设置 > 默认转存
  const storeOutput = resolveStoreOutput(
    typeof body.store_output === "boolean" ? body.store_output : undefined,
    auth
  );
  const storageTtlSeconds = normalizeStorageTtl(body.storage_ttl_seconds);
  const idempotencyKey = request.headers.get("Idempotency-Key") || undefined;

  const result = await createTask(env, auth, requestId, {
    type,
    model,
    input,
    callbackUrl,
    metadata,
    storeOutput,
    storageTtlSeconds,
    idempotencyKey
  });
  return taskJsonResponse(result.task, env, request.url, requestId, result.replayed);
}

export async function createTask(
  env: Env,
  auth: AuthContext,
  requestId: string,
  params: CreateTaskParams
): Promise<CreateTaskResult> {
  const startedAt = Date.now();
  const type = requireString(params.type, "type");
  const requestedModelName = requireString(params.model, "model");
  const input = params.input;
  const callbackUrl = params.callbackUrl;
  const metadata = params.metadata;
  // 优先级：调用方显式 storeOutput > API Key 转存设置 > 默认转存
  const storeOutput = resolveStoreOutput(params.storeOutput, auth);
  const storageTtlSeconds = normalizeStorageTtl(params.storageTtlSeconds);
  const idempotencyKey = params.idempotencyKey;
  const now = new Date().toISOString();

  let upstreamId: string | undefined;
  let pluginId: string | undefined;
  let providerContext: Record<string, unknown> | undefined;
  let resolvedModel = requestedModelName;
  let hitGroup = false;

  // 权限校验：检查用户请求的原始 model 字段（可能是组别名）
  if (auth.allowed_models && !auth.allowed_models.includes(requestedModelName)) {
    throw permissionDenied(`API key cannot access model: ${requestedModelName}`);
  }
  if (!userEnabledModelAllows(auth, requestedModelName)) {
    throw permissionDenied(`Model is disabled for this account: ${requestedModelName}`);
  }

  if (idempotencyKey) {
    const existing = await getTaskByIdempotencyKey(env, auth.organization_id, idempotencyKey);
    if (existing) {
      return { task: existing, replayed: true };
    }
  }

  const [config, settings] = await Promise.all([loadGatewayConfig(env), loadSiteSettings(env)]);
  const resolved = resolvePublicModelAlias(config, requestedModelName, {
    versionFallbackMode: resolveModelVersionFallbackMode(settings)
  });
  if (!resolved) {
    throw invalidRequest(`Unknown model: ${requestedModelName}`, "model", "model_not_found");
  }
  resolvedModel = resolved.resolvedAlias;
  hitGroup = Boolean(resolved.group);

  const modelCfg = findModel(config, resolvedModel);
  if (!modelCfg) {
    throw invalidRequest(`Unknown model: ${requestedModelName}`, "model", "model_not_found");
  }
  const route = selectRouteForResolved(modelCfg, resolved, false);
  if (!route) {
    throw providerUnavailable(`No active provider route for model: ${requestedModelName}`);
  }
  const upstream = findUpstream(config, route.upstream_id);
  const picked = upstream ? await pickAvailableCredential(env, upstream) : undefined;
  if (!picked) {
    throw providerUnavailable(`No available credential for upstream: ${route.upstream_id}`);
  }

  upstreamId = route.upstream_id;
  pluginId = route.plugin_id;
  providerContext = {
    upstream_model: route.provider_model,
    request_id: requestId,
    base_url: route.base_url,
    credential_id: picked.credential.credential_id,
    credential_ref: picked.ref,
    credential_limits: picked.credential.limits,
    config: route.config
  };

  const task: AsyncTaskRecord = {
    id: createId("task"),
    object: "task",
    organization_id: auth.organization_id,
    api_key_id: auth.api_key_id,
    type,
    // 内部存储实际命中的模型别名，便于 consumer 处理
    model: resolvedModel,
    // 对外展示用组别名（若用户请求的是组）
    requested_model: hitGroup ? requestedModelName : undefined,
    upstream_id: upstreamId,
    plugin_id: pluginId,
    credential_ref: picked.ref,
    provider_context: providerContext,
    status: "queued",
    input: { ...input, model: resolvedModel },
    store_output: storeOutput,
    storage_ttl_seconds: storageTtlSeconds,
    output_expires_at: null,
    callback_url: callbackUrl,
    metadata,
    idempotency_key: idempotencyKey,
    created_at: now,
    updated_at: now
  };

  appendTaskEvent(task, {
    stage: "task.created",
    status: task.status,
    request_id: requestId,
    message: "Task created via /v1/tasks"
  });

  try {
    await saveTask(env, task);
  } catch (err) {
    const existing = idempotencyKey ? await getTaskByIdempotencyKey(env, auth.organization_id, idempotencyKey) : undefined;
    if (existing) {
      return { task: existing, replayed: true };
    }
    throw err;
  }

  // enqueueCreatedTask awaits the dispatch itself (send now returns the promise), so
  // exactly one dispatcher runs and the isolate stays alive until the submit finishes.
  // Bounded at 20s so a slow upstream cannot hang the create response.
  let enqueueTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      enqueueCreatedTask(env, task),
      new Promise<void>((resolve) => {
        enqueueTimer = setTimeout(resolve, 20000);
      })
    ]);
  } finally {
    if (enqueueTimer) {
      clearTimeout(enqueueTimer);
    }
  }

  // 用量记录失败不应影响已创建的任务返回
  try {
    await recordTaskUsage(env, task, 202, Date.now() - startedAt, hitGroup ? requestedModelName : undefined);
  } catch (err) {
    console.error(`[${requestId}] recordTaskUsage failed for task ${task.id}:`, err);
  }

  return { task, replayed: false };
}

export async function handleListTasks(request: Request, env: Env, auth: AuthContext, requestId: string): Promise<Response> {
  const url = new URL(request.url);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "25", 10) || 25, 1), 100);
  const after = url.searchParams.get("after") || undefined;

  const tasks = await listTasksByOrganization(env, auth.organization_id, limit + 1, after);
  const hasMore = tasks.length > limit;
  const result = tasks.slice(0, limit);
  return jsonResponse({
    object: "list",
    data: await Promise.all(result.map((task) => publicTask(task, env, request.url, false))),
    has_more: hasMore,
    first_id: result[0]?.id || null,
    last_id: result[result.length - 1]?.id || null
  }, { headers: { "X-Request-Id": requestId } });
}

export async function handleGetTask(
  taskId: string,
  env: Env,
  auth: AuthContext,
  requestId: string,
  requestUrl?: string
): Promise<Response> {
  const task = await getTask(env, taskId);
  if (!task || task.organization_id !== auth.organization_id) {
    throw notFound("Task not found");
  }

  return jsonResponse(await publicTask(task, env, requestUrl), {
    headers: {
      "X-Request-Id": requestId
    }
  });
}

export async function handleCancelTask(
  taskId: string,
  env: Env,
  auth: AuthContext,
  requestId: string,
  requestUrl?: string
): Promise<Response> {
  const task = await getTask(env, taskId);
  if (!task || task.organization_id !== auth.organization_id) {
    throw notFound("Task not found");
  }

  if (!["queued", "running"].includes(task.status)) {
    throw conflict(`Task cannot be canceled from status: ${task.status}`);
  }

  const now = new Date().toISOString();
  const previousStatus = task.status;
  task.status = "canceled";
  task.updated_at = now;
  task.completed_at = now;
  appendTaskEvent(task, {
    stage: "task.canceled",
    previous_status: previousStatus,
    status: task.status,
    request_id: requestId,
    message: "Task canceled by API request"
  });
  await saveTask(env, task);

  return jsonResponse(await publicTask(task, env, requestUrl), {
    headers: {
      "X-Request-Id": requestId
    }
  });
}

function normalizeStorageTtl(value: unknown): number {
  if (value === undefined || value === null) {
    return DEFAULT_STORAGE_TTL_SECONDS;
  }

  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw invalidRequest("storage_ttl_seconds must be an integer", "storage_ttl_seconds");
  }

  if (value < 1 || value > DEFAULT_STORAGE_TTL_SECONDS) {
    throw invalidRequest("storage_ttl_seconds must be between 1 and 86400", "storage_ttl_seconds");
  }

  return value;
}

async function enqueueCreatedTask(env: Env, task: AsyncTaskRecord): Promise<void> {
  if (!env.TASK_QUEUE) {
    appendTaskEvent(task, {
      stage: "queue.unavailable",
      status: task.status,
      message: "TASK_QUEUE binding is not configured"
    });
    task.updated_at = new Date().toISOString();
    await saveTask(env, task);
    throw providerUnavailable("TASK_QUEUE binding is not configured");
  }

  try {
    // Bookkeeping first, dispatch last. send() now awaits the whole dispatch
    // (processTask moves the row to running and then to a terminal status), so
    // writing this create-time snapshot afterwards would violate the status guard.
    appendTaskEvent(task, {
      stage: "queue.enqueued",
      status: task.status,
      message: "Task submitted to TASK_QUEUE"
    });
    task.updated_at = new Date().toISOString();
    await saveTask(env, task);
    await env.TASK_QUEUE.send({ task_id: task.id });
  } catch (err) {
    console.error(`[enqueueCreatedTask] failed to enqueue task ${task.id}:`, err);
    appendTaskEvent(task, {
      stage: "queue.enqueue_failed",
      status: task.status,
      error: errorMessage(err)
    });
    task.updated_at = new Date().toISOString();
    await saveTask(env, task);
    throw err;
  }
}

async function taskJsonResponse(
  task: AsyncTaskRecord,
  env: Env,
  requestUrl: string,
  requestId: string,
  idempotentReplay: boolean
): Promise<Response> {
  const headers: Record<string, string> = { "X-Request-Id": requestId };
  if (idempotentReplay) {
    headers["Idempotent-Replayed"] = "true";
  }
  return jsonResponse(await publicTask(task, env, requestUrl), {
    status: isTerminalTask(task) ? 200 : 202,
    headers
  });
}

function isTerminalTask(task: AsyncTaskRecord): boolean {
  return ["succeeded", "failed", "canceled", "expired"].includes(task.status);
}

async function publicTask(task: AsyncTaskRecord, env: Env, requestUrl?: string, includeEvents = true): Promise<Record<string, unknown>> {
  // model：模型组别名 / 聚合组选中的具体模型或模型组名；actual_model：真实裸模型名（上游标识符/模型名）
  let model = task.requested_model || task.model;
  let actualModel = taskRawModelName(task) || task.model;
  try {
    const config = await loadGatewayConfig(env);
    const names = resolveTaskModelNames(config, task);
    model = names.model;
    actualModel = names.actual_model;
  } catch {
    /* 配置加载失败时回退为任务记录中的模型名 */
  }

  const timing = await resolveTaskTiming(env, task);

  const payload: Record<string, unknown> = {
    id: task.id,
    object: task.object,
    type: task.type,
    status: task.status,
    model,
    actual_model: actualModel,
    timing,
    upstream_id: task.upstream_id || null,
    plugin_id: task.plugin_id || null,
    provider_execution_mode: task.provider_execution_mode || null,
    provider_task_id: task.provider_task_id || null,
    output: await publicTaskOutput(task.output, env, requestUrl),
    usage: undefined,
    store_output: task.store_output,
    storage_ttl_seconds: task.storage_ttl_seconds,
    output_expires_at: task.output_expires_at,
    callback_url: task.callback_url,
    metadata: task.metadata,
    error: task.error,
    diagnostics: taskDiagnostics(task),
    created_at: task.created_at,
    updated_at: task.updated_at,
    completed_at: task.completed_at
  };

  if (includeEvents) {
    payload.events = task.events || [];
  }

  return payload;
}

/**
 * 异步任务的「预计时长」：按下单时的模型与规格桶估计。
 * 已终态的任务不再下发（此时调用方该看实测，估计值没有意义）。
 *
 * 模型名必须与 recordTaskUsage 落库的 `task.model`（内部命中别名）一致，
 * 不能用对外展示的 exposedModel——两者在组别名场景下不同，会导致永远查不到样本。
 */
export async function resolveTaskTiming(env: Env, task: AsyncTaskRecord): Promise<unknown> {
  if (["succeeded", "failed", "canceled", "expired"].includes(task.status)) {
    return null;
  }
  return getLatencyEstimate(env, {
    upstream_id: task.upstream_id,
    model: task.model,
    // 异步任务的耗时分两处落库：建单 /v1/async/images/generations（202，排队延迟，排除）
    // 与终态 /v1/tasks（200/500，真实总时长）。只有后者能代表「预计时长」。
    endpoints: ["/v1/tasks"],
    spec_key: resolveTaskSpecKey(task.type, task.input || {})
  });
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === "string") {
    return err;
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
