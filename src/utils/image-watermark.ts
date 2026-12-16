/**
 * 图片水印配置注入。
 *
 * watermark 是平台生图标准参数，默认关闭：
 *   - 模型未配置 watermark，或配置为 false 时注入 `watermark: false`；
 *   - 模型显式配置 true 时注入 `watermark: true`；
 *   - 用户请求显式传了 watermark（含 false）时保持原样，优先级最高。
 *
 * 由于此处直接改写请求体，同步生图与异步生图（请求体落库到 task.input）
 * 两条链路都能自然覆盖，无需在任务执行阶段再次读取配置。
 */
import type { ProviderRouteConfig } from "../types";

export function applyWatermarkConfig(
  body: Record<string, unknown>,
  route: Pick<ProviderRouteConfig, "watermark">
): Record<string, unknown> {
  if (body.watermark === undefined) {
    return { ...body, watermark: route.watermark === true };
  }
  return body;
}
