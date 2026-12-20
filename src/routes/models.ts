import { listModelGroups, loadGatewayConfig } from "../config";
import { jsonResponse } from "../http/response";
import type { AuthContext, Env, Modality } from "../types";
import { userEnabledModelAllows } from "../utils/model-access";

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

  const config = await loadGatewayConfig(env);

  // 公开模型目录只包含模型组；裸模型与聚合组都不对外列出（聚合组别名只在调用时作为路由入口，不出现在模型名中）
  const groups = listModelGroups(config)
    .filter((group) => (group.kind || "model_group") !== "aggregation")
    .filter((group) => !auth.allowed_models || auth.allowed_models.includes(group.alias))
    .filter((group) => userEnabledModelAllows(auth, group.alias))
    .filter((group) => !modality || group.modality === modality)
    .map((group) => ({
      id: group.alias,
      object: "model",
      owned_by: "teaven",
      modality: group.modality,
      is_group: true,
      kind: group.kind || "model_group",
      level: group.level,
      name: group.name || null,
      description: group.description || null,
      members_count: group.members.length,
      fallback_member: group.fallback_member_alias || null,
      image_mode: group.modality === "image" ? "both" : null,
      price: null,
      price_unit: null
    }));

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
