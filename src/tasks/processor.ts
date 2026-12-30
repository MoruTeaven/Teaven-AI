/**
 * 异步任务处理器 — Queue Consumer 的核心编排逻辑。
 *
 * 生命周期：
 *   queued → processor 接手 → running → 轮询上游 → succeeded / failed / expired
 *
 * 每一步的耗时、状态变更都会记录在 AsyncTaskRecord.updated_at 和 events 上，
 * 可通过 GET /v1/tasks/:id 实时查询状态链。
 */
import type { AsyncTaskOutputItem, AsyncTaskRecord, CredentialLimit, Env, ProviderRouteConfig } from "../types";
import type { ImageGenerationRequest, VideoGenerationRequest } from "../types";
import { ApiError } from "../http/errors";
import type { ProviderAdapter, ProviderCredential, ProviderRequestContext, TaskPollResult } from "../providers/types";
import { createProviderRegistry, resolveProviderCredential } from "../providers/registry";
import { appendTaskEvent, taskDiagnostics } from "../tasks/events";
import { publicTaskOutput } from "../tasks/output";
import { claimTask, saveTask } from "../tasks/store";
import { recordTaskUsage } from "../admin/store";
import { recordCredentialUsage } from "../admin/credentials-store";
import { loadGatewayConfig, resolveTaskModelNames } from "../config";
import { createId } from "../utils/ids";
import { taskRawModelName } from "../utils/model-name";
import { sendAlert } from "../alerts/notify";
import { taskTotalDurationMs } from "./duration";

/** 最多轮询次数，超过后任务标记为 expired */
const MAX_POLL_ATTEMPTS = 300;
/** 上游创建阶段最多重试次数，避免无 provider_task_id 的 running 任务永久卡住 */
const MAX_CREATE_ATTEMPTS = 10;
/** 单个 processor 对任务的处理租约，避免队列重复投递并发执行同一任务。 */
const TASK_LEASE_SECONDS = 177;

type DrainKicker = () => void;

let drainKicker: DrainKicker | null = null;
let lastDrainKickAt = 0;

/** Register a queue-drain kicker (celld entry wires this to pollTaskQueue). */
export function setDrainKicker(fn: DrainKicker | null): void {
  drainKicker = fn;
}

/** After a task reaches a terminal state, ask for one more queue scan.
 *  Throttled to one kick per 5s so a chain of completions cannot spin. */
function kickDrain(): void {
  if (!drainKicker) return;
  const now = Date.now();
  if (now - lastDrainKickAt < 5000) return;
  lastDrainKickAt = now;
  try {
    drainKicker();
  } catch (err) {
    console.error("[poller] drain kick failed:", err);
  }
}

export async function processTask(env: Env, taskId: string): Promise<void> {
  const processId = createId("proc");
  const startedAt = Date.now();

  // ── 1. 原子领取任务 ──
  const claimed = await claimTask(env, taskId, processId, TASK_LEASE_SECONDS);
  if (!claimed) {
    console.log(`[processor ${processId}] task ${taskId} is not claimable, skipping`);
    return;
  }
  const task = claimed.task;

  // ── 2. 记录首次进入 running ──
  if (claimed.previous_status === "queued") {
    appendTaskEvent(task, {
      stage: "processor.started",
      previous_status: claimed.previous_status,
      status: task.status,
      process_id: processId,
      message: "Queue consumer picked up the task"
    });
    await saveTask(env, task);
  }

  // ── 3. 没有插件上下文的任务无法处理 ──
  if (!task.plugin_id || !task.provider_context) {
    markFailed(task, {
      message: "Task has no plugin_id or provider_context, cannot be processed by consumer"
    }, {
      stage: "task.failed",
      process_id: processId,
      message: "Missing provider routing context"
    });
    await persistTask(env, task, startedAt);
    return;
  }

  // ── 4. 没有 provider_task_id 的任务：需要先调用上游创建 ──
  if (!task.provider_task_id) {
    const createAttempt = readCounter(task.provider_context._create_attempt_count) + 1;
    task.provider_context._create_attempt_count = createAttempt;

    try {
      await createUpstreamTask(env, task, processId, createAttempt);
    } catch (err) {
      const message = errorMessage(err);
      task.provider_context._last_error = message;
      if (err instanceof ApiError) {
        task.provider_context._last_http_status = err.status;
        task.provider_context._last_provider_code = err.code;
      }
      appendTaskEvent(task, {
        stage: "upstream.create.error",
        status: task.status,
        attempt: createAttempt,
        process_id: processId,
        error: message
      });

      const permanentCreateError = isPermanentCreateError(err);
      if (permanentCreateError || createAttempt >= MAX_CREATE_ATTEMPTS) {
        markFailed(task, {
          message: permanentCreateError
            ? "Upstream task creation failed with a non-retryable error"
            : `Upstream task creation failed after ${MAX_CREATE_ATTEMPTS} attempts`,
          cause: message
        }, {
          stage: "task.failed",
          process_id: processId,
          message: permanentCreateError ? "Upstream creation returned a non-retryable error" : "Exceeded max upstream creation attempts"
        });
      }
    }

    // 创建后重新入队（下一轮 consumer 拿到 provider_task_id 后开始轮询）。
    // 如果创建阶段只是临时异常，也重新入队重试，避免任务停在 running 且没有 provider_task_id。
    if (!isTerminal(task.status)) {
      await persistTask(env, task, startedAt);
      await reEnqueue(env, task);
      await persistTask(env, task, startedAt);
      return;
    }
    await persistTask(env, task, startedAt);
    if (isCallbackTerminal(task.status)) {
      await deliverCallback(env, task, processId);
    }
    return;
  }

  // ── 5. 检查轮询次数是否超限 ──
  const pollCount = (task.provider_context._poll_count as number) || 0;
  if (pollCount >= MAX_POLL_ATTEMPTS) {
    task.status = "expired";
    task.error = { message: `Exceeded max poll attempts (${MAX_POLL_ATTEMPTS})`, poll_count: pollCount };
    task.completed_at = new Date().toISOString();
    task.updated_at = task.completed_at;
    appendTaskEvent(task, {
      stage: "task.expired",
      status: task.status,
      attempt: pollCount,
      process_id: processId,
      message: `Exceeded max poll attempts (${MAX_POLL_ATTEMPTS})`
    });
    await persistTask(env, task, startedAt);
    return;
  }

  // ── 6. 重建路由上下文 → 调用 Provider.pollTask ──
  const ctx = buildRequestContext(env, task, processId);
  if (!ctx) {
    markFailed(task, { message: "Cannot build provider request context from task record" }, {
      stage: "task.failed",
      process_id: processId,
      message: "Cannot build provider request context from task record"
    });
    await persistTask(env, task, startedAt);
    return;
  }

  let pollResult: TaskPollResult;
  const pollAttempt = pollCount + 1;
  const pollStartedAt = new Date().toISOString();
  task.provider_context._last_poll_at = pollStartedAt;
  // 不记录 poll.started 事件，减少中间轮询的 events 膨胀

  try {
    const registry = createProviderRegistry(env);
    const plugin = registry.get(task.plugin_id!);
    const adapter = plugin.createAdapter(env);
    if (!adapter.pollTask) {
      markFailed(task, { message: `Provider "${task.plugin_id}" does not implement pollTask` }, {
        stage: "task.failed",
        process_id: processId,
        message: "Provider does not implement pollTask"
      });
      await persistTask(env, task, startedAt);
      return;
    }
    pollResult = await adapter.pollTask(task.provider_task_id!, task, ctx);
  } catch (err) {
    // 网络/上游异常 → 退避重试，不立即标记失败
    console.error(`[processor ${processId}] pollTask error for ${taskId}:`, err);
    task.provider_context._poll_count = pollAttempt;
    task.provider_context._last_error = errorMessage(err);
    appendTaskEvent(task, {
      stage: "poll.error",
      status: task.status,
      attempt: pollAttempt,
      process_id: processId,
      provider_task_id: task.provider_task_id,
      error: errorMessage(err)
    });
    task.updated_at = new Date().toISOString();
    await reEnqueue(env, task);
    await persistTask(env, task, startedAt);
    return;
  }

  // ── 7. 更新轮询计数 ──
  task.provider_context._poll_count = pollAttempt;
  const previousProviderStatus = task.provider_context._last_provider_status;
  if (pollResult.provider_status) {
    task.provider_context._last_provider_status = pollResult.provider_status;
  }
  if (pollResult.provider_response_code) {
    task.provider_context._last_provider_code = pollResult.provider_response_code;
  }
  if (pollResult.http_status) {
    task.provider_context._last_http_status = pollResult.http_status;
  }
  if (pollResult.message) {
    task.provider_context._last_provider_message = pollResult.message;
  }
  if (pollResult.provider_task_id) {
    task.provider_task_id = pollResult.provider_task_id;
  }

  // 只在状态变化或终态时记录事件，避免中间轮询产生大量 events
  const statusChanged = pollResult.status !== "running" && pollResult.status !== "queued";
  const providerStatusChanged = pollResult.provider_status && pollResult.provider_status !== previousProviderStatus;

  if (statusChanged || providerStatusChanged || pollResult.status === "succeeded" || pollResult.status === "failed") {
    appendTaskEvent(task, {
      stage: "poll.result",
      status: pollResult.status,
      attempt: pollAttempt,
      process_id: processId,
      provider_task_id: task.provider_task_id,
      poll_url: pollResult.poll_url || null,
      provider_status: pollResult.provider_status || null,
      provider_response_code: pollResult.provider_response_code || null,
      http_status: pollResult.http_status,
      message: pollResult.message,
      details: {
        output_count: pollResult.output?.length || 0,
        poll_url: pollResult.poll_url || null,
        upstream_raw_body: pollResult.upstream_raw_body || null
      }
    });
  }

  // ── 8. 按上游状态走分支 ──
  const now = new Date().toISOString();

  switch (pollResult.status) {
    case "succeeded":
      task.status = "succeeded";
      task.completed_at = now;

      // 处理输出：如果开启了 store_output，转存文件到 R2
      if (pollResult.output && pollResult.output.length > 0) {
        if (task.store_output) {
          appendTaskEvent(task, {
            stage: "output.store.started",
            status: task.status,
            process_id: processId,
            details: { output_count: pollResult.output.length }
          });
        }
        task.output = await storeOutputFiles(env, task, pollResult.output, processId);
        if (task.store_output && task.output.length > 0) {
          const expiresAt = new Date(Date.now() + task.storage_ttl_seconds * 1000).toISOString();
          task.output_expires_at = expiresAt;
          appendTaskEvent(task, {
            stage: "output.store.completed",
            status: task.status,
            process_id: processId,
            details: {
              output_count: task.output.length,
              stored_count: task.output.filter((item) => item.stored).length,
              output_expires_at: expiresAt
            }
          });
        }
      }
      appendTaskEvent(task, {
        stage: "task.succeeded",
        status: task.status,
        process_id: processId
      });
      break;

    case "failed":
      task.status = "failed";
      task.error = pollResult.error || { message: "Upstream task failed" };
      task.completed_at = now;
      appendTaskEvent(task, {
        stage: "task.failed",
        status: task.status,
        process_id: processId,
        provider_task_id: task.provider_task_id,
        provider_status: pollResult.provider_status || null,
        provider_response_code: pollResult.provider_response_code || null,
        http_status: pollResult.http_status,
        error: task.error,
        details: {
          poll_url: pollResult.poll_url || null,
          upstream_raw_body: pollResult.upstream_raw_body || null
        }
      });
      break;

    case "canceled":
      task.status = "canceled";
      task.completed_at = now;
      appendTaskEvent(task, {
        stage: "task.canceled",
        status: task.status,
        process_id: processId,
        provider_status: pollResult.provider_status || null
      });
      break;

    case "running":
    case "queued":
    default:
      // 上游仍在处理中 → 重新入队等待下次轮询
      task.updated_at = now;
      await reEnqueue(env, task, pollResult.poll_after_seconds);
      break;
  }

  // ── 9. 持久化 & 回调 ──
  await persistTask(env, task, startedAt);

  if (isCallbackTerminal(task.status)) {
    await deliverCallback(env, task, processId);
  }
}

// ── 内部辅助函数 ──

function markFailed(
  task: AsyncTaskRecord,
  error: unknown,
  event?: { stage?: string; process_id?: string; message?: string }
): void {
  const now = new Date().toISOString();
  const previousStatus = task.status;
  task.status = "failed";
  task.error = error;
  task.completed_at = now;
  task.updated_at = now;
  if (task.provider_context) {
    task.provider_context._last_error = errorMessage(error);
  }

  if (event) {
    appendTaskEvent(task, {
      stage: event.stage || "task.failed",
      previous_status: previousStatus,
      status: task.status,
      process_id: event.process_id,
      message: event.message,
      error
    });
  }
}

async function persistTask(env: Env, task: AsyncTaskRecord, startedAt: number): Promise<void> {
  task.updated_at = new Date().toISOString();
  task.lease_owner = undefined;
  task.lease_expires_at = undefined;
  if (isTerminal(task.status)) {
    task.next_poll_at = undefined;
  }
  await saveTask(env, task);

  if (isTerminal(task.status)) kickDrain();

  // 记录用量（终态时），requested_model 便于通过 request_id 反查组别名
  if (isTerminal(task.status)) {
    await recordTaskUsage(
      env,
      task,
      task.status === "succeeded" ? 200 : 500,
      Date.now() - startedAt,
      task.requested_model,
      // startedAt 只是本轮轮询的起点，任务真实总时长要从建单时间算，
      // 否则异步侧落库的 latency_ms 是「单轮轮询耗时」，做 p50/p95 会得到假数据。
      taskTotalDurationMs(task, startedAt)
    );
    // 任务失败/过期时发告警邮件（去重键按任务 ID，同一任务终态只告一次）
    if (task.status === "failed" || task.status === "expired") {
      const errorDesc = task.error
        ? typeof task.error === "object" && task.error !== null && "message" in task.error
          ? String((task.error as { message?: unknown }).message)
          : JSON.stringify(task.error)
        : "无错误详情";
      void sendAlert(
        env,
        `task:${task.id}`,
        `[Teaven AI] 任务${task.status === "expired" ? "过期" : "失败"} ${task.id}`,
        `任务 ID: ${task.id}\n状态: ${task.status}\n模型: ${task.requested_model || "未知"}\n类型: ${task.type}\n错误: ${errorDesc}\n时间: ${task.completed_at || new Date().toISOString()}`
      );
    }
  }
}

/**
 * 异步任务的真实总时长：建单 → 终态。
 * created_at/completed_at 是 UTC ISO 串，跨多个 consumer 轮询仍然有效；
 * 两者缺失或解析失败时回退到本轮耗时，保证不写入负值或 NaN。
 */
function isTerminal(status: string): boolean {
  return ["succeeded", "failed", "canceled", "expired"].includes(status);
}

function isCallbackTerminal(status: string): boolean {
  return status === "succeeded" || status === "failed" || status === "canceled";
}

async function reEnqueue(env: Env, task: AsyncTaskRecord, requestedDelaySeconds?: number): Promise<void> {
  // 从 manifest 获取轮询间隔，根据当前轮询次数动态调整
  const pollCount = (task.provider_context?._poll_count as number) || 0;
  const delaySeconds = normalizeDelaySeconds(requestedDelaySeconds, getPollInterval(env, task.plugin_id || "", task.type, 5, pollCount));
  task.next_poll_at = new Date(Date.now() + delaySeconds * 1000).toISOString();

  if (!env.TASK_QUEUE) {
    appendTaskEvent(task, {
      stage: "queue.unavailable",
      status: task.status,
      delay_seconds: delaySeconds,
      message: "TASK_QUEUE binding is not configured"
    });
    throw new Error("TASK_QUEUE binding is not configured");
  }

  // 通过 msg 的 delay 字段推迟消息投递（仅在支持 delay 的 queue 实现上生效）
  try {
    await env.TASK_QUEUE.send({ task_id: task.id }, { delaySeconds });
    appendTaskEvent(task, {
      stage: "queue.reenqueued",
      status: task.status,
      delay_seconds: delaySeconds,
      message: "Task scheduled for the next processor run"
    });
  } catch {
    // 部分 queue 实现不支持 delaySeconds，直接发送
    try {
      await env.TASK_QUEUE.send({ task_id: task.id });
      appendTaskEvent(task, {
        stage: "queue.reenqueued",
        status: task.status,
        delay_seconds: 0,
        message: "Task scheduled without delayed delivery"
      });
    } catch (err) {
      appendTaskEvent(task, {
        stage: "queue.reenqueue_failed",
        status: task.status,
        delay_seconds: delaySeconds,
        error: errorMessage(err)
      });
      throw err;
    }
  }
}

function normalizeDelaySeconds(requestedDelaySeconds: number | undefined, fallback: number): number {
  if (typeof requestedDelaySeconds === "number" && Number.isFinite(requestedDelaySeconds) && requestedDelaySeconds >= 0) {
    return Math.trunc(requestedDelaySeconds);
  }
  return fallback;
}

function getPollInterval(env: Env, pluginId: string, taskType: string, fallback: number, _pollCount: number): number {
  try {
    const registry = createProviderRegistry(env);
    const plugin = registry.get(pluginId);
    const capabilityKey = taskType === "video" ? "video" : taskType === "music" ? "music" : "image";
    const cap = plugin.manifest.capabilities[capabilityKey] || plugin.manifest.capabilities["image"];
    return cap?.poll_interval_seconds || fallback;
  } catch {
    return fallback;
  }
}

function buildRequestContext(
  env: Env,
  task: AsyncTaskRecord,
  processId: string
): ProviderRequestContext | null {
  const ctx = task.provider_context!;
  const route: ProviderRouteConfig = {
    upstream_id: task.upstream_id || "",
    plugin_id: task.plugin_id || "",
    provider_model: (ctx.upstream_model as string) || task.model,
    base_url: ctx.base_url as string | undefined,
    credential_id: ctx.credential_id as string | undefined,
    config: {
      ...(ctx.config as Record<string, unknown> | undefined),
      ...(task.type === "video" ? { task_type: "video_generation" } : {})
    },
    modality: task.type === "video" ? "video_generation" : task.type === "music" ? "music_generation" : "image_generation"
  };

  let credential: ProviderCredential;
  try {
    credential = resolveProviderCredential(env, route);
  } catch {
    return null;
  }

  return {
    env,
    request_id: processId,
    route,
    credential
  };
}

/**
 * 对于还没有 provider_task_id 的任务，先调用上游同步/异步创建接口，
 * 拿到 provider_task_id 后写回任务记录。
 */
async function createUpstreamTask(env: Env, task: AsyncTaskRecord, processId: string, attempt: number): Promise<void> {
  const ctx = buildRequestContext(env, task, processId);
  if (!ctx) {
    markFailed(task, { message: "Cannot build request context for upstream task creation" }, {
      stage: "task.failed",
      process_id: processId,
      message: "Cannot build provider request context"
    });
    return;
  }

  appendTaskEvent(task, {
    stage: "upstream.create.started",
    status: task.status,
    attempt,
    process_id: processId,
    credential_ref: task.credential_ref || null,
    message: "Creating upstream async task"
  });

  const registry = createProviderRegistry(env);
  const plugin = registry.get(task.plugin_id!);
  const adapter = plugin.createAdapter(env);

  if (task.type === "video") {
    await createVideoUpstreamTask(env, task, processId, attempt, adapter, ctx);
    return;
  }

  // 根据任务类型调用对应的创建方法
  if (task.type === "image") {
    if (!adapter.imageGenerations) {
      markFailed(task, { message: `Provider "${task.plugin_id}" does not support image generation` }, {
        stage: "task.failed",
        process_id: processId,
        message: "Provider does not support image generation"
      });
      return;
    }

    const reqBody: ImageGenerationRequest = {
      ...(task.input as Record<string, unknown>),
      model: task.model,
      prompt: (task.input.prompt as string) || "",
      n: (task.input.n as number | undefined) || 1,
      response_format: (task.input.response_format as "url" | "b64_json" | undefined) || "url"
    };

    const response = await adapter.imageGenerations(reqBody, ctx);
    const data = (await response.json()) as Record<string, unknown>;
    await recordTaskCredentialUsage(env, task, processId);
    const providerStatus = firstString(data.status, readObject(data.data)?.status);
    const providerCode = firstString(data.code);
    task.provider_context = task.provider_context || {};
    task.provider_context._last_http_status = response.status;
    if (providerStatus) {
      task.provider_context._last_provider_status = providerStatus;
    }
    if (providerCode) {
      task.provider_context._last_provider_code = providerCode;
    }

    if (response.status === 202) {
      // 异步模式 → 拿到 provider_task_id
      const providerTaskId = firstString(data.id, data.task_id, data.provider_task_id);
      if (!providerTaskId) {
        markFailed(task, {
          message: "Upstream creation returned 202 without provider_task_id",
          response: data
        }, {
          stage: "upstream.create.failed",
          process_id: processId,
          message: "Missing provider_task_id in upstream creation response"
        });
        return;
      }

      task.provider_task_id = providerTaskId;
      task.provider_execution_mode = "async_polling";
      task.updated_at = new Date().toISOString();
      appendTaskEvent(task, {
        stage: "upstream.create.succeeded",
        status: task.status,
        attempt,
        process_id: processId,
        provider_task_id: task.provider_task_id,
        provider_status: providerStatus || null,
        provider_response_code: providerCode || null,
        http_status: response.status
      });
    } else if (response.ok) {
      // 上游同步返回了结果 → 直接完成
      task.status = "succeeded";
      task.completed_at = new Date().toISOString();
      const output = extractOutputFromResponse(data, task);
      if (task.store_output && output.length > 0) {
        appendTaskEvent(task, {
          stage: "output.store.started",
          status: task.status,
          process_id: processId,
          details: { output_count: output.length }
        });
      }
      task.output = await storeOutputFiles(env, task, output, processId);
      if (task.store_output && task.output.length > 0) {
        const expiresAt = new Date(Date.now() + task.storage_ttl_seconds * 1000).toISOString();
        task.output_expires_at = expiresAt;
        appendTaskEvent(task, {
          stage: "output.store.completed",
          status: task.status,
          process_id: processId,
          details: {
            output_count: task.output.length,
            stored_count: task.output.filter((item) => item.stored).length,
            output_expires_at: expiresAt
          }
        });
      }
      appendTaskEvent(task, {
        stage: "upstream.create.completed_sync",
        status: task.status,
        attempt,
        process_id: processId,
        provider_status: providerStatus || null,
        provider_response_code: providerCode || null,
        http_status: response.status,
        details: { output_count: task.output.length }
      });
      appendTaskEvent(task, {
        stage: "task.succeeded",
        status: task.status,
        process_id: processId
      });
    } else {
      markFailed(task, { message: `Upstream creation failed: ${JSON.stringify(data)}` }, {
        stage: "upstream.create.failed",
        process_id: processId,
        message: "Upstream creation returned a non-success response"
      });
    }
  } else {
    markFailed(task, { message: `Unsupported task type for auto-creation: ${task.type}` }, {
      stage: "task.failed",
      process_id: processId,
      message: "Unsupported task type for upstream creation"
    });
  }
}

async function createVideoUpstreamTask(
  env: Env,
  task: AsyncTaskRecord,
  processId: string,
  attempt: number,
  adapter: ProviderAdapter,
  ctx: ProviderRequestContext
): Promise<void> {
  if (!adapter.videoGenerations) {
    markFailed(task, { message: `Provider "${task.plugin_id}" does not support video generation` }, {
      stage: "task.failed",
      process_id: processId,
      message: "Provider does not support video generation"
    });
    return;
  }

  const reqBody: VideoGenerationRequest = {
    ...(task.input as Record<string, unknown>),
    model: task.model
  } as VideoGenerationRequest;
  const response = await adapter.videoGenerations(reqBody, ctx);
  const data = (await response.json()) as Record<string, unknown>;
  await recordTaskCredentialUsage(env, task, processId);
  const providerStatus = firstString(data.status);
  const providerCode = firstString(data.code);
  task.provider_context = task.provider_context || {};
  task.provider_context._last_http_status = response.status;
  if (providerStatus) {
    task.provider_context._last_provider_status = providerStatus;
  }
  if (providerCode) {
    task.provider_context._last_provider_code = providerCode;
  }

  const providerTaskId = firstString(data.id, data.task_id, data.provider_task_id);
  if (!response.ok) {
    markFailed(task, { message: `Upstream video creation failed: ${JSON.stringify(data)}` }, {
      stage: "upstream.create.failed",
      process_id: processId,
      message: "Upstream video creation returned a non-success response"
    });
    return;
  }
  if (!providerTaskId) {
    markFailed(task, { message: "Upstream video creation did not return a task id", response: data }, {
      stage: "upstream.create.failed",
      process_id: processId,
      message: "Missing task id in upstream video creation response"
    });
    return;
  }

  task.provider_task_id = providerTaskId;
  task.provider_execution_mode = "async_polling";
  task.updated_at = new Date().toISOString();
  if (providerStatus === "completed" || providerStatus === "succeeded") {
    task.status = "succeeded";
    task.completed_at = new Date().toISOString();
    appendTaskEvent(task, {
      stage: "upstream.create.completed_sync",
      status: task.status,
      attempt,
      process_id: processId,
      provider_task_id: task.provider_task_id,
      provider_status: providerStatus || null,
      provider_response_code: providerCode || null,
      http_status: response.status,
      details: { output_count: 0 }
    });
    appendTaskEvent(task, {
      stage: "task.succeeded",
      status: task.status,
      process_id: processId
    });
  } else if (providerStatus === "failed") {
    markFailed(task, data.error || { message: "Upstream video generation failed" }, {
      stage: "task.failed",
      process_id: processId,
      message: "Upstream video generation failed"
    });
  } else {
    appendTaskEvent(task, {
      stage: "upstream.create.succeeded",
      status: task.status,
      attempt,
      process_id: processId,
      provider_task_id: task.provider_task_id,
      provider_status: providerStatus || null,
      provider_response_code: providerCode || null,
      http_status: response.status
    });
  }
}

async function recordTaskCredentialUsage(env: Env, task: AsyncTaskRecord, processId: string): Promise<void> {
  if (!task.credential_ref) {
    return;
  }
  await recordCredentialUsage(env, task.credential_ref, readCredentialLimits(task), 0).catch((err) => {
    console.warn(`[processor ${processId}] credential usage record failed for ${task.id}:`, err);
  });
}

function readCredentialLimits(task: AsyncTaskRecord): CredentialLimit[] | undefined {
  const value = task.provider_context?.credential_limits;
  return Array.isArray(value) ? value as CredentialLimit[] : undefined;
}

function extractOutputFromResponse(data: Record<string, unknown>, task: AsyncTaskRecord): AsyncTaskOutputItem[] {
  const images = data.data as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(images)) {
    return images.map((img, index) => ({
      type: "image",
      url: img.url as string | undefined,
      b64_json: img.b64_json as string | undefined,
      index,
      source: "upstream" as const
    }));
  }
  return [{ type: "image", url: data.url as string, source: "upstream" }];
}

function readCounter(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value) {
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return undefined;
}

function readObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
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

function isPermanentCreateError(err: unknown): boolean {
  return err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;
}

/**
 * 如果任务开启了 store_output，下载上游文件转存到 R2，
 * 并返回带有 R2 URL 的新 output 列表。
 */
async function storeOutputFiles(
  env: Env,
  task: AsyncTaskRecord,
  output: AsyncTaskOutputItem[],
  processId: string
): Promise<AsyncTaskOutputItem[]> {
  const files = env.FILES;
  if (!task.store_output || !output.length || !files) {
    return output;
  }

  // 并行下载并转存所有输出文件
  const results = await Promise.all(
    output.map(async (item): Promise<AsyncTaskOutputItem> => {
      if (!item.url || item.source === "r2" || item.stored) {
        return item;
      }

      try {
        const response = await fetch(item.url);
        if (!response.ok || !response.body) {
          console.warn(`[processor ${processId}] failed to download output: ${item.url}, status ${response.status}`);
          return item;
        }

        const objectKey = `tasks/${task.id}/${createId("file")}.png`;
        await files.put(objectKey, response.body, {
          httpMetadata: { contentType: response.headers.get("Content-Type") || "image/png" }
        });
        return {
          ...item,
          url: objectKey,
          stored: true,
          source: "r2"
        };
      } catch (err) {
        console.error(`[processor ${processId}] R2 store error for ${item.url}:`, err);
        return item;
      }
    })
  );

  return results;
}

/**
 * 投递 callback：向任务的 callback_url POST 任务最终结果。
 */
async function deliverCallback(env: Env, task: AsyncTaskRecord, processId: string): Promise<void> {
  if (!task.callback_url) return;

  appendTaskEvent(task, {
    stage: "callback.deliver_started",
    status: task.status,
    process_id: processId,
    message: "Delivering terminal task webhook"
  });

  try {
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

    const payload = {
      id: task.id,
      object: task.object,
      type: task.type,
      model,
      actual_model: actualModel,
      status: task.status,
      output: await publicTaskOutput(task.output, env),
      error: task.error,
      metadata: task.metadata,
      diagnostics: taskDiagnostics(task),
      events: task.events,
      created_at: task.created_at,
      completed_at: task.completed_at
    };

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (env.WEBHOOK_SECRET) {
      headers["X-Webhook-Secret"] = env.WEBHOOK_SECRET;
    }
    const response = await fetch(task.callback_url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      console.warn(
        `[processor ${processId}] callback to ${task.callback_url} returned ${response.status}`
      );
      appendTaskEvent(task, {
        stage: "callback.delivery_failed",
        status: task.status,
        process_id: processId,
        http_status: response.status,
        message: "Callback endpoint returned non-2xx status"
      });
    } else {
      appendTaskEvent(task, {
        stage: "callback.delivered",
        status: task.status,
        process_id: processId,
        http_status: response.status
      });
    }
  } catch (err) {
    console.error(`[processor ${processId}] callback delivery failed for task ${task.id}:`, err);
    appendTaskEvent(task, {
      stage: "callback.delivery_failed",
      status: task.status,
      process_id: processId,
      error: errorMessage(err)
    });
  }

  task.updated_at = new Date().toISOString();
  await saveTask(env, task);
}
