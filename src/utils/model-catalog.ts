import { listGroupRawModels, listModelGroups, listModels } from "../config";
import type {
  GatewayConfig,
  ImageGenerationMode,
  Modality,
  ModelArchitecture,
  ModelListKind,
  ModelMediaType,
  ReasoningType
} from "../types";
import { resolveModelGroupListKind } from "./model-list";
import {
  defaultModelInputTypes,
  defaultModelOutputTypes,
  toModelArchitecture,
  unionModelMediaTypes
} from "./model-media";
import { resolveModelPrices, type ResolvedModelPrices } from "./model-price";

/** 用户中心「我的模型」条目 */
export interface AccountModelEntry {
  id: string;
  modality: Modality;
  input_types: ModelMediaType[];
  output_types: ModelMediaType[];
  architecture: ModelArchitecture;
  kind: ModelListKind;
  reasoning_type: ReasoningType;
  supports_stream: boolean;
  supports_async: boolean;
  image_mode: ImageGenerationMode | null;
  /** 三档价格（输入 / 输出 / 缓存），未配置为 null */
  prices: ResolvedModelPrices;
  status: string;
  enabled: boolean;
}

/**
 * 构建用户中心「我的模型」列表。
 * 按站点设置勾选的种类展示裸模型、模型组、聚合组；裸模型只展示 active（管理员启用）的。
 */
export function buildAccountModels(
  config: GatewayConfig,
  kinds: ModelListKind[],
  enabledModels?: string[]
): AccountModelEntry[] {
  const isEnabled = (alias: string): boolean => !enabledModels || enabledModels.includes(alias);

  const bareModels: AccountModelEntry[] = kinds.includes("model")
    ? listModels(config)
        .filter((model) => model.status === "active")
        .map((model) => ({
          id: model.alias,
          modality: model.modality,
          input_types: model.input_types,
          output_types: model.output_types,
          architecture: toModelArchitecture(model.input_types, model.output_types),
          kind: "model",
          reasoning_type: model.reasoning_type || "standard",
          supports_stream: model.modality === "text" && model.supports_stream !== false,
          supports_async: model.modality !== "text" && model.supports_async !== false,
          image_mode: model.modality === "image" ? model.image_mode || "both" : null,
          prices: resolveModelPrices(model),
          status: model.status || "active",
          enabled: isEnabled(model.alias)
        }))
    : [];

  const groupModels: AccountModelEntry[] = listModelGroups(config)
    .filter((group) => kinds.includes(resolveModelGroupListKind(group)))
    .map((group) => {
      const members = listGroupRawModels(config, group);
      const inputTypes = unionModelMediaTypes(...members.map((member) => member.input_types));
      const outputTypes = unionModelMediaTypes(...members.map((member) => member.output_types));
      const effectiveInputTypes = inputTypes.length ? inputTypes : defaultModelInputTypes(group.modality);
      const effectiveOutputTypes = outputTypes.length ? outputTypes : defaultModelOutputTypes(group.modality);
      return {
        id: group.alias,
        modality: group.modality,
        input_types: effectiveInputTypes,
        output_types: effectiveOutputTypes,
        architecture: toModelArchitecture(effectiveInputTypes, effectiveOutputTypes),
        kind: group.kind || "model_group",
        reasoning_type: members.some((model) => model.reasoning_type === "reasoning") ? "reasoning" : "standard",
        supports_stream: group.modality === "text" && members.some((model) => model.supports_stream !== false),
        supports_async: group.modality !== "text",
        image_mode: group.modality === "image" ? "both" : null,
        prices: resolveModelPrices(group),
        status: group.status || "active",
        enabled: isEnabled(group.alias)
      };
    });

  return [...bareModels, ...groupModels];
}
