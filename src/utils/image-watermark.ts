/**
 * 图片水印配置注入。
 *
 * 模型可在配置里声明水印开关（watermark: true/false），
 * 生图时按「用户请求优先、模型配置兜底」把该字段注入请求体：
 *   - 用户显式传了 watermark（含 false）时保持原样；
 *   - 用户未传且模型配置了 watermark 时注入配置值；
 *   - 两者都没有时不注入，交由上游默认行为。
 *
 * 由于此处直接改写请求体，同步生图与异步生图（请求体落库到 task.input）
 * 两条链路都能自然覆盖，无需在任务执行阶段再次读取配置。
 */
import type { ProviderRouteConfig } from "../types";

export function applyWatermarkConfig(
  body: Record<string, unknown>,
  route: Pick<ProviderRouteConfig, "watermark">
): Record<string, unknown> {
  if (body.watermark === undefined && typeof route.watermark === "boolean") {
    return { ...body, watermark: route.watermark };
  }
  return body;
}
