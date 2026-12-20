import { loadSiteSettings } from "../admin/store";
import { listGroupRawModels, listModelGroups, listModels, loadGatewayConfig } from "../config";
import { jsonResponse } from "../http/response";
import type { AuthContext, Env, Modality } from "../types";
import { userEnabledModelAllows } from "../utils/model-access";
import { resolveModelGroupListKind, resolveModelListKinds } from "../utils/model-list";
import {
  defaultModelInputTypes,
  defaultModelOutputTypes,
  unionModelMediaTypes
} from "../utils/model-media";
import { toModelArchitecture } from "../utils/model-media";

const VALID_MODALITIES: Modality[] = ["text", "image", "video", "audio", "file"];

export async function handleListModels(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const url = new URL(request.url);
  const modality = url.searchParams.get("modality") as Modality | null;
  if (modality && !VALID_MODALITIES.includes(modality)) {
    return jsonResponse(
      { object: "list", data: [] },
      { headers: { "X-Request-Id": requestId } }
    );
  }

  const [config, settings] = await Promise.all([loadGatewayConfig(env), loadSiteSettings(env)]);
  const kinds = resolveModelListKinds(settings);

  // 裸模型：仅在站点设置勾选「裸模型」时列出；只展示管理员启用（active）、API Key 放行且用户已启用的模型
  const bareModels = kinds.includes("model")
    ? listModels(config)
        .filter((model) => model.status === "active")
        .filter((model) => !auth.allowed_models || auth.allowed_models.includes(model.alias))
        .filter((model) => userEnabledModelAllows(auth, model.alias))
        .filter((model) => !modality || model.modality === modality)
        .map((model) => ({
          id: model.alias,
          object: "model",
          owned_by: "teaven",
          modality: model.modality,
          input_types: model.input_types,
          output_types: model.output_types,
          architecture: toModelArchitecture(model.input_types, model.output_types),
          kind: "model" as const,
          model_type: model.model_type || "ai",
          reasoning_type: model.reasoning_type || "standard",
          is_group: false,
          image_mode: model.image_mode || null,
          supported_image_sizes: model.supported_image_sizes || null,
          price: model.price || null,
          price_unit: model.price_unit || null
        }))
    : [];

  // 分组：模型组与聚合组按站点设置勾选的种类分别展示
  const groups = listModelGroups(config)
    .filter((group) => kinds.includes(resolveModelGroupListKind(group)))
    .filter((group) => !auth.allowed_models || auth.allowed_models.includes(group.alias))
    .filter((group) => userEnabledModelAllows(auth, group.alias))
    .filter((group) => !modality || group.modality === modality)
    .map((group) => {
      const members = listGroupRawModels(config, group);
      const inputTypes = unionModelMediaTypes(...members.map((member) => member.input_types));
      const outputTypes = unionModelMediaTypes(...members.map((member) => member.output_types));
      const effectiveInputTypes = inputTypes.length ? inputTypes : defaultModelInputTypes(group.modality);
      const effectiveOutputTypes = outputTypes.length ? outputTypes : defaultModelOutputTypes(group.modality);
      return {
        id: group.alias,
        object: "model",
        owned_by: "teaven",
        modality: group.modality,
        input_types: effectiveInputTypes,
        output_types: effectiveOutputTypes,
        architecture: toModelArchitecture(effectiveInputTypes, effectiveOutputTypes),
        is_group: true,
        kind: group.kind || "model_group",
        name: group.name || null,
        description: group.description || null,
        members_count: group.members.length,
        fallback_member: group.fallback_member_alias || null,
        image_mode: group.modality === "image" ? "both" : null,
        price: group.price || null,
        price_unit: group.price_unit || null
      };
    });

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
