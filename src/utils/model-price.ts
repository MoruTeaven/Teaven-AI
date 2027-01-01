import type { PriceUnit } from "../types";

/**
 * 模型/模型组的计费价格。
 *
 * 三档价格共用同一个计费单位（`price_unit`）：
 * - `per_1m_tokens` 每百万 Token（文本类模型）
 * - `per_call`      每次调用（图片等按次计费的模型）
 * - `per_second`    每秒（视频、音频等按时长计费的模型）
 *
 * 三档价格：
 * - `input_price`  输入价格（提示词 / 输入 Token / 输入时长秒数）
 * - `output_price` 输出价格（生成内容 / 输出 Token / 生成时长秒数）
 * - `cache_price`  缓存命中价格（缓存输入 Token）
 *
 * 旧版单一字段 `price` 作为兼容写法：未显式设置输入/输出价格时，两者都取该值。
 */

/** 支持的计费单位（与 PriceUnit 保持一致，校验与界面下拉共用这一份清单）。 */
export const PRICE_UNITS = ["per_1m_tokens", "per_call", "per_second"] as const satisfies readonly PriceUnit[];

export type KnownPriceUnit = (typeof PRICE_UNITS)[number];

/** 是否为受支持的计费单位。 */
export function isPriceUnit(value: unknown): value is PriceUnit {
  return typeof value === "string" && (PRICE_UNITS as readonly string[]).includes(value);
}

/** 计费单位对应的中文价格后缀（展示用，如 `0.5 元 / 秒`）。 */
export const PRICE_UNIT_SUFFIXES: Record<KnownPriceUnit, string> = {
  per_1m_tokens: " 元 / 1M Token",
  per_call: " 元 / 次",
  per_second: " 元 / 秒"
};

/** 三档价格的字段名。 */
export const MODEL_PRICE_FIELDS = ["input_price", "output_price", "cache_price"] as const;

export type ModelPriceField = (typeof MODEL_PRICE_FIELDS)[number];

/** 可携带三档价格的配置对象（模型条目、聚合模型、模型组均复用）。 */
export interface ModelPriceConfig {
  /** @deprecated 旧版单一价格；读取时视为输入与输出同价，请改用三档价格 */
  price?: string;
  input_price?: string;
  output_price?: string;
  cache_price?: string;
  price_unit?: PriceUnit;
}

/** 对外输出的三档价格，未配置为 `null`。 */
export interface ResolvedModelPrices {
  input_price: string | null;
  output_price: string | null;
  cache_price: string | null;
  price_unit: PriceUnit | null;
}

/** 价格格式：非负十进制数字，最多 8 位小数（覆盖 0.0000001 这类极低价）。 */
const PRICE_PATTERN = /^\d+(\.\d{1,8})?$/;

export function normalizePriceText(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function isValidPriceText(value: string): boolean {
  return PRICE_PATTERN.test(value.trim());
}

/**
 * 解析三档价格，兼容旧版 `price`。
 * 旧值只补空位：显式配置的 input_price / output_price 优先。
 */
export function resolveModelPrices(config: ModelPriceConfig | undefined): ResolvedModelPrices {
  const legacy = normalizePriceText(config?.price);
  return {
    input_price: normalizePriceText(config?.input_price) ?? legacy ?? null,
    output_price: normalizePriceText(config?.output_price) ?? legacy ?? null,
    cache_price: normalizePriceText(config?.cache_price) ?? null,
    price_unit: config?.price_unit ?? null
  };
}

/** 三档价格是否全部未配置。 */
export function hasModelPrice(prices: ResolvedModelPrices): boolean {
  return Boolean(prices.input_price || prices.output_price || prices.cache_price);
}
