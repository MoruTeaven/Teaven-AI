/**
 * OpenAI 兼容上游的自定义字段注入。
 *
 * 配置侧可在「上游」和「模型」两个层级声明 `custom_fields`，
 * 转发请求时把这些字段合并进发给上游的请求体，用于补充上游私有参数
 * （例如某些兼容实现要求的 appId、enable_thinking 等），
 * 而不必改动平台对外统一的 OpenAI 兼容接口。
 */

/**
 * 协议核心字段：禁止由配置的自定义字段注入。
 * 这些字段必须由用户请求决定，或由网关在路由阶段改写，
 * 否则配置里一个 `model` 就可能把请求偷偷转发到别的模型。
 */
export const PROTECTED_CUSTOM_FIELDS = ["model", "messages", "stream"] as const;

const PROTECTED_SET = new Set<string>(PROTECTED_CUSTOM_FIELDS);

/**
 * 合并配置字段与用户请求，生成最终发给上游的请求体。
 *
 * 优先级（从低到高）：上游级 custom_fields < 模型级 custom_fields < 用户请求。
 * 即：配置提供默认值，用户显式传入的同名字段始终生效；
 * 受保护字段永远不参与配置注入。
 *
 * @param request 平台内部请求体（model 此时通常还是平台别名，由调用方后续改写为 provider_model）
 * @param upstreamFields 上游级自定义字段
 * @param modelFields 模型级自定义字段（优先于上游级）
 */
export function mergeCustomFields(
  request: Record<string, unknown>,
  upstreamFields?: Record<string, unknown>,
  modelFields?: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  applyConfiguredFields(merged, upstreamFields);
  applyConfiguredFields(merged, modelFields);

  // 用户请求最后写入：同名字段覆盖配置值，保证调用方显式意图优先。
  for (const [key, value] of Object.entries(request)) {
    merged[key] = value;
  }

  return merged;
}

function applyConfiguredFields(
  target: Record<string, unknown>,
  fields: Record<string, unknown> | undefined
): void {
  if (!fields) {
    return;
  }
  for (const [key, value] of Object.entries(fields)) {
    if (PROTECTED_SET.has(key)) {
      continue;
    }
    target[key] = value;
  }
}
