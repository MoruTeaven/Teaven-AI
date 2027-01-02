import { invalidRequest } from "./http/errors";
import { clearManagedGatewayConfig, loadManagedGatewayConfig, saveManagedGatewayConfig } from "./admin/store";
import { checkCredentialQuota } from "./admin/credentials-store";
import { createId } from "./utils/ids";
import {
  isModelMediaType,
  resolveModelInputTypes,
  resolveModelOutputTypes,
  unionModelMediaTypes
} from "./utils/model-media";
import { taskRawModelName } from "./utils/model-name";
import { selectVersionFallback } from "./utils/model-version";
import {
  isPriceUnit,
  isValidPriceText,
  normalizePriceText,
  normalizePriceTiers,
  normalizePriceTimeRules,
  normalizePriceTimezone,
  resolveModelPrices
} from "./utils/model-price";
import { MODEL_MODALITIES } from "./types";
import { isModality, normalizeModality } from "./utils/modality";
import type {
  AsyncTaskRecord,
  CredentialLimit,
  CredentialLimitWindow,
  Env,
  GatewayConfig,
  ModelConfig,
  ModelGroup,
  ModelGroupMember,
  ModelType,
  ModelVersionFallbackMode,
  ProviderRouteConfig,
  UpstreamConfig,
  UpstreamCredential,
  UpstreamModelConfig
} from "./types";

export type GatewayConfigSource = "managed" | "MODEL_CONFIG_JSON" | "environment_default";

export async function loadGatewayConfig(env: Env): Promise<GatewayConfig> {
  return (await loadGatewayConfigWithSource(env)).config;
}

export async function loadGatewayConfigWithSource(env: Env): Promise<{ config: GatewayConfig; source: GatewayConfigSource }> {
  const managedConfig = await loadManagedGatewayConfig(env);
  if (managedConfig) {
    const normalized = normalizeGatewayConfig(managedConfig);
    validateGatewayConfig(normalized);
    return { config: normalized, source: "managed" };
  }

  if (env.MODEL_CONFIG_JSON) {
    let parsed: GatewayConfig;
    try {
      parsed = JSON.parse(env.MODEL_CONFIG_JSON) as GatewayConfig;
    } catch {
      throw invalidRequest("MODEL_CONFIG_JSON must be valid JSON", "MODEL_CONFIG_JSON");
    }
    const normalized = normalizeGatewayConfig(parsed);
    validateGatewayConfig(normalized);
    return { config: normalized, source: "MODEL_CONFIG_JSON" };
  }

  const model = env.OPENAI_COMPATIBLE_DEFAULT_MODEL || "gpt-4o-mini";
  return {
    source: "environment_default",
    config: {
    upstreams: [
      {
        id: createId("up"),
        name: "OpenAI Compatible Default",
        plugin_id: "openai-compatible",
        base_url: env.OPENAI_COMPATIBLE_BASE_URL || "https://api.openai.com/v1",
        credential_id: "env:OPENAI_COMPATIBLE_API_KEY",
        status: "active",
        models: [
          {
            alias: model,
            provider_model: model,
            modality: "llm",
            supports_stream: true,
            priority: 1,
            weight: 100,
            status: "active"
          }
        ]
      }
    ]
    }
  };
}

export async function saveGatewayConfig(env: Env, config: GatewayConfig): Promise<void> {
  const normalized = normalizeGatewayConfig(config);
  validateGatewayConfig(normalized);
  await saveManagedGatewayConfig(env, normalized);
}

export async function resetGatewayConfig(env: Env): Promise<void> {
  await clearManagedGatewayConfig(env);
}

export function findModel(config: GatewayConfig, alias: string): ModelConfig | undefined {
  return listModels(config).find((model) => model.alias === alias && model.status !== "disabled");
}

/** 按别名查找模型分组 */
export function findModelGroup(config: GatewayConfig, alias: string): ModelGroup | undefined {
  return config.model_groups?.find((group) => group.alias === alias && group.status !== "disabled");
}

/**
 * 加权随机挑选一个组成员。
 * 仅参与 weight > 0 或未设置 weight 的成员；若全部不可用返回 undefined。
 */
export function pickWeightedMember(members: ModelGroupMember[]): ModelGroupMember | undefined {
  const candidates = members.filter((member) => member.weight === undefined || member.weight > 0);
  if (candidates.length === 0) {
    return undefined;
  }

  const totalWeight = candidates.reduce((sum, member) => sum + (member.weight ?? 1), 0);
  if (totalWeight <= 0) {
    return undefined;
  }

  let remaining = Math.random() * totalWeight;
  for (const member of candidates) {
    remaining -= (member.weight ?? 1);
    if (remaining < 0) {
      return member;
    }
  }
  return candidates[candidates.length - 1];
}

/**
 * 加权随机挑选一个凭证。
 * 仅参与 status 非 disabled 且 weight > 0（或未设置）的凭证；若全部不可用返回 undefined。
 * 注意：本函数只做加权随机，不做配额预检。配额预检由调用方结合 checkCredentialQuota 完成。
 */
export function pickWeightedCredential(credentials: UpstreamCredential[]): UpstreamCredential | undefined {
  const candidates = credentials.filter(
    (cred) => cred.status !== "disabled" && (cred.weight === undefined || cred.weight > 0)
  );
  if (candidates.length === 0) {
    return undefined;
  }

  const totalWeight = candidates.reduce((sum, cred) => sum + (cred.weight ?? 1), 0);
  if (totalWeight <= 0) {
    return undefined;
  }

  let remaining = Math.random() * totalWeight;
  for (const cred of candidates) {
    remaining -= (cred.weight ?? 1);
    if (remaining < 0) {
      return cred;
    }
  }
  return candidates[candidates.length - 1];
}

/**
 * 列出某上游可用凭证池。
 * - 若配置了非空 `credentials` 数组，返回其中 status 非 disabled 的条目。
 * - 否则把 `credential_id` 包装成单条隐式凭证（id 固定为 "default"），保持向后兼容。
 *
 * 返回空数组表示该上游没有可用凭证。
 */
export function listUpstreamCredentials(upstream: UpstreamConfig): UpstreamCredential[] {
  if (Array.isArray(upstream.credentials) && upstream.credentials.length > 0) {
    return upstream.credentials.filter((cred) => cred.status !== "disabled" && cred.credential_id);
  }

  if (upstream.credential_id) {
    return [{ id: "default", credential_id: upstream.credential_id, weight: 1, status: "active" }];
  }

  return [];
}

/** 按路由的 upstream_id 查找上游配置。 */
export function findUpstream(config: GatewayConfig, upstreamId: string): UpstreamConfig | undefined {
  return config.upstreams.find((upstream) => upstream.id === upstreamId);
}

/**
 * 生成凭证的跨上游唯一跟踪引用，用于用量记录、计数器与排错。
 * 形如 "openai-main:cred_abc"。legacy 单凭证场景返回 "{upstream_id}:default"。
 */
export function credentialRef(upstreamId: string, credentialId: string): string {
  return `${upstreamId}:${credentialId}`;
}

export interface PickedCredential {
  credential: UpstreamCredential;
  /** 跨上游唯一的跟踪引用，用于 usage_records / async_tasks / 事件 */
  ref: string;
}

/**
 * 从某上游的凭证池中挑选一个可用凭证：
 * 1. 列出 status 非 disabled 的凭证（含 legacy 单凭证回退）
 * 2. 逐个配额预检，过滤掉超限的
 * 3. 在剩余凭证中按权重加权随机挑选
 *
 * 全部不可用（无凭证或全部超限）时返回 undefined，调用方应跳过该路由并尝试 fallback。
 *
 * 配额预检失败（如 D1 异常）时按"可用"处理，避免因配额表故障阻断所有调用；
 * 真正的配额超限由计数器在调用后继续累加，下一轮自然生效。
 */
export async function pickAvailableCredential(
  env: Env,
  upstream: UpstreamConfig
): Promise<PickedCredential | undefined> {
  const credentials = listUpstreamCredentials(upstream);
  if (credentials.length === 0) {
    return undefined;
  }

  const available: UpstreamCredential[] = [];
  for (const credential of credentials) {
    const ref = credentialRef(upstream.id, credential.id);
    try {
      const check = await checkCredentialQuota(env, ref, credential.limits);
      if (check.allowed) {
        available.push(credential);
      }
    } catch {
      // 配额预检异常时不阻断，视为可用
      available.push(credential);
    }
  }

  if (available.length === 0) {
    return undefined;
  }

  const picked = pickWeightedCredential(available);
  if (!picked) {
    return undefined;
  }

  return {
    credential: picked,
    ref: credentialRef(upstream.id, picked.id)
  };
}

/**
 * 模型别名解析结果。
 * - `requestedAlias`: 用户原始请求的 model 字段
 * - `resolvedAlias`: 实际用于路由的别名（命中组时为成员别名，否则与 requestedAlias 相同）
 * - `group`: 命中的分组（未命中时为 undefined）
 * - `fallbackAlias`: 组配置的回退成员别名（未配置或不可用时为 undefined）
 */
export interface ResolvedModel {
  requestedAlias: string;
  resolvedAlias: string;
  group?: ModelGroup;
  fallbackAlias?: string;
  /**
   * 请求的别名不存在、按版本回退规则命中了同族其它版本时，记录实际命中的别名。
   * 未发生版本回退时为 undefined。
   */
  versionFallbackAlias?: string;
  /**
   * 直连上游模型时锁定的上游路由（上游标识符 + 上游模型名）。
   * 同别名可能合并多个上游的路由，直连调用必须只落到请求指定的那个上游。
   */
  directRoute?: { upstream_id: string; provider_model: string };
}

export interface ResolvePublicModelOptions {
  /**
   * 请求的模型不存在时如何在同一套模型的其它版本中回退。
   * 缺省（或 off）时保持原有行为：直接返回 undefined。
   */
  versionFallbackMode?: ModelVersionFallbackMode;
}

/**
 * 内部模型别名解析。
 * 只在「模型组」内按权重挑选一个成员裸模型 alias；未命中分组时原样返回 alias。
 * 公开 API 入口请使用 resolvePublicModelAlias。
 */
export function resolveModelAlias(config: GatewayConfig, alias: string): ResolvedModel {
  const group = findModelGroup(config, alias);
  if (!group) {
    return { requestedAlias: alias, resolvedAlias: alias };
  }

  const member = pickWeightedMember(group.members);
  if (!member) {
    // 组内没有可用成员时，回落到 fallback（若配置且 fallback 本身不在已剔除外）
    if (group.fallback_member_alias) {
      return {
        requestedAlias: alias,
        resolvedAlias: group.fallback_member_alias,
        group,
        fallbackAlias: group.fallback_member_alias
      };
    }
    return { requestedAlias: alias, resolvedAlias: alias, group };
  }

  return {
    requestedAlias: alias,
    resolvedAlias: member.alias,
    group,
    fallbackAlias: group.fallback_member_alias
  };
}

/**
 * 把某个成员引用解析到最终执行的裸模型 alias。
 * 成员可以是裸模型 alias，也可以是模型组 alias（仅聚合组允许）。
 */
function resolveMemberAliasToRaw(config: GatewayConfig, alias: string): string | undefined {
  const group = findModelGroup(config, alias);
  if (!group) {
    return alias;
  }
  if (group.kind === "aggregation") {
    return undefined;
  }
  const member = pickWeightedMember(group.members);
  if (!member) {
    return group.fallback_member_alias;
  }
  return member.alias;
}

/**
 * 公开模型解析：裸模型、模型组、聚合组都可以作为调用入口。
 *
 * - 裸模型直连：调用名为 `上游标识符/上游模型名`（upstream_id/provider_model），
 *   按路由匹配到对应上游模型并锁定该上游路由；也兼容直接按裸模型自身 alias 调用。
 *   存储别名默认是上游模型名本身，不占用 `上游标识符/模型名` 格式，避免与模型组别名冲突。
 * - 模型组：在自己的裸模型成员中按权重挑选。
 * - 聚合组：在成员（裸模型或模型组）中按权重挑选；若选中模型组，再从其成员中挑选裸模型。
 *   聚合组自身的别名只作为调用入口，不出现在响应 model 中。
 *
 * 未命中任何模型或分组返回 undefined。
 */
export function resolvePublicModelAlias(
  config: GatewayConfig,
  alias: string,
  options?: ResolvePublicModelOptions
): ResolvedModel | undefined {
  const group = findModelGroup(config, alias);
  if (!group) {
    // 裸模型直连：上游标识符/上游模型名（或 上游标识符/模型别名）
    const direct = findDirectUpstreamModel(config, alias);
    if (direct) {
      return {
        requestedAlias: alias,
        resolvedAlias: direct.model.alias,
        directRoute: { upstream_id: direct.upstreamId, provider_model: direct.providerModel }
      };
    }

    // 裸模型可被直接调用：返回自身 alias，不做成员挑选
    if (findModel(config, alias)) {
      return { requestedAlias: alias, resolvedAlias: alias };
    }

    // 请求的模型不存在：按版本回退规则在「同一套模型的其它版本」中挑一个
    const fallbackAlias = selectVersionFallback(
      options?.versionFallbackMode,
      alias,
      listModels(config).map((model) => model.alias)
    );
    if (!fallbackAlias) {
      return undefined;
    }
    return {
      requestedAlias: alias,
      resolvedAlias: fallbackAlias,
      versionFallbackAlias: fallbackAlias
    };
  }

  if (group.kind !== "aggregation") {
    return resolveModelAlias(config, alias);
  }

  const member = pickWeightedMember(group.members);
  const chosenMemberAlias = member?.alias ?? group.fallback_member_alias;
  let resolvedAlias = chosenMemberAlias
    ? resolveMemberAliasToRaw(config, chosenMemberAlias)
    : undefined;

  let fallbackAlias: string | undefined;
  if (group.fallback_member_alias && group.fallback_member_alias !== chosenMemberAlias) {
    fallbackAlias = resolveMemberAliasToRaw(config, group.fallback_member_alias);
  }

  if (!resolvedAlias) {
    resolvedAlias = group.fallback_member_alias || alias;
  }

  return {
    requestedAlias: alias,
    resolvedAlias,
    group,
    fallbackAlias
  };
}

/**
 * 直连上游模型调用名解析：`上游标识符/上游模型名`（也接受 `上游标识符/模型别名`）。
 * 只在未命中模型组时调用，因此不会与模型组别名冲突。
 */
function findDirectUpstreamModel(
  config: GatewayConfig,
  name: string
): { model: ModelConfig; upstreamId: string; providerModel: string } | undefined {
  for (const upstream of config.upstreams) {
    if (upstream.status === "disabled") {
      continue;
    }
    const prefix = `${upstream.id}/`;
    if (!name.startsWith(prefix)) {
      continue;
    }
    const rest = name.slice(prefix.length);
    if (!rest) {
      continue;
    }
    const entry = upstream.models.find(
      (model) => model.status !== "disabled" && (model.provider_model === rest || model.alias === rest)
    );
    if (!entry) {
      continue;
    }
    const model = listModels(config).find((item) =>
      item.routes.some(
        (route) => route.upstream_id === upstream.id && route.provider_model === entry.provider_model
      )
    );
    if (!model) {
      continue;
    }
    return { model, upstreamId: upstream.id, providerModel: entry.provider_model };
  }
  return undefined;
}

/**
 * 对外响应 `model` 字段应返回的名字。
 *
 * 规则与「实际被命中的实体」一致——模型组与裸模型同等待遇：
 * - 直接调用模型组 / 聚合组命中模型组 → 模型组别名。
 * - 直接调用裸模型 / 聚合组命中裸模型 → 具体模型名（上游标识符/上游模型名）。
 * - 聚合组自己的别名永不返回。
 */
export function resolveExposedModelName(
  config: GatewayConfig,
  requestedAlias: string,
  rawAlias: string,
  routeRawName?: string
): string {
  const group = findModelGroup(config, requestedAlias);
  if (!group) {
    return routeRawName || rawAlias;
  }
  if (group.kind !== "aggregation") {
    return requestedAlias;
  }

  // 聚合组：若选中的裸模型是聚合组的直接成员 → 具体模型名
  for (const member of group.members) {
    if (member.alias === rawAlias) {
      return routeRawName || rawAlias;
    }
  }
  // 聚合组：若选中的裸模型属于某个成员模型组 → 返回该模型组别名
  for (const member of group.members) {
    const memberGroup = findModelGroup(config, member.alias);
    if (!memberGroup || memberGroup.kind === "aggregation") {
      continue;
    }
    if (
      memberGroup.members.some((item) => item.alias === rawAlias) ||
      memberGroup.fallback_member_alias === rawAlias
    ) {
      return memberGroup.alias;
    }
  }
  return routeRawName || rawAlias;
}

/** 异步任务对外展示的 model / actual_model 字段。 */
export function resolveTaskModelNames(
  config: GatewayConfig,
  task: AsyncTaskRecord
): { model: string; actual_model: string } {
  const requestedAlias = task.requested_model || task.model;
  const rawName = taskRawModelName(task) || task.model;
  return {
    model: resolveExposedModelName(config, requestedAlias, task.model, rawName),
    actual_model: rawName
  };
}

export function listModels(config: GatewayConfig): ModelConfig[] {
  const models = new Map<string, ModelConfig>();

  for (const upstream of config.upstreams) {
    if (upstream.status === "disabled") {
      continue;
    }

    for (const upstreamModel of upstream.models) {
      if (upstreamModel.status === "disabled") {
        continue;
      }

      const existing = models.get(upstreamModel.alias);
      const route = toProviderRoute(upstream, upstreamModel);
      const modality = normalizeModality(upstreamModel.modality, upstreamModel) ?? upstreamModel.modality;
      const normalizedModel = modality === upstreamModel.modality ? upstreamModel : { ...upstreamModel, modality };
      const inputTypes = resolveModelInputTypes(normalizedModel);
      const outputTypes = resolveModelOutputTypes(normalizedModel);
      const prices = resolveModelPrices(upstreamModel);
      if (existing) {
        existing.routes.push(route);
        existing.supports_stream = existing.supports_stream !== false || upstreamModel.supports_stream !== false;
        existing.supports_async = existing.supports_async !== false || upstreamModel.supports_async !== false;
        existing.input_types = unionModelMediaTypes(existing.input_types, inputTypes);
        existing.output_types = unionModelMediaTypes(existing.output_types, outputTypes);
        // 同别名多上游时取首个已配置的价格，避免后出现的路由覆盖已展示的价格
        existing.input_price = existing.input_price ?? prices.input_price ?? undefined;
        existing.output_price = existing.output_price ?? prices.output_price ?? undefined;
        existing.cache_price = existing.cache_price ?? prices.cache_price ?? undefined;
        existing.price_unit = existing.price_unit ?? prices.price_unit ?? undefined;
        existing.price_time_rules = existing.price_time_rules ?? prices.price_time_rules ?? undefined;
        existing.price_tiers = existing.price_tiers ?? prices.price_tiers ?? undefined;
        existing.price_timezone = existing.price_timezone ?? prices.price_timezone ?? undefined;
        existing.context_length = existing.context_length ?? upstreamModel.context_length;
        existing.upstream_meta = existing.upstream_meta ?? upstreamModel.upstream_meta;
        if (existing.status === "hidden" && upstreamModel.status !== "hidden") {
          existing.status = upstreamModel.status || "active";
        }
      } else {
        models.set(upstreamModel.alias, {
          alias: upstreamModel.alias,
          modality,
          input_types: inputTypes,
          output_types: outputTypes,
          model_type: upstreamModel.model_type || "ai",
          reasoning_type: upstreamModel.reasoning_type || "standard",
          supports_stream: upstreamModel.supports_stream !== false,
          supports_async: upstreamModel.supports_async !== false,
          image_mode: upstreamModel.image_mode,
          supported_image_sizes: upstreamModel.supported_image_sizes,
          status: upstreamModel.status || "active",
          input_price: prices.input_price ?? undefined,
          output_price: prices.output_price ?? undefined,
          cache_price: prices.cache_price ?? undefined,
          price_unit: prices.price_unit ?? undefined,
          price_time_rules: prices.price_time_rules ?? undefined,
          price_tiers: prices.price_tiers ?? undefined,
          price_timezone: prices.price_timezone ?? undefined,
          custom_fields: upstreamModel.custom_fields,
          watermark: upstreamModel.watermark,
          context_length: upstreamModel.context_length,
          upstream_meta: upstreamModel.upstream_meta,
          routes: [route]
        });
      }
    }
  }

  return [...models.values()].sort((left, right) => left.alias.localeCompare(right.alias));
}

export function listProviderRoutes(config: GatewayConfig): ProviderRouteConfig[] {
  return listModels(config).flatMap((model) => model.routes);
}

/** 列出所有可用的模型分组（status 非 disabled） */
export function listModelGroups(config: GatewayConfig): ModelGroup[] {
  return (config.model_groups || [])
    .filter((group) => group.status !== "disabled")
    .map((group) => {
      const modality = normalizeModality(group.modality);
      return modality && modality !== group.modality ? { ...group, modality } : group;
    });
}

/**
 * 收集分组可达的全部裸模型。
 * 模型组直接引用裸模型；聚合组还可以引用非聚合的模型组，这里一并展开。
 */
export function listGroupRawModels(config: GatewayConfig, group: ModelGroup): ModelConfig[] {
  const rawModels = new Map(listModels(config).map((model) => [model.alias, model]));
  const collected: ModelConfig[] = [];
  const visited = new Set<string>();

  const visit = (current: ModelGroup): void => {
    if (visited.has(current.alias)) {
      return;
    }
    visited.add(current.alias);
    for (const member of current.members) {
      const rawModel = rawModels.get(member.alias);
      if (rawModel) {
        collected.push(rawModel);
        continue;
      }
      const memberGroup = config.model_groups?.find((item) => item.alias === member.alias && item.status !== "disabled");
      if (memberGroup && memberGroup.kind !== "aggregation") {
        visit(memberGroup);
      }
    }
  };

  visit(group);
  return collected;
}

export function selectRoute(model: ModelConfig, stream = false): ProviderRouteConfig | undefined {
  const candidates = model.routes
    .filter((route) => route.status !== "disabled" && (!stream || route.supports_stream !== false))
    .sort((left, right) => (left.priority || 100) - (right.priority || 100));
  if (candidates.length === 0) {
    return undefined;
  }

  const priority = candidates[0].priority || 100;
  return pickWeightedRoute(candidates.filter((route) => (route.priority || 100) === priority));
}

/**
 * 为解析结果挑选执行路由：直连上游模型时只在该上游的路由中挑选，
 * 其余情况（模型组、聚合组、按别名调用）走原有 selectRoute。
 */
export function selectRouteForResolved(
  model: ModelConfig,
  resolved: ResolvedModel,
  stream = false
): ProviderRouteConfig | undefined {
  const direct = resolved.directRoute;
  if (direct) {
    return selectRoute(
      {
        ...model,
        routes: model.routes.filter(
          (route) => route.upstream_id === direct.upstream_id && route.provider_model === direct.provider_model
        )
      },
      stream
    );
  }
  return selectRoute(model, stream);
}

function pickWeightedRoute(routes: ProviderRouteConfig[]): ProviderRouteConfig | undefined {
  const candidates = routes.filter((route) => route.weight === undefined || route.weight > 0);
  if (candidates.length === 0) {
    return undefined;
  }

  const totalWeight = candidates.reduce((sum, route) => sum + (route.weight ?? 1), 0);
  if (totalWeight <= 0) {
    return undefined;
  }

  let remaining = Math.random() * totalWeight;
  for (const route of candidates) {
    remaining -= route.weight ?? 1;
    if (remaining < 0) {
      return route;
    }
  }
  return candidates[candidates.length - 1];
}

/**
 * 把旧版媒体模态（text/image/video/audio/file）归一为新版能力模态。
 * 返回新对象，不修改入参；非法配置原样返回交由校验报错。
 */
export function normalizeGatewayConfig(config: GatewayConfig): GatewayConfig {
  if (!config || typeof config !== "object" || !Array.isArray(config.upstreams)) {
    return config;
  }
  const upstreams = config.upstreams.map((upstream) => {
    if (!upstream || typeof upstream !== "object" || !Array.isArray(upstream.models)) {
      return upstream;
    }
    return {
      ...upstream,
      models: upstream.models.map((model) => {
        if (!model || typeof model !== "object") {
          return model;
        }
        const modality = normalizeModality(model.modality, model);
        return modality && modality !== model.modality ? { ...model, modality } : model;
      })
    };
  });
  const modelGroups = Array.isArray(config.model_groups)
    ? config.model_groups.map((group) => {
        if (!group || typeof group !== "object") {
          return group;
        }
        const modality = normalizeModality(group.modality);
        return modality && modality !== group.modality ? { ...group, modality } : group;
      })
    : config.model_groups;
  return modelGroups === config.model_groups
    ? { ...config, upstreams }
    : { ...config, upstreams, model_groups: modelGroups };
}

export function validateGatewayConfig(config: GatewayConfig): void {
  config = normalizeGatewayConfig(config);
  if (!config || typeof config !== "object" || !Array.isArray(config.upstreams)) {
    throw new Error("upstreams 必须是数组");
  }

  if (config.upstreams.length === 0) {
    throw new Error("至少需要配置一个 upstream");
  }

  const upstreamIds = new Set<string>();
  const aliases = new Map<string, { modality: string; supports_stream: boolean }>();

  for (const upstream of config.upstreams) {
    if (typeof upstream.id !== "string" || upstream.id.length === 0) {
      throw new Error("upstream id 不能为空");
    }
    if (upstreamIds.has(upstream.id)) {
      throw new Error(`upstream id 重复：${upstream.id}`);
    }
    upstreamIds.add(upstream.id);

    if (typeof upstream.plugin_id !== "string" || upstream.plugin_id.length === 0) {
      throw new Error(`upstream ${upstream.id} 必须配置 plugin_id`);
    }
    if (!Array.isArray(upstream.models)) {
      throw new Error(`upstream ${upstream.id} 必须配置 models 数组`);
    }

    validateUpstreamCredentials(upstream.id, upstream);
    validateCustomFields(`upstream ${upstream.id}`, upstream.custom_fields);

    for (const model of upstream.models) {
      if (typeof model.alias !== "string" || model.alias.length === 0) {
        throw new Error(`upstream ${upstream.id} 的 model alias 不能为空`);
      }
      if (typeof model.provider_model !== "string" || model.provider_model.length === 0) {
        throw new Error(`model ${model.alias} 必须配置 provider_model`);
      }
      if (!isModality(model.modality)) {
        throw new Error(`model ${model.alias} 的 modality 无效（可选：${MODEL_MODALITIES.join("、")}）`);
      }
      if (model.model_type !== undefined && !["ai", "traditional"].includes(model.model_type)) {
        throw new Error(`model ${model.alias} 的 model_type 无效`);
      }
      for (const field of ["input_types", "output_types"] as const) {
        const value = model[field];
        if (value === undefined) {
          continue;
        }
        if (!Array.isArray(value) || value.length === 0) {
          throw new Error(`model ${model.alias} 的 ${field} 必须是非空数组`);
        }
        if (value.some((item) => !isModelMediaType(item))) {
          throw new Error(`model ${model.alias} 的 ${field} 只能包含 text、image、audio、video、file`);
        }
        if (new Set(value).size !== value.length) {
          throw new Error(`model ${model.alias} 的 ${field} 不能包含重复项`);
        }
      }
      if (model.reasoning_type !== undefined && !["standard", "reasoning"].includes(model.reasoning_type)) {
        throw new Error(`model ${model.alias} 的 reasoning_type 无效`);
      }
      validateModelPriceFields(`model ${model.alias}`, model);
      validateCustomFields(`model ${model.alias}`, model.custom_fields);
      validateUpstreamModelMeta(`model ${model.alias}`, model.upstream_meta);
      if (
        model.context_length !== undefined &&
        (typeof model.context_length !== "number" || !Number.isFinite(model.context_length) || model.context_length <= 0)
      ) {
        throw new Error(`model ${model.alias} 的 context_length 必须是正数`);
      }
      if (model.watermark !== undefined && typeof model.watermark !== "boolean") {
        throw new Error(`model ${model.alias} 的 watermark 必须是布尔值`);
      }

      const existing = aliases.get(model.alias);
      const supportsStream = model.supports_stream !== false;
      if (existing && existing.modality !== model.modality) {
        throw new Error(`model alias ${model.alias} 的 modality 不一致`);
      }
      if (!existing) {
        aliases.set(model.alias, { modality: model.modality, supports_stream: supportsStream });
      }
    }
  }

  validateModelGroups(config, aliases);
}

/**
 * custom_fields 必须是普通 JSON 对象（非数组、非 null）。
 * 允许空对象：等价于不注入。
 */
function validateCustomFields(owner: string, value: unknown): void {
  if (value === undefined) {
    return;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${owner} 的 custom_fields 必须是对象`);
  }
}

/**
 * 拉取上游模型时带回的元数据校验（仅展示用，不参与路由与计费）。
 * 允许缺省；存在时各字段必须是预期类型。
 */
function validateUpstreamModelMeta(owner: string, value: unknown): void {
  if (value === undefined) {
    return;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${owner} 的 upstream_meta 必须是对象`);
  }
  const meta = value as Record<string, unknown>;
  for (const field of ["name", "owned_by", "description", "upstream_type"] as const) {
    if (meta[field] !== undefined && typeof meta[field] !== "string") {
      throw new Error(`${owner} 的 upstream_meta.${field} 必须是字符串`);
    }
  }
  if (
    meta.context_length !== undefined &&
    (typeof meta.context_length !== "number" || !Number.isFinite(meta.context_length) || meta.context_length <= 0)
  ) {
    throw new Error(`${owner} 的 upstream_meta.context_length 必须是正数`);
  }
  if (
    meta.pricing !== undefined &&
    (!meta.pricing || typeof meta.pricing !== "object" || Array.isArray(meta.pricing))
  ) {
    throw new Error(`${owner} 的 upstream_meta.pricing 必须是对象`);
  }
}

/**
 * 三档价格（输入 / 输出 / 缓存）、计费单位与多重计费方式校验。
 * 价格必须是非负十进制数字字符串；计费单位见 PRICE_UNITS；时间段规则与阶梯档位见 model-price.ts；未配置允许缺省。
 */
function validateModelPriceFields(
  owner: string,
  value: {
    price?: unknown;
    input_price?: unknown;
    output_price?: unknown;
    cache_price?: unknown;
    price_unit?: unknown;
    price_time_rules?: unknown;
    price_tiers?: unknown;
    price_timezone?: unknown;
  }
): void {
  for (const field of ["price", "input_price", "output_price", "cache_price"] as const) {
    const raw = value[field];
    if (raw === undefined) {
      continue;
    }
    if (typeof raw !== "string") {
      throw new Error(`${owner} 的 ${field} 必须是字符串`);
    }
    const text = normalizePriceText(raw);
    if (text === undefined) {
      throw new Error(`${owner} 的 ${field} 不能为空`);
    }
    if (!isValidPriceText(text)) {
      throw new Error(`${owner} 的 ${field} 必须是非负数字`);
    }
  }

  if (value.price_unit !== undefined && !isPriceUnit(value.price_unit)) {
    throw new Error(`${owner} 的 price_unit 无效：${String(value.price_unit)}`);
  }

  normalizePriceTimeRules(owner, value.price_time_rules);
  normalizePriceTiers(owner, value.price_tiers);
  normalizePriceTimezone(owner, value.price_timezone);
}

function validateUpstreamCredentials(upstreamId: string, upstream: UpstreamConfig): void {
  if (!Array.isArray(upstream.credentials) || upstream.credentials.length === 0) {
    return;
  }

  const credIds = new Set<string>();
  for (const cred of upstream.credentials) {
    if (typeof cred.id !== "string" || cred.id.length === 0) {
      throw new Error(`upstream ${upstreamId} 的 credential id 不能为空`);
    }
    if (credIds.has(cred.id)) {
      throw new Error(`upstream ${upstreamId} 的 credential id 重复：${cred.id}`);
    }
    credIds.add(cred.id);

    if (typeof cred.credential_id !== "string" || cred.credential_id.length === 0) {
      throw new Error(`upstream ${upstreamId} 的 credential ${cred.id} 必须配置 credential_id`);
    }

    if (cred.weight !== undefined) {
      if (typeof cred.weight !== "number" || !Number.isFinite(cred.weight) || cred.weight < 0) {
        throw new Error(`upstream ${upstreamId} 的 credential ${cred.id} weight 必须是非负数`);
      }
    }

    if (cred.status !== undefined && !["active", "disabled"].includes(cred.status)) {
      throw new Error(`upstream ${upstreamId} 的 credential ${cred.id} status 无效`);
    }

    validateCredentialLimits(upstreamId, cred.id, cred.limits);
  }
}

function validateCredentialLimits(
  upstreamId: string,
  credentialId: string,
  limits: CredentialLimit[] | undefined
): void {
  if (!limits || limits.length === 0) {
    return;
  }
  if (!Array.isArray(limits)) {
    throw new Error(`upstream ${upstreamId} 的 credential ${credentialId} limits 必须是数组`);
  }

  const validWindows: CredentialLimitWindow[] = ["hour", "day", "week", "month"];
  const seenWindows = new Set<CredentialLimitWindow>();

  for (const limit of limits) {
    if (!validWindows.includes(limit.window)) {
      throw new Error(
        `upstream ${upstreamId} 的 credential ${credentialId} limit window 无效：${String(limit.window)}`
      );
    }
    if (seenWindows.has(limit.window)) {
      throw new Error(
        `upstream ${upstreamId} 的 credential ${credentialId} 重复的 window：${limit.window}`
      );
    }
    seenWindows.add(limit.window);

    const hasMaxRequests = limit.max_requests !== undefined;
    const hasMaxTokens = limit.max_tokens !== undefined;
    if (!hasMaxRequests && !hasMaxTokens) {
      throw new Error(
        `upstream ${upstreamId} 的 credential ${credentialId} limit(${limit.window}) 至少配置 max_requests 或 max_tokens`
      );
    }
    if (hasMaxRequests) {
      if (typeof limit.max_requests !== "number" || !Number.isFinite(limit.max_requests) || limit.max_requests < 0) {
        throw new Error(
          `upstream ${upstreamId} 的 credential ${credentialId} limit(${limit.window}) max_requests 必须是非负数`
        );
      }
    }
    if (hasMaxTokens) {
      if (typeof limit.max_tokens !== "number" || !Number.isFinite(limit.max_tokens) || limit.max_tokens < 0) {
        throw new Error(
          `upstream ${upstreamId} 的 credential ${credentialId} limit(${limit.window}) max_tokens 必须是非负数`
        );
      }
    }
  }
}

function validateModelGroups(
  config: GatewayConfig,
  aliases: Map<string, { modality: string; supports_stream: boolean }>
): void {
  const groups = config.model_groups;
  if (!groups) {
    return;
  }
  if (!Array.isArray(groups)) {
    throw new Error("model_groups 必须是数组");
  }

  const groupAliases = new Set<string>();
  const groupByAlias = new Map<string, ModelGroup>();
  const reservedDefaultAliases = new Set(["tier:advanced", "tier:standard", "tier:basic"]);

  // 第一遍：基础字段、别名唯一性与成员结构
  for (const group of groups) {
    if (typeof group.alias !== "string" || group.alias.length === 0) {
      throw new Error("model group alias 不能为空");
    }
    if (groupAliases.has(group.alias)) {
      throw new Error(`model group alias 重复：${group.alias}`);
    }
    groupAliases.add(group.alias);

    if (aliases.has(group.alias)) {
      throw new Error(`model group alias 与已有模型 alias 冲突：${group.alias}`);
    }

    if (!isModality(group.modality)) {
      throw new Error(`model group ${group.alias} 的 modality 无效（可选：${MODEL_MODALITIES.join("、")}）`);
    }

    if (group.status !== undefined && !["active", "disabled"].includes(group.status)) {
      throw new Error(`model group ${group.alias} 的 status 无效`);
    }

    if (group.kind !== undefined && !["aggregation", "model_group"].includes(group.kind)) {
      throw new Error(`model group ${group.alias} 的 kind 无效：${String(group.kind)}`);
    }

    validateModelPriceFields(`model group ${group.alias}`, group);

    if (!Array.isArray(group.members) || group.members.length === 0) {
      throw new Error(`model group ${group.alias} 必须至少有一个成员`);
    }

    const memberAliases = new Set<string>();
    for (const member of group.members) {
      if (typeof member.alias !== "string" || member.alias.length === 0) {
        throw new Error(`model group ${group.alias} 的 member alias 不能为空`);
      }
      if (memberAliases.has(member.alias)) {
        throw new Error(`model group ${group.alias} 的 member alias 重复：${member.alias}`);
      }
      memberAliases.add(member.alias);

      if (member.weight !== undefined) {
        if (typeof member.weight !== "number" || !Number.isFinite(member.weight) || member.weight < 0) {
          throw new Error(`model group ${group.alias} 的 member ${member.alias} weight 必须是非负数`);
        }
      }
    }

    if (group.fallback_member_alias) {
      if (!memberAliases.has(group.fallback_member_alias)) {
        throw new Error(
          `model group ${group.alias} 的 fallback_member_alias ${group.fallback_member_alias} 不在 members 中`
        );
      }
    }

    groupByAlias.set(group.alias, group);
  }

  // 第二遍：成员引用、模态与分组种类约束
  // - 模型组成员必须是裸模型；
  // - 聚合组成员可以是裸模型，也可以是非聚合的模型组；不能聚合另一个聚合组。
  for (const group of groups) {
    const isAggregation = group.kind === "aggregation";
    for (const member of group.members) {
      const memberModel = aliases.get(member.alias);
      if (memberModel) {
        if (memberModel.modality !== group.modality) {
          throw new Error(
            `model group ${group.alias} 的 modality(${group.modality}) 与成员 ${member.alias} 的 modality(${memberModel.modality}) 不一致`
          );
        }
        continue;
      }

      const memberGroup = groupByAlias.get(member.alias);
      if (!memberGroup) {
        throw new Error(`model group ${group.alias} 引用了不存在的模型或模型组：${member.alias}`);
      }
      if (!isAggregation) {
        throw new Error(`模型组 ${group.alias} 的成员必须是模型；只有聚合组可以引用模型组：${member.alias}`);
      }
      if (memberGroup.kind === "aggregation") {
        throw new Error(`聚合组 ${group.alias} 不能聚合另一个聚合组：${member.alias}`);
      }
      if (memberGroup.modality !== group.modality) {
        throw new Error(
          `model group ${group.alias} 的 modality(${group.modality}) 与成员模型组 ${member.alias} 的 modality(${memberGroup.modality}) 不一致`
        );
      }
    }
  }

  // 默认三组别名只能各存在一个
  for (const reserved of reservedDefaultAliases) {
    const matches = groups.filter((group) => group.alias === reserved);
    if (matches.length > 1) {
      throw new Error(`默认组别名 ${reserved} 重复`);
    }
  }
}

function toProviderRoute(upstream: UpstreamConfig, model: UpstreamModelConfig): ProviderRouteConfig {
  const defaultCredential = upstream.credential_id || listUpstreamCredentials(upstream)[0]?.credential_id;
  const modality = normalizeModality(model.modality, model) ?? model.modality;
  return {
    upstream_id: upstream.id,
    upstream_name: upstream.name,
    plugin_id: upstream.plugin_id,
    provider_model: model.provider_model,
    credential_id: defaultCredential,
    base_url: upstream.base_url,
    config: upstream.config,
    upstream_custom_fields: upstream.custom_fields,
    model_custom_fields: model.custom_fields,
    watermark: model.watermark,
    modality,
    input_types: model.input_types,
    output_types: model.output_types,
    reasoning_type: model.reasoning_type || "standard",
    supports_stream: model.supports_stream !== false,
    supports_async: model.supports_async !== false,
    image_mode: model.image_mode,
    supported_image_sizes: model.supported_image_sizes,
    priority: model.priority,
    weight: model.weight,
    status: model.status || "active"
  };
}
