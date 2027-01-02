import {
  ACCOUNT_SESSION_COOKIE,
  ACCOUNT_SESSION_TTL_SECONDS,
  authenticateAccount,
  createAccountSession,
  findAccountUser,
  isAccountCenterConfigured,
  verifyAccountAccessToken
} from "../auth/account";
import { enforceSameOriginForUnsafeRequest } from "../auth/csrf";
import { loadGatewayConfig, findModel, resolveExposedModelName, resolvePublicModelAlias, resolveTaskModelNames, selectRoute, selectRouteForResolved, type ResolvedModel } from "../config";
import { conflict, invalidRequest, notFound, providerUnavailable } from "../http/errors";
import { jsonResponse } from "../http/response";
import {
  createAdminApiKey,
  createAdminUser,
  deleteAdminApiKey,
  getAdminApiKey,
  listAdminApiKeys,
  listUsageRecords,
  loadSiteSettings,
  revealAdminApiKeyToken,
  saveAdminApiKey,
  saveAdminUser,
  type AdminApiKey,
  type AdminUser,
  type UsageRecord,
  type UsageSummary
} from "../admin/store";
import { appendTaskEvent, lastTaskEvent, taskDiagnostics } from "../tasks/events";
import { normalizeStoredObjectKey, publicTaskOutput } from "../tasks/output";
import { getTask, listTasksByOrganization, saveTask } from "../tasks/store";
import { createProviderRegistry, resolveProviderCredential } from "../providers/registry";
import type { AsyncTaskOutputItem, AsyncTaskRecord, Env, GatewayConfig, ModelConfig } from "../types";
import { createId } from "../utils/ids";
import { taskRawModelName, routeRawModelName } from "../utils/model-name";
import { buildAccountModels } from "../utils/model-catalog";
import { resolveModelListKinds } from "../utils/model-list";
import { resolveModelVersionFallbackMode } from "../utils/model-version";
import { readJsonObject, requireString } from "../utils/request";
import { isAsyncTaskModality, isChatModality, MODALITY_LABELS, MEDIA_TYPE_LABELS } from "../utils/modality";

const DEFAULT_TASK_LIMIT = 50;
const MAX_TASK_LIMIT = 100;
const DEFAULT_STORAGE_TTL_SECONDS = 24 * 60 * 60;

export async function handleAccountRequest(request: Request, env: Env, requestId: string, pathname: string): Promise<Response> {
  if (request.method === "GET" && pathname === "/account/login") {
    if (await isAccountAuthenticated(request, env)) {
      return redirectResponse("/account", requestId);
    }

    return htmlResponse(renderAccountLoginHtml(env), {
      headers: {
        "X-Request-Id": requestId
      }
    });
  }

  if (request.method === "POST" && pathname === "/account/login") {
    return handleAccountLogin(request, env, requestId);
  }

  if (request.method === "POST" && pathname === "/account/logout") {
    return redirectResponse("/account/login", requestId, {
      headers: {
        "Set-Cookie": serializeAccountSessionCookie(request, "", 0)
      }
    });
  }

  if (request.method === "GET" && pathname === "/account") {
    if (!(await isAccountAuthenticated(request, env))) {
      return redirectResponse("/account/login", requestId);
    }

    return htmlResponse(renderAccountAppHtml(env), {
      headers: {
        "X-Request-Id": requestId
      }
    });
  }

  if (!pathname.startsWith("/account/api/")) {
    throw notFound("接口不存在");
  }

  const user = await authenticateAccount(request, env);
  enforceSameOriginForUnsafeRequest(request);
  const url = new URL(request.url);

  if (request.method === "GET" && pathname === "/account/api/profile") {
    return handleAccountProfile(user, env, requestId);
  }

  if (request.method === "PATCH" && pathname === "/account/api/profile") {
    return handleUpdateAccountProfile(user, request, env, requestId);
  }

  if (request.method === "GET" && pathname === "/account/api/usage") {
    return handleAccountUsage(user, env, requestId);
  }

  if (request.method === "POST" && pathname === "/account/api/test") {
    return handleAccountTest(user, request, env, requestId);
  }

  if (request.method === "GET" && pathname === "/account/api/tasks") {
    return handleAccountTasks(user, url.searchParams, env, requestId);
  }

  if (request.method === "POST" && pathname === "/account/api/api-keys") {
    return handleCreateAccountApiKey(user, request, env, requestId);
  }

  const apiKeyMatch = pathname.match(/^\/account\/api\/api-keys\/([^/]+)$/);
  if (apiKeyMatch) {
    const apiKeyId = decodeURIComponent(apiKeyMatch[1]);
    if (request.method === "PATCH") {
      return handleUpdateAccountApiKey(user, apiKeyId, request, env, requestId);
    }
    if (request.method === "DELETE") {
      return handleDeleteAccountApiKey(user, apiKeyId, env, requestId);
    }
  }

  const apiKeyRevealMatch = pathname.match(/^\/account\/api\/api-keys\/([^/]+)\/reveal$/);
  if (request.method === "POST" && apiKeyRevealMatch) {
    return handleRevealAccountApiKey(user, decodeURIComponent(apiKeyRevealMatch[1]), request, env, requestId);
  }

  const taskDetailMatch = pathname.match(/^\/account\/api\/tasks\/([^/]+)$/);
  if (request.method === "GET" && taskDetailMatch) {
    return handleGetAccountTask(user, decodeURIComponent(taskDetailMatch[1]), env, requestId, request.url);
  }

  const taskCancelMatch = pathname.match(/^\/account\/api\/tasks\/([^/]+)\/cancel$/);
  if (request.method === "POST" && taskCancelMatch) {
    return handleCancelAccountTask(user, decodeURIComponent(taskCancelMatch[1]), env, requestId);
  }

  const fileMatch = pathname.match(/^\/account\/api\/files\/(.+)$/);
  if (request.method === "GET" && fileMatch) {
    return handleGetAccountFile(user, fileMatch[1], env, requestId, request.url);
  }

  throw notFound("接口不存在");
}

async function handleAccountLogin(request: Request, env: Env, requestId: string): Promise<Response> {
  try {
    const form = await request.formData();
    const email = String(form.get("email") || "").trim().toLowerCase();
    const accessToken = String(form.get("access_token") || "");

    if (!email || !email.includes("@")) {
      return renderLoginError(env, "请输入有效邮箱。", requestId, 400);
    }
    if (!(await verifyAccountAccessToken(accessToken, env))) {
      return renderLoginError(env, "用户中心访问口令不正确。", requestId, 401);
    }

    let user = await findAccountUser(env, email);
    if (!user) {
      user = await createAdminUser(env, {
        email,
        role: "member",
        status: "active"
      });
    }
    if (user.status !== "active") {
      return renderLoginError(env, "用户已被禁用。", requestId, 403);
    }

    const session = await createAccountSession(env, user.id);
    return redirectResponse("/account", requestId, {
      headers: {
        "Set-Cookie": serializeAccountSessionCookie(request, session, ACCOUNT_SESSION_TTL_SECONDS)
      }
    });
  } catch (error) {
    return renderLoginError(env, error instanceof Error ? error.message : "登录失败。", requestId, 500);
  }
}

async function handleAccountProfile(user: AdminUser, env: Env, requestId: string): Promise<Response> {
  const [apiKeys, usageRecords, tasks, config, settings] = await Promise.all([
    listUserApiKeys(env, user),
    listUsageRecords(env),
    listTasksByOrganization(env, user.organization_id, MAX_TASK_LIMIT),
    loadGatewayConfig(env),
    loadSiteSettings(env)
  ]);
  const userApiKeyIds = new Set(apiKeys.map((apiKey) => apiKey.id));
  const usage = summarizeUsage(usageRecords.filter((record) => record.organization_id === user.organization_id && userApiKeyIds.has(record.api_key_id)));
  const userTasks = tasks.slice(0, DEFAULT_TASK_LIMIT);
  // 首次使用（从未配置过）默认全部启用；一旦用户手动配置过则严格按白名单
  const enabledModels = normalizeEnabledModels(user.enabled_models);
  const kinds = resolveModelListKinds(settings);

  // 裸模型、模型组、聚合组按站点设置勾选的种类展示
  const models = buildAccountModels(config, kinds, enabledModels);

  return jsonResponse(
    {
      user: publicUser(user),
      api_keys: apiKeys.map(publicApiKey),
      usage,
      tasks: userTasks.map((task) => publicTaskSummary(task, config)),
      models,
      storage: {
        durable: Boolean(env.DB || env.AI_GATEWAY_KV),
        source: env.DB ? "D1" : env.AI_GATEWAY_KV ? "AI_GATEWAY_KV" : "memory"
      }
    },
    {
      headers: {
        "X-Request-Id": requestId
      }
    }
  );
}

async function handleUpdateAccountProfile(user: AdminUser, request: Request, env: Env, requestId: string): Promise<Response> {
  const body = await readJsonObject(request);
  if (body.name !== undefined) {
    user.name = optionalBodyString(body.name, "name");
  }
  if (body.nickname !== undefined) {
    user.nickname = optionalBodyString(body.nickname, "nickname");
  }
  if (body.enabled_models !== undefined) {
    user.enabled_models = normalizeEnabledModels(body.enabled_models);
  }
  user.updated_at = new Date().toISOString();
  await saveAdminUser(env, user);

  return jsonResponse(
    {
      user: publicUser(user)
    },
    {
      headers: {
        "X-Request-Id": requestId
      }
    }
  );
}

async function handleAccountUsage(user: AdminUser, env: Env, requestId: string): Promise<Response> {
  const [apiKeys, usageRecords] = await Promise.all([listUserApiKeys(env, user), listUsageRecords(env)]);
  const userApiKeyIds = new Set(apiKeys.map((apiKey) => apiKey.id));
  return jsonResponse(
    {
      usage: summarizeUsage(usageRecords.filter((record) => record.organization_id === user.organization_id && userApiKeyIds.has(record.api_key_id)))
    },
    {
      headers: {
        "X-Request-Id": requestId
      }
    }
  );
}

async function handleAccountTasks(user: AdminUser, searchParams: URLSearchParams, env: Env, requestId: string): Promise<Response> {
  const limit = normalizeTaskLimit(searchParams.get("limit"));
  const tasks = await listTasksByOrganization(env, user.organization_id, limit);
  const config = await loadGatewayConfig(env);

  return jsonResponse(
    {
      object: "list",
      data: tasks.map((task) => publicTaskSummary(task, config))
    },
    {
      headers: {
        "X-Request-Id": requestId
      }
    }
  );
}

async function handleCreateAccountApiKey(user: AdminUser, request: Request, env: Env, requestId: string): Promise<Response> {
  const body = await readJsonObject(request);
  const name = requireString(body.name || "默认密钥", "name").trim();
  const allowedModels = normalizeAllowedModels(body.allowed_models);
  const expiresAt = normalizeExpiresAt(body.expires_at);
  const storeOutput = normalizeApiKeyStoreOutput(body.store_output);
  const created = await createAdminApiKey(env, {
    organization_id: user.organization_id,
    user_id: user.id,
    name,
    allowed_models: allowedModels,
    expires_at: expiresAt,
    store_output: storeOutput
  });

  return jsonResponse(
    {
      api_key: publicApiKey(created.apiKey),
      secret: created.token,
      warning: "请立即复制保存，密钥明文只会显示一次。"
    },
    {
      status: 201,
      headers: {
        "X-Request-Id": requestId
      }
    }
  );
}

async function handleUpdateAccountApiKey(
  user: AdminUser,
  apiKeyId: string,
  request: Request,
  env: Env,
  requestId: string
): Promise<Response> {
  const apiKey = await requireOwnedApiKey(env, user, apiKeyId);
  const body = await readJsonObject(request);

  if (body.name !== undefined) {
    apiKey.name = requireString(body.name, "name").trim();
  }
  if (body.status !== undefined) {
    apiKey.status = normalizeApiKeyStatus(body.status);
  }
  if (body.allowed_models !== undefined) {
    apiKey.allowed_models = normalizeAllowedModels(body.allowed_models);
  }
  if (body.expires_at !== undefined) {
    apiKey.expires_at = normalizeExpiresAt(body.expires_at);
  }
  const storeOutput = normalizeApiKeyStoreOutput(body.store_output);
  if (storeOutput !== undefined) {
    apiKey.store_output = storeOutput;
  }
  apiKey.updated_at = new Date().toISOString();
  await saveAdminApiKey(env, apiKey);

  return jsonResponse(
    {
      api_key: publicApiKey(apiKey)
    },
    {
      headers: {
        "X-Request-Id": requestId
      }
    }
  );
}

async function handleDeleteAccountApiKey(user: AdminUser, apiKeyId: string, env: Env, requestId: string): Promise<Response> {
  const apiKey = await requireOwnedApiKey(env, user, apiKeyId);
  await deleteAdminApiKey(env, apiKey);

  return jsonResponse(
    {
      deleted: true,
      api_key_id: apiKey.id
    },
    {
      headers: {
        "X-Request-Id": requestId
      }
    }
  );
}

async function handleRevealAccountApiKey(
  user: AdminUser,
  apiKeyId: string,
  request: Request,
  env: Env,
  requestId: string
): Promise<Response> {
  const apiKey = await requireOwnedApiKey(env, user, apiKeyId);

  const body = await readJsonObject(request);
  const accessToken = requireString(body.access_token, "access_token");

  if (!(await verifyAccountAccessToken(accessToken, env))) {
    throw invalidRequest("访问口令不正确");
  }

  const token = await revealAdminApiKeyToken(env, apiKey);
  if (!token) {
    throw notFound("该密钥创建于旧版本，无法查看明文，请重新创建");
  }

  return jsonResponse(
    {
      api_key_id: apiKey.id,
      token
    },
    {
      headers: {
        "X-Request-Id": requestId
      }
    }
  );
}

async function handleGetAccountTask(
  user: AdminUser,
  taskId: string,
  env: Env,
  requestId: string,
  requestUrl?: string
): Promise<Response> {
  const task = await getTask(env, taskId);
  if (!task || task.organization_id !== user.organization_id) {
    throw notFound("任务不存在");
  }

  return jsonResponse(
    { task: await publicTaskFull(task, env, requestUrl) },
    {
      headers: { "X-Request-Id": requestId }
    }
  );
}

async function handleCancelAccountTask(user: AdminUser, taskId: string, env: Env, requestId: string): Promise<Response> {
  const task = await getTask(env, taskId);
  if (!task || task.organization_id !== user.organization_id) {
    throw notFound("任务不存在");
  }
  if (!isCancelableTask(task)) {
    throw conflict(`任务当前状态不可取消：${task.status}`);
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
    message: "Task canceled from account center"
  });
  await saveTask(env, task);

  const config = await loadGatewayConfig(env);
  return jsonResponse(
    {
      task: publicTaskSummary(task, config)
    },
    {
      headers: {
        "X-Request-Id": requestId
      }
    }
  );
}

async function handleGetAccountFile(
  user: AdminUser,
  rawObjectKey: string,
  env: Env,
  requestId: string,
  requestUrl?: string
): Promise<Response> {
  const objectKey = decodeAccountObjectKey(rawObjectKey, env, requestUrl);
  const taskId = objectKey.match(/^tasks\/([^/]+)\/[^/]+$/)?.[1];
  if (!taskId) {
    throw notFound("文件不存在");
  }

  const task = await getTask(env, taskId);
  if (!task || task.organization_id !== user.organization_id || !taskReferencesAccountObjectKey(task, objectKey, env, requestUrl)) {
    throw notFound("文件不存在");
  }
  if (task.output_expires_at && task.output_expires_at <= new Date().toISOString()) {
    throw notFound("文件不存在");
  }
  if (!env.FILES) {
    throw notFound("文件不存在");
  }

  const object = await env.FILES.get(objectKey);
  if (!object) {
    throw notFound("文件不存在");
  }

  const headers = new Headers({
    "Cache-Control": "private, max-age=300",
    "X-Request-Id": requestId
  });
  object.writeHttpMetadata(headers);
  headers.set("ETag", object.httpEtag);

  return new Response(object.body, { headers });
}

function decodeAccountObjectKey(value: string, env: Env, requestUrl?: string): string {
  try {
    const effectiveBaseUrl = env.FILES_PUBLIC_BASE_URL;
    const objectKey = normalizeStoredObjectKey(decodeURIComponent(value), effectiveBaseUrl, requestUrl);
    if (objectKey) {
      return objectKey;
    }
  } catch {
    // Fall through to the generic 404 below.
  }
  throw notFound("文件不存在");
}

async function handleAccountTest(user: AdminUser, request: Request, env: Env, requestId: string): Promise<Response> {
  const body = await readJsonObject(request);
  const modelName = requireString(body.model, "model");

  const [config, settings] = await Promise.all([loadGatewayConfig(env), loadSiteSettings(env)]);
  const resolved = resolvePublicModelAlias(config, modelName, {
    versionFallbackMode: resolveModelVersionFallbackMode(settings)
  });
  if (!resolved) {
    throw invalidRequest(`Unknown model: ${modelName}`, "model", "model_not_found");
  }
  const modelAlias = resolved.resolvedAlias;
  const model = findModel(config, modelAlias);
  if (!model) {
    throw invalidRequest(`Unknown model: ${modelName}`, "model", "model_not_found");
  }

  if (!isChatModality(model.modality)) {
    if (!isAsyncTaskModality(model.modality)) {
      throw invalidRequest(`该模态暂不支持在用户中心测试：${model.modality}`, "model");
    }
    return handleAccountAsyncTest(user, body, modelName, modelAlias, model, env, requestId, resolved);
  }

  const mode = typeof body.mode === "string" ? body.mode : "sync";
  if (mode !== "sync" && mode !== "stream") {
    throw invalidRequest("mode must be sync or stream", "mode");
  }
  const prompt = requireString(body.prompt, "prompt");
  const temperature = body.temperature || 0.7;
  const maxTokens = body.max_tokens || 1000;

  if (mode === "stream" && model.supports_stream === false) {
    throw invalidRequest(`Model does not support stream: ${modelName}`, "mode");
  }

  const route = selectRouteForResolved(model, resolved, mode === "stream");
  if (!route) {
    throw invalidRequest(`No active provider route for model: ${modelName}`);
  }

  const registry = createProviderRegistry(env);
  const plugin = registry.get(route.plugin_id);
  const adapter = plugin.createAdapter(env);
  if (!adapter.chatCompletions) {
    throw invalidRequest(`Provider plugin does not support chat completions: ${route.plugin_id}`);
  }

  const credential = resolveProviderCredential(env, route);
  
  const chatRequest = {
    model: modelName,
    messages: [{ role: "user", content: prompt }],
    temperature: temperature,
    max_tokens: maxTokens,
    stream: mode === "stream"
  };

  const routeRawName = routeRawModelName(route);
  const actualModelName = routeRawName || modelAlias;
  const exposedModelName = resolveExposedModelName(config, modelName, modelAlias, routeRawName);

  const startTime = Date.now();
  const response = await adapter.chatCompletions(chatRequest as any, {
    env,
    request_id: requestId,
    route,
    credential,
    signal: request.signal
  });

  // For stream mode, we need to collect the streamed data
  if (mode === "stream") {
    const chunks = [];
    const reader = response.body?.getReader();
    if (reader) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(new TextDecoder().decode(value));
        }
      } finally {
        reader.releaseLock();
      }
    }
    
    return jsonResponse(
      {
        mode: "stream",
        model: exposedModelName,
        actual_model: actualModelName,
        duration_ms: Date.now() - startTime,
        content: chunks.join("")
      },
      {
        headers: {
          "X-Request-Id": requestId
        }
      }
    );
  } else {
    // For sync mode, parse the JSON response
    const data = await response.json();
    return jsonResponse(
      {
        mode: "sync",
        model: exposedModelName,
        actual_model: actualModelName,
        duration_ms: Date.now() - startTime,
        response: data
      },
      {
        headers: {
          "X-Request-Id": requestId
        }
      }
    );
  }
}

async function handleAccountAsyncTest(
  user: AdminUser,
  body: Record<string, unknown>,
  modelName: string,
  modelAlias: string,
  model: ModelConfig,
  env: Env,
  requestId: string,
  resolved: ResolvedModel
): Promise<Response> {
  const route = selectRouteForResolved(model, resolved, false);
  if (!route) {
    throw invalidRequest(`No active provider route for model: ${modelName}`);
  }

  const input = normalizeTestTaskInput(body.input);
  const prompt = requireString(body.prompt ?? input.prompt, "prompt");
  const taskInput: Record<string, unknown> = {
    ...input,
    prompt
  };
  const now = new Date().toISOString();
  const task: AsyncTaskRecord = {
    id: createId("task"),
    object: "task",
    organization_id: user.organization_id,
    api_key_id: `account:${user.id}`,
    type: taskTypeForModality(model.modality),
    model: modelAlias,
    requested_model: modelName,
    upstream_id: route.upstream_id,
    plugin_id: route.plugin_id,
    provider_context: {
      upstream_model: route.provider_model,
      request_id: requestId,
      base_url: route.base_url,
      credential_id: route.credential_id,
      config: route.config,
      source: "account_test"
    },
    status: "queued",
    input: taskInput,
    store_output: body.store_output === true,
    storage_ttl_seconds: normalizeTestStorageTtl(body.storage_ttl_seconds),
    output_expires_at: null,
    metadata: {
      source: "account_test",
      user_id: user.id
    },
    created_at: now,
    updated_at: now
  };

  appendTaskEvent(task, {
    stage: "task.created",
    status: task.status,
    request_id: requestId,
    message: "Task created via account center test"
  });

  await saveTask(env, task);
  await enqueueAccountTestTask(env, task);

  const config = await loadGatewayConfig(env);
  const routeRawName = routeRawModelName(route);
  return jsonResponse(
    {
      mode: "async_task",
      model: resolveExposedModelName(config, modelName, modelAlias, routeRawName),
      actual_model: routeRawName || modelAlias,
      modality: model.modality,
      task: publicTaskSummary(task, config),
      input: taskInput
    },
    {
      status: 202,
      headers: {
        "X-Request-Id": requestId
      }
    }
  );
}

async function enqueueAccountTestTask(env: Env, task: AsyncTaskRecord): Promise<void> {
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
    await env.TASK_QUEUE.send({ task_id: task.id });
    appendTaskEvent(task, {
      stage: "queue.enqueued",
      status: task.status,
      message: "Task submitted to TASK_QUEUE"
    });
    task.updated_at = new Date().toISOString();
    await saveTask(env, task);
  } catch (err) {
    console.error(`[enqueueAccountTestTask] failed to enqueue task ${task.id}:`, err);
    appendTaskEvent(task, {
      stage: "queue.enqueue_failed",
      status: task.status,
      error: accountErrorMessage(err)
    });
    task.updated_at = new Date().toISOString();
    await saveTask(env, task);
    throw err;
  }
}

function normalizeTestTaskInput(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) {
    return {};
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw invalidRequest("input 必须是 JSON 对象", "input");
  }
  return { ...(value as Record<string, unknown>) };
}

function normalizeTestStorageTtl(value: unknown): number {
  if (value === undefined || value === null || value === "") {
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

function taskTypeForModality(modality: ModelConfig["modality"]): string {
  if (modality === "image_generation") return "image";
  if (modality === "video_generation") return "video";
  if (modality === "music_generation") return "music";
  if (modality === "file") return "file";
  return "chat";
}

function accountErrorMessage(err: unknown): string {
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

async function listUserApiKeys(env: Env, user: AdminUser): Promise<AdminApiKey[]> {
  return (await listAdminApiKeys(env))
    .filter((apiKey) => apiKey.user_id === user.id && apiKey.organization_id === user.organization_id)
    .sort((left, right) => right.created_at.localeCompare(left.created_at));
}

async function requireOwnedApiKey(env: Env, user: AdminUser, apiKeyId: string): Promise<AdminApiKey> {
  const apiKey = await getAdminApiKey(env, apiKeyId);
  if (!apiKey || apiKey.user_id !== user.id || apiKey.organization_id !== user.organization_id) {
    throw notFound("接口密钥不存在");
  }
  return apiKey;
}

async function isAccountAuthenticated(request: Request, env: Env): Promise<boolean> {
  try {
    await authenticateAccount(request, env);
    return true;
  } catch {
    return false;
  }
}

function publicUser(user: AdminUser): Record<string, unknown> {
  return {
    id: user.id,
    organization_id: user.organization_id,
    email: user.email,
    name: user.name || null,
    nickname: user.nickname || null,
    role: user.role,
    status: user.status,
    enabled_models: user.enabled_models || [],
    created_at: user.created_at,
    updated_at: user.updated_at
  };
}

function publicApiKey(apiKey: AdminApiKey): Record<string, unknown> {
  return {
    id: apiKey.id,
    organization_id: apiKey.organization_id,
    user_id: apiKey.user_id,
    name: apiKey.name,
    key_prefix: apiKey.key_prefix,
    allowed_models: apiKey.allowed_models || [],
    store_output: apiKey.store_output !== false,
    status: apiKey.status,
    expires_at: apiKey.expires_at || null,
    created_at: apiKey.created_at,
    updated_at: apiKey.updated_at,
    last_used_at: apiKey.last_used_at || null
  };
}

function publicTaskSummary(task: AsyncTaskRecord, config: GatewayConfig): Record<string, unknown> {
  const { model, actual_model } = resolveTaskModelNames(config, task);
  return {
    id: task.id,
    type: task.type,
    model,
    actual_model,
    status: task.status,
    upstream_id: task.upstream_id || null,
    plugin_id: task.plugin_id || null,
    provider_task_id: task.provider_task_id || null,
    cancelable: isCancelableTask(task),
    store_output: task.store_output,
    diagnostics: taskDiagnostics(task),
    last_event: lastTaskEvent(task),
    created_at: task.created_at,
    updated_at: task.updated_at,
    completed_at: task.completed_at || null,
    error: task.error || null
  };
}

async function publicTaskFull(task: AsyncTaskRecord, env: Env, requestUrl?: string): Promise<Record<string, unknown>> {
  // model：模型组别名 / 聚合组选中的具体模型或模型组名；actual_model：真实裸模型名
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

  return {
    id: task.id,
    object: task.object,
    type: task.type,
    model,
    actual_model: actualModel,
    status: task.status,
    upstream_id: task.upstream_id || null,
    plugin_id: task.plugin_id || null,
    provider_execution_mode: task.provider_execution_mode || null,
    provider_task_id: task.provider_task_id || null,
    input: task.input,
    output: await publicAccountTaskOutput(task.output, env, requestUrl) || null,
    store_output: task.store_output,
    storage_ttl_seconds: task.storage_ttl_seconds,
    output_expires_at: task.output_expires_at || null,
    callback_url: task.callback_url || null,
    metadata: task.metadata || null,
    error: task.error || null,
    diagnostics: taskDiagnostics(task),
    events: task.events || [],
    created_at: task.created_at,
    updated_at: task.updated_at,
    completed_at: task.completed_at || null
  };
}

async function publicAccountTaskOutput(
  output: AsyncTaskOutputItem[] | undefined,
  env: Env,
  requestUrl?: string
): Promise<AsyncTaskOutputItem[] | undefined> {
  const items = await publicTaskOutput(output, env, requestUrl);
  if (!items) {
    return items;
  }

  const settings = await loadSiteSettings(env);
  const effectiveBaseUrl = settings.files_public_base_url || env.FILES_PUBLIC_BASE_URL;

  return items.map((item) => {
    if ((item.source !== "r2" && item.stored !== true) || typeof item.url !== "string") {
      return item;
    }

    const objectKey = normalizeStoredObjectKey(item.url, effectiveBaseUrl, requestUrl);
    if (!objectKey) {
      return item;
    }

    return {
      ...item,
      url: buildAccountFileUrl(objectKey, requestUrl)
    };
  });
}

function buildAccountFileUrl(objectKey: string, requestUrl?: string): string {
  const path = `/account/api/files/${objectKey.split("/").map(encodeURIComponent).join("/")}`;
  if (!requestUrl) {
    return path;
  }
  try {
    return `${new URL(requestUrl).origin}${path}`;
  } catch {
    return path;
  }
}

function taskReferencesAccountObjectKey(task: AsyncTaskRecord, objectKey: string, env: Env, requestUrl?: string): boolean {
  const effectiveBaseUrl = env.FILES_PUBLIC_BASE_URL;
  return (task.output || []).some((item) => {
    if ((item.source !== "r2" && item.stored !== true) || typeof item.url !== "string") {
      return false;
    }
    return normalizeStoredObjectKey(item.url, effectiveBaseUrl, requestUrl) === objectKey;
  });
}

function summarizeUsage(records: UsageRecord[]): UsageSummary {
  const sortedRecords = records.sort((left, right) => right.created_at.localeCompare(left.created_at));
  const byModel = new Map<string, UsageSummary["by_model"][number]>();
  const summary: UsageSummary = {
    total_requests: sortedRecords.length,
    total_tokens: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    media_count: 0,
    cost: 0,
    by_model: [],
    recent: sortedRecords.slice(0, 50)
  };

  for (const record of sortedRecords) {
    summary.total_tokens += record.total_tokens;
    summary.prompt_tokens += record.prompt_tokens;
    summary.completion_tokens += record.completion_tokens;
    summary.media_count += record.media_count;
    summary.cost += record.cost;

    const model = byModel.get(record.model) || {
      model: record.model,
      requests: 0,
      total_tokens: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      media_count: 0,
      cost: 0
    };
    model.requests += 1;
    model.total_tokens += record.total_tokens;
    model.prompt_tokens += record.prompt_tokens;
    model.completion_tokens += record.completion_tokens;
    model.media_count += record.media_count;
    model.cost += record.cost;
    byModel.set(record.model, model);
  }

  summary.by_model = [...byModel.values()].sort((left, right) => right.requests - left.requests);
  return summary;
}

function normalizeAllowedModels(value: unknown): string[] | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw invalidRequest("allowed_models 必须是字符串数组", "allowed_models");
  }

  const models = value.map((item) => {
    if (typeof item !== "string" || item.trim() === "") {
      throw invalidRequest("allowed_models 必须是字符串数组", "allowed_models");
    }
    return item.trim();
  });
  return models.length > 0 ? [...new Set(models)] : undefined;
}

/** API Key 转存设置：仅接受布尔值；未传返回 undefined（创建时默认转存，更新时保持原值）。 */
function normalizeApiKeyStoreOutput(value: unknown): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw invalidRequest("store_output 必须是布尔值", "store_output");
  }
  return value;
}

/**
 * 用户自主启用的模型白名单。
 * - undefined / null 表示不限制（全部启用）
 * - 空数组表示全部弃用（一个有启用）
 * - 非空数组表示只启用列出的模型
 */
function normalizeEnabledModels(value: unknown): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw invalidRequest("enabled_models 必须是字符串数组", "enabled_models");
  }
  const models = value.map((item) => {
    if (typeof item !== "string" || item.trim() === "") {
      throw invalidRequest("enabled_models 必须是字符串数组", "enabled_models");
    }
    return item.trim();
  });
  return [...new Set(models)];
}

function normalizeExpiresAt(value: unknown): string | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw invalidRequest("expires_at 必须是字符串", "expires_at");
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw invalidRequest("expires_at 必须是有效日期", "expires_at");
  }
  return date.toISOString();
}

function normalizeApiKeyStatus(value: unknown): "active" | "disabled" {
  if (value === "active" || value === "disabled") {
    return value;
  }
  throw invalidRequest("接口密钥状态无效", "status");
}

function optionalBodyString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value !== "string") {
    throw invalidRequest(`${name} 必须是字符串`, name);
  }
  return value.trim();
}

function normalizeTaskLimit(value: string | null): number {
  if (!value) {
    return DEFAULT_TASK_LIMIT;
  }

  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_TASK_LIMIT;
  }

  return Math.min(Math.max(Math.trunc(parsed), 1), MAX_TASK_LIMIT);
}

function isCancelableTask(task: AsyncTaskRecord): boolean {
  return task.status === "queued" || task.status === "running";
}

function redirectResponse(location: string, requestId: string, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Location", location);
  headers.set("X-Request-Id", requestId);

  return new Response(null, {
    ...init,
    status: init.status || 302,
    headers
  });
}

export function serializeAccountSessionCookie(request: Request, value: string, maxAge: number): string {
  const attributes = [
    `${ACCOUNT_SESSION_COOKIE}=${value}`,
    "Path=/account",
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Lax"
  ];

  if (maxAge === 0) {
    attributes.push("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  }
  if (new URL(request.url).protocol === "https:") {
    attributes.push("Secure");
  }

  return attributes.join("; ");
}

function renderLoginError(env: Env, message: string, requestId: string, status: number): Response {
  return htmlResponse(renderAccountLoginHtml(env, message), {
    status,
    headers: {
      "X-Request-Id": requestId
    }
  });
}

function htmlResponse(html: string, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");

  return new Response(html, {
    ...init,
    headers
  });
}

function renderAccountLoginHtml(env: Env, errorMessage = ""): string {
  const configured = isAccountCenterConfigured(env);
  const errorHtml = errorMessage ? `<div class="alert">${escapeHtml(errorMessage)}</div>` : "";
  const setupHtml = configured
    ? ""
    : '<div class="alert">用户中心未配置访问口令。请先配置 USER_CENTER_TOKEN。</div>';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>登录 Teaven AI 用户中心</title>
  <link rel="stylesheet" href="https://cdn.bootcdn.net/ajax/libs/remixicon/4.6.0/remixicon.css">
  <style>
    :root { color-scheme: light; --bg: #f9fafb; --panel: #ffffff; --line: #e5e7eb; --text: #111827; --muted: #6b7280; --accent: #7c3aed; --accent-strong: #6d28d9; --danger: #dc2626; }
    html[data-theme="dark"] { color-scheme: dark; --bg: #0a0a0b; --panel: #141416; --line: #27272a; --text: #fafafa; --muted: #a1a1aa; --accent: #a78bfa; --accent-strong: #c4b5fd; --danger: #f87171; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; color: var(--text); background: var(--bg); -webkit-font-smoothing: antialiased; font-size: 14px; line-height: 1.5; transition: background 200ms ease, color 200ms ease; }
    .shell { width: min(100%, 400px); }
    .card { border: 1px solid var(--line); border-radius: 12px; padding: 32px; background: var(--panel); }
    .eyebrow { color: var(--muted); font-size: 11px; font-weight: 500; letter-spacing: 0.06em; text-transform: uppercase; }
    h1 { margin: 8px 0 0; font-size: 24px; letter-spacing: -0.02em; font-weight: 600; line-height: 1.2; }
    p { margin: 10px 0 0; color: var(--muted); line-height: 1.6; font-size: 14px; }
    form { display: grid; gap: 14px; margin-top: 24px; }
    label { color: var(--muted); font-size: 13px; font-weight: 500; display: grid; gap: 4px; }
    input, button { width: 100%; font: inherit; }
    input { color: var(--text); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; outline: none; padding: 8px 12px; font-size: 13px; transition: border-color 150ms ease; }
    input:focus { border-color: var(--accent); }
    button { border: 0; border-radius: 8px; color: #fff; background: var(--accent); cursor: pointer; font-weight: 500; font-size: 14px; padding: 10px 16px; min-height: 40px; transition: background 150ms ease; display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
    button:hover { background: var(--accent-strong); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .alert { margin-top: 16px; border: 1px solid var(--line); border-radius: 8px; background: #fef2f2; color: var(--danger); padding: 12px 14px; font-size: 13px; }
    html[data-theme="dark"] .alert { background: rgba(248, 113, 113, 0.1); }
    .theme-toggle { position: fixed; top: 16px; right: 16px; width: 36px; height: 36px; border-radius: 8px; border: 1px solid var(--line); background: var(--panel); cursor: pointer; display: grid; place-items: center; transition: background 150ms ease, border-color 150ms ease; }
    .theme-toggle:hover { background: var(--bg); border-color: var(--accent); }
    .theme-toggle i { font-size: 18px; color: var(--text); }
  </style>
</head>
<body>
  <main class="shell">
    <section class="card">
      <div class="eyebrow">Teaven AI Gateway</div>
      <h1>用户中心</h1>
      <p>使用邮箱和用户中心访问口令登录。首次登录会自动创建账户，然后你可以自助创建 API Key、查看用量和任务。</p>
      ${setupHtml}
      ${errorHtml}
      <form action="/account/login" method="post">
        <label for="email">邮箱</label>
        <input id="email" name="email" type="email" autocomplete="email" required autofocus>
        <label for="access_token">访问口令</label>
        <input id="access_token" name="access_token" type="password" autocomplete="current-password" required>
        <button type="submit" ${configured ? "" : "disabled"}><i class="ri-login-box-line"></i>进入用户中心</button>
      </form>
    </section>
  </main>
  <button class="theme-toggle" id="theme-toggle" type="button" aria-label="切换主题"><i class="ri-contrast-2-line"></i></button>
  <script>
    (function () {
      var stored = localStorage.getItem('teaven_account_theme');
      var theme = stored || (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
      applyTheme(theme);

      var toggle = document.getElementById('theme-toggle');
      if (toggle) toggle.addEventListener('click', function () {
        var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        applyTheme(next);
        localStorage.setItem('teaven_account_theme', next);
      });

      if (window.matchMedia) {
        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function (event) {
          if (localStorage.getItem('teaven_account_theme')) return;
          applyTheme(event.matches ? 'dark' : 'light');
        });
      }

      function applyTheme(next) {
        document.documentElement.setAttribute('data-theme', next);
      }
    })();
  </script>
</body>
</html>`;
}

function escapeHtml(value: unknown): string {
  return String(value === undefined || value === null ? "" : value)
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function renderAccountAppHtml(env: Env): string {
  const origin = env.API_ORIGIN || '';
  return String.raw`<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Teaven AI 用户中心</title>
  <link rel="stylesheet" href="https://cdn.bootcdn.net/ajax/libs/remixicon/4.6.0/remixicon.css">
  <style>
    :root {
      color-scheme: light;
      --bg: #f9fafb;
      --panel: #ffffff;
      --panel-strong: #ffffff;
      --panel-muted: #f3f4f6;
      --line: #e5e7eb;
      --line-strong: #d1d5db;
      --text: #111827;
      --muted: #6b7280;
      --muted-2: #9ca3af;
      --accent: #7c3aed;
      --accent-strong: #6d28d9;
      --accent-soft: #f5f3ff;
      --ok: #059669;
      --ok-soft: #ecfdf5;
      --warn: #d97706;
      --warn-soft: #fffbeb;
      --danger: #dc2626;
      --danger-soft: #fef2f2;
      --info: #2563eb;
      --info-soft: #eff6ff;
      --shadow: rgba(0, 0, 0, 0.04);
      --sidebar: 240px;
      --radius: 8px;
      --ease: cubic-bezier(0.4, 0, 0.2, 1);
    }

    html[data-theme="dark"] {
      color-scheme: dark;
      --bg: #0a0a0b;
      --panel: #141416;
      --panel-strong: #18181b;
      --panel-muted: #1c1c1f;
      --line: #27272a;
      --line-strong: #3f3f46;
      --text: #fafafa;
      --muted: #a1a1aa;
      --muted-2: #71717a;
      --accent: #a78bfa;
      --accent-strong: #c4b5fd;
      --accent-soft: rgba(167, 139, 250, 0.10);
      --ok: #34d399;
      --ok-soft: rgba(52, 211, 153, 0.10);
      --warn: #fbbf24;
      --warn-soft: rgba(251, 191, 36, 0.10);
      --danger: #f87171;
      --danger-soft: rgba(248, 113, 113, 0.10);
      --info: #60a5fa;
      --info-soft: rgba(96, 165, 250, 0.10);
      --shadow: rgba(0, 0, 0, 0.20);
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }
    html { scroll-behavior: smooth; }
    ::selection { background: var(--accent-soft); color: var(--accent); }
    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: var(--line-strong); border-radius: 3px; }
    body {
      min-height: 100vh;
      background: var(--bg);
      color: var(--text);
      transition: background 200ms var(--ease), color 200ms var(--ease);
      -webkit-font-smoothing: antialiased;
      font-size: 14px;
      line-height: 1.5;
    }
    button, input, select, textarea { font: inherit; }
    button {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      min-height: 34px; border: 1px solid var(--accent); border-radius: var(--radius);
      background: var(--accent); color: #fff; cursor: pointer;
      font-weight: 500; font-size: 13px; padding: 0 14px;
      transition: background 150ms var(--ease), border-color 150ms var(--ease);
    }
    button:hover { background: var(--accent-strong); border-color: var(--accent-strong); }
    button.secondary { background: var(--panel); color: var(--text); border: 1px solid var(--line); }
    button.secondary:hover { background: var(--panel-muted); border-color: var(--line-strong); }
    button.danger { background: var(--danger-soft); color: var(--danger); border-color: var(--danger-soft); }
    button.danger:hover { background: var(--danger); color: #fff; }
    button.compact { min-height: 28px; padding: 0 10px; font-size: 12px; }
    button:disabled { cursor: not-allowed; opacity: 0.5; }
    input, select, textarea {
      width: 100%; color: var(--text); background: var(--panel);
      border: 1px solid var(--line); border-radius: var(--radius);
      outline: none; padding: 8px 12px; font-size: 13px;
      transition: border-color 150ms var(--ease);
    }
    textarea { min-height: 80px; resize: vertical; font-size: 13px; line-height: 1.6; }
    input:focus, select:focus, textarea:focus { border-color: var(--accent); }
    a { color: inherit; text-decoration: none; }
    code { font-size: 12px; }

    /* Layout */
    .layout { display: grid; grid-template-columns: var(--sidebar) minmax(0, 1fr); min-height: 100vh; }
    .sidebar {
      position: sticky; top: 0; height: 100vh; padding: 16px 12px;
      background: var(--panel); border-right: 1px solid var(--line);
      display: flex; flex-direction: column; gap: 16px;
      overflow-y: auto;
    }
    .brand { display: flex; align-items: center; gap: 10px; padding: 8px 8px 16px; border-bottom: 1px solid var(--line); }
    .brand-mark {
      display: grid; width: 32px; height: 32px; place-items: center;
      flex: 0 0 auto; border-radius: var(--radius); color: #fff; background: var(--accent);
    }
    .brand-mark i { font-size: 16px; }
    .eyebrow { color: var(--muted-2); font-size: 11px; font-weight: 500; letter-spacing: 0.06em; text-transform: uppercase; }
    .brand h1 { margin: 2px 0 0; font-size: 15px; line-height: 1.2; letter-spacing: -0.02em; font-weight: 600; }
    .nav { display: grid; gap: 2px; }
    .nav a {
      color: var(--muted); display: flex; align-items: center; gap: 10px;
      min-height: 36px; padding: 0 10px; border-radius: 6px;
      font-size: 13px; font-weight: 500;
      transition: background 150ms var(--ease), color 150ms var(--ease);
    }
    .nav a i { font-size: 18px; }
    .nav a.active { color: var(--accent); background: var(--accent-soft); font-weight: 600; }
    .nav a:hover { color: var(--text); background: var(--panel-muted); }
    .nav a.active:hover { background: var(--accent-soft); }
    .sidebar-footer { margin-top: auto; display: grid; gap: 8px; }
    .sidebar-note { padding: 10px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel-muted); color: var(--muted); font-size: 12px; line-height: 1.5; }
    .sidebar-actions { display: grid; gap: 4px; padding-top: 8px; border-top: 1px solid var(--line); }
    .sidebar-actions button { font-size: 13px; justify-content: flex-start; }

    /* Content */
    .content { min-width: 0; padding: 24px 32px 48px; }
    .topbar {
      position: sticky; top: 0; z-index: 35;
      display: flex; gap: 12px; align-items: center;
      margin: -24px -32px 24px; padding: 12px 32px;
      border-bottom: 1px solid var(--line); background: var(--bg);
    }
    .topbar-left { display: flex; align-items: center; gap: 12px; flex-shrink: 0; }
    .topbar-info { flex: 1; min-width: 0; }
    .topbar h2 { margin: 0; font-size: 20px; letter-spacing: -0.02em; line-height: 1.2; font-weight: 600; }
    .subtitle { color: var(--muted); margin: 4px 0 0; font-size: 13px; line-height: 1.5; }
    .toolbar { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; flex-shrink: 0; }
    .mobile-menu {
      display: none;
      width: 36px; min-width: 36px; height: 36px; padding: 0;
      border-radius: var(--radius); font-size: 20px;
      justify-content: center; align-items: center;
    }

    /* Grid & Cards */
    .grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 16px; }
    .card {
      background: var(--panel); border: 1px solid var(--line);
      border-radius: var(--radius); padding: 20px;
      transition: border-color 150ms var(--ease);
    }
    .card:hover { border-color: var(--line-strong); }
    .span-12 { grid-column: span 12; }
    .span-8 { grid-column: span 8; }
    .span-6 { grid-column: span 6; }
    .span-4 { grid-column: span 4; }
    .card h3 { margin: 0 0 12px; font-size: 15px; letter-spacing: -0.01em; font-weight: 600; }
    .card-head { display: flex; justify-content: space-between; gap: 16px; align-items: flex-start; margin-bottom: 16px; }
    .card-head h3 { margin-bottom: 4px; }
    .copy-docs-btn { font-size: 13px; padding: 6px 14px; border-radius: var(--radius); border: 1px solid var(--line); background: var(--panel); color: var(--text); cursor: pointer; white-space: nowrap; transition: background .15s, border-color .15s; }
    .copy-docs-btn:hover { border-color: var(--accent); color: var(--accent); }
    .copy-docs-btn.copied { border-color: var(--ok); color: var(--ok); }

    /* Stats */
    .stat-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
    .stat { padding: 16px; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); }
    .stat:hover { border-color: var(--line-strong); }
    .stat strong { display: block; font-size: 28px; letter-spacing: -0.03em; font-weight: 700; color: var(--text); }
    .stat span, label { color: var(--muted); font-size: 12px; font-weight: 500; }

    .form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; align-items: end; }
    .form-grid label { display: grid; gap: 4px; }
    .full { grid-column: 1 / -1; }
    .stack { display: grid; gap: 10px; }
    .list { display: grid; gap: 10px; }
    #modelList { display: flex; flex-wrap: wrap; gap: 8px; }
    button.model-toggle { cursor: pointer; opacity: 0.55; }
    button.model-toggle.ok { opacity: 1; }
    button.model-toggle:hover { opacity: 0.85; border-color: var(--line-strong); }
    .item {
      display: grid; gap: 10px; min-width: 0; padding: 14px;
      background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius);
      transition: border-color 150ms var(--ease);
    }
    .item:hover { border-color: var(--line-strong); }
    .item header { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; }
    .entity-title { min-width: 0; }
    .entity-title strong { display: block; font-size: 14px; line-height: 1.4; font-weight: 600; word-break: break-word; }
    .entity-title code { word-break: break-all; }
    .entity-meta { display: grid; gap: 6px; }
    .entity-row { display: grid; grid-template-columns: 88px minmax(0, 1fr); gap: 8px; align-items: start; font-size: 13px; }
    .entity-row > span:first-child { color: var(--muted); font-size: 12px; font-weight: 500; }
    .entity-row code { word-break: break-all; }
    .entity-actions { padding-top: 2px; }
    .section { display: none; }
    .section.active { display: block; }

    /* Pills */
    .badge {
      display: inline-flex; align-items: center;
      border-radius: 999px; padding: 2px 8px;
      font-size: 12px; font-weight: 500; margin: 2px 4px 2px 0;
      color: var(--muted); background: var(--panel-muted); border: 1px solid var(--line);
    }
    .badge.ok { color: var(--ok); background: var(--ok-soft); border-color: transparent; }
    .badge.warn { color: var(--warn); background: var(--warn-soft); border-color: transparent; }
    .badge.danger { color: var(--danger); background: var(--danger-soft); border-color: transparent; }
    .badge.active { color: var(--ok); background: var(--ok-soft); border-color: transparent; }
    .badge.disabled { color: var(--danger); background: var(--danger-soft); border-color: transparent; }
    .badge.queued, .badge.running { color: var(--warn); background: var(--warn-soft); border-color: transparent; }
    .badge.failed { color: var(--danger); background: var(--danger-soft); border-color: transparent; }

    table { width: 100%; border-collapse: collapse; }
    th, td { border-bottom: 1px solid var(--line); padding: 10px 12px; text-align: left; vertical-align: top; font-size: 13px; }
    th { color: var(--muted); background: var(--panel-muted); font-size: 11px; letter-spacing: 0.05em; text-transform: uppercase; font-weight: 600; }
    tbody tr { transition: background 150ms var(--ease); }
    tbody tr:hover { background: var(--panel-muted); }
    code, pre { font-size: 12px; }
    pre { margin: 0; white-space: pre-wrap; word-break: break-word; }
    code { color: var(--accent); }
    .table-scroll { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); }
    .task-table { min-width: 720px; table-layout: fixed; }
    .task-table.summary { min-width: 620px; }
    .task-table code { word-break: break-all; }
    .task-events-scroll { margin-top: 4px; max-height: 240px; overflow: auto; border: 1px solid var(--line); border-radius: var(--radius); }
    .task-events-table { margin: 0; min-width: 760px; table-layout: fixed; }
    .task-events-table td { word-break: break-word; }
    .time-cell { white-space: nowrap; }

    .secret { display: none; margin-top: 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--accent-soft); padding: 14px; }
    .notice { color: var(--muted); border: 1px solid var(--line); border-radius: var(--radius); padding: 14px; background: var(--panel-muted); }
    .test-preview { display: grid; gap: 12px; }
    .test-task-card { border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); padding: 14px; }
    .test-task-card header { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; margin-bottom: 10px; }
    /* Test result panel */
    .field-hint { display: flex; justify-content: space-between; gap: 8px; color: var(--muted); font-size: 11px; margin-top: 4px; }
    .field-hint b { color: var(--text); font-weight: 600; }
    .btn-spinner { width: 14px; height: 14px; border: 2px solid rgba(255,255,255,0.45); border-top-color: #fff; border-radius: 50%; animation: test-spin 700ms linear infinite; }
    @keyframes test-spin { to { transform: rotate(360deg); } }
    .result-banner { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 20px; padding: 14px 16px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel-muted); }
    .result-banner.ok { border-color: var(--ok); background: var(--ok-soft); }
    .result-banner.fail { border-color: var(--danger); background: var(--danger-soft); }
    .result-banner.pending { border-color: var(--warn); background: var(--warn-soft); }
    .result-banner .rb-main { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .result-banner .rb-icon { display: grid; place-items: center; width: 32px; height: 32px; flex: 0 0 auto; border-radius: 50%; background: var(--panel); }
    .result-banner.ok .rb-icon { color: var(--ok); }
    .result-banner.fail .rb-icon { color: var(--danger); }
    .result-banner.pending .rb-icon { color: var(--warn); }
    .result-banner .rb-icon i { font-size: 18px; }
    .result-banner .rb-title { font-size: 14px; font-weight: 600; }
    .result-banner .rb-sub { margin-top: 2px; color: var(--muted); font-size: 12px; }
    .result-meta { display: flex; gap: 18px; margin-left: auto; }
    .result-meta > div { display: grid; gap: 2px; }
    .result-meta span { color: var(--muted); font-size: 11px; }
    .result-meta b { font-size: 14px; font-weight: 600; }
    .result-answer { border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); padding: 16px; }
    .result-answer h4 { display: flex; align-items: center; gap: 8px; margin: 0 0 10px; font-size: 12px; color: var(--muted); font-weight: 600; letter-spacing: 0.03em; }
    .result-answer .answer-text { margin: 0; white-space: pre-wrap; word-break: break-word; font-size: 14px; line-height: 1.75; }
    .result-answer .answer-text.is-error { color: var(--danger); }
    .result-raw { margin-top: 12px; }
    .result-raw summary { display: flex; align-items: center; gap: 6px; cursor: pointer; color: var(--muted); font-size: 12px; font-weight: 500; user-select: none; list-style: none; }
    .result-raw summary::-webkit-details-marker { display: none; }
    .result-raw summary:hover { color: var(--accent); }
    .result-raw summary i { font-size: 15px; transition: transform 150ms var(--ease); }
    .result-raw[open] summary i { transform: rotate(90deg); }
    .result-raw pre { margin-top: 10px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel-muted); padding: 14px; overflow: auto; max-height: 400px; font-size: 12px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; }
    .result-actions { display: flex; justify-content: flex-end; gap: 8px; }
    .image-preview-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; }
    .image-preview-card { overflow: hidden; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); transition: border-color 150ms var(--ease); }
    .image-preview-card:hover { border-color: var(--line-strong); }
    .image-preview-card img { display: block; width: 100%; aspect-ratio: 1; object-fit: cover; background: var(--panel-muted); }
    .image-preview-card footer { display: flex; justify-content: space-between; gap: 8px; align-items: center; padding: 10px; font-size: 12px; color: var(--muted); }
    .image-preview-card a { color: var(--accent); font-weight: 500; text-decoration: none; }
    .doc-block { display: grid; gap: 12px; }
    .doc-block p { margin: 0; color: var(--muted); line-height: 1.7; }
    .doc-list { margin: 0; padding-left: 18px; color: var(--muted); line-height: 1.8; }
    .code-card { overflow: auto; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel-muted); padding: 14px; }
    .checkbox-label { display: flex; align-items: center; gap: 8px; color: var(--text); font-size: 13px; font-weight: 500; cursor: pointer; }
    .checkbox-label input[type="checkbox"] { width: 16px; height: 16px; accent-color: var(--accent); cursor: pointer; margin: 0; }
    .key-features { margin-top: 4px; }
    .key-features .badge { font-size: 11px; }
    .key-hint { color: var(--muted); font-size: 11px; line-height: 1.6; margin-top: -6px; }
    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .actions { display: flex; gap: 6px; flex-wrap: wrap; }
    .image-param-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; align-items: end; }
    .image-param-grid .wide { grid-column: span 2; }
    .test-preview-card { border: 1px solid var(--line); border-radius: var(--radius); background: var(--accent-soft); padding: 12px; }
    .modal {
      position: fixed; inset: 0; z-index: 100;
      display: none; align-items: center; justify-content: center; padding: 24px;
    }
    .modal.open { display: flex; }
    .modal-backdrop { position: absolute; inset: 0; background: rgba(0, 0, 0, 0.5); }
    .modal-card {
      position: relative; width: min(860px, 100%);
      max-height: calc(100vh - 48px); overflow: auto;
      background: var(--panel); border: 1px solid var(--line);
      border-radius: 12px; box-shadow: 0 20px 60px rgba(0, 0, 0, 0.15);
      padding: 20px;
    }
    .modal-head { display: flex; justify-content: space-between; gap: 16px; align-items: flex-start; margin-bottom: 14px; }
    .modal-head h3 { margin: 4px 0 0; font-size: 18px; font-weight: 600; }
    .modal-body { display: grid; gap: 12px; }
    .key-modal-card { width: min(680px, 100%); }
    body.modal-open { overflow: hidden; }

    .mobile-backdrop { position: fixed; inset: 0; z-index: 38; display: none; background: rgba(0, 0, 0, 0.3); }
    .mobile-backdrop.open { display: block; }
    @media (max-width: 980px) {
      .layout { grid-template-columns: 1fr; }
      .sidebar {
        position: fixed; left: 0; top: 0;
        width: 260px; height: 100vh;
        transform: translateX(-100%);
        transition: transform 280ms var(--ease);
        box-shadow: none; z-index: 50;
      }
      .sidebar.open { transform: translateX(0); box-shadow: 4px 0 24px var(--shadow); }
      .mobile-menu { display: inline-flex; }
      .content { padding: 16px 16px 36px; }
      .topbar { margin: -16px -16px 16px; padding: 10px 16px; }
      .topbar h2 { font-size: 18px; }
      .stat-grid, .form-grid { grid-template-columns: 1fr; }
      .image-param-grid { grid-template-columns: 1fr; }
      .image-param-grid .wide { grid-column: span 1; }
      .card-head { display: grid; }
      .card-head button { width: 100%; }
      .entity-row { grid-template-columns: 1fr; gap: 4px; }
      .span-4, .span-6, .span-8, .span-12 { grid-column: span 12; }
      .modal { padding: 14px; }
      .modal-card { max-height: calc(100vh - 28px); padding: 16px; }
      .modal-head { display: grid; }
      .modal-head button { width: 100%; }
    }
    @media (max-width: 640px) {
      .content { padding: 12px 12px 32px; }
      .topbar { margin: -12px -12px 12px; padding: 10px 12px; gap: 8px; }
      .topbar-left { gap: 8px; }
      .topbar h2 { font-size: 16px; }
      .subtitle { font-size: 12px; }
      .toolbar { gap: 6px; }
      .grid { gap: 12px; }
      .card { padding: 14px; }
      .stat-grid { grid-template-columns: 1fr 1fr; gap: 8px; }
      .stat { padding: 12px; }
      .stat strong { font-size: 22px; }
      .card h3 { font-size: 14px; }
    }
    @media (max-width: 400px) {
      .stat-grid { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="mobile-backdrop" id="mobile-backdrop"></div>
  <div class="layout">
    <aside class="sidebar" id="sidebar">
      <div class="brand">
        <div class="brand-mark"><i class="ri-user-3-line"></i></div>
        <div>
          <div class="eyebrow">Teaven AI Gateway</div>
          <h1>用户中心</h1>
        </div>
      </div>
      <nav class="nav" id="nav">
         <a href="#dashboard" data-section="dashboard"><i class="ri-dashboard-3-line"></i><span>仪表盘</span></a>
         <a href="#profile" data-section="profile"><i class="ri-user-settings-line"></i><span>个人资料</span></a>
         <a href="#api-keys" data-section="api-keys"><i class="ri-key-2-line"></i><span>API Key</span></a>
         <a href="#models" data-section="models"><i class="ri-route-line"></i><span>可用模型</span></a>
         <a href="#test" data-section="test"><i class="ri-flask-line"></i><span>测试体验</span></a>
         <a href="#api-docs" data-section="api-docs"><i class="ri-book-open-line"></i><span>接口文档</span></a>
         <a href="#usage" data-section="usage"><i class="ri-bar-chart-box-line"></i><span>用量统计</span></a>
         <a href="#tasks" data-section="tasks"><i class="ri-time-line"></i><span>任务管理</span></a>
       </nav>
      <div class="sidebar-footer">
        <div class="sidebar-actions">
          <button id="theme-toggle" class="secondary" type="button"><i class="ri-moon-line" id="theme-icon"></i><span>切换主题</span></button>
          <form action="/account/logout" method="post" style="margin:0;"><button class="secondary" type="submit" style="width:100%;"><i class="ri-logout-box-r-line"></i><span>退出登录</span></button></form>
        </div>
      </div>
    </aside>
    <main class="content">
      <div class="topbar">
        <div class="topbar-left">
          <button id="mobile-menu" class="secondary mobile-menu" type="button" aria-label="打开导航"><i class="ri-menu-2-line"></i></button>
        </div>
        <div class="topbar-info">
          <h2 id="page-title">仪表盘</h2>
          <p class="subtitle"><span id="subtitle"></span> · <span id="status" role="status" aria-live="polite">正在载入账户信息...</span></p>
        </div>
        <div class="toolbar">
          <button id="refresh" class="secondary" type="button"><i class="ri-refresh-line"></i> 刷新</button>
        </div>
      </div>

      <section id="dashboard" class="section">
        <div class="grid">
          <div class="card span-12">
            <div class="stat-grid">
              <div class="stat"><span>API Key</span><strong id="statKeys">0</strong></div>
              <div class="stat"><span>请求数</span><strong id="statRequests">0</strong></div>
              <div class="stat"><span>Token</span><strong id="statTokens">0</strong></div>
              <div class="stat"><span>任务</span><strong id="statTasks">0</strong></div>
            </div>
          </div>

          <div class="card span-6">
            <div class="card-head"><h3>用量概览</h3></div>
            <div id="usageTable"></div>
          </div>

          <div class="card span-6">
            <div class="card-head"><h3>最近任务</h3></div>
            <div id="taskTable"></div>
          </div>
        </div>
      </section>

      <section id="profile" class="section">
        <div class="grid">
          <div class="card span-6">
            <div class="card-head"><h3>个人资料</h3></div>
            <form id="profileForm" class="form-grid">
              <label class="full">显示名称<input id="profileName" name="name" placeholder="可选"></label>
              <label class="full">邮箱<input id="profileEmail" readonly></label>
              <div class="full" id="profileMeta"></div>
              <button class="full" type="submit">保存资料</button>
            </form>
          </div>
        </div>
      </section>

      <section id="api-keys" class="section">
        <div class="grid">
          <div class="card span-12">
            <div class="card-head">
              <div>
                <h3>我的 API Key</h3>
                <p class="subtitle">创建、查看、禁用和删除用于调用 /v1 接口的密钥。</p>
              </div>
              <button id="openKeyModal" type="button">新建 API Key</button>
            </div>
            <div id="keyList" class="list"></div>
          </div>
        </div>
      </section>

      <section id="models" class="section">
         <div class="grid">
           <div class="card span-8">
             <div class="card-head"><h3>我的模型</h3>
                <p class="subtitle">点击标签启用或弃用模型。这里只列出管理员启用的模型；你的选择会立即影响接口与 API 调用。</p>
              </div>
             <div id="modelList" class="list"></div>
              <div id="modelSaveStatus" class="status" style="margin-top:8px;"></div>
           </div>
         </div>
       </section>

       <section id="test" class="section">
         <div class="grid">
           <div class="card span-12">
              <div class="card-head"><h3>模型测试</h3><p class="subtitle">文本直接返回，图片、视频、文件会创建异步任务，执行需对应 Provider 支持</p></div>
              <form id="testForm" class="form-grid">
                <label class="full">模型<select id="testModel" name="model" required></select></label>
                <div class="full row" id="testModelMeta"></div>
                <label class="full" id="testModeLabel">请求模式<select id="testMode" name="mode">
                  <option value="sync">同步</option>
                  <option value="stream">流式 (仅文本)</option>
                  <option value="task">异步任务</option>
                </select></label>
                
                <label class="full" id="testPromptLabel"><span id="testPromptTitle">提示词</span><textarea id="testPrompt" name="prompt" rows="4" placeholder="输入你的提示词或问题..." required></textarea><span class="field-hint"><span>支持文本描述；媒体类模型会作为任务提示提交</span><span id="testPromptCount">0 字</span></span></label>
                <label class="full" id="testInputJsonLabel" style="display:none;">输入参数 JSON<textarea id="testInputJson" rows="6" spellcheck="false" placeholder="{}"></textarea></label>
                <div class="full" id="testTaskOptions" style="display:none;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:end;">
                  <label class="checkbox-label"><input id="testStoreOutput" type="checkbox" checked><span>转存输出文件</span></label>
                  <label>存储 TTL 秒<input id="testStorageTtl" type="number" min="1" max="86400" step="1" value="86400"></label>
                </div>
                
                <label class="full checkbox-label" id="testAdvancedLabel"><input id="testAdvanced" type="checkbox"><span>高级参数</span></label>
                
                <div class="full" id="advancedParams" style="display:none;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:end;">
                 <label>温度 (Temperature)<input id="testTemperature" type="number" min="0" max="2" step="0.1" value="0.7" placeholder="0-2"></label>
                 <label>最大 Token<input id="testMaxTokens" type="number" min="1" step="1" value="1000" placeholder="最大生成 token 数"></label>
               </div>
               
               <div class="full row">
                 <button type="submit" id="testSubmit"><i class="ri-send-plane-2-line" id="testSubmitIcon"></i><span id="testSubmitText">发送测试</span></button>
                 <button type="button" class="secondary" id="testClear"><i class="ri-eraser-line"></i> 清空</button>
               </div>
             </form>
           </div>

           <div class="card span-12">
             <div class="card-head"><h3>测试结果</h3><div class="result-actions"><button type="button" class="secondary compact" id="testCopyResult" style="display:none;"><i class="ri-file-copy-line"></i> 复制结果</button></div></div>
              <div id="testResult" class="stack" style="display:none;">
                <div id="testBanner" class="result-banner"></div>
                <div id="testPreview" class="test-preview"></div>
                <div id="testAnswer" class="result-answer" style="display:none;">
                  <h4><i class="ri-chat-3-line"></i><span id="testAnswerTitle">模型回答</span></h4>
                  <pre id="testAnswerText" class="answer-text"></pre>
                </div>
                <details class="result-raw" id="testRaw"><summary><i class="ri-arrow-right-s-line"></i><span>查看原始响应 JSON</span></summary><pre id="testOutput"></pre></details>
             </div>
             <div id="testEmpty" class="notice">执行测试后将显示结果</div>
           </div>
         </div>
       </section>

      <section id="api-docs" class="section">
        <div class="grid">
          <div class="card span-12 doc-block">
            <div class="card-head"><h3>异步媒体、文件接口</h3><button id="copyApiDocs" type="button" class="copy-docs-btn" title="将下方所有接口文档复制为 Markdown">复制为 Markdown</button></div>
            <p>图片、视频、文件等非文本能力统一使用异步任务接口。创建任务会立即返回 <code>queued</code> 状态，后续通过任务查询接口轮询结果；如传入 <code>callback_url</code>，后台完成后可向该地址投递任务结果。图片模型建议优先使用平台标准参数，平台会按当前模型绑定的 Provider 自动转换为上游参数。</p>
            <div id="mediaModelDocs"></div>
          </div>

          <div class="card span-6 doc-block">
            <h3>鉴权</h3>
            <p>使用用户中心创建的 API Key 调用 <code>/v1</code> 接口。</p>
            <div class="code-card"><pre><code>Authorization: Bearer YOUR_API_KEY
Content-Type: application/json</code></pre></div>
            <p>重复提交保护可选传入 <code>Idempotency-Key</code> 请求头。</p>
          </div>

          <div class="card span-6 doc-block">
            <h3>任务状态</h3>
            <ul class="doc-list">
              <li><code>queued</code>：已入队，等待后台执行。</li>
              <li><code>running</code>：执行中。</li>
              <li><code>succeeded</code>：成功，查看 <code>output</code>。</li>
              <li><code>failed</code>：失败，查看 <code>error</code>。</li>
              <li><code>canceled</code> / <code>expired</code>：已取消或已过期。</li>
            </ul>
          </div>

          <div class="card span-12 doc-block">
            <div class="card-head"><h3>模型列表</h3></div>
            <p>获取当前 API Key 可访问的模型列表。返回每条模型的 <code>id</code>、<code>modality</code>（能力分类）、<code>input_types</code>（可接受的输入类型）、<code>output_types</code>（可产出的输出类型）、<code>architecture</code>（兼容 OpenRouter 的能力结构）、<code>input_price</code> / <code>output_price</code> / <code>cache_price</code>（输入、输出、缓存三档价格）、<code>price_unit</code>（计费单位）。支持按分类筛选：<code>llm</code>（LLM）、<code>embedding</code>（嵌入/向量）、<code>translation</code>（翻译）、<code>ocr</code>（OCR）、<code>image_generation</code>（图片生成）、<code>video_generation</code>（视频生成）、<code>music_generation</code>（音乐生成）、<code>asr</code>（语音识别）、<code>tts</code>（语音合成）、<code>file</code>（文件处理）。不传 <code>modality</code> 则返回全部模型。价格为 <code>null</code> 表示模型或分组未设定该项价格。</p>
            <div class="code-card"><pre><code id="listModelsExample"></code></pre></div>
            <table>
              <thead><tr><th>参数</th><th>类型</th><th>必填</th><th>说明</th></tr></thead>
              <tbody>
                <tr><td><code>modality</code></td><td>string</td><td>否</td><td>筛选模型能力分类：<code>llm</code>、<code>embedding</code>、<code>translation</code>、<code>ocr</code>、<code>image_generation</code>、<code>video_generation</code>、<code>music_generation</code>、<code>asr</code>、<code>tts</code>、<code>file</code>。</td></tr>
              </tbody>
            </table>
            <p style="margin-top:12px"><strong>响应字段：</strong></p>
            <table>
              <thead><tr><th>字段</th><th>类型</th><th>说明</th></tr></thead>
              <tbody>
                <tr><td><code>id</code></td><td>string</td><td>模型别名，用于调用时传入 <code>model</code> 参数。</td></tr>
                <tr><td><code>object</code></td><td>string</td><td>固定为 <code>model</code>。</td></tr>
                <tr><td><code>owned_by</code></td><td>string</td><td>固定为 <code>teaven</code>。</td></tr>
                <tr><td><code>modality</code></td><td>string</td><td>模型能力分类：<code>llm</code>、<code>embedding</code>、<code>translation</code>、<code>ocr</code>、<code>image_generation</code>、<code>video_generation</code>、<code>music_generation</code>、<code>asr</code>、<code>tts</code>、<code>file</code>。</td></tr>
                <tr><td><code>input_types</code></td><td>string[]</td><td>模型可接受的输入类型，可多选：<code>text</code>、<code>image</code>、<code>audio</code>、<code>video</code>、<code>file</code>。模型组取其成员并集。</td></tr>
                <tr><td><code>output_types</code></td><td>string[]</td><td>模型可产出的输出类型，可多选：<code>text</code>、<code>image</code>、<code>audio</code>、<code>video</code>、<code>file</code>。模型组取其成员并集。</td></tr>
                <tr><td><code>architecture</code></td><td>object</td><td>兼容 OpenRouter 的能力结构：<code>modality</code>（如 <code>text+image-&gt;text</code>）、<code>input_modalities</code>、<code>output_modalities</code>。</td></tr>
                <tr><td><code>input_price</code></td><td>string | null</td><td>输入价格（提示词 / 输入 Token），未设定时为 <code>null</code>。</td></tr>
                <tr><td><code>output_price</code></td><td>string | null</td><td>输出价格（生成内容 / 输出 Token），未设定时为 <code>null</code>。</td></tr>
                <tr><td><code>cache_price</code></td><td>string | null</td><td>缓存命中价格（缓存输入 Token），未设定时为 <code>null</code>。</td></tr>
                <tr><td><code>price_unit</code></td><td>string | null</td><td>三档价格共用的计费单位：<code>per_1m_tokens</code>（每百万 Token）、<code>per_call</code>（每次调用）或 <code>per_second</code>（每秒，适用于视频、音频等按时长计费的模型），未设定时为 <code>null</code>。</td></tr>
                <tr><td><code>price_timezone</code></td><td>string | null</td><td>时间段规则的计费时区（IANA 时区名，如 <code>Asia/Shanghai</code>），未设定时为 <code>null</code>（按默认时区解释）。</td></tr>
                <tr><td><code>price_time_rules</code></td><td>array | null</td><td>时间段价格规则：每项含 <code>start</code> / <code>end</code>（<code>HH:MM</code>，可跨午夜）、可选 <code>name</code> 与 <code>days</code>（1~7，1=周一），以及该时段的 <code>input_price</code> / <code>output_price</code> / <code>cache_price</code>；命中时段时按该时段单价标记价格，未设定时为 <code>null</code>。</td></tr>
                <tr><td><code>price_tiers</code></td><td>array | null</td><td>阶梯价格档位：每项含 <code>up_to</code>（含上限，最后一档可不填表示以上不封顶）与该档的 <code>input_price</code> / <code>output_price</code> / <code>cache_price</code>，按计费周期内用量落档取价；未设定时为 <code>null</code>。</td></tr>
              </tbody>
            </table>
          </div>

          <div class="card span-12 doc-block">
            <h3>创建生图任务</h3>
            <div class="code-card"><pre><code id="imageTaskExample"></code></pre></div>
          </div>

          <div class="card span-12 doc-block">
            <h3>创建视频任务</h3>
            <div class="code-card"><pre><code id="videoTaskExample"></code></pre></div>
          </div>

          <div class="card span-6 doc-block">
            <h3>查询任务</h3>
            <div class="code-card"><pre><code id="getTaskExample"></code></pre></div>
          </div>

          <div class="card span-6 doc-block">
            <h3>取消任务</h3>
            <div class="code-card"><pre><code id="cancelTaskExample"></code></pre></div>
          </div>

          <div class="card span-12 doc-block">
            <h3>创建任务字段</h3>
            <table>
              <thead><tr><th>字段</th><th>类型</th><th>说明</th></tr></thead>
              <tbody>
                <tr><td><code>type</code></td><td>string</td><td>任务类型，例如 <code>image</code>、<code>video</code>。</td></tr>
                <tr><td><code>model</code></td><td>string</td><td>模型别名，建议从“可用模型”或本页媒体模型列表选择。</td></tr>
                <tr><td><code>input</code></td><td>object</td><td>模型输入。图片模型推荐使用下方平台标准参数；视频、文件参数仍以具体模型和 Provider 支持为准。</td></tr>
                <tr><td><code>store_output</code></td><td>boolean</td><td>是否把结果文件转存到平台存储。未传时按 API Key 的转存设置执行（默认转存）；显式传入时以本参数为准。</td></tr>
                <tr><td><code>storage_ttl_seconds</code></td><td>integer</td><td>平台文件保留时间，默认且最大 <code>86400</code> 秒。</td></tr>
                <tr><td><code>callback_url</code></td><td>string</td><td>可选，任务完成后回调地址。</td></tr>
                <tr><td><code>metadata</code></td><td>object</td><td>可选，自定义业务元数据，会随任务记录返回。</td></tr>
              </tbody>
            </table>
          </div>

          <div class="card span-12 doc-block">
            <h3>图片 input 平台标准参数</h3>
            <p>推荐调用方使用 <code>image_count</code>、<code>steps</code>、<code>guidance_scale</code> 这类平台标准字段。旧字段 <code>n</code>、<code>num_inference_steps</code>、<code>cfg_scale</code> 继续兼容，但新接入建议使用标准字段。</p>
            <table>
              <thead><tr><th>字段</th><th>类型</th><th>默认值</th><th>说明</th></tr></thead>
              <tbody>
                <tr><td><code>prompt</code></td><td>string</td><td>必填</td><td>生图提示词。可放在任务顶层 <code>prompt</code>，也可放在 <code>input.prompt</code>。</td></tr>
                <tr><td><code>width</code></td><td>integer</td><td><code>1024</code></td><td>图片宽度（像素）。可通过 <code>/v1/models</code> 接口查询模型支持的尺寸。</td></tr>
                <tr><td><code>height</code></td><td>integer</td><td><code>1024</code></td><td>图片高度（像素）。可通过 <code>/v1/models</code> 接口查询模型支持的尺寸。</td></tr>
                <tr><td><code>image_count</code></td><td>integer</td><td><code>1</code></td><td>生成图片数量。兼容旧字段 <code>n</code>。</td></tr>
                <tr><td><code>steps</code></td><td>integer</td><td><code>30</code></td><td>迭代 / 采样步数。兼容旧字段 <code>num_inference_steps</code>。只有支持该能力的 Provider 才会生效。</td></tr>
                <tr><td><code>guidance_scale</code></td><td>number</td><td><code>1.0</code></td><td>提示词引导强度。兼容旧字段 <code>cfg_scale</code>。只有支持该能力的 Provider 才会生效。</td></tr>
                <tr><td><code>negative_prompt</code></td><td>string</td><td><code>""</code></td><td>反向提示词。只有支持该能力的 Provider 才会生效。</td></tr>
                <tr><td><code>seed</code></td><td>integer</td><td>无</td><td>随机种子，用于尽量复现结果，具体范围由上游决定。</td></tr>
                <tr><td><code>response_format</code></td><td>string</td><td><code>url</code></td><td>图片返回格式，常见值为 <code>url</code> 或 <code>b64_json</code>，具体支持由 Provider 决定。</td></tr>
                <tr><td><code>quality</code></td><td>string</td><td>无</td><td>图片质量，主要用于 OpenAI 兼容类生图模型，取值由上游决定。</td></tr>
                <tr><td><code>style</code></td><td>string</td><td>无</td><td>图片风格，主要用于 OpenAI 兼容类生图模型，取值由上游决定。</td></tr>
                <tr><td><code>provider_params</code></td><td>object</td><td>无</td><td>Provider 原生参数透传区。只有当标准字段不足以表达某个上游私有参数时使用。</td></tr>
              </tbody>
            </table>
          </div>

          <div class="card span-12 doc-block">
            <h3>Provider 参数映射</h3>
            <p>不同上游的原生参数名不一致。平台会优先读取标准字段，再兼容旧字段，最后读取 <code>provider_params</code> 中的原生字段。</p>
            <table>
              <thead><tr><th>平台字段</th><th><code>moark-async</code> 上游字段</th><th><code>openai-compatible</code> 上游字段</th></tr></thead>
              <tbody>
                <tr><td><code>prompt</code></td><td><code>prompt</code></td><td><code>prompt</code></td></tr>
                <tr><td><code>width</code></td><td><code>width</code></td><td><code>size</code>（格式：<code>{width}x{height}</code>）</td></tr>
                <tr><td><code>height</code></td><td><code>height</code></td><td><code>size</code>（格式：<code>{width}x{height}</code>）</td></tr>
                <tr><td><code>image_count</code> / <code>n</code></td><td><code>num_images_per_prompt</code></td><td><code>n</code></td></tr>
                <tr><td><code>steps</code> / <code>num_inference_steps</code></td><td><code>num_inference_steps</code></td><td>非 OpenAI 标准字段；如上游兼容实现支持，可放入 <code>provider_params</code></td></tr>
                <tr><td><code>guidance_scale</code> / <code>cfg_scale</code></td><td><code>cfg_scale</code></td><td>非 OpenAI 标准字段；如上游兼容实现支持，可放入 <code>provider_params</code></td></tr>
                <tr><td><code>negative_prompt</code></td><td><code>negative_prompt</code></td><td>非 OpenAI 标准字段；如上游兼容实现支持，可放入 <code>provider_params</code></td></tr>
                <tr><td><code>seed</code></td><td><code>seed</code></td><td>非 OpenAI 标准字段；如上游兼容实现支持，可放入 <code>provider_params</code></td></tr>
                <tr><td><code>response_format</code></td><td>当前不映射</td><td><code>response_format</code></td></tr>
                <tr><td><code>quality</code></td><td>当前不映射</td><td><code>quality</code></td></tr>
                <tr><td><code>style</code></td><td>当前不映射</td><td><code>style</code></td></tr>
              </tbody>
            </table>
            <p><code>provider_params</code> 示例：</p>
            <div class="code-card"><pre><code>{
  "provider_params": {
    "lora_weights": ["style_xxx"],
    "custom_option": true
  }
}</code></pre></div>
          </div>
        </div>
      </section>

      <section id="usage" class="section">
        <div class="grid">
          <div class="card span-12">
            <div class="card-head"><h3>用量统计</h3></div>
            <div id="usageDetail"></div>
          </div>
        </div>
      </section>

      <section id="tasks" class="section">
        <div class="grid">
          <div class="card span-12">
            <div class="card-head"><h3>任务列表</h3></div>
            <div id="taskDetail"></div>
          </div>
        </div>
      </section>
    </main>
  </div>

  <div id="key-modal" class="modal" aria-hidden="true">
    <div class="modal-backdrop" data-key-modal-close></div>
    <section class="modal-card key-modal-card" role="dialog" aria-modal="true" aria-labelledby="key-modal-title">
      <div class="modal-head">
        <div>
          <div class="eyebrow">API Key</div>
          <h3 id="key-modal-title">新建 API Key</h3>
        </div>
        <button class="secondary compact" type="button" data-key-modal-close>关闭</button>
      </div>
      <form id="keyForm" class="form-grid">
        <label class="full">名称<input id="keyName" name="name" value="默认密钥" required></label>
        <label class="full" id="expiresLabel" style="opacity:0.45;">过期时间<input id="keyExpires" name="expires_at" type="datetime-local" disabled></label>
        <div class="full row"><label class="checkbox-label"><input id="keyPermanent" type="checkbox" checked><span>永不过期</span></label></div>
        <div class="full row"><label class="checkbox-label"><input id="keyAllModels" type="checkbox" checked><span>不限模型</span></label></div>
        <label class="full" id="modelsLabel" style="opacity:0.45;">指定模型<select id="keyModels" name="allowed_models" multiple size="4" disabled></select></label>
        <div class="full row"><label class="checkbox-label"><input id="keyStoreOutput" type="checkbox" checked><span>转存输出文件</span></label></div>
        <div class="full key-hint">开启后，图片、视频等上游结果会转存到平台并返回平台链接；关闭则直接返回上游链接，省去转存耗时。请求中显式指定的存储参数仍然优先。</div>
        <div class="full row key-features"><span class="badge ok">用量：不限</span><span class="badge ok" id="expiresBadge">过期：永不</span><span class="badge ok" id="modelsBadge">模型：全部</span><span class="badge ok" id="storeOutputBadge">转存：开启</span></div>
        <button type="submit" id="keySubmit">创建密钥</button>
      </form>
      <div id="secretBox" class="secret"></div>
    </section>
  </div>

  <div id="task-modal" class="modal" aria-hidden="true">
    <div class="modal-backdrop" data-task-modal-close></div>
    <section class="modal-card" role="dialog" aria-modal="true" aria-labelledby="task-modal-title">
      <div class="modal-head">
        <div>
          <div class="eyebrow">Task Detail</div>
          <h3 id="task-modal-title">任务详情</h3>
        </div>
        <button class="secondary compact" type="button" data-task-modal-close>关闭</button>
      </div>
      <div id="task-modal-body" class="modal-body">
        <div class="notice">选择任务后显示详情。</div>
      </div>
    </section>
  </div>

  <script>window.__APP_ORIGIN__ = ${JSON.stringify(origin)};</script>
  <script>
    let state = null;
    let lastAutoRefreshAt = Date.now();
    let activeTestTaskPoll = null;
    let activeTestTaskId = null;
    let testController = null;
    let lastFocused = null;
    let taskDetailRequestSeq = 0;
    let actionInFlight = false;
    let profileDirty = false;
    let activeSectionId = null;
    let editingKeyId = null;
    const $ = (selector) => document.querySelector(selector);
    const fmt = new Intl.NumberFormat('zh-CN');
    const pageTitles = { dashboard: '仪表盘', profile: '个人资料', 'api-keys': 'API Key', models: '可用模型', test: '测试体验', 'api-docs': '接口文档', usage: '用量统计', tasks: '任务管理' };
    const MODALITY_LABELS = ${JSON.stringify(MODALITY_LABELS)};
    const MEDIA_TYPE_LABELS = ${JSON.stringify(MEDIA_TYPE_LABELS)};
    const CHAT_MODALITIES = ['llm', 'translation', 'ocr'];
    const keyModal = $('#key-modal');
    const taskModal = $('#task-modal');
    const taskModalTitle = $('#task-modal-title');
    const taskModalBody = $('#task-modal-body');

    async function api(path, options = {}) {
      const response = await fetch(path, {
        ...options,
        signal: options.signal,
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
      });
      const data = await response.json().catch(() => ({}));
      if (response.status === 401) {
        location.assign('/account/login');
        throw new Error('登录已过期，请重新登录');
      }
      if (!response.ok) throw new Error(data.error?.message || '请求失败');
      return data;
    }

    // 写操作统一包装：同一时间只允许一个写请求，按钮在请求期间禁用，失败时在状态栏提示。
    async function runAction(button, fn) {
      if (actionInFlight) return;
      actionInFlight = true;
      if (button) button.disabled = true;
      try {
        await fn();
      } catch (error) {
        $('#status').textContent = error && error.message ? error.message : String(error);
      } finally {
        actionInFlight = false;
        if (button && document.contains(button)) button.disabled = false;
      }
    }

    async function load() {
      state = await api('/account/api/profile');
      render();
    }

    function refreshAfterTabSwitch() {
      if (document.visibilityState !== 'visible') return;
      // 用户正在表单里输入时跳过自动刷新，避免输入被重绘覆盖
      const active = document.activeElement;
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT')) return;
      if (actionInFlight || document.querySelector('.modal.open')) return;
      const now = Date.now();
      if (now - lastAutoRefreshAt < 1000) return;
      lastAutoRefreshAt = now;
      $('#status').textContent = '正在自动刷新...';
      load()
        .then(() => { $('#status').textContent = '已自动刷新'; })
        .catch((error) => { $('#status').textContent = error.message || String(error); });
    }

    function render() {
       const user = state.user;
        $('#subtitle').textContent = user.name ? user.name + ' · ' + user.email : user.email;
        $('#status').textContent = '数据已更新';
        // 未保存的昵称输入在自动刷新、密钥操作等触发的重绘中保留，避免被服务端旧值覆盖
        if (!profileDirty) {
          if (document.activeElement !== $('#profileName')) $('#profileName').value = user.name || '';
          $('#profileEmail').value = user.email || '';
        }
        $('#profileMeta').innerHTML = '<div class="entity-row"><span>用户 ID</span><code>' + escapeHtml(user.id) + '</code></div><div class="entity-row"><span>组织 ID</span><code>' + escapeHtml(user.organization_id) + '</code></div><div class="entity-row"><span>角色</span><span>' + escapeHtml(user.role) + '</span></div><div class="entity-row"><span>存储</span><span>' + escapeHtml(state.storage.source) + '</span></div>';
       $('#statKeys').textContent = fmt.format(state.api_keys.length);
       $('#statRequests').textContent = fmt.format(state.usage.total_requests);
       $('#statTokens').textContent = fmt.format(state.usage.total_tokens);
       $('#statTasks').textContent = fmt.format(state.tasks.length);
       renderModels();
       renderTestModels();
       renderKeys();
       renderUsage();
       renderTasks();
       renderApiDocs();
       renderUsageDetail();
       renderTaskDetail();
     }

     function renderModels() {
        $('#keyModels').innerHTML = state.models.map((model) => '<option value="' + escapeHtml(model.id) + '">' + escapeHtml(model.id) + ' · ' + escapeHtml(modalityText(model.modality)) + '</option>').join('');
        $('#modelList').innerHTML = state.models.length ? state.models.map((model) => {
           var enabled = model.enabled !== false;
           return '<button type="button" class="badge model-toggle ' + (enabled ? 'ok' : '') + '" data-model-toggle="' + escapeHtml(model.id) + '" title="点击' + (enabled ? '弃用' : '启用') + '">' + escapeHtml(model.id) + ' · ' + escapeHtml(modalityText(model.modality)) + ' · 输入 ' + escapeHtml(mediaTypesText(model.input_types)) + ' → 输出 ' + escapeHtml(mediaTypesText(model.output_types)) + (model.reasoning_type === 'reasoning' ? ' · 思考链' : '') + ' · ' + (enabled ? '已启用' : '已弃用') + '</button>';
         }).join('') : '<div class="notice">暂无管理员启用的模型。</div>';
      }

      function renderTestModels() {
        const models = state.models;
        const currentModel = $('#testModel').value;
        if (models.length === 0) {
          $('#testForm').style.display = 'none';
          $('#testModel').innerHTML = '';
          $('#testEmpty').textContent = '暂无可测试模型。';
          return;
        }
        $('#testForm').style.display = 'block';
        $('#testModel').innerHTML = models.map((model) => '<option value="' + escapeHtml(model.id) + '">' + escapeHtml(model.id) + ' · ' + escapeHtml(modalityText(model.modality)) + '</option>').join('');
        if (currentModel && models.some((model) => model.id === currentModel)) {
          $('#testModel').value = currentModel;
        }
        $('#testEmpty').textContent = '执行测试后将显示结果';
        updateTestFormForModel();
      }

      function updateTestFormForModel() {
        const model = selectedTestModel();
        if (!model) return;
        const isText = CHAT_MODALITIES.indexOf(model.modality) !== -1;
        const streamOption = $('#testMode').querySelector('option[value="stream"]');
        const taskOption = $('#testMode').querySelector('option[value="task"]');
        if (streamOption) streamOption.disabled = !model.supports_stream;
        if (taskOption) taskOption.disabled = isText;
        var imageModeBadge = (model.modality === 'image_generation' && model.image_mode) ? '<span class="badge">' + escapeHtml(imageModeText(model.image_mode)) + '</span>' : '';
        var inputMeta = '<span class="badge">输入：' + escapeHtml(mediaTypesText(model.input_types)) + '</span>';
        var outputMeta = '<span class="badge">输出：' + escapeHtml(mediaTypesText(model.output_types)) + '</span>';
        var priceMeta = '<span class="badge">价格：' + escapeHtml(pricesText(model.prices)) + '</span>';
        $('#testModelMeta').innerHTML = '<span class="badge ok">' + escapeHtml(modalityText(model.modality)) + '</span>' + inputMeta + outputMeta + priceMeta + imageModeBadge + '<span class="badge ' + (isText && model.supports_stream ? 'ok' : '') + '">流式：' + (isText && model.supports_stream ? '支持' : '不适用') + '</span><span class="badge ' + (!isText && model.supports_async ? 'ok' : '') + '">异步：' + (!isText && model.supports_async ? '支持' : (isText ? '不适用' : '未声明')) + '</span>';
        $('#testModeLabel').style.display = isText ? 'block' : 'none';
        $('#testInputJsonLabel').style.display = isText ? 'none' : 'block';
        $('#testTaskOptions').style.display = isText ? 'none' : 'grid';
        $('#testAdvancedLabel').style.display = isText ? 'flex' : 'none';
        $('#advancedParams').style.display = isText && $('#testAdvanced').checked ? 'grid' : 'none';
        $('#testPromptTitle').textContent = isText ? '提示词' : '提示词/任务说明';
        $('#testPrompt').placeholder = isText ? '输入你的提示词或问题...' : testPromptPlaceholder(model.modality);
        if (isText) {
          if ($('#testMode').value === 'task' || ($('#testMode').value === 'stream' && !model.supports_stream)) $('#testMode').value = 'sync';
          return;
        }
        $('#testMode').value = 'task';
        $('#testInputJson').placeholder = testInputPlaceholder(model.modality);
        if (!$('#testInputJson').value.trim()) {
          $('#testInputJson').value = JSON.stringify(defaultTestInput(model.modality), null, 2);
        }
      }

      function selectedTestModel() {
        if (!state) return null;
        const selected = $('#testModel').value;
        return state.models.find((model) => model.id === selected) || state.models[0] || null;
      }

      function modalityText(value) {
        return MODALITY_LABELS[value] || value || '未知';
      }

      function mediaTypesText(values) {
        return Array.isArray(values) && values.length ? values.map((value) => MEDIA_TYPE_LABELS[value] || value).join(' / ') : '未配置';
      }

      function pricesText(prices) {
        if (!prices) return '未配置';
        var unit = prices.price_unit === 'per_call' ? ' 元 / 次' : prices.price_unit === 'per_second' ? ' 元 / 秒' : ' 元 / 1M Token';
        var parts = [];
        if (prices.input_price) parts.push('输入 ' + prices.input_price);
        if (prices.output_price) parts.push('输出 ' + prices.output_price);
        if (prices.cache_price) parts.push('缓存 ' + prices.cache_price);
        var text = parts.length ? parts.join(' / ') + unit : '未配置';
        var extra = [];
        if (Array.isArray(prices.price_time_rules) && prices.price_time_rules.length) extra.push('时间段 ' + prices.price_time_rules.length + ' 条');
        if (Array.isArray(prices.price_tiers) && prices.price_tiers.length) extra.push('阶梯 ' + prices.price_tiers.length + ' 档');
        return text + (extra.length ? '（' + extra.join('、') + '）' : '');
      }

      function imageModeText(value) {
        if (value === 'text-to-image') return '文生图';
        if (value === 'image-to-image') return '图生图';
        if (value === 'both') return '文生图 + 图生图';
        return value || '未设置';
      }

      function statusText(status) {
        if (status === 'queued') return '排队中';
        if (status === 'running') return '运行中';
        if (status === 'succeeded') return '成功';
        if (status === 'failed') return '失败';
        if (status === 'canceled') return '已取消';
        if (status === 'expired') return '已过期';
        if (status === 'active') return '启用';
        if (status === 'disabled') return '停用';
        if (status === 'hidden') return '隐藏';
        if (status === 'degraded') return '降级';
        return status;
      }

      function providerStatusText(status) {
        if (!status) return '-';
        const normalized = String(status).trim().toLowerCase().replace(/[\s-]+/g, '_');
        const text = statusText(normalized);
        if (text !== normalized) return text;
        const map = {
          new: '新建',
          created: '已创建',
          accepted: '已接收',
          submitted: '已提交',
          scheduled: '已调度',
          waiting: '等待中',
          wait: '等待中',
          pending_review: '等待审核',
          queue: '排队中',
          queued: '排队中',
          pending: '等待中',
          starting: '启动中',
          started: '已启动',
          init: '初始化中',
          initializing: '初始化中',
          in_progress: '进行中',
          processing: '处理中',
          process: '处理中',
          generating: '生成中',
          rendering: '渲染中',
          uploading: '上传中',
          storing: '存储中',
          delivering: '投递中',
          retry: '重试中',
          retrying: '重试中',
          done: '已完成',
          finished: '已完成',
          finish: '已完成',
          completed: '已完成',
          complete: '已完成',
          success: '成功',
          successful: '成功',
          failure: '失败',
          failed: '失败',
          error: '错误',
          errored: '错误',
          http_error: 'HTTP 错误',
          request_error: '请求错误',
          api_error: '接口错误',
          upstream_error: '上游错误',
          bad_request: '请求参数错误',
          invalid: '无效',
          unauthorized: '未授权',
          forbidden: '禁止访问',
          not_found: '未找到',
          rate_limited: '已限流',
          throttled: '已限流',
          internal_error: '内部错误',
          server_error: '服务端错误',
          service_unavailable: '服务不可用',
          rejected: '已拒绝',
          blocked: '已阻塞',
          denied: '已拒绝',
          cancelled: '已取消',
          canceled: '已取消',
          cancel: '已取消',
          canceling: '取消中',
          cancelling: '取消中',
          timeout: '超时',
          timed_out: '已超时',
          timeouted: '已超时',
          expired: '已过期',
          ok: '正常',
          warning: '警告',
          degraded: '降级'
        };
        return map[normalized] || '未知状态：' + status;
      }

      function stageText(stage) {
        const map = {
          'task.created': '任务创建',
          'queue.enqueued': '任务入队',
          'processor.started': '开始处理',
          'upstream.create.started': '上游创建开始',
          'upstream.create.succeeded': '上游创建成功',
          'upstream.create.failed': '上游创建失败',
          'upstream.create.error': '上游创建错误',
          'upstream.create.completed_sync': '上游同步完成',
          'queue.reenqueued': '重新入队',
          'queue.unavailable': '队列不可用',
          'queue.enqueue_failed': '入队失败',
          'queue.reenqueue_failed': '重新入队失败',
          'poll.started': '轮询开始',
          'poll.result': '轮询结果',
          'poll.error': '轮询错误',
          'task.succeeded': '任务成功',
          'task.failed': '任务失败',
          'task.canceled': '任务取消',
          'task.expired': '任务过期',
          'output.store.started': '输出存储开始',
          'output.store.completed': '输出存储完成',
          'callback.deliver_started': '回调投递开始',
          'callback.delivered': '回调投递成功',
          'callback.delivery_failed': '回调投递失败',
        };
        return map[stage] || stage;
      }

      function testPromptPlaceholder(modality) {
        if (modality === 'image_generation') return '描述你想生成的图片，例如：一只猫坐在云端...';
        if (modality === 'video_generation') return '描述你想生成的视频，例如：海面日出，电影感镜头推进...';
        if (modality === 'music_generation') return '描述你想生成的音乐，例如：轻松的钢琴独奏...';
        if (modality === 'file') return '描述文件处理目标，例如：提取要点并生成摘要...';
        return '输入任务说明...';
      }

      function defaultTestInput(modality) {
        if (modality === 'image_generation') return { width: 1024, height: 1024, image_count: 1, steps: 30, guidance_scale: 1, negative_prompt: '', response_format: 'url' };
        if (modality === 'video_generation') return { duration: 5, width: 1280, height: 720, fps: 24 };
        if (modality === 'music_generation') return { duration: 30 };
        if (modality === 'file') return { file_url: 'https://example.com/input.pdf' };
        return {};
      }

      function testInputPlaceholder(modality) {
        return JSON.stringify(defaultTestInput(modality), null, 2);
      }

      function parseTestInputJson() {
        const raw = $('#testInputJson').value.trim();
        if (!raw) return {};
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (error) {
          throw new Error('输入参数 JSON 格式不正确');
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('输入参数 JSON 必须是对象');
        }
        return parsed;
      }

      function clearTestTaskPoll() {
        if (activeTestTaskPoll) {
          clearTimeout(activeTestTaskPoll);
          activeTestTaskPoll = null;
        }
        activeTestTaskId = null;
      }

      function isTerminalTaskStatus(status) {
        return status === 'succeeded' || status === 'failed' || status === 'canceled' || status === 'expired';
      }

      // 统一渲染测试结果：状态横幅 + 可读答案 + 折叠的原始 JSON。
      // state: 'success' | 'fail' | 'pending'
      function renderTestResult(state, options = {}) {
        const { title, subtitle = '', answer = null, answerTitle = '模型回答', raw = '', model = '', mode = '' } = options;
        const banner = $('#testBanner');
        if (banner) {
          const icon = state === 'success' ? 'ri-checkbox-circle-line' : (state === 'fail' ? 'ri-error-warning-line' : 'ri-loader-4-line');
          banner.className = 'result-banner ' + (state === 'success' ? 'ok' : (state === 'fail' ? 'fail' : 'pending'));
          const modelMeta = model ? '<div><span>模型</span><b>' + escapeHtml(model) + '</b></div>' : '';
          const modeMeta = mode ? '<div><span>模式</span><b>' + escapeHtml(mode) + '</b></div>' : '';
          const durationMeta = '<div><span>耗时</span><b>' + escapeHtml(String(options.duration ?? '-')) + ' ms</b></div>';
          banner.innerHTML = '<div class="rb-main"><span class="rb-icon"><i class="' + icon + '"></i></span><div><div class="rb-title">' + escapeHtml(title) + '</div>' + (subtitle ? '<div class="rb-sub">' + escapeHtml(subtitle) + '</div>' : '') + '</div></div><div class="result-meta">' + modelMeta + modeMeta + durationMeta + '</div>';
        }
        const answerBox = $('#testAnswer');
        if (answerBox) {
          if (answer !== null && answer !== undefined && answer !== '') {
            answerBox.style.display = 'block';
            $('#testAnswerTitle').textContent = answerTitle;
            const textEl = $('#testAnswerText');
            textEl.textContent = answer;
            textEl.classList.toggle('is-error', state === 'fail');
          } else {
            answerBox.style.display = 'none';
          }
        }
        const rawEl = $('#testOutput');
        if (rawEl) rawEl.textContent = raw || '';
        $('#testEmpty').style.display = 'none';
        $('#testResult').style.display = 'block';
        $('#testCopyResult').style.display = raw ? 'inline-flex' : 'none';
      }

      function syncTestSubmit(loading) {
        const btn = $('#testSubmit');
        if (!btn) return;
        btn.disabled = loading;
        const icon = $('#testSubmitIcon');
        const label = $('#testSubmitText');
        if (loading) {
          if (icon) icon.className = 'btn-spinner';
          if (label) label.textContent = '测试中...';
        } else {
          if (icon) icon.className = 'ri-send-plane-2-line';
          if (label) label.textContent = '发送测试';
        }
      }

      function updateTestPromptCount() {
        const el = $('#testPromptCount');
        const input = $('#testPrompt');
        if (el && input) el.textContent = input.value.length + ' 字';
      }

      function testAnswerFromResult(result) {
        const response = result.response;
        if (response && typeof response === 'object') {
          const choices = response.choices;
          if (Array.isArray(choices) && choices.length) {
            const parts = choices.map((choice) => {
              const message = choice && choice.message && choice.message.content;
              if (typeof message === 'string' && message.trim()) return message;
              if (typeof choice?.text === 'string' && choice.text.trim()) return choice.text;
              return '';
            }).filter(Boolean);
            if (parts.length) return parts.join('\n\n');
          }
        }
        if (typeof result.content === 'string' && result.content.trim()) {
          // 流式模式返回的是 SSE 原文，尽量还原为可读文本
          const raw = result.content;
          const deltas = [];
          for (const line of raw.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              const chunk = JSON.parse(payload);
              const delta = chunk?.choices?.[0]?.delta?.content;
              if (typeof delta === 'string') deltas.push(delta);
            } catch { /* 忽略非 JSON 的 SSE 行 */ }
          }
          return deltas.length ? deltas.join('') : raw;
        }
        return null;
      }

      function renderTestTaskPreview(task, message) {
        if (!task) {
          $('#testPreview').innerHTML = '';
          return;
        }
        const detail = task.last_event ? translateDiagnosticText(task.last_event.message || task.last_event.stage || '') : '';
        const body = '<div class="test-task-card"><header><div><div class="muted" style="font-size:11px;font-weight:900;">异步任务</div><div><code>' + escapeHtml(task.id) + '</code></div></div><span class="badge ' + escapeHtml(task.status) + '">' + escapeHtml(statusText(task.status)) + '</span></header>' +
          '<div class="entity-meta"><div class="entity-row"><span>模型</span><span>' + escapeHtml(task.model || '-') + '</span></div><div class="entity-row"><span>类型</span><span>' + escapeHtml(taskTypeText(task.type)) + '</span></div><div class="entity-row"><span>提示</span><span>' + escapeHtml(message || detail || '任务已创建，正在等待结果。') + '</span></div></div>' +
          '<div class="actions" style="margin-top:12px;"><button class="compact" type="button" data-view-task="' + escapeHtml(task.id) + '">查看详情</button>' + (task.cancelable ? '<button class="compact danger" type="button" data-cancel-task="' + escapeHtml(task.id) + '">取消</button>' : '') + '</div></div>';
        $('#testPreview').innerHTML = body + renderTestImagePreview(task);
      }

      function renderTestImagePreview(task) {
        if (task.type !== 'image') return '';
        const output = Array.isArray(task.output) ? task.output : [];
        const images = output.filter((item) => item && (item.url || item.b64_json));
        if (images.length) {
          return '<div class="image-preview-grid">' + images.map((item, index) => {
            const src = imageOutputSrc(item);
            const label = item.stored ? '已转存' : (item.source === 'upstream' ? '上游 URL' : '图片');
            const openLink = isSafeMediaUrl(item.url) ? '<a href="' + escapeHtml(item.url) + '" target="_blank" rel="noreferrer">打开原图</a>' : '<span class="muted">无可用链接</span>';
            return '<article class="image-preview-card"><img src="' + escapeHtml(src) + '" alt="生成图片 ' + (index + 1) + '" loading="lazy"><footer><span>' + escapeHtml(label) + ' #' + (index + 1) + '</span>' + openLink + '</footer></article>';
          }).join('') + '</div>';
        }
        if (task.status === 'succeeded') return '<div class="notice">任务已成功，但输出中没有可预览的图片 URL 或 Base64 内容。</div>';
        if (task.status === 'failed') return '<div class="notice" style="color:var(--danger);border-color:rgba(251,113,133,0.35);">生图失败，请查看下方 JSON 或任务详情中的错误信息。</div>';
        return '<div class="notice">图片生成中，完成后会在这里自动显示预览。</div>';
      }

      function imageOutputSrc(item) {
        if (isSafeMediaUrl(item.url)) return item.url;
        const value = String(item.b64_json || '');
        if (/^data:image\//i.test(value)) return value;
        if (/^[a-z0-9+/=\r\n]+$/i.test(value)) return 'data:image/png;base64,' + value;
        return 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
      }

      // 协议白名单：仅放行 http(s)、站内相对路径、data:image、blob:；
      // 拒绝 file:/javascript: 等，避免浏览器拒绝加载或脚本执行。
      function isSafeMediaUrl(value) {
        if (typeof value !== 'string') return false;
        const trimmed = value.trim();
        if (!trimmed) return false;
        if (trimmed.charAt(0) === '/' && trimmed.charAt(1) === '/') return false;
        if (trimmed.charAt(0) === '/') return true;
        if (/^data:image\//i.test(trimmed)) return true;
        if (/^blob:/i.test(trimmed)) return true;
        try {
          const protocol = new URL(trimmed).protocol;
          return protocol === 'http:' || protocol === 'https:';
        } catch (e) {
          return false;
        }
      }

      function taskTypeText(value) {
        if (value === 'image' || value === 'image_generation' || value === 'image.generation' || value === 'image.generations' || value === 'images.generations') return '图片生成';
        if (value === 'video' || value === 'video_generation' || value === 'video.generation' || value === 'video.generations' || value === 'videos.generations') return '视频生成';
        if (value === 'file' || value === 'file.processing') return '文件处理';
        if (value === 'chat' || value === 'chat.completions') return '聊天补全';
        return value || '未知类型';
      }

      async function pollTestTask(taskId, attempt = 0) {
        if (activeTestTaskId !== taskId) return;
        if (attempt >= 60) {
          renderTestResult('fail', {
            title: '等待超时',
            subtitle: '自动轮询已停止，可点击“查看详情”或刷新页面继续查看结果。',
            raw: $('#testOutput').textContent,
            mode: '异步任务',
            duration: '-'
          });
          activeTestTaskPoll = null;
          activeTestTaskId = null;
          return;
        }
        try {
          const data = await api('/account/api/tasks/' + encodeURIComponent(taskId));
          if (activeTestTaskId !== taskId) return;
          const task = data.task;
          const raw = JSON.stringify({ mode: 'async_task', task }, null, 2);
          const terminal = isTerminalTaskStatus(task.status);
          const failed = task.status === 'failed' || task.status === 'canceled' || task.status === 'expired';
          renderTestResult(terminal ? (failed ? 'fail' : 'success') : 'pending', {
            title: statusText(task.status),
            subtitle: terminal ? '任务已结束。' : '正在自动查询任务结果...',
            raw,
            model: task.model || '',
            mode: '异步任务',
            duration: '-'
          });
          renderTestTaskPreview(task, terminal ? '任务已结束。' : '正在自动查询任务结果...');
          if (terminal) {
            activeTestTaskPoll = null;
            activeTestTaskId = null;
            // 任务已完成，列表刷新失败不应把结果误报为测试失败
            try {
              await load();
            } catch (error) {
              $('#status').textContent = '任务已结束，但刷新页面数据失败：' + (error.message || String(error));
            }
            return;
          }
          activeTestTaskPoll = setTimeout(() => pollTestTask(taskId, attempt + 1), 2000);
        } catch (error) {
          if (activeTestTaskId !== taskId) return;
          activeTestTaskPoll = null;
          activeTestTaskId = null;
          renderTestResult('fail', {
            title: '轮询任务失败',
            subtitle: error.message || String(error),
            raw: $('#testOutput').textContent,
            mode: '异步任务',
            duration: '-'
          });
        }
      }
    function renderKeys() {
      $('#keyList').innerHTML = state.api_keys.length ? state.api_keys.map((key) => '<article class="item"><header><div><strong>' + escapeHtml(key.name) + '</strong><div class="muted"><code>' + escapeHtml(key.key_prefix) + '...</code></div></div><span class="badge ' + escapeHtml(key.status) + '">' + escapeHtml(key.status) + '</span></header><div class="entity-meta"><div class="entity-row"><span>模型</span><span>' + escapeHtml(key.allowed_models.length ? key.allowed_models.join(', ') : '全部模型') + '</span></div><div class="entity-row"><span>转存</span><span>' + (key.store_output === false ? '不转存（直返上游链接）' : '转存到平台') + '</span></div><div class="entity-row"><span>过期</span><span>' + escapeHtml(key.expires_at ? formatDate(key.expires_at) : '永不过期') + '</span></div><div class="entity-row"><span>最后使用</span><span>' + escapeHtml(key.last_used_at ? formatDate(key.last_used_at) : '尚未使用') + '</span></div></div><div class="actions"><button class="compact" data-edit-key="' + escapeHtml(key.id) + '">编辑</button><button class="compact" data-reveal-key="' + escapeHtml(key.id) + '">查看密钥</button><button class="compact" data-toggle-key="' + escapeHtml(key.id) + '">' + (key.status === 'disabled' ? '启用' : '禁用') + '</button><button class="compact danger" data-delete-key="' + escapeHtml(key.id) + '">删除</button></div><div id="reveal-' + escapeHtml(key.id) + '" class="secret" style="display:none;"></div></article>').join('') : '<div class="notice">还没有 API Key。创建第一个密钥后即可调用 /v1 接口。</div>';
    }

    function renderUsage() {
      const rows = state.usage.by_model.map((row) => '<tr><td>' + escapeHtml(row.model) + '</td><td>' + fmt.format(row.requests) + '</td><td>' + fmt.format(row.total_tokens) + '</td><td>' + fmt.format(row.media_count) + '</td></tr>').join('');
      $('#usageTable').innerHTML = rows ? '<table><thead><tr><th>模型</th><th>请求</th><th>Token</th><th>媒体</th></tr></thead><tbody>' + rows + '</tbody></table>' : '<div class="notice">暂无用量记录。</div>';
    }

    function renderTasks() {
      const rows = state.tasks.map((task) => '<tr id="task-row-' + escapeHtml(task.id) + '"><td><code>' + escapeHtml(task.id) + '</code></td><td>' + escapeHtml(task.model) + '</td><td><span class="badge ' + escapeHtml(task.status) + '">' + escapeHtml(statusText(task.status)) + '</span></td><td class="time-cell">' + formatDate(task.created_at) + '</td><td class="actions">' + (task.cancelable ? '<button class="compact danger" data-cancel-task="' + escapeHtml(task.id) + '">取消</button>' : '') + '<button class="compact" data-view-task="' + escapeHtml(task.id) + '">查看详情</button></td></tr>').join('');
      const cols = '<colgroup><col style="width:34%"><col style="width:24%"><col style="width:12%"><col style="width:18%"><col style="width:12%"></colgroup>';
      $('#taskTable').innerHTML = rows ? '<div class="table-scroll"><table class="task-table summary">' + cols + '<thead><tr><th>任务</th><th>模型</th><th>状态</th><th>创建</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div>' : '<div class="notice">暂无任务。</div>';
    }

    function renderApiDocs() {
      const origin = window.__APP_ORIGIN__ || window.location.origin;
      const imageModel = findModelByModality('image_generation') || 'image-basic';
      const videoModel = findModelByModality('video_generation') || 'video-basic';
      const mediaModels = state.models.filter((model) => model.modality === 'image_generation' || model.modality === 'video_generation' || model.modality === 'music_generation' || model.modality === 'file');
      const imageBody = JSON.stringify({ type: 'image', model: imageModel, input: { prompt: '一只猫坐在云端', width: 1024, height: 1024, image_count: 1, steps: 30, guidance_scale: 1, negative_prompt: '低清晰度、畸形', seed: 123456, response_format: 'url' }, store_output: true, storage_ttl_seconds: 86400, callback_url: 'https://example.com/webhooks/ai-task', metadata: { biz_id: 'order_123' } }, null, 2);
      const videoBody = JSON.stringify({ type: 'video', model: videoModel, input: { prompt: '海面日出，电影感镜头推进', duration: 5, width: 1280, height: 720, fps: 24 }, store_output: true, storage_ttl_seconds: 86400, metadata: { scene: 'landing-page' } }, null, 2);

      $('#mediaModelDocs').innerHTML = mediaModels.length ? '<table><thead><tr><th>模型</th><th>类型</th><th>异步</th></tr></thead><tbody>' + mediaModels.map((model) => '<tr><td><code>' + escapeHtml(model.id) + '</code></td><td>' + escapeHtml(modalityText(model.modality)) + '</td><td>' + (model.supports_async ? '支持' : '未声明') + '</td></tr>').join('') + '</tbody></table>' : '<div class="notice">当前没有配置图片、视频或文件模型。可先在后台添加非文本模型，再按下方异步任务接口调用。</div>';
      $('#imageTaskExample').textContent = ['POST ' + origin + '/v1/tasks', 'Authorization: Bearer YOUR_API_KEY', 'Content-Type: application/json', 'Idempotency-Key: image-demo-001', '', imageBody].join('\n');
      $('#videoTaskExample').textContent = ['POST ' + origin + '/v1/tasks', 'Authorization: Bearer YOUR_API_KEY', 'Content-Type: application/json', '', videoBody].join('\n');
      $('#getTaskExample').textContent = ['GET ' + origin + '/v1/tasks/task_xxx', 'Authorization: Bearer YOUR_API_KEY'].join('\n');
      $('#cancelTaskExample').textContent = ['POST ' + origin + '/v1/tasks/task_xxx/cancel', 'Authorization: Bearer YOUR_API_KEY'].join('\n');
      $('#listModelsExample').textContent = [
        'GET ' + origin + '/v1/models',
        'Authorization: Bearer YOUR_API_KEY',
        '',
        '# 全部模型（不传 modality）',
        'GET ' + origin + '/v1/models',
        '',
        '# 只返回图片模型',
        'GET ' + origin + '/v1/models?modality=image',
        '',
        '# 响应示例（含 modality、三档价格）：',
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'gpt-4o-mini', object: 'model', owned_by: 'teaven', modality: 'llm', input_price: '0.15', output_price: '0.6', cache_price: '0.075', price_unit: 'per_1m_tokens' },
            { id: 'image-basic', object: 'model', owned_by: 'teaven', modality: 'image_generation', input_price: '0.02', output_price: '0.02', cache_price: null, price_unit: 'per_call' },
            { id: 'video-basic', object: 'model', owned_by: 'teaven', modality: 'video_generation', input_price: null, output_price: '0.5', cache_price: null, price_unit: 'per_second', price_timezone: 'Asia/Shanghai', price_time_rules: [{ name: '夜间优惠', start: '22:00', end: '06:00', output_price: '0.25' }], price_tiers: [{ up_to: '600', output_price: '0.5' }, { output_price: '0.4' }] }
          ]
        }, null, 2)
      ].join('\n');
    }

    function findModelByModality(modality) {
      const model = state.models.find((item) => item.modality === modality);
      return model ? model.id : '';
    }

    function renderUsageDetail() {
      const rows = state.usage.by_model.map((row) => '<tr><td>' + escapeHtml(row.model) + '</td><td>' + fmt.format(row.requests) + '</td><td>' + fmt.format(row.prompt_tokens) + '</td><td>' + fmt.format(row.completion_tokens) + '</td><td>' + fmt.format(row.total_tokens) + '</td><td>' + fmt.format(row.media_count) + '</td></tr>').join('');
      const summary = '<div class="stat-grid"><div class="stat"><span>总请求</span><strong>' + fmt.format(state.usage.total_requests) + '</strong></div><div class="stat"><span>总 Token</span><strong>' + fmt.format(state.usage.total_tokens) + '</strong></div><div class="stat"><span>Prompt</span><strong>' + fmt.format(state.usage.prompt_tokens) + '</strong></div><div class="stat"><span>Completion</span><strong>' + fmt.format(state.usage.completion_tokens) + '</strong></div></div>';
      $('#usageDetail').innerHTML = summary + (rows ? '<table><thead><tr><th>模型</th><th>请求</th><th>Prompt</th><th>Completion</th><th>总计</th><th>媒体</th></tr></thead><tbody>' + rows + '</tbody></table>' : '<div class="notice">暂无用量记录。</div>');
    }

    function renderTaskDetail() {
      const rows = state.tasks.map((task) => '<tr id="task-detail-row-' + escapeHtml(task.id) + '"><td><code>' + escapeHtml(task.id) + '</code></td><td>' + escapeHtml(task.type) + '</td><td>' + escapeHtml(task.model) + '</td><td><span class="badge ' + escapeHtml(task.status) + '">' + escapeHtml(statusText(task.status)) + '</span></td><td class="time-cell">' + formatDate(task.created_at) + '</td><td class="time-cell">' + (task.completed_at ? formatDate(task.completed_at) : '-') + '</td><td class="actions">' + (task.cancelable ? '<button class="compact danger" data-cancel-task="' + escapeHtml(task.id) + '">取消</button>' : '') + '<button class="compact" data-view-task="' + escapeHtml(task.id) + '">查看详情</button></td></tr>').join('');
      const cols = '<colgroup><col style="width:28%"><col style="width:11%"><col style="width:18%"><col style="width:10%"><col style="width:14%"><col style="width:14%"><col style="width:5%"></colgroup>';
      $('#taskDetail').innerHTML = rows ? '<div class="table-scroll"><table class="task-table">' + cols + '<thead><tr><th>任务</th><th>类型</th><th>模型</th><th>状态</th><th>创建</th><th>完成</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div>' : '<div class="notice">暂无任务。</div>';
    }

    function renderTaskDiagnostics(diagnostics) {
      if (!diagnostics) return '';
      const items = [
        ['轮询次数', diagnostics.poll_count ?? 0],
        ['创建尝试', diagnostics.create_attempt_count ?? 0],
        ['上游状态', providerStatusText(diagnostics.provider_status)],
        ['上游业务码', diagnostics.provider_response_code || '-'],
        ['上游 HTTP', diagnostics.provider_http_status || '-'],
        ['最后轮询', diagnostics.last_poll_at ? formatDate(diagnostics.last_poll_at) : '-'],
        ['下次轮询', diagnostics.next_poll_at ? formatDate(diagnostics.next_poll_at) : '-'],
        ['最近错误', diagnostics.last_error ? formatDiagnosticValue(diagnostics.last_error) : '-']
      ];
      return '<div style="margin-top:12px;"><span class="muted" style="font-size:11px;font-weight:900;">诊断摘要</span><div style="margin-top:4px;display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:8px;">' + items.map((item) => '<div style="padding:8px;border:1px solid var(--line);border-radius:10px;background:var(--panel-strong);"><span class="muted" style="font-size:11px;">' + escapeHtml(item[0]) + '</span><div style="font-size:12px;word-break:break-all;">' + escapeHtml(String(item[1])) + '</div></div>').join('') + '</div></div>';
    }

    function renderTaskEvents(events) {
      if (!events.length) return '<div style="margin-top:12px;"><span class="muted" style="font-size:11px;font-weight:900;">状态链</span><div class="notice" style="margin-top:4px;">暂无状态事件。</div></div>';
      const cols = '<colgroup><col style="width:170px"><col style="width:150px"><col style="width:96px"><col style="width:110px"><col></colgroup>';
      const rows = events.map((event) => '<tr><td class="time-cell">' + escapeHtml(formatDateTime(event.at)) + '</td><td>' + escapeHtml(stageText(event.stage) || '-') + '</td><td>' + escapeHtml(statusText(event.status) || '-') + '</td><td>' + escapeHtml(providerStatusText(event.provider_status)) + '</td><td>' + escapeHtml(formatTaskEventSummary(event)) + '</td></tr>').join('');
      return '<div style="margin-top:12px;"><span class="muted" style="font-size:11px;font-weight:900;">状态链</span><div class="task-events-scroll"><table class="task-events-table">' + cols + '<thead><tr><th>时间</th><th>阶段</th><th>平台状态</th><th>上游状态</th><th>摘要</th></tr></thead><tbody>' + rows + '</tbody></table></div></div>';
    }

    function formatTaskEventSummary(event) {
      const parts = [];
      if (event.message) parts.push(translateDiagnosticText(event.message));
      if (event.provider_task_id) parts.push('上游任务 ID=' + event.provider_task_id);
      if (event.poll_url) parts.push('轮询 URL=' + event.poll_url);
      if (event.provider_response_code) parts.push('上游业务码=' + translateDiagnosticText(event.provider_response_code));
      if (event.http_status) parts.push('HTTP=' + event.http_status);
      if (event.attempt) parts.push('尝试次数=' + event.attempt);
      if (event.delay_seconds !== undefined) parts.push('延迟=' + event.delay_seconds + ' 秒');
      if (event.request_id) parts.push('请求 ID=' + event.request_id);
      if (event.process_id) parts.push('处理进程=' + event.process_id);
      if (event.error) parts.push('错误=' + formatDiagnosticValue(event.error));
      if (event.details) parts.push('详情=' + formatDiagnosticValue(event.details));
      return parts.length ? parts.join(' · ') : '-';
    }

    function formatDiagnosticValue(value) {
      if (value === null || value === undefined) return '-';
      if (typeof value === 'string') return translateDiagnosticText(value);
      if (typeof value === 'object') return JSON.stringify(localizeDiagnosticValue(value));
      return String(value);
    }

    function localizeDiagnosticValue(value) {
      if (Array.isArray(value)) return value.map(localizeDiagnosticValue);
      if (value && typeof value === 'object') {
        return Object.keys(value).reduce((result, key) => {
          result[diagnosticKeyText(key)] = localizeDiagnosticValue(value[key]);
          return result;
        }, {});
      }
      if (typeof value === 'string') return translateDiagnosticText(value);
      return value;
    }

    function diagnosticKeyText(key) {
      const map = {
        message: '消息',
        cause: '原因',
        error: '错误',
        errors: '错误列表',
        response: '响应',
        data: '数据',
        code: '业务码',
        status: '状态',
        type: '类型',
        id: 'ID',
        task_id: '任务 ID',
        provider_task_id: '上游任务 ID',
        provider_status: '上游状态',
        provider_response_code: '上游业务码',
        provider_http_status: '上游 HTTP',
        http_status: 'HTTP 状态',
        output_count: '输出数量',
        stored_count: '已存储数量',
        output_expires_at: '输出过期时间',
        poll_count: '轮询次数',
        poll_url: '轮询 URL',
        upstream_raw_body: '上游原始响应',
        raw_body: '原始响应',
        attempt: '尝试次数',
        delay_seconds: '延迟秒数',
        process_id: '处理进程',
        request_id: '请求 ID'
      };
      return map[key] || key;
    }

    function translateDiagnosticText(text) {
      if (text === null || text === undefined) return '-';
      const value = String(text);
      const map = {
        'Queue consumer picked up the task': '队列消费者已接收任务',
        'Task has no plugin_id or provider_context, cannot be processed by consumer': '任务缺少 plugin_id 或 provider_context，队列消费者无法处理',
        'Missing provider routing context': '缺少上游路由上下文',
        'Upstream task creation failed with a non-retryable error': '上游任务创建失败，错误不可重试',
        'Upstream creation returned a non-retryable error': '上游创建返回不可重试错误',
        'Exceeded max upstream creation attempts': '已超过上游创建最大尝试次数',
        'Cannot build provider request context from task record': '无法根据任务记录构建上游请求上下文',
        'Polling upstream task status': '正在轮询上游任务状态',
        'Provider does not implement pollTask': 'Provider 未实现 pollTask',
        'Upstream task failed': '上游任务失败',
        'TASK_QUEUE binding is not configured': '未配置 TASK_QUEUE 绑定',
        'Task scheduled for the next processor run': '任务已安排到下一次处理',
        'Task scheduled without delayed delivery': '任务已安排处理，但未使用延迟投递',
        'Cannot build request context for upstream task creation': '无法为上游任务创建构建请求上下文',
        'Cannot build provider request context': '无法构建上游请求上下文',
        'Creating upstream async task': '正在创建上游异步任务',
        'Provider does not support image generation': 'Provider 不支持图片生成',
        'Upstream creation returned 202 without provider_task_id': '上游创建返回 202，但缺少 provider_task_id',
        'Missing provider_task_id in upstream creation response': '上游创建响应缺少 provider_task_id',
        'Upstream creation returned a non-success response': '上游创建返回非成功响应',
        'Unsupported task type for upstream creation': '上游创建不支持该任务类型',
        'Delivering terminal task webhook': '正在投递任务终态回调',
        'Callback endpoint returned non-2xx status': '回调地址返回非 2xx 状态',
        'Task created via /v1/tasks': '任务通过 /v1/tasks 创建',
        'Task created via /v1/async/images/generations': '任务通过 /v1/async/images/generations 创建',
        'Task created via account center test': '任务通过账户中心测试创建',
        'Task submitted to TASK_QUEUE': '任务已提交到 TASK_QUEUE',
        'Task canceled by API request': '任务已由 API 请求取消',
        'Task canceled from account center': '任务已在账户中心取消',
        'Task canceled by admin': '任务已由管理员取消'
      };
      if (map[value]) return map[value];
      let matched = value.match(/^Exceeded max poll attempts \((\d+)\)$/);
      if (matched) return '已超过最大轮询次数（' + matched[1] + '）';
      matched = value.match(/^Upstream task creation failed after (\d+) attempts$/);
      if (matched) return '上游任务创建失败，已尝试 ' + matched[1] + ' 次';
      matched = value.match(/^Provider "(.+)" does not implement pollTask$/);
      if (matched) return 'Provider "' + matched[1] + '" 未实现 pollTask';
      matched = value.match(/^Provider "(.+)" does not support image generation$/);
      if (matched) return 'Provider "' + matched[1] + '" 不支持图片生成';
      matched = value.match(/^Unsupported task type for auto-creation: (.+)$/);
      if (matched) return '不支持自动创建的任务类型：' + matched[1];
      matched = value.match(/^Upstream creation failed: (.+)$/);
      if (matched) return '上游创建失败：' + matched[1];
      return value;
    }

    function formatDate(dateString) {
      if (!dateString) return '-';
      const date = new Date(dateString);
      return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    }

    function formatDateTime(dateString) {
      if (!dateString) return '-';
      const date = new Date(dateString);
      if (Number.isNaN(date.getTime())) return String(dateString);
      return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    }

    function resetKeyForm() {
      editingKeyId = null;
      $('#key-modal-title').textContent = '新建 API Key';
      $('#keySubmit').textContent = '创建密钥';
      $('#keyName').value = '默认密钥';
      $('#keyPermanent').checked = true;
      $('#keyExpires').disabled = true;
      $('#keyExpires').value = '';
      $('#expiresLabel').style.opacity = '0.45';
      $('#expiresBadge').textContent = '过期：永不';
      $('#keyAllModels').checked = true;
      $('#keyModels').disabled = true;
      Array.from($('#keyModels').options).forEach((option) => { option.selected = false; });
      $('#modelsLabel').style.opacity = '0.45';
      $('#modelsBadge').textContent = '模型：全部';
      $('#keyStoreOutput').checked = true;
      $('#storeOutputBadge').textContent = '转存：开启';
      $('#secretBox').style.display = 'none';
      $('#secretBox').innerHTML = '';
    }

    function openKeyModal() {
      resetKeyForm();
      keyModal.classList.add('open');
      keyModal.setAttribute('aria-hidden', 'false');
      document.body.classList.add('modal-open');
      lastFocused = document.activeElement;
      $('#keyName').focus();
    }

    function openEditKeyModal(keyId) {
      const key = state && state.api_keys.find((item) => item.id === keyId);
      if (!key) return;
      resetKeyForm();
      editingKeyId = key.id;
      $('#key-modal-title').textContent = '编辑 API Key';
      $('#keySubmit').textContent = '保存修改';
      $('#keyName').value = key.name || '';
      const permanent = !key.expires_at;
      $('#keyPermanent').checked = permanent;
      $('#keyExpires').disabled = permanent;
      $('#expiresLabel').style.opacity = permanent ? '0.45' : '1';
      if (!permanent) {
        const date = new Date(key.expires_at);
        if (!Number.isNaN(date.getTime())) {
          const pad = (value) => String(value).padStart(2, '0');
          $('#keyExpires').value = date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
        }
      }
      $('#expiresBadge').textContent = permanent ? '过期：永不' : '过期：已设定';
      const allowedModels = Array.isArray(key.allowed_models) ? key.allowed_models : [];
      const allModels = allowedModels.length === 0;
      $('#keyAllModels').checked = allModels;
      $('#keyModels').disabled = allModels;
      Array.from($('#keyModels').options).forEach((option) => { option.selected = allowedModels.includes(option.value); });
      $('#modelsLabel').style.opacity = allModels ? '0.45' : '1';
      $('#modelsBadge').textContent = allModels ? '模型：全部' : '模型：已限定';
      const storeOutput = key.store_output !== false;
      $('#keyStoreOutput').checked = storeOutput;
      $('#storeOutputBadge').textContent = storeOutput ? '转存：开启' : '转存：关闭';
      keyModal.classList.add('open');
      keyModal.setAttribute('aria-hidden', 'false');
      document.body.classList.add('modal-open');
      lastFocused = document.activeElement;
      $('#keyName').focus();
    }

    function closeKeyModal() {
      keyModal.classList.remove('open');
      keyModal.setAttribute('aria-hidden', 'true');
      document.body.classList.remove('modal-open');
      restoreFocus();
    }

    async function openTaskDetailModal(taskId) {
      const requestSeq = ++taskDetailRequestSeq;
      taskModalTitle.textContent = '任务详情：' + taskId;
      taskModalBody.innerHTML = '<div class="notice" style="text-align:center;">正在加载任务详情...</div>';
      taskModal.classList.add('open');
      taskModal.setAttribute('aria-hidden', 'false');
      document.body.classList.add('modal-open');
      lastFocused = document.activeElement;

      try {
        const data = await api('/account/api/tasks/' + encodeURIComponent(taskId));
        // 快速切换任务时丢弃过期响应，避免旧任务内容覆盖新任务
        if (requestSeq !== taskDetailRequestSeq) return;
        const task = data.task;
        taskModalTitle.textContent = '任务详情：' + task.id;
        taskModalBody.innerHTML = renderTaskDetailModalBody(task);
      } catch (error) {
        if (requestSeq !== taskDetailRequestSeq) return;
        taskModalBody.innerHTML = '<div class="notice" style="color:var(--danger);">加载失败: ' + escapeHtml(error.message) + '</div>';
      }
    }

    function closeTaskDetailModal() {
      taskDetailRequestSeq++;
      taskModal.classList.remove('open');
      taskModal.setAttribute('aria-hidden', 'true');
      document.body.classList.remove('modal-open');
      restoreFocus();
    }

    function restoreFocus() {
      if (lastFocused && document.contains(lastFocused)) {
        try { lastFocused.focus(); } catch (error) {}
      }
      lastFocused = null;
    }

    function renderTaskDetailModalBody(task) {
      return '<div class="item" style="margin:4px 0;">' +
          '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px;">' +
          '<div><span class="muted" style="font-size:11px;font-weight:900;">任务 ID</span><div><code>' + escapeHtml(task.id) + '</code></div></div>' +
          '<div><span class="muted" style="font-size:11px;font-weight:900;">类型</span><div>' + escapeHtml(task.type) + '</div></div>' +
          '<div><span class="muted" style="font-size:11px;font-weight:900;">模型</span><div>' + escapeHtml(task.model) + '</div></div>' +
          '<div><span class="muted" style="font-size:11px;font-weight:900;">状态</span><div><span class="badge ' + escapeHtml(task.status) + '">' + escapeHtml(statusText(task.status)) + '</span></div></div>' +
          '<div><span class="muted" style="font-size:11px;font-weight:900;">上游</span><div>' + escapeHtml(task.upstream_id || '-') + '</div></div>' +
          '<div><span class="muted" style="font-size:11px;font-weight:900;">Provider</span><div>' + escapeHtml(task.plugin_id || '-') + '</div></div>' +
          '<div><span class="muted" style="font-size:11px;font-weight:900;">Provider 任务 ID</span><div><code>' + escapeHtml(task.provider_task_id || '-') + '</code></div></div>' +
          '<div><span class="muted" style="font-size:11px;font-weight:900;">存储输出</span><div>' + (task.store_output ? '是' : '否') + '</div></div>' +
          '<div><span class="muted" style="font-size:11px;font-weight:900;">存储 TTL</span><div>' + task.storage_ttl_seconds + ' 秒</div></div>' +
          '<div><span class="muted" style="font-size:11px;font-weight:900;">输出过期</span><div>' + escapeHtml(task.output_expires_at ? formatDate(task.output_expires_at) : '-') + '</div></div>' +
          '<div><span class="muted" style="font-size:11px;font-weight:900;">回调 URL</span><div>' + escapeHtml(task.callback_url || '未设置') + '</div></div>' +
          '<div><span class="muted" style="font-size:11px;font-weight:900;">创建时间</span><div>' + formatDate(task.created_at) + '</div></div>' +
          '<div><span class="muted" style="font-size:11px;font-weight:900;">更新时间</span><div>' + formatDate(task.updated_at) + '</div></div>' +
          '<div><span class="muted" style="font-size:11px;font-weight:900;">完成时间</span><div>' + (task.completed_at ? formatDate(task.completed_at) : '-') + '</div></div>' +
          '</div>' +
          renderTaskDiagnostics(task.diagnostics) +
          renderTaskEvents(task.events || []) +
          (task.input ? '<div style="margin-top:12px;"><span class="muted" style="font-size:11px;font-weight:900;">输入参数</span><pre style="margin-top:4px;padding:10px;border:1px solid var(--line);border-radius:12px;background:var(--panel-strong);font-size:12px;max-height:150px;overflow:auto;">' + escapeHtml(JSON.stringify(task.input, null, 2)) + '</pre></div>' : '') +
          renderTaskOutputPreview(task) +
          (task.error ? '<div style="margin-top:12px;"><span class="muted" style="font-size:11px;font-weight:900;color:var(--danger);">错误信息</span><pre style="margin-top:4px;padding:10px;border:1px solid var(--danger);border-radius:12px;background:rgba(251,113,133,0.05);color:var(--danger);font-size:12px;max-height:150px;overflow:auto;">' + escapeHtml(typeof task.error === 'object' ? JSON.stringify(task.error, null, 2) : String(task.error)) + '</pre></div>' : '') +
          (task.metadata ? '<div style="margin-top:12px;"><span class="muted" style="font-size:11px;font-weight:900;">元数据</span><pre style="margin-top:4px;padding:10px;border:1px solid var(--line);border-radius:12px;background:var(--panel-strong);font-size:12px;max-height:150px;overflow:auto;">' + escapeHtml(JSON.stringify(task.metadata, null, 2)) + '</pre></div>' : '') +
          '<div style="margin-top:12px;text-align:right;"><button class="compact secondary" type="button" data-task-modal-close>关闭</button></div>' +
          '</div>';
    }

    function renderTaskOutputPreview(task) {
      if (!task.output) return '';

      const output = Array.isArray(task.output) ? task.output : [];
      const images = output.filter((item) => item && (item.url || item.b64_json));

      let html = '<div style="margin-top:12px;"><span class="muted" style="font-size:11px;font-weight:900;">输出结果</span>';

      if (images.length > 0) {
        html += '<div style="margin-top:4px;"><div class="image-preview-grid">' +
          images.map((item, index) => {
            const src = imageOutputSrc(item);
            const label = item.stored ? '已转存' : (item.source === 'upstream' ? '上游 URL' : '图片');
            const openLink = isSafeMediaUrl(item.url) ? '<a href="' + escapeHtml(item.url) + '" target="_blank" rel="noreferrer">打开原图</a>' : '<span class="muted">无可用链接</span>';
            return '<article class="image-preview-card"><img src="' + escapeHtml(src) + '" alt="生成图片 ' + (index + 1) + '" loading="lazy"><footer><span>' + escapeHtml(label) + ' #' + (index + 1) + '</span>' + openLink + '</footer></article>';
          }).join('') +
          '</div></div>';
      }

      html += '<div style="margin-top:' + (images.length > 0 ? '8' : '4') + 'px;"><pre style="padding:10px;border:1px solid var(--line);border-radius:12px;background:var(--panel-strong);font-size:12px;max-height:150px;overflow:auto;">' + escapeHtml(JSON.stringify(task.output, null, 2)) + '</pre></div></div>';

      return html;
    }

    function activateSection(sectionId, options = {}) {
      const target = pageTitles[sectionId] ? sectionId : 'dashboard';
      document.querySelectorAll('.section').forEach((el) => el.style.display = 'none');
      document.querySelectorAll('.nav a').forEach((el) => el.classList.remove('active'));
      const section = $('#' + target);
      const navLink = document.querySelector('.nav a[data-section="' + target + '"]');
      if (section) section.style.display = 'block';
      if (navLink) navLink.classList.add('active');
      $('#page-title').textContent = pageTitles[target] || '仪表盘';
      const changed = activeSectionId !== target;
      activeSectionId = target;
      const historyMode = options.history || 'push';
      if (historyMode !== 'none') {
        const targetHash = '#' + target;
        if (changed || window.location.hash !== targetHash) {
          if (historyMode === 'replace' || window.location.hash === targetHash) {
            window.history.replaceState({ section: target }, '', targetHash);
          } else {
            window.history.pushState({ section: target }, '', targetHash);
          }
        }
      }
    }

    window.addEventListener('popstate', () => {
      activateSection(window.location.hash.slice(1), { history: 'none' });
    });
    window.addEventListener('hashchange', () => {
      const hashSection = window.location.hash.slice(1) || 'dashboard';
      if (hashSection !== activeSectionId) activateSection(hashSection, { history: 'none' });
    });

    $('#profileName').addEventListener('input', () => { profileDirty = true; });

    $('#profileForm').addEventListener('submit', async (event) => {
       event.preventDefault();
       const submitBtn = event.target.querySelector('button[type="submit"]');
       if (submitBtn) submitBtn.disabled = true;
       try {
         await api('/account/api/profile', { method: 'PATCH', body: JSON.stringify({ name: $('#profileName').value }) });
         profileDirty = false;
         await load();
         $('#status').textContent = '个人资料已保存';
       } catch (error) {
         $('#status').textContent = '保存资料失败：' + (error && error.message ? error.message : String(error));
       } finally {
         if (submitBtn) submitBtn.disabled = false;
       }
     });

      $('#testForm').addEventListener('submit', async (event) => {
        event.preventDefault();
        const selectedModel = selectedTestModel();
        if (!selectedModel) return;
        const model = selectedModel.id;
        const isText = CHAT_MODALITIES.indexOf(selectedModel.modality) !== -1;
        const prompt = $('#testPrompt').value;
        clearTestTaskPoll();
        if (testController) { try { testController.abort(); } catch (error) {} testController = null; }
        testController = new AbortController();

        $('#testPreview').innerHTML = '';
        syncTestSubmit(true);
        renderTestResult('pending', {
          title: '正在测试...',
          subtitle: '请求已发出，等待模型响应',
          model,
          mode: isText ? $('#testMode').value : '异步任务',
          duration: '...'
        });

        const startTime = Date.now();

        try {
          const body = { model, mode: isText ? $('#testMode').value : 'task', prompt };
          if (isText) {
            body.temperature = parseFloat($('#testTemperature').value) || 0.7;
            body.max_tokens = parseInt($('#testMaxTokens').value) || 1000;
          } else {
            body.input = parseTestInputJson();
            body.store_output = $('#testStoreOutput').checked;
            body.storage_ttl_seconds = parseInt($('#testStorageTtl').value, 10) || 86400;
          }
          const result = await api('/account/api/test', {
            method: 'POST',
            body: JSON.stringify(body),
            signal: testController.signal
          });

          const duration = Date.now() - startTime;
          const raw = JSON.stringify(result, null, 2);
          if (result.mode === 'async_task' && result.task) {
            renderTestResult('pending', {
              title: '任务已创建',
              subtitle: '正在自动查询任务结果...',
              model,
              mode: '异步任务',
              duration,
              raw
            });
            renderTestTaskPreview(result.task, selectedModel.modality === 'image_generation' ? '生图任务已创建，正在自动等待图片结果...' : '任务已创建，正在自动等待结果...');
            activeTestTaskId = result.task.id;
            activeTestTaskPoll = setTimeout(() => pollTestTask(result.task.id), 1200);
            // 任务已创建，刷新列表失败只提示刷新失败，不改写为测试失败
            try {
              await load();
            } catch (error) {
              $('#status').textContent = '任务已创建，但刷新页面数据失败：' + (error.message || String(error));
            }
          } else {
            const answer = testAnswerFromResult(result);
            const title = result.mode === 'stream' ? '流式测试完成' : '测试成功';
            renderTestResult('success', {
              title,
              subtitle: model + ' · ' + (result.mode === 'stream' ? '流式响应' : '同步响应'),
              answer,
              answerTitle: '模型回答',
              raw,
              model,
              mode: result.mode === 'stream' ? '流式' : '同步',
              duration: result.duration_ms ?? duration
            });
          }
        } catch (error) {
          if (error && error.name === 'AbortError') { testController = null; return; }
          const duration = Date.now() - startTime;
          renderTestResult('fail', {
            title: '测试失败',
            subtitle: error.message || '请求未成功完成',
            answer: error.message || String(error),
            answerTitle: '错误信息',
            raw: error.message || String(error),
            model,
            mode: isText ? $('#testMode').value : '异步任务',
            duration
          });
        } finally {
          testController = null;
          syncTestSubmit(false);
        }
      });

     $('#testAdvanced').addEventListener('change', () => {
       const checked = $('#testAdvanced').checked;
       const model = selectedTestModel();
       $('#advancedParams').style.display = checked && model && CHAT_MODALITIES.indexOf(model.modality) !== -1 ? 'grid' : 'none';
     });

     $('#testModel').addEventListener('change', () => {
       $('#testInputJson').value = '';
       updateTestFormForModel();
     });

      $('#testPrompt').addEventListener('input', updateTestPromptCount);
      updateTestPromptCount();

      $('#testClear').addEventListener('click', () => {
        clearTestTaskPoll();
        if (testController) { try { testController.abort(); } catch (error) {} testController = null; }
        syncTestSubmit(false);
        $('#testPrompt').value = '';
        updateTestPromptCount();
        $('#testResult').style.display = 'none';
        $('#testEmpty').style.display = 'block';
        $('#testEmpty').textContent = '执行测试后将显示结果';
        $('#testPreview').innerHTML = '';
        $('#testAnswer').style.display = 'none';
        $('#testOutput').textContent = '';
        $('#testCopyResult').style.display = 'none';
        $('#testRaw').open = false;
      });

      $('#testCopyResult').addEventListener('click', async () => {
        const btn = $('#testCopyResult');
        try {
          await navigator.clipboard.writeText($('#testOutput').textContent || '');
          btn.innerHTML = '<i class="ri-check-line"></i> 已复制';
          setTimeout(() => { btn.innerHTML = '<i class="ri-file-copy-line"></i> 复制结果'; }, 1600);
        } catch {
          btn.innerHTML = '<i class="ri-error-warning-line"></i> 复制失败';
          setTimeout(() => { btn.innerHTML = '<i class="ri-file-copy-line"></i> 复制结果'; }, 1600);
        }
      });

    $('#keyForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const submitBtn = event.target.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        const permanent = $('#keyPermanent').checked;
        const allModels = $('#keyAllModels').checked;
        const allowedModels = allModels ? [] : Array.from($('#keyModels').selectedOptions).map((option) => option.value);
        const expiresAt = permanent ? null : ($('#keyExpires').value ? new Date($('#keyExpires').value).toISOString() : null);
        const storeOutput = $('#keyStoreOutput').checked;
        const payload = { name: $('#keyName').value, allowed_models: allowedModels, expires_at: expiresAt, store_output: storeOutput };
        $('#secretBox').style.display = 'none';
        $('#secretBox').innerHTML = '';
        if (editingKeyId) {
          await api('/account/api/api-keys/' + encodeURIComponent(editingKeyId), { method: 'PATCH', body: JSON.stringify(payload) });
          await load();
          closeKeyModal();
          $('#status').textContent = 'API Key 已更新';
          return;
        }
        const created = await api('/account/api/api-keys', { method: 'POST', body: JSON.stringify(payload) });
        $('#secretBox').style.display = 'block';
        $('#secretBox').innerHTML = '<strong>密钥已创建，请立即复制：</strong><p><code>' + escapeHtml(created.secret) + '</code></p><button class="compact" id="copySecret" type="button">复制</button><p class="muted">' + escapeHtml(created.warning) + '</p>';
        const copyBtn = $('#copySecret');
        if (copyBtn) copyBtn.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(created.secret);
            $('#status').textContent = '密钥已复制到剪贴板';
          } catch {
            $('#status').textContent = '复制失败，请手动选中密钥文本复制';
          }
        });
        await load();
      } catch (error) {
        $('#status').textContent = (editingKeyId ? '保存密钥失败：' : '创建密钥失败：') + (error.message || '未知错误');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    $('#keyPermanent').addEventListener('change', () => {
      const permanent = $('#keyPermanent').checked;
      $('#keyExpires').disabled = permanent;
      $('#keyExpires').value = '';
      $('#expiresLabel').style.opacity = permanent ? '0.45' : '1';
      $('#expiresBadge').textContent = permanent ? '过期：永不' : ($('#keyExpires').value ? '过期：已设定' : '过期：未设');
    });

    $('#keyAllModels').addEventListener('change', () => {
      const allModels = $('#keyAllModels').checked;
      $('#keyModels').disabled = allModels;
      if (allModels) Array.from($('#keyModels').options).forEach((option) => { option.selected = false; });
      $('#modelsLabel').style.opacity = allModels ? '0.45' : '1';
      $('#modelsBadge').textContent = allModels ? '模型：全部' : '模型：已限定';
    });

    $('#keyStoreOutput').addEventListener('change', () => {
      $('#storeOutputBadge').textContent = $('#keyStoreOutput').checked ? '转存：开启' : '转存：关闭';
    });

    $('#openKeyModal').addEventListener('click', openKeyModal);

    $('#theme-toggle').addEventListener('click', toggleTheme);

    function toggleTheme() {
      const currentTheme = document.documentElement.getAttribute('data-theme');
      const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', newTheme);
      const icon = $('#theme-icon');
      if (icon) icon.className = newTheme === 'dark' ? 'ri-sun-line' : 'ri-moon-line';
      localStorage.setItem('teaven_admin_theme', newTheme);
    }

    function openMobileNav() {
      $('#sidebar').classList.add('open');
      $('#mobile-backdrop').classList.add('open');
      document.body.classList.add('drawer-open');
    }
    function closeMobileNav() {
      $('#sidebar').classList.remove('open');
      $('#mobile-backdrop').classList.remove('open');
      document.body.classList.remove('drawer-open');
    }

    const mobileMenu = $('#mobile-menu');
    const mobileBackdrop = $('#mobile-backdrop');
    if (mobileMenu) mobileMenu.addEventListener('click', openMobileNav);
    if (mobileBackdrop) mobileBackdrop.addEventListener('click', closeMobileNav);

      $('#refresh').addEventListener('click', () => {
        $('#status').textContent = '正在刷新...';
        load()
          .then(() => { $('#status').textContent = '已刷新'; })
          .catch((error) => { $('#status').textContent = '刷新失败：' + (error && error.message ? error.message : String(error)); });
      });

    document.querySelectorAll('.nav a').forEach((link) => {
      link.addEventListener('click', (event) => {
        event.preventDefault();
        const sectionId = link.getAttribute('data-section');
        activateSection(sectionId);
        closeMobileNav();
      });
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && $('#sidebar') && $('#sidebar').classList.contains('open')) {
        closeMobileNav();
        return;
      }
      if (event.key === 'Escape' && keyModal.classList.contains('open')) {
        closeKeyModal();
        return;
      }
      if (event.key === 'Escape' && taskModal.classList.contains('open')) {
        closeTaskDetailModal();
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'T') {
        event.preventDefault();
        toggleTheme();
      }
    });

    document.addEventListener('click', async (event) => {
      const modelToggle = event.target.closest('[data-model-toggle]');
      if (modelToggle) {
        const alias = modelToggle.dataset.modelToggle;
        const model = state.models.find((m) => m.id === alias);
        if (!model) return;
        const nextEnabled = model.enabled === false;
        const enabledAliases = state.models.filter((m) => (m.id === alias ? nextEnabled : m.enabled !== false)).map((m) => m.id);
        await runAction(modelToggle, async () => {
          $('#modelSaveStatus').textContent = '正在保存...';
          try {
            await api('/account/api/profile', { method: 'PATCH', body: JSON.stringify({ enabled_models: enabledAliases }) });
            await load();
            $('#modelSaveStatus').textContent = '已保存：' + (nextEnabled ? '启用' : '弃用') + ' ' + alias;
          } catch (err) {
            $('#modelSaveStatus').textContent = '保存失败：' + (err && err.message ? err.message : '未知错误');
            throw err;
          }
        });
        return;
      }

      const closeKeyModalButton = event.target.closest('[data-key-modal-close]');
      if (closeKeyModalButton) {
        closeKeyModal();
        return;
      }

      const closeTaskModal = event.target.closest('[data-task-modal-close]');
      if (closeTaskModal) {
        closeTaskDetailModal();
        return;
      }

      const toggleKey = event.target.closest('[data-toggle-key]');
      if (toggleKey) {
        const key = state.api_keys.find((item) => item.id === toggleKey.dataset.toggleKey);
        if (!key) return;
        await runAction(toggleKey, async () => {
          await api('/account/api/api-keys/' + encodeURIComponent(key.id), { method: 'PATCH', body: JSON.stringify({ status: key.status === 'active' ? 'disabled' : 'active' }) });
          await load();
          $('#status').textContent = key.status === 'active' ? '已禁用 API Key' : '已启用 API Key';
        });
        return;
      }
      const editKey = event.target.closest('[data-edit-key]');
      if (editKey) {
        openEditKeyModal(editKey.dataset.editKey);
        return;
      }
      const deleteKey = event.target.closest('[data-delete-key]');
      if (deleteKey) {
        if (!confirm('确定删除这个 API Key？删除后不可恢复。')) return;
        await runAction(deleteKey, async () => {
          await api('/account/api/api-keys/' + encodeURIComponent(deleteKey.dataset.deleteKey), { method: 'DELETE' });
          await load();
          $('#status').textContent = 'API Key 已删除';
        });
        return;
      }
      const revealKey = event.target.closest('[data-reveal-key]');
      if (revealKey) {
        const keyId = revealKey.dataset.revealKey;
        const box = $('#reveal-' + keyId);
        const isOpen = box.style.display === 'block';
        if (isOpen) { box.style.display = 'none'; return; }
        box.style.display = 'block';
        box.innerHTML = '<label class="full">请输入访问口令以验证身份<input id="reveal-token-' + keyId + '" type="password" placeholder="用户中心访问口令" autocomplete="current-password"></label><button class="compact" id="reveal-confirm-' + keyId + '" type="button">验证并查看</button><div id="reveal-result-' + keyId + '"></div>';
        $('#reveal-confirm-' + keyId).addEventListener('click', async () => {
          const confirmBtn = $('#reveal-confirm-' + keyId);
          const accessToken = $('#reveal-token-' + keyId).value;
          if (!accessToken) {
            $('#reveal-result-' + keyId).innerHTML = '<p class="muted" style="color:var(--danger);">请输入访问口令。</p>';
            return;
          }
          if (confirmBtn.disabled) return;
          confirmBtn.disabled = true;
          try {
            const data = await api('/account/api/api-keys/' + encodeURIComponent(keyId) + '/reveal', { method: 'POST', body: JSON.stringify({ access_token: accessToken }) });
            $('#reveal-result-' + keyId).innerHTML = '<strong>密钥明文：</strong><p class="row"><code style="word-break:break-all;flex:1;">' + escapeHtml(data.token) + '</code><button class="compact" id="copy-reveal-' + keyId + '" type="button">复制</button></p><p class="muted">请妥善保管。</p>';
            $('#copy-reveal-' + keyId).addEventListener('click', () => { navigator.clipboard.writeText(data.token); $('#status').textContent = '密钥已复制到剪贴板'; });
            $('#reveal-token-' + keyId).value = '';
          } catch (error) {
            $('#reveal-result-' + keyId).innerHTML = '<p class="muted" style="color:var(--danger);">' + escapeHtml(error.message) + '</p>';
          } finally {
            if (document.contains(confirmBtn)) confirmBtn.disabled = false;
          }
        });
      }
      const cancelTask = event.target.closest('[data-cancel-task]');
      if (cancelTask) {
        if (!confirm('确定取消这个任务？')) return;
        await runAction(cancelTask, async () => {
          await api('/account/api/tasks/' + encodeURIComponent(cancelTask.dataset.cancelTask) + '/cancel', { method: 'POST' });
          await load();
          $('#status').textContent = '任务已取消';
        });
        return;
      }
      const viewTask = event.target.closest('[data-view-task]');
      if (viewTask) {
        const taskId = viewTask.dataset.viewTask;
        await openTaskDetailModal(taskId);
      }
    });

    document.addEventListener('visibilitychange', refreshAfterTabSwitch);
    window.addEventListener('focus', refreshAfterTabSwitch);

    function escapeHtml(value) {
      return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[char]));
    }

    function apiDocsToMarkdown() {
      const section = document.querySelector('#api-docs');
      if (!section) return '';
      const BQ = String.fromCharCode(96);
      const FENCE = BQ + BQ + BQ;
      const lines = [];
      const blocks = section.querySelectorAll('.doc-block');
      for (const block of blocks) {
        const heading = block.querySelector('h3');
        if (heading) lines.push('## ' + heading.textContent.trim(), '');
        for (const node of block.children) {
          if (node.classList.contains('card-head')) continue;
          if (node.tagName === 'H3') continue;
          if (node.tagName === 'P') { lines.push(node.textContent.trim(), ''); continue; }
          if (node.tagName === 'TABLE') {
            const rows = node.querySelectorAll('tr');
            for (let i = 0; i < rows.length; i++) {
              const cells = rows[i].querySelectorAll('th, td');
              const row = '| ' + Array.from(cells).map(c => c.textContent.trim().replace(/\|/g, '\\|')).join(' | ') + ' |';
              lines.push(row);
              if (i === 0) lines.push('| ' + Array.from(cells).map(() => '---').join(' | ') + ' |');
            }
            lines.push('');
            continue;
          }
          if (node.tagName === 'UL') {
            for (const li of node.querySelectorAll('li')) lines.push('- ' + li.textContent.trim());
            lines.push('');
            continue;
          }
          if (node.tagName === 'PRE') {
            const code = node.querySelector('code') || node;
            lines.push(FENCE + 'json', code.textContent.trim(), FENCE, '');
            continue;
          }
          if (node.tagName === 'DIV') {
            if (node.id === 'mediaModelDocs') continue;
            const preEl = node.querySelector('pre');
            if (preEl) {
              const code = preEl.querySelector('code') || preEl;
              lines.push(FENCE + 'json', code.textContent.trim(), FENCE, '');
            } else {
              const codeEl = node.querySelector('code');
              if (codeEl) lines.push(FENCE, codeEl.textContent.trim(), FENCE, '');
            }
          }
        }
      }
      return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
    }

    $('#copyApiDocs')?.addEventListener('click', async () => {
      const btn = $('#copyApiDocs');
      try {
        const md = apiDocsToMarkdown();
        await navigator.clipboard.writeText(md);
        btn.textContent = '已复制 ✓';
        btn.classList.add('copied');
        setTimeout(() => { btn.textContent = '复制为 Markdown'; btn.classList.remove('copied'); }, 2000);
      } catch { btn.textContent = '复制失败'; setTimeout(() => { btn.textContent = '复制为 Markdown'; }, 2000); }
    });

    const savedTheme = localStorage.getItem('teaven_admin_theme') || 'light';
    document.documentElement.setAttribute('data-theme', savedTheme);
    const initIcon = $('#theme-icon');
    if (initIcon) initIcon.className = savedTheme === 'dark' ? 'ri-sun-line' : 'ri-moon-line';

    const initialSection = window.location.hash.slice(1) || 'dashboard';
    activateSection(initialSection, { history: 'replace' });

    load().catch((error) => {
      document.body.innerHTML = '<div class="layout"><main class="content"><div class="card"><h1>载入失败</h1><p class="subtitle">' + escapeHtml(error.message) + '</p><p><a href="/account/login" style="color: var(--accent)">重新登录</a></p></div></main></div>';
    });
  </script>
</body>
</html>`;
}
