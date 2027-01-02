/**
 * 裸模型（真实上游模型）命名与真实调用模型名解析。
 *
 * 裸模型的真实名（对外 model / actual_model 展示名）与直连调用名统一为
 * `上游标识符/上游模型名`（upstream_id/provider_model），例如 `openai/gpt-4o-mini`。
 * 该格式只用于直连调用寻址与对外展示，不作为模型存储别名的默认格式：
 * 模型别名默认就是上游模型名本身，避免占用 `上游标识符/模型名` 格式而与模型组别名冲突。
 * 想用干净的模型名调用，就为它建立一个分组。
 */
import type { AsyncTaskRecord, ProviderRouteConfig } from "../types";

/** 裸模型的真实名：上游唯一标识符/上游模型名。 */
export function rawModelName(
  upstreamId: string | undefined,
  providerModel: string | undefined
): string | undefined {
  if (!upstreamId || !providerModel) {
    return undefined;
  }
  return `${upstreamId}/${providerModel}`;
}

/** 从命中的路由计算真实模型名。 */
export function routeRawModelName(
  route: Pick<ProviderRouteConfig, "upstream_id" | "provider_model"> | undefined
): string | undefined {
  if (!route) {
    return undefined;
  }
  return rawModelName(route.upstream_id, route.provider_model);
}

/** 从异步任务记录计算真实模型名（任务创建时记录了实际使用的上游与上游模型名）。 */
export function taskRawModelName(
  task: Pick<AsyncTaskRecord, "upstream_id" | "provider_context">
): string | undefined {
  const providerModel = task.provider_context?.upstream_model;
  return rawModelName(task.upstream_id, typeof providerModel === "string" ? providerModel : undefined);
}
