import type { ModelGroup, ModelListKind } from "../types";

/** 公开模型列表可展示的全部条目种类（固定顺序，供界面与校验复用） */
export const MODEL_LIST_KINDS: readonly ModelListKind[] = ["model", "model_group", "aggregation"];

/** 未配置模型列表展示设置时的默认值：只展示模型组（保持原有行为） */
export const DEFAULT_MODEL_LIST_KINDS: readonly ModelListKind[] = ["model_group"];

export function isModelListKind(value: unknown): value is ModelListKind {
  return typeof value === "string" && (MODEL_LIST_KINDS as readonly string[]).includes(value);
}

/** 规范化种类列表：过滤非法项、去重，并按固定顺序排列 */
export function normalizeModelListKinds(value: unknown): ModelListKind[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const selected = new Set(value.filter(isModelListKind));
  return MODEL_LIST_KINDS.filter((kind) => selected.has(kind));
}

/** 实际生效的展示种类：未配置或为空时回退到默认（仅模型组） */
export function resolveModelListKinds(settings: { model_list_kinds?: ModelListKind[] }): ModelListKind[] {
  const normalized = normalizeModelListKinds(settings.model_list_kinds);
  return normalized.length > 0 ? normalized : [...DEFAULT_MODEL_LIST_KINDS];
}

/** 分组的展示种类：kind 缺省视为模型组 */
export function resolveModelGroupListKind(group: Pick<ModelGroup, "kind">): Extract<ModelListKind, "model_group" | "aggregation"> {
  return group.kind === "aggregation" ? "aggregation" : "model_group";
}
