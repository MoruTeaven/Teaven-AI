/**
 * 上游模型列表条目的归一与元数据提取。
 *
 * 各上游的模型列表接口字段不同：OpenAI 兼容协议标准字段是 `id / object / created / owned_by`，
 * 聚合网关（如 OpenRouter）还会带回 `name / description / context_length / architecture / pricing`，
 * Cloudflare 的模型目录则带回 `model_id / name / description / pricing` 等。
 * 这里统一成 `ProviderModelInfo`，并把上游返回的其他字段原样保留，避免解析时丢数据。
 */
import type { UpstreamModelMeta } from "../types";
import type { ProviderModelInfo } from "./types";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * 归一单个上游模型条目。
 * - `id` 缺失（或不是非空字符串）时返回 undefined，由调用方过滤掉；
 * - 已知字段（name / owned_by / description / context_length / pricing）按类型归一；
 * - 其余字段原样保留在结果里，便于后续扩展与排查。
 */
export function normalizeProviderModelInfo(item: Record<string, unknown>): ProviderModelInfo | undefined {
  const id = nonEmptyString(item.id);
  if (!id) {
    return undefined;
  }

  const info: ProviderModelInfo = { ...item, id };

  const name = nonEmptyString(item.name);
  if (name) {
    info.name = name;
  } else {
    delete info.name;
  }

  const ownedBy = nonEmptyString(item.owned_by);
  if (ownedBy) {
    info.owned_by = ownedBy;
  } else {
    delete info.owned_by;
  }

  const description = nonEmptyString(item.description);
  if (description) {
    info.description = description;
  } else {
    delete info.description;
  }

  if (typeof item.context_length === "number" && Number.isFinite(item.context_length) && item.context_length > 0) {
    info.context_length = item.context_length;
  } else {
    delete info.context_length;
  }

  if (isPlainRecord(item.pricing)) {
    info.pricing = item.pricing;
  } else {
    delete info.pricing;
  }

  return info;
}

/** 从归一后的上游条目中提取需要落库的元数据（仅展示用字段）。 */
export function providerModelMeta(info: ProviderModelInfo): UpstreamModelMeta {
  const meta: UpstreamModelMeta = {};
  const name = nonEmptyString(info.name);
  if (name) meta.name = name;
  const ownedBy = nonEmptyString(info.owned_by);
  if (ownedBy) meta.owned_by = ownedBy;
  const description = nonEmptyString(info.description);
  if (description) meta.description = description;
  if (typeof info.context_length === "number" && Number.isFinite(info.context_length) && info.context_length > 0) {
    meta.context_length = info.context_length;
  }
  if (isPlainRecord(info.pricing)) {
    meta.pricing = info.pricing;
  }
  return meta;
}
