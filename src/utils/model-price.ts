import type { PriceTier, PriceTimeRule, PriceUnit } from "../types";

/**
 * 模型/模型组的计费价格（仅作为价格标记与展示元数据，不涉及扣费）。
 *
 * 计费单位（`price_unit`，三档价格共用）：
 * - `per_1m_tokens` 每百万 Token（文本类模型）
 * - `per_call`      每次调用（图片等按次计费的模型）
 * - `per_second`    每秒（视频、音频等按时长计费的模型）
 *
 * 基础三档价格：
 * - `input_price`  输入价格（提示词 / 输入 Token / 输入时长秒数）
 * - `output_price` 输出价格（生成内容 / 输出 Token / 生成时长秒数）
 * - `cache_price`  缓存命中价格（缓存输入 Token）
 *
 * 多重计费方式（可叠加，优先级从高到低）：
 * 1. 时间段价格 `price_time_rules`：命中时段的规则覆盖其给出的价格字段；
 * 2. 阶梯价格 `price_tiers`：按计费周期内累计用量落在的档位覆盖其给出的价格字段；
 * 3. 基础三档价格。
 * 时间段按 `price_timezone`（默认 Asia/Shanghai）判断本地时间；多条规则重叠时取配置顺序中第一条命中的。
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

/** 时间段价格规则最多条数。 */
export const MAX_PRICE_TIME_RULES = 17;

/** 阶梯价格最多档数。 */
export const MAX_PRICE_TIERS = 7;

/** 时间段规则的默认计费时区。 */
export const DEFAULT_PRICE_TIMEZONE = "Asia/Shanghai";

/** 可携带三档价格与多重计费方式的配置对象（模型条目、聚合模型、模型组均复用）。 */
export interface ModelPriceConfig {
  /** @deprecated 旧版单一价格；读取时视为输入与输出同价，请改用三档价格 */
  price?: string;
  input_price?: string;
  output_price?: string;
  cache_price?: string;
  price_unit?: PriceUnit;
  /** 时间段价格规则（可选） */
  price_time_rules?: PriceTimeRule[];
  /** 阶梯价格档位（可选） */
  price_tiers?: PriceTier[];
  /** 时间段规则的计费时区（IANA 时区名） */
  price_timezone?: string;
}

/** 对外输出的三档价格与多重计费方式，未配置为 `null`。 */
export interface ResolvedModelPrices {
  input_price: string | null;
  output_price: string | null;
  cache_price: string | null;
  price_unit: PriceUnit | null;
  /** 时间段规则的计费时区；未配置为 `null`（按默认时区解释） */
  price_timezone: string | null;
  /** 规范化后的时间段价格规则；未配置为 `null` */
  price_time_rules: PriceTimeRule[] | null;
  /** 规范化后的阶梯价格档位；未配置为 `null` */
  price_tiers: PriceTier[] | null;
}

/** 价格格式：非负十进制数字，最多 8 位小数（覆盖 0.0000001 这类极低价）。 */
const PRICE_PATTERN = /^\d+(\.\d{1,8})?$/;

/** 开始时间：HH:MM，00:00~23:59。 */
const START_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** 结束时间：HH:MM，00:00~24:00（允许 24:00 表示当天结束）。 */
const END_TIME_PATTERN = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;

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

/** 是否为合法的 IANA 时区名。 */
export function isValidPriceTimezone(value: string): boolean {
  if (!value) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function normalizeOverridePrice(owner: string, field: string, raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new Error(`${owner} 的 ${field} 必须是字符串`);
  }
  const text = normalizePriceText(raw);
  if (text === undefined) {
    return undefined;
  }
  if (!isValidPriceText(text)) {
    throw new Error(`${owner} 的 ${field} 必须是非负数字`);
  }
  return text;
}

function readOverridePrices(
  owner: string,
  input: Record<string, unknown>
): Pick<PriceTimeRule, "input_price" | "output_price" | "cache_price"> {
  const prices: Pick<PriceTimeRule, "input_price" | "output_price" | "cache_price"> = {};
  for (const field of MODEL_PRICE_FIELDS) {
    const price = normalizeOverridePrice(owner, field, input[field]);
    if (price !== undefined) {
      prices[field] = price;
    }
  }
  return prices;
}

/**
 * 校验并规范化时间段价格规则。
 * - 允许缺省 / 空数组（返回 undefined）；
 * - start 取 HH:MM（00:00~23:59），end 取 HH:MM（00:00~24:00），两者不能相同；
 * - days 为 1~7 的整数（1=周一 … 7=周日），可缺省表示每天；
 * - 每条规则至少配置 input_price / output_price / cache_price 中的一项。
 */
export function normalizePriceTimeRules(owner: string, value: unknown): PriceTimeRule[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(`${owner} 的 price_time_rules 必须是数组`);
  }
  if (value.length === 0) {
    return undefined;
  }
  if (value.length > MAX_PRICE_TIME_RULES) {
    throw new Error(`${owner} 的 price_time_rules 最多 ${MAX_PRICE_TIME_RULES} 条`);
  }

  const rules: PriceTimeRule[] = [];
  value.forEach((raw, index) => {
    const where = `${owner} 的 price_time_rules[${index}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`${where} 必须是对象`);
    }
    const input = raw as Record<string, unknown>;

    let name: string | undefined;
    if (input.name !== undefined && input.name !== null) {
      if (typeof input.name !== "string") {
        throw new Error(`${where}.name 必须是字符串`);
      }
      name = input.name.trim() || undefined;
    }

    let days: number[] | undefined;
    if (input.days !== undefined && input.days !== null) {
      if (!Array.isArray(input.days) || input.days.length === 0) {
        throw new Error(`${where}.days 必须是非空数组`);
      }
      const unique = new Set<number>();
      for (const day of input.days) {
        if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 7) {
          throw new Error(`${where}.days 只能包含 1~7 的整数（1=周一 … 7=周日）`);
        }
        unique.add(day);
      }
      days = [...unique].sort((left, right) => left - right);
    }

    const start = typeof input.start === "string" ? input.start.trim() : input.start;
    if (typeof start !== "string" || !START_TIME_PATTERN.test(start)) {
      throw new Error(`${where}.start 必须是 HH:MM（00:00~23:59）`);
    }
    const end = typeof input.end === "string" ? input.end.trim() : input.end;
    if (typeof end !== "string" || !END_TIME_PATTERN.test(end)) {
      throw new Error(`${where}.end 必须是 HH:MM（00:00~24:00）`);
    }
    if (start === end) {
      throw new Error(`${where} 的 start 与 end 不能相同`);
    }

    const prices = readOverridePrices(where, input);
    if (!prices.input_price && !prices.output_price && !prices.cache_price) {
      throw new Error(`${where} 至少需要配置 input_price、output_price、cache_price 中的一项`);
    }

    rules.push({
      ...(name ? { name } : {}),
      ...(days ? { days } : {}),
      start,
      end,
      ...prices
    });
  });

  return rules;
}

/**
 * 校验并规范化阶梯价格档位。
 * - 允许缺省 / 空数组（返回 undefined）；
 * - up_to 为正数（含上限），按档位升序严格递增；仅最后一档可不填 up_to（表示以上不封顶）；
 * - 每档至少配置 input_price / output_price / cache_price 中的一项。
 */
export function normalizePriceTiers(owner: string, value: unknown): PriceTier[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(`${owner} 的 price_tiers 必须是数组`);
  }
  if (value.length === 0) {
    return undefined;
  }
  if (value.length > MAX_PRICE_TIERS) {
    throw new Error(`${owner} 的 price_tiers 最多 ${MAX_PRICE_TIERS} 档`);
  }

  const tiers: PriceTier[] = [];
  let previous: number | undefined;
  value.forEach((raw, index) => {
    const where = `${owner} 的 price_tiers[${index}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`${where} 必须是对象`);
    }
    const input = raw as Record<string, unknown>;
    const isLast = index === value.length - 1;

    let upTo: string | undefined;
    const rawUpTo = input.up_to;
    if (rawUpTo !== undefined && rawUpTo !== null && rawUpTo !== "") {
      if (typeof rawUpTo !== "string" && typeof rawUpTo !== "number") {
        throw new Error(`${where}.up_to 必须是数字`);
      }
      const text = String(rawUpTo).trim();
      if (!isValidPriceText(text)) {
        throw new Error(`${where}.up_to 必须是非负数字`);
      }
      const numeric = Number(text);
      if (!(numeric > 0)) {
        throw new Error(`${where}.up_to 必须大于 0`);
      }
      if (previous !== undefined && numeric <= previous) {
        throw new Error(`${where}.up_to 必须大于上一档上限`);
      }
      previous = numeric;
      upTo = text;
    } else if (!isLast) {
      throw new Error(`${where}.up_to 不能为空（仅最后一档可不封顶）`);
    }

    const prices = readOverridePrices(where, input);
    if (!prices.input_price && !prices.output_price && !prices.cache_price) {
      throw new Error(`${where} 至少需要配置 input_price、output_price、cache_price 中的一项`);
    }

    tiers.push({
      ...(upTo !== undefined ? { up_to: upTo } : {}),
      ...prices
    });
  });

  return tiers;
}

/** 校验并规范化时间段规则的计费时区（IANA 时区名）；缺省返回 undefined。 */
export function normalizePriceTimezone(owner: string, value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`${owner} 的 price_timezone 必须是字符串`);
  }
  const text = value.trim();
  if (!text) {
    return undefined;
  }
  if (!isValidPriceTimezone(text)) {
    throw new Error(`${owner} 的 price_timezone 无效：${text}`);
  }
  return text;
}

function safeNormalize<T>(normalize: () => T | undefined): T | null {
  try {
    return normalize() ?? null;
  } catch {
    return null;
  }
}

/**
 * 解析三档价格与多重计费方式，兼容旧版 `price`。
 * 旧值只补空位：显式配置的 input_price / output_price 优先。
 * 时间段规则与阶梯档位做规范化拷贝；非法内容按未配置处理（保存前已有校验拦截）。
 */
export function resolveModelPrices(config: ModelPriceConfig | undefined): ResolvedModelPrices {
  const legacy = normalizePriceText(config?.price);
  return {
    input_price: normalizePriceText(config?.input_price) ?? legacy ?? null,
    output_price: normalizePriceText(config?.output_price) ?? legacy ?? null,
    cache_price: normalizePriceText(config?.cache_price) ?? null,
    price_unit: config?.price_unit ?? null,
    price_timezone: safeNormalize(() => normalizePriceTimezone("model", config?.price_timezone)),
    price_time_rules: safeNormalize(() => normalizePriceTimeRules("model", config?.price_time_rules)),
    price_tiers: safeNormalize(() => normalizePriceTiers("model", config?.price_tiers))
  };
}

/** 是否配置了任一价格（基础三档、时间段规则或阶梯档位）。 */
export function hasModelPrice(prices: ResolvedModelPrices): boolean {
  return Boolean(
    prices.input_price ||
      prices.output_price ||
      prices.cache_price ||
      prices.price_time_rules?.length ||
      prices.price_tiers?.length
  );
}

/** 用量对应的阶梯档位下标（从 0 开始）；用量非法或超出已设上限时返回 -1。 */
export function resolveTierIndex(tiers: readonly PriceTier[] | null | undefined, usage: number): number {
  if (!tiers || !tiers.length || !Number.isFinite(usage) || usage < 0) {
    return -1;
  }
  for (let index = 0; index < tiers.length; index++) {
    const upTo = tiers[index].up_to;
    if (upTo === undefined || upTo === null || upTo === "") {
      return index;
    }
    if (usage <= Number(upTo)) {
      return index;
    }
  }
  return -1;
}

const WEEKDAY_BY_SHORT_NAME: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

function minutesOfTime(text: string): number {
  const [hour, minute] = text.split(":").map(Number);
  return hour * 60 + minute;
}

/** 把时刻换算到指定时区的本地星期（1=周一 … 7=周日）与当日分钟数。 */
function localWeekdayAndMinutes(at: Date, timeZone: string): { weekday: number; minutes: number } | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23"
    }).formatToParts(at);
    const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    const weekday = WEEKDAY_BY_SHORT_NAME[pick("weekday")];
    const hour = Number(pick("hour"));
    const minute = Number(pick("minute"));
    if (weekday === undefined || !Number.isFinite(hour) || !Number.isFinite(minute)) {
      return null;
    }
    return { weekday, minutes: hour * 60 + minute };
  } catch {
    return null;
  }
}

function timeRuleMatches(rule: PriceTimeRule, weekday: number, minutes: number): boolean {
  const start = minutesOfTime(rule.start);
  const end = minutesOfTime(rule.end);
  const days = rule.days;
  const allowed = (day: number) => !days || days.length === 0 || days.includes(day);

  if (start < end) {
    return minutes >= start && minutes < end && allowed(weekday);
  }
  // 跨午夜：晚间段属于开始当天，凌晨段属于前一天开始、跨入当天
  if (minutes >= start) {
    return allowed(weekday);
  }
  if (minutes < end) {
    return allowed(weekday === 1 ? 7 : weekday - 1);
  }
  return false;
}

/** 指定时刻命中的时间段规则下标（按配置顺序取第一条命中的）；未命中返回 -1。 */
export function resolveTimeRuleIndex(
  rules: readonly PriceTimeRule[] | null | undefined,
  at: Date,
  timeZone: string = DEFAULT_PRICE_TIMEZONE
): number {
  if (!rules || !rules.length) {
    return -1;
  }
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) {
    return -1;
  }
  const local = localWeekdayAndMinutes(at, isValidPriceTimezone(timeZone) ? timeZone : DEFAULT_PRICE_TIMEZONE);
  if (!local) {
    return -1;
  }
  for (let index = 0; index < rules.length; index++) {
    if (timeRuleMatches(rules[index], local.weekday, local.minutes)) {
      return index;
    }
  }
  return -1;
}

/** 计算生效价格时的上下文。 */
export interface PriceResolutionContext {
  /** 调用发生的时刻，用于匹配时间段规则；缺省取当前时间 */
  at?: Date;
  /** 计费周期内累计用量（计量单位同 price_unit），用于匹配阶梯档位；缺省按 0 处理 */
  usage?: number;
}

/** 生效价格：基础三档价格依次被阶梯档位、时间段规则覆盖后的结果。 */
export interface EffectiveModelPrices extends ResolvedModelPrices {
  /** 命中的时间段规则下标（对应 price_time_rules），未命中为 `null` */
  matched_time_rule_index: number | null;
  /** 命中的阶梯档位下标（对应 price_tiers），未命中为 `null` */
  matched_tier_index: number | null;
}

/**
 * 解析指定时刻与用量下的生效价格。
 * 优先级：时间段规则（命中时覆盖其给出的字段）> 阶梯档位（按用量覆盖其给出的字段）> 基础三档价格。
 */
export function resolveEffectivePrices(
  config: ModelPriceConfig | undefined,
  context: PriceResolutionContext = {}
): EffectiveModelPrices {
  const base = resolveModelPrices(config);
  let inputPrice = base.input_price;
  let outputPrice = base.output_price;
  let cachePrice = base.cache_price;

  const tierIndex = resolveTierIndex(base.price_tiers, context.usage ?? 0);
  if (tierIndex >= 0 && base.price_tiers) {
    const tier = base.price_tiers[tierIndex];
    inputPrice = tier.input_price ?? inputPrice;
    outputPrice = tier.output_price ?? outputPrice;
    cachePrice = tier.cache_price ?? cachePrice;
  }

  const ruleIndex = resolveTimeRuleIndex(
    base.price_time_rules,
    context.at ?? new Date(),
    base.price_timezone ?? DEFAULT_PRICE_TIMEZONE
  );
  if (ruleIndex >= 0 && base.price_time_rules) {
    const rule = base.price_time_rules[ruleIndex];
    inputPrice = rule.input_price ?? inputPrice;
    outputPrice = rule.output_price ?? outputPrice;
    cachePrice = rule.cache_price ?? cachePrice;
  }

  return {
    ...base,
    input_price: inputPrice,
    output_price: outputPrice,
    cache_price: cachePrice,
    matched_time_rule_index: ruleIndex >= 0 ? ruleIndex : null,
    matched_tier_index: tierIndex >= 0 ? tierIndex : null
  };
}
