/**
 * 非 LLM 模型的「耗时规格桶」归一。
 *
 * 设计口径（用户定版）：
 * - 只收**尺寸 / 分辨率**（视频另加时长档），这是唯一能拉开数量级的参数。
 * - 张数 n 不进桶：n 张 = n 个独立请求，各自排队、并发处理，耗时本来就该按单张统计。
 * - 失败/重试样本不进统计，由调用方按 status_code 过滤。
 *
 * 同一个语义必须映射到同一个键，否则分桶会把样本打散：
 * - 用户给 width/height → 精确像素 `p1536x1024`
 * - 用户只给 aspect_ratio(+quality) → 档位名 `a16:9@hd`（档位由模型配置决定，语义比像素稳）
 * - 两者都没给 → `default`（网关按模型默认规格生成）
 */
export function resolveImageSpecKey(input: Record<string, unknown>): string {
  const width = positiveInt(input.width);
  const height = positiveInt(input.height);
  if (width && height) {
    return `p${width}x${height}`;
  }

  const ratio = aspectRatioToken(input.aspect_ratio);
  if (ratio) {
    const quality = qualityToken(input.quality);
    return quality ? `a${ratio}@${quality}` : `a${ratio}`;
  }

  return "default";
}

/**
 * 视频规格桶：分辨率优先复用图片逻辑，再拼时长档（5/10/15/30/60 向上取整）。
 * 时长对视频耗时的杠杆最大，必须进桶。
 */
export function resolveVideoSpecKey(input: Record<string, unknown>): string {
  const resolution = resolveImageSpecKey(input);
  const seconds = positiveNumber(input.duration ?? input.duration_seconds);
  if (!seconds) {
    return `${resolution}|d?`;
  }
  return `${resolution}|d${bucketDuration(seconds)}`;
}

/** 按任务类型分发；非图片/视频返回空串，调用方据此不写 spec_key。 */
export function resolveTaskSpecKey(type: string, input: Record<string, unknown>): string {
  if (type === "image") {
    return resolveImageSpecKey(input);
  }
  if (type === "video") {
    return resolveVideoSpecKey(input);
  }
  return "";
}

function bucketDuration(seconds: number): number {
  const buckets = [5, 10, 15, 30, 60];
  for (const bucket of buckets) {
    if (seconds <= bucket) {
      return bucket;
    }
  }
  return Math.ceil(seconds / 60) * 60;
}

function positiveInt(value: unknown): number | undefined {
  const number = positiveNumber(value);
  if (!number) {
    return undefined;
  }
  const rounded = Math.round(number);
  return rounded > 0 ? rounded : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    return undefined;
  }
  return number;
}

/** 只接受 `16:9` 这类比例串，避免把任意用户输入写进桶键。 */
function aspectRatioToken(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return /^\d{1,2}:\d{1,2}$/.test(trimmed) ? trimmed : undefined;
}

function qualityToken(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim().toLowerCase();
  return /^[a-z0-9_-]{1,16}$/.test(trimmed) ? trimmed : undefined;
}
