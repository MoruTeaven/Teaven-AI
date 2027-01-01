import { loadSiteSettings } from "../admin/store";
import { listGroupRawModels, listModelGroups, listModels, loadGatewayConfig } from "../config";
import { jsonResponse } from "../http/response";
import type { AuthContext, Env, GatewayConfig, ModelConfig, ModelGroup } from "../types";
import { userEnabledModelAllows } from "../utils/model-access";
import { resolveModelListKinds } from "../utils/model-list";
import {
  defaultModelInputTypes,
  defaultModelOutputTypes,
  toCapabilityKind,
  toModelArchitecture,
  unionModelMediaTypes
} from "../utils/model-media";
import { resolveModelPrices } from "../utils/model-price";
import { normalizeModality } from "../utils/modality";

function toBareModelEntry(model: ModelConfig) {
  const inputTypes = model.input_types;
  const outputTypes = model.output_types;
  return {
    id: model.alias,
    object: "model",
    owned_by: "teaven",
    modality: model.modality,
    input_types: inputTypes,
    output_types: outputTypes,
    input_modalities: inputTypes,
    output_modalities: outputTypes,
    modalities: { input: inputTypes, output: outputTypes },
    architecture: toModelArchitecture(inputTypes, outputTypes),
    kind: toCapabilityKind(model.modality),
    entry_kind: "model" as const,
    model_type: model.model_type || "ai",
    reasoning_type: model.reasoning_type || "standard",
    is_group: false,
    image_mode: model.image_mode || null,
    supported_image_sizes: model.supported_image_sizes || null,
    context_length: model.context_length ?? null,
    ...resolveModelPrices(model)
  };
}

function toGroupEntry(config: GatewayConfig, group: ModelGroup) {
  const members = listGroupRawModels(config, group);
  const inputTypes = unionModelMediaTypes(...members.map((member) => member.input_types));
  const outputTypes = unionModelMediaTypes(...members.map((member) => member.output_types));
  const effectiveInputTypes = inputTypes.length ? inputTypes : defaultModelInputTypes(group.modality);
  const effectiveOutputTypes = outputTypes.length ? outputTypes : defaultModelOutputTypes(group.modality);
  const prices = resolveModelPrices(group);
  return {
    id: group.alias,
    object: "model",
    owned_by: "teaven",
    modality: group.modality,
    input_types: effectiveInputTypes,
    output_types: effectiveOutputTypes,
    input_modalities: effectiveInputTypes,
    output_modalities: effectiveOutputTypes,
    modalities: { input: effectiveInputTypes, output: effectiveOutputTypes },
    architecture: toModelArchitecture(effectiveInputTypes, effectiveOutputTypes),
    is_group: true,
    kind: toCapabilityKind(group.modality),
    entry_kind: group.kind || "model_group",
    name: group.name || null,
    description: group.description || null,
    members_count: group.members.length,
    fallback_member: group.fallback_member_alias || null,
    image_mode: group.modality === "image_generation" ? "both" : null,
    ...prices
  };
}

export async function handleListModels(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const url = new URL(request.url);
  const rawModality = url.searchParams.get("modality");
  const modality = rawModality ? normalizeModality(rawModality) : undefined;
  if (rawModality && !modality) {
    return jsonResponse(
      { object: "list", data: [] },
      { headers: { "X-Request-Id": requestId } }
    );
  }
  const aggregationAlias = url.searchParams.get("aggregation")?.trim() || null;

  const [config, settings] = await Promise.all([loadGatewayConfig(env), loadSiteSettings(env)]);
  const kinds = resolveModelListKinds(settings);

  // aggregation=<聚合组别名>：仅展示该聚合组的直接成员（裸模型 / 模型组）。
  // 显式指定聚合组时不受站点设置 model_list_kinds 影响；未知、停用或非聚合组别名返回空列表。
  const aggregationGroup = aggregationAlias
    ? listModelGroups(config).find((group) => group.alias === aggregationAlias && group.kind === "aggregation")
    : undefined;
  if (aggregationAlias && !aggregationGroup) {
    return jsonResponse(
      { object: "list", data: [] },
      { headers: { "X-Request-Id": requestId } }
    );
  }
  const memberAliases = aggregationGroup ? new Set(aggregationGroup.members.map((member) => member.alias)) : null;

  // 裸模型：普通列表仅在站点设置勾选「裸模型」时列出；聚合组过滤时按成员命中。
  // 两种情况都只展示管理员启用（active）、API Key 放行且用户已启用的模型。
  const bareModels = listModels(config)
    .filter((model) => model.status === "active")
    .filter((model) => (memberAliases ? memberAliases.has(model.alias) : kinds.includes("model")))
    .filter((model) => !auth.allowed_models || auth.allowed_models.includes(model.alias))
    .filter((model) => userEnabledModelAllows(auth, model.alias))
    .filter((model) => !modality || model.modality === modality)
    .map(toBareModelEntry);

  // 分组：普通列表只展示模型组（聚合组由 /v1/aggregation-groups 提供）；aggregation 过滤时按成员命中模型组。
  const groups = listModelGroups(config)
    .filter((group) => {
      if (memberAliases) {
        return memberAliases.has(group.alias);
      }
      return kinds.includes("model_group") && (group.kind || "model_group") !== "aggregation";
    })
    .filter((group) => !auth.allowed_models || auth.allowed_models.includes(group.alias))
    .filter((group) => userEnabledModelAllows(auth, group.alias))
    .filter((group) => !modality || group.modality === modality)
    .map((group) => toGroupEntry(config, group));

  return jsonResponse(
    {
      object: "list",
      data: [...bareModels, ...groups]
    },
    {
      headers: {
        "X-Request-Id": requestId
      }
    }
  );
}

/**
 * 聚合组列表：返回当前 API Key 可访问的全部聚合组（与 /v1/models?aggregation=<别名> 搭配使用）。
 * 仅列出 kind 为 aggregation 的分组，不受站点设置 model_list_kinds 限制；
 * 仍受 API Key 白名单、用户启用与可选 modality 过滤。
 */
export async function handleListAggregationGroups(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const url = new URL(request.url);
  const rawModality = url.searchParams.get("modality");
  const modality = rawModality ? normalizeModality(rawModality) : undefined;
  if (rawModality && !modality) {
    return jsonResponse(
      { object: "list", data: [] },
      { headers: { "X-Request-Id": requestId } }
    );
  }

  const config = await loadGatewayConfig(env);
  const groups = listModelGroups(config)
    .filter((group) => group.kind === "aggregation")
    .filter((group) => !auth.allowed_models || auth.allowed_models.includes(group.alias))
    .filter((group) => userEnabledModelAllows(auth, group.alias))
    .filter((group) => !modality || group.modality === modality)
    .map((group) => toGroupEntry(config, group));

  return jsonResponse(
    {
      object: "list",
      data: groups
    },
    {
      headers: {
        "X-Request-Id": requestId
      }
    }
  );
}
