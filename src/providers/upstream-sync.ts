/**
 * 上游模型信息的同步：把上游 /models 返回的价格、上下文长度等字段
 * 归一成网关模型条目可直接使用的字段。
 *
 * 价格来源支持两种形态：
 * 1. 网关原生字段：`input_price` / `output_price` / `cache_price` / `price_unit`（字符串，原样采用）；
 * 2. OpenRouter 风格 `pricing.prompt` / `pricing.completion` / `pricing.input_cache_read`
 *    （每 token 价格字符串，如 `"0.0000003"`），换算为每 1M token 后写入三档价格；
 *    若只有 `pricing.request`（每次调用价格），按 `per_call` 写入。
 */
import type { PriceUnit } from "../types";
import { isPriceUnit, isValidPriceText, normalizePriceText } from "../utils/model-price";

export interface UpstreamSyncedFields {
  /** 上下文窗口长度（token） */
  context_length?: number;
  input_price?: string;
  output_price?: string;
  cache_price?: string;
  price_unit?: PriceUnit;
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** 数字 → 网关价格文本（最多 8 位小数，去掉末尾 0）。 */
function priceText(value: number): string | undefined {
  if (!Number.isFinite(value) || value < 0) {
    return undefined;
  }
  const text = value === 0 ? "0" : value.toFixed(8).replace(/\.?0+$/, "");
  return text && isValidPriceText(text) ? text : undefined;
}

/** 每 token 价格 → 每 1M token 价格文本。 */
function perTokenToPerMillion(value: unknown): string | undefined {
  const n = nonNegativeNumber(value);
  if (n === undefined) {
    return undefined;
  }
  return priceText(n * 1_000_000);
}

function priceString(value: unknown): string | undefined {
  const text = normalizePriceText(value);
  if (!text || !isValidPriceText(text)) {
    return undefined;
  }
  return text;
}

/**
 * 从上游模型条目（或拉取接口返回的条目）提取需要同步到模型配置的字段。
 * 未识别/缺失时返回空对象，调用方保留模型现有值。
 */
export function resolveUpstreamSyncedFields(input: Record<string, unknown>): UpstreamSyncedFields {
  const fields: UpstreamSyncedFields = {};

  const contextLength =
    positiveNumber(input.context_length) ??
    positiveNumber(input.context_window) ??
    positiveNumber(input.max_context_length) ??
    positiveNumber(input.max_model_len) ??
    positiveNumber(plainObject(input.top_provider)?.context_length);
  if (contextLength !== undefined) {
    fields.context_length = Math.round(contextLength);
  }

  // 1. 网关原生价格字段
  const nativeInput = priceString(input.input_price);
  const nativeOutput = priceString(input.output_price);
  const nativeCache = priceString(input.cache_price);
  if (nativeInput || nativeOutput || nativeCache) {
    if (nativeInput) fields.input_price = nativeInput;
    if (nativeOutput) fields.output_price = nativeOutput;
    if (nativeCache) fields.cache_price = nativeCache;
    if (isPriceUnit(input.price_unit)) fields.price_unit = input.price_unit;
    return fields;
  }

  // 2. OpenRouter 风格 pricing（每 token 价格字符串 → 每 1M token）
  const pricing = plainObject(input.pricing);
  if (!pricing) {
    return fields;
  }
  const prompt = perTokenToPerMillion(pricing.prompt);
  const completion = perTokenToPerMillion(pricing.completion);
  const cacheRead = perTokenToPerMillion(pricing.input_cache_read);
  if (prompt !== undefined || completion !== undefined || cacheRead !== undefined) {
    if (prompt !== undefined) fields.input_price = prompt;
    if (completion !== undefined) fields.output_price = completion;
    if (cacheRead !== undefined) fields.cache_price = cacheRead;
    fields.price_unit = "per_1m_tokens";
    return fields;
  }

  // 3. 仅按次计费（pricing.request）
  const request = priceString(pricing.request);
  if (request && request !== "0") {
    fields.input_price = request;
    fields.output_price = request;
    fields.price_unit = "per_call";
  }
  return fields;
}
