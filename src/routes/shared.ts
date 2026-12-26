/**
 * 管理后台（admin.ts）与用户中心（account.ts）共用的请求处理辅助。
 *
 * 这里只放两者语义完全一致的逻辑。若两个入口对同一字段的校验规则本就不同
 * （例如管理员可以把密钥标记为 expired，普通用户不行），则各自保留独立实现，
 * 不要为了「少写几行」而把差异抹平——那种合并比重复更危险。
 */
import type { AdminApiKey } from "../admin/store";
import { invalidRequest } from "../http/errors";
import type { AsyncTaskRecord } from "../types";

/** 任务列表默认条数 */
export const DEFAULT_TASK_LIMIT = 50;

/** 任务列表最大条数 */
export const MAX_TASK_LIMIT = 100;

/** 可选的请求体字符串字段：空串视为未提供，返回前去除首尾空白。 */
export function optionalBodyString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value !== "string") {
    throw invalidRequest(`${name} 必须是字符串`, name);
  }
  return value.trim();
}

/** 归一化任务列表条数，非法值回落到默认值。 */
export function normalizeTaskLimit(value: string | null): number {
  if (!value) {
    return DEFAULT_TASK_LIMIT;
  }

  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_TASK_LIMIT;
  }

  return Math.min(Math.max(Math.trunc(parsed), 1), MAX_TASK_LIMIT);
}

/** 只有排队中或运行中的任务可以取消。 */
export function isCancelableTask(task: AsyncTaskRecord): boolean {
  return task.status === "queued" || task.status === "running";
}

/** 接口密钥的对外展示结构（不含哈希与密文）。 */
export function publicApiKey(apiKey: AdminApiKey): Record<string, unknown> {
  return {
    id: apiKey.id,
    organization_id: apiKey.organization_id,
    user_id: apiKey.user_id,
    name: apiKey.name,
    key_prefix: apiKey.key_prefix,
    allowed_models: apiKey.allowed_models || [],
    status: apiKey.status,
    expires_at: apiKey.expires_at || null,
    created_at: apiKey.created_at,
    updated_at: apiKey.updated_at,
    last_used_at: apiKey.last_used_at || null
  };
}

/** 归一化允许使用的模型列表，去重后返回；空列表视为「不限制」。 */
export function normalizeAllowedModels(value: unknown): string[] | undefined {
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

/** 管理员可设置的密钥状态：包含 expired。 */
export function normalizeAdminApiKeyStatus(value: unknown): "active" | "disabled" | "expired" {
  if (value === "active" || value === "disabled" || value === "expired") {
    return value;
  }
  throw invalidRequest("接口密钥状态无效", "status");
}

/** 普通用户可设置的密钥状态：不允许自行标记 expired。 */
export function normalizeUserApiKeyStatus(value: unknown): "active" | "disabled" {
  if (value === "active" || value === "disabled") {
    return value;
  }
  throw invalidRequest("接口密钥状态无效", "status");
}
