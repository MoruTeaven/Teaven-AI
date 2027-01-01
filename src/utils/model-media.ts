import type { ImageGenerationMode, ModelArchitecture, Modality, ModelMediaType } from "../types";

/** 媒体类型的规范顺序，用于校验、去重与对外输出。 */
export const MODEL_MEDIA_TYPES: readonly ModelMediaType[] = ["text", "image", "audio", "video", "file"];

export function isModelMediaType(value: unknown): value is ModelMediaType {
  return typeof value === "string" && (MODEL_MEDIA_TYPES as readonly string[]).includes(value);
}

/** 合并多组媒体类型，并按固定顺序去重。 */
export function unionModelMediaTypes(...lists: Array<readonly ModelMediaType[] | undefined>): ModelMediaType[] {
  const set = new Set<ModelMediaType>();
  for (const list of lists) {
    for (const item of list || []) {
      set.add(item);
    }
  }
  return MODEL_MEDIA_TYPES.filter((item) => set.has(item));
}

/**
 * 未显式配置 input_types 时的默认输入类型：
 * - LLM / 翻译 / 音乐生成 / TTS / 嵌入：text
 * - 图片生成：默认 text（文生图）；图生图模式补充 image
 * - OCR：image
 * - 视频生成：text
 * - ASR：audio
 * - 文件处理：file
 */
export function defaultModelInputTypes(modality: Modality, imageMode?: ImageGenerationMode): ModelMediaType[] {
  if (modality === "image_generation") {
    return imageMode === "image-to-image" || imageMode === "both" ? ["text", "image"] : ["text"];
  }
  if (modality === "video_generation") {
    return ["text"];
  }
  if (modality === "ocr") {
    return ["image"];
  }
  if (modality === "asr") {
    return ["audio"];
  }
  if (modality === "file") {
    return ["file"];
  }
  return ["text"];
}

/** 未显式配置 output_types 时的默认输出类型。 */
export function defaultModelOutputTypes(modality: Modality): ModelMediaType[] {
  switch (modality) {
    case "image_generation":
      return ["image"];
    case "video_generation":
      return ["video"];
    case "music_generation":
    case "tts":
      return ["audio"];
    case "asr":
    case "ocr":
    case "translation":
    case "embedding":
    case "decision":
    case "llm":
      return ["text"];
    case "file":
      return ["file"];
  }
}

export function resolveModelInputTypes(model: {
  modality: Modality;
  image_mode?: ImageGenerationMode;
  input_types?: ModelMediaType[];
}): ModelMediaType[] {
  return model.input_types && model.input_types.length > 0
    ? unionModelMediaTypes(model.input_types)
    : defaultModelInputTypes(model.modality, model.image_mode);
}

export function resolveModelOutputTypes(model: {
  modality: Modality;
  output_types?: ModelMediaType[];
}): ModelMediaType[] {
  return model.output_types && model.output_types.length > 0
    ? unionModelMediaTypes(model.output_types)
    : defaultModelOutputTypes(model.modality);
}

/** 按 OpenRouter 风格生成 modality 字符串，例如 "text+image->text"。 */
export function formatModelModality(
  inputTypes: readonly ModelMediaType[] | undefined,
  outputTypes: readonly ModelMediaType[] | undefined
): string {
  const inputs = unionModelMediaTypes(inputTypes);
  const outputs = unionModelMediaTypes(outputTypes);
  return `${inputs.join("+") || "unknown"}->${outputs.join("+") || "unknown"}`;
}

/** 生成兼容 OpenRouter architecture 字段的模型能力结构。 */
export function toModelArchitecture(
  inputTypes: readonly ModelMediaType[] | undefined,
  outputTypes: readonly ModelMediaType[] | undefined
): ModelArchitecture {
  const input_modalities = unionModelMediaTypes(inputTypes);
  const output_modalities = unionModelMediaTypes(outputTypes);
  return {
    modality: formatModelModality(input_modalities, output_modalities),
    input_modalities,
    output_modalities
  };
}

/**
 * 下游客户端（大力喜鹊等聚合网关）约定的能力类型 kind。
 * 视频生成 → video、图片生成 → image、决策 → decision，其余按同类能力映射；
 * 没有通用对应项的能力保留本网关的模态名（下游会按未知类型处理）。
 */
export function toCapabilityKind(modality: Modality): string {
  switch (modality) {
    case "llm":
      return "chat";
    case "decision":
      return "decision";
    case "embedding":
      return "embedding";
    case "image_generation":
      return "image";
    case "video_generation":
      return "video";
    case "music_generation":
      return "music";
    case "asr":
      return "transcription";
    case "tts":
      return "speech";
    case "translation":
    case "ocr":
    case "file":
    default:
      return modality;
  }
}
