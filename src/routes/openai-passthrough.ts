/**
 * OpenAI 兼容端点的公共编排：鉴权 → 模型解析 → 路由选择 → 凭证挑选 → 适配器调用 → 用量记录。
 *
 * embeddings / audio / images edits / variations 等「同步透传」类端点共用这段逻辑，
 * 各自只负责请求体校验与 adapter 方法选择。
 */
import { findModel, findUpstream, loadGatewayConfig, pickAvailableCredential, resolveExposedModelName, resolvePublicModelAlias, selectRouteForResolved } from "../config";
import { loadSiteSettings, recordChatUsage } from "../admin/store";
import { recordCredentialUsage } from "../admin/credentials-store";
import { createProviderRegistry, resolveProviderCredential } from "../providers/registry";
import { invalidRequest, permissionDenied, providerUnavailable } from "../http/errors";
import type { AuthContext, Env, Modality } from "../types";
import type { ProviderAdapter } from "../providers/types";
import { requireString } from "../utils/request";
import { patchJsonResponse } from "../utils/model-rewrite";
import { routeRawModelName } from "../utils/model-name";
import { userEnabledModelAllows } from "../utils/model-access";
import { resolveModelVersionFallbackMode } from "../utils/model-version";

export interface PassthroughOptions {
  /** 用量记录用的端点标识，如 "/v1/embeddings" */
  endpoint: string;
  /** 该端点接受的模态（可多个） */
  modality: Modality | Modality[];
  /** ProviderAdapter 上的方法名 */
  capability:
    | "embeddings"
    | "audioSpeech"
    | "audioTranscriptions"
    | "audioTranslations"
    | "imageEdits"
    | "imageVariations"
    | "translate"
    | "ocr"
    | "musicGenerations"
    | "decisions"
    | "systemOne";
  /** 把已校验的请求体转成 adapter 入参 */
  buildRequest: (body: Record<string, unknown>) => unknown;
}

export async function runOpenAIPassthrough(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string,
  body: Record<string, unknown>,
  options: PassthroughOptions
): Promise<Response> {
  const startedAt = Date.now();
  const requestedModelName = requireString(body.model, "model");

  // 权限校验：检查用户请求的原始 model 字段（可能是组别名）
  if (auth.allowed_models && !auth.allowed_models.includes(requestedModelName)) {
    throw permissionDenied(`API key cannot access model: ${requestedModelName}`);
  }
  if (!userEnabledModelAllows(auth, requestedModelName)) {
    throw permissionDenied(`Model is disabled for this account: ${requestedModelName}`);
  }

  const [config, settings] = await Promise.all([loadGatewayConfig(env), loadSiteSettings(env)]);
  const resolved = resolvePublicModelAlias(config, requestedModelName, {
    versionFallbackMode: resolveModelVersionFallbackMode(settings)
  });
  if (!resolved) {
    throw invalidRequest(`Unknown model: ${requestedModelName}`, "model", "model_not_found");
  }

  const model = findModel(config, resolved.resolvedAlias);
  if (!model) {
    throw invalidRequest(`Unknown model: ${requestedModelName}`, "model", "model_not_found");
  }

  const acceptedModalities = Array.isArray(options.modality) ? options.modality : [options.modality];
  if (!acceptedModalities.includes(model.modality)) {
    throw invalidRequest(
      `Model is not a ${acceptedModalities.join(" or ")} model: ${requestedModelName}. Use ${options.endpoint} for ${acceptedModalities.join(" or ")} models.`,
      "model"
    );
  }

  const route = selectRouteForResolved(model, resolved, false);
  if (!route) {
    throw providerUnavailable(`No active provider route for model: ${requestedModelName}`);
  }

  const upstream = findUpstream(config, route.upstream_id);
  const picked = upstream ? await pickAvailableCredential(env, upstream) : undefined;
  if (!picked) {
    throw providerUnavailable(`No available credential for upstream: ${route.upstream_id}`);
  }

  const registry = createProviderRegistry(env);
  const plugin = registry.get(route.plugin_id);
  const adapter = plugin.createAdapter(env);
  const handler = adapter[options.capability];
  if (!handler) {
    throw providerUnavailable(`Provider plugin does not support ${options.capability}: ${route.plugin_id}`);
  }

  const credential = resolveProviderCredential(env, route, picked.credential);
  const requestBody = options.buildRequest(body);
  const context = {
    env,
    request_id: requestId,
    route,
    credential,
    signal: request.signal
  };

  const response = await handler(requestBody as never, context);

  const routeRawName = routeRawModelName(route);
  const actualModelName = routeRawName || resolved.resolvedAlias;
  const exposedModelName = resolveExposedModelName(config, requestedModelName, resolved.resolvedAlias, routeRawName);

  const usage = response.status < 400 ? await readUsage(response.clone()) : undefined;
  await recordChatUsage(env, {
    request_id: requestId,
    organization_id: auth.organization_id,
    api_key_id: auth.api_key_id,
    endpoint: options.endpoint,
    model: exposedModelName,
    requested_model: requestedModelName,
    route,
    credential_ref: picked.ref,
    status_code: response.status,
    latency_ms: Date.now() - startedAt,
    stream: false,
    usage
  });

  if (picked.ref) {
    const tokens = usage && typeof usage === "object"
      ? (Number((usage as Record<string, unknown>).total_tokens) || 0)
      : 0;
    await recordCredentialUsage(env, picked.ref, picked.credential.limits, tokens).catch(() => {
      /* 计数器失败不阻断响应 */
    });
  }

  // model 回写为对外暴露的模型名（模型组别名 / 聚合组选中的具体模型或模型组名）
  return patchJsonResponse(response, {
    targetModel: exposedModelName,
    fields: { actual_model: actualModelName }
  });
}

async function readUsage(response: Response): Promise<unknown> {
  try {
    const data = (await response.json()) as { usage?: unknown };
    return data.usage;
  } catch {
    return undefined;
  }
}
