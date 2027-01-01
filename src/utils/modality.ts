import type { Modality, ModelMediaType } from "../types";
import { MODEL_MODALITIES } from "../types";

export const MODALITY_LABELS: Record<Modality, string> = {
  llm: "LLM 模型",
  decision: "决策模型",
  embedding: "嵌入模型（向量模型）",
  translation: "翻译模型",
  ocr: "OCR 模型",
  image_generation: "图片生成",
  video_generation: "视频生成",
  music_generation: "音乐生成",
  asr: "ASR 语音识别",
  tts: "TTS 语音合成",
  file: "文件处理"
};

export const MEDIA_TYPE_LABELS: Record<ModelMediaType, string> = {
  text: "文本",
  image: "图片",
  audio: "音频",
  video: "视频",
  file: "文件"
};

export function isModality(value: unknown): value is Modality {
  return typeof value === "string" && (MODEL_MODALITIES as readonly string[]).includes(value);
}

/** 与模型相关的旧模态归一上下文（用于区分旧版 audio 是 ASR 还是 TTS）。 */
export interface ModalityNormalizeContext {
  input_types?: unknown;
  output_types?: unknown;
  provider_model?: unknown;
  alias?: unknown;
  upstream_type?: unknown;
}

function mediaListIncludes(value: unknown, target: string): boolean {
  return Array.isArray(value) && value.some((item) => typeof item === "string" && item === target);
}

function contextHint(context?: ModalityNormalizeContext): string {
  const parts = [context?.provider_model, context?.alias, context?.upstream_type]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  return parts.join(" ").toLowerCase();
}

function normalizeLegacyAudio(context?: ModalityNormalizeContext): Modality {
  const inputAudio = mediaListIncludes(context?.input_types, "audio");
  const outputAudio = mediaListIncludes(context?.output_types, "audio");
  const inputText = mediaListIncludes(context?.input_types, "text");
  const outputText = mediaListIncludes(context?.output_types, "text");
  if (outputAudio && (inputText || !inputAudio)) {
    return "tts";
  }
  if (inputAudio && outputText) {
    return "asr";
  }
  if (inputAudio) {
    return "asr";
  }
  if (outputAudio) {
    return "tts";
  }
  const hint = contextHint(context);
  if (/tts|speech|voice|sovits|cosyvoice|fish-speech/.test(hint)) {
    return "tts";
  }
  if (/whisper|asr|transcri/.test(hint)) {
    return "asr";
  }
  return "asr";
}

/**
 * 归一模型模态。
 * - 新模态原样返回；
 * - 旧版媒体模态自动迁移：text→llm、image→image_generation、video→video_generation、
 *   file→file；audio 依据输入/输出类型与模型名推断为 asr 或 tts；
 * - 非法值返回 undefined。
 */
export function normalizeModality(value: unknown, context?: ModalityNormalizeContext): Modality | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const raw = value.trim();
  if (!raw) {
    return undefined;
  }
  if (isModality(raw)) {
    return raw;
  }
  const legacy = raw.toLowerCase();
  if (legacy === "text") {
    const hint = contextHint(context);
    if (/embedding|embeddings|vector/.test(hint)) {
      return "embedding";
    }
    if (/translation|translate/.test(hint)) {
      return "translation";
    }
    if (/\bocr\b|optical character/.test(hint)) {
      return "ocr";
    }
    return "llm";
  }
  if (legacy === "image") {
    if (/\bocr\b|optical character/.test(contextHint(context))) {
      return "ocr";
    }
    return "image_generation";
  }
  if (legacy === "video") {
    return "video_generation";
  }
  if (legacy === "file") {
    return "file";
  }
  if (legacy === "audio") {
    return normalizeLegacyAudio(context);
  }
  return undefined;
}

/** 会话/接口中可直接调用 chat completions 的模态。 */
export function isChatModality(modality: Modality): boolean {
  return modality === "llm" || modality === "translation" || modality === "ocr";
}

/** 走统一异步任务体系（图片/视频/音乐生成、文件处理）的模态。 */
export function isAsyncTaskModality(modality: Modality): boolean {
  return (
    modality === "image_generation" ||
    modality === "video_generation" ||
    modality === "music_generation" ||
    modality === "file"
  );
}

export function isImageGenerationModality(modality: Modality): boolean {
  return modality === "image_generation";
}

export function modalityLabel(value: string): string {
  return MODALITY_LABELS[value as Modality] || value;
}

export function mediaTypeLabel(value: string): string {
  return MEDIA_TYPE_LABELS[value as ModelMediaType] || value;
}
