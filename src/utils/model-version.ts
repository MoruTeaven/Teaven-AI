/**
 * 模型版本识别与版本回退选择。
 *
 * 目标：用户请求一个不存在的模型时（例如 `gpt-6.1-astra`），
 * 若目录里存在「同一套模型的其它版本」（例如 `gpt-6.2-astra`、`gpt-6.3-astra`），
 * 可以按站点设置路由到最新 / 最旧 / 随机的一个版本，而不是直接 404。
 *
 * 同族判定（自动，无需人工登记）：
 * 1. 别名按分隔符（`-` `_` `:` `/` `@` 空格）拆成段；点号保留在段内，因为版本号用点连接；
 * 2. 纯数字段（含小数，如 `6.1`）或 `v` 前缀数字段（如 `v2`）识别为「版本段」；
 * 3. 去掉版本段后，其余段小写归一化拼成的串即「族键」。
 *    族键相同、且各自至少有 1 个版本段 → 视为同一套模型的不同版本。
 *    若出现多个版本段（如 `gpt_6_3_astra`），以最后一个为准，其余仍从族键中剔除。
 *
 * 因此 `gpt-6.1-astra` / `gpt-6.3-astra` / `gpt_6_3_astra` 同族，
 * 而 `gpt-6.3-astra` 与 `gpt-6.3-nova` 不同族（后者族键不同）。
 */
import type { ModelVersionFallbackMode } from "../types";

/** 全部可用的回退路由模式（固定顺序，供界面与校验复用） */
export const MODEL_VERSION_FALLBACK_MODES: readonly ModelVersionFallbackMode[] = [
  "off",
  "latest",
  "oldest",
  "random"
];

/** 未配置时的默认模式：不回退，保持原有行为 */
export const DEFAULT_MODEL_VERSION_FALLBACK_MODE: ModelVersionFallbackMode = "off";

// 点号不参与切分：版本号本身用点连接（如 6.1），拆段时要把它留在段内。
const DELIMITER_PATTERN = /([-_:/@\s]+)/;
const VERSION_SEGMENT_PATTERN = /^(?:\d+(?:\.\d+)*|v\d+(?:\.\d+)*)$/;
interface ModelNameToken {
  segment: string;
  /** 该段前面的分隔符；首个段为 undefined */
  separator: string | undefined;
}

function tokenize(alias: string): ModelNameToken[] {
  const parts = alias.trim().split(DELIMITER_PATTERN);
  const tokens: ModelNameToken[] = [];
  let separator: string | undefined;
  for (const part of parts) {
    if (part.length === 0) {
      continue;
    }
    if (DELIMITER_PATTERN.test(part)) {
      separator = part;
      continue;
    }
    tokens.push({ segment: part, separator });
    separator = undefined;
  }
  return tokens;
}

export interface ParsedModelVersion {
  /** 去掉版本段后的族键；没有版本段时为 undefined */
  family: string | undefined;
  /** 版本串（小写、去掉 `v` 前缀），如 `6.3`；没有版本段时为 undefined */
  version: string | undefined;
}

function normalizeVersionSegment(segment: string): string {
  const lower = segment.toLowerCase();
  return lower.startsWith("v") ? lower.slice(1) : lower;
}

/**
 * 解析模型别名的族键与版本号。
 * 没有任何版本段时返回 `{ family: undefined, version: undefined }`。
 */
export function parseModelVersion(alias: string): ParsedModelVersion {
  const baseSegments: string[] = [];
  let version: string | undefined;

  // 取第一个版本段为版本号，其余版本段只从族键中剔除。
  // 兼容 `gpt_6_3_astra` 这种下划线写法：以 `_` 连接、且都是纯整数的连续段拼成一个小数版本。
  const tokens = tokenize(alias);
  let versionParts: string[] | undefined;
  for (let index = 0; index < tokens.length; index += 1) {
    const lower = tokens[index].segment.toLowerCase();
    if (!VERSION_SEGMENT_PATTERN.test(lower)) {
      baseSegments.push(lower);
      continue;
    }
    if (versionParts) {
      // 已有版本号，后续版本段只剔除
      continue;
    }
    versionParts = [normalizeVersionSegment(lower)];
    while (index + 1 < tokens.length) {
      const next = tokens[index + 1];
      if (next.separator !== "_" || !/^\d+$/.test(next.segment)) {
        break;
      }
      versionParts.push(next.segment);
      index += 1;
    }
  }
  if (versionParts) {
    version = versionParts.join(".");
  }

  if (!version) {
    return { family: undefined, version: undefined };
  }
  return { family: baseSegments.join("-"), version };
}

/**
 * 比较两个版本串的先后：返回负数表示 left 更旧，正数表示 left 更新，0 表示等价。
 * 逐级按数字比较，因此 `6.10` 会正确地大于 `6.9`。
 */
export function compareModelVersions(left: string, right: string): number {
  const leftParts = left.split(".");
  const rightParts = right.split(".");
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const leftValue = Number.parseInt(leftParts[index] ?? "0", 10);
    const rightValue = Number.parseInt(rightParts[index] ?? "0", 10);
    if (leftValue !== rightValue) {
      return leftValue < rightValue ? -1 : 1;
    }
  }
  return 0;
}

/** 从候选别名中挑出与 requestedAlias 同族的全部版本（不含请求名自身）。 */
export function listSameFamilyCandidates(requestedAlias: string, availableAliases: readonly string[]): string[] {
  const requested = parseModelVersion(requestedAlias);
  if (!requested.family || !requested.version) {
    return [];
  }

  const result: string[] = [];
  for (const alias of availableAliases) {
    if (alias === requestedAlias) {
      continue;
    }
    const candidate = parseModelVersion(alias);
    if (candidate.family === requested.family && candidate.version) {
      result.push(alias);
    }
  }
  return result;
}

/**
 * 按回退模式在同一套模型的候选版本中挑一个。
 * - `off` 或没有候选：返回 undefined
 * - `latest` / `oldest`：版本最大 / 最小的候选
 * - `random`：等概率随机
 */
export function selectVersionFallback(
  mode: ModelVersionFallbackMode | undefined,
  requestedAlias: string,
  availableAliases: readonly string[],
  random: () => number = Math.random
): string | undefined {
  const effectiveMode = mode ?? DEFAULT_MODEL_VERSION_FALLBACK_MODE;
  if (effectiveMode === "off") {
    return undefined;
  }

  const candidates = listSameFamilyCandidates(requestedAlias, availableAliases);
  if (candidates.length === 0) {
    return undefined;
  }

  if (effectiveMode === "random") {
    const index = Math.min(candidates.length - 1, Math.max(0, Math.floor(random() * candidates.length)));
    return candidates[index];
  }

  const direction = effectiveMode === "latest" ? 1 : -1;
  let best = candidates[0];
  let bestVersion = parseModelVersion(best).version as string;
  for (const candidate of candidates.slice(1)) {
    const version = parseModelVersion(candidate).version as string;
    if (compareModelVersions(version, bestVersion) * direction > 0) {
      best = candidate;
      bestVersion = version;
    }
  }
  return best;
}

export function isModelVersionFallbackMode(value: unknown): value is ModelVersionFallbackMode {
  return typeof value === "string" && (MODEL_VERSION_FALLBACK_MODES as readonly string[]).includes(value);
}

/** 实际生效的模式：非法或未配置时回退到默认（off）。 */
export function resolveModelVersionFallbackMode(settings: {
  model_version_fallback?: ModelVersionFallbackMode;
}): ModelVersionFallbackMode {
  return isModelVersionFallbackMode(settings.model_version_fallback)
    ? settings.model_version_fallback
    : DEFAULT_MODEL_VERSION_FALLBACK_MODE;
}
