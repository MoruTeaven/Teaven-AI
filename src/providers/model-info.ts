/**
 * 上游模型列表条目的归一与元数据提取。
 *
 * 各上游的模型列表接口字段不同：OpenAI 兼容协议标准字段是 `id / object / created / owned_by`，
 * 聚合网关（如 OpenRouter）还会带回 `name / description / context_length / architecture / pricing`，
 * Cloudflare 的模型目录则带回 `model_id / name / description / task / pricing` 等。
 * 这里统一成 `ProviderModelInfo`，并把上游返回的其他字段原样保留，避免解析时丢数据。
 *
 * 类型（模态）归一：
 * - OpenRouter 风格 `architecture.modality`（如 `text+image->text`）与
 *   `input_modalities` / `output_modalities`；
 * - Cloudflare 风格 `task.name`（如 `Text-to-Image`、`Automatic Speech Recognition`）；
 * - 通用 `type` / `modality` / `category` 字符串。
 * 归一结果映射到网关的 `modality` 与 `input_types` / `output_types`。
 */
import type { Modality, ModelMediaType, UpstreamModelMeta } from "../types";
import type { ProviderModelInfo } from "./types";

/** 网关支持的媒体类型（固定顺序，与 utils/model-media.ts 保持一致）。 */
const MEDIA_TYPES: readonly ModelMediaType[] = ["text", "image", "audio", "video", "file"];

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

function uniqueMediaTypes(values: Array<ModelMediaType | undefined>): ModelMediaType[] {
  const set = new Set<ModelMediaType>();
  for (const value of values) {
    if (value) {
      set.add(value);
    }
  }
  return MEDIA_TYPES.filter((item) => set.has(item));
}

/** 把上游单词（text / image / prompt / tts ...）映射成网关媒体类型。 */
function mediaTypeFromWord(raw: string): ModelMediaType | undefined {
  const word = raw.trim().toLowerCase();
  if (!word) {
    return undefined;
  }
  if ((MEDIA_TYPES as readonly string[]).includes(word)) {
    return word as ModelMediaType;
  }
  if (/^(txt|language|prompt|llm|chat|completion|completions|embedding|embeddings|rerank|reranking|translation|summarization)$/.test(word)) {
    return "text";
  }
  if (/^(img|vision|picture|photo|visual)$/.test(word)) {
    return "image";
  }
  if (/^(speech|voice|sound|tts|asr|whisper)$/.test(word)) {
    return "audio";
  }
  if (/^(movie|clip)$/.test(word)) {
    return "video";
  }
  if (/^(document|docs|pdf)$/.test(word)) {
    return "file";
  }
  return undefined;
}

function parseMediaList(value: unknown): ModelMediaType[] {
  if (Array.isArray(value)) {
    return uniqueMediaTypes(value.map((item) => mediaTypeFromWord(String(item))));
  }
  if (typeof value === "string") {
    return uniqueMediaTypes(value.split(/[+/,|]/).map((part) => mediaTypeFromWord(part)));
  }
  return [];
}

/**
 * 由输入/输出媒体类型与上游类型描述推导网关模态。
 * 输出优先；纯音频输入→文本视为 ASR；文本→音频默认视为 TTS（音乐/语音由描述区分）。
 */
function modalityFromTypes(input: ModelMediaType[], output: ModelMediaType[], label = ""): Modality | undefined {
  if (!input.length && !output.length) {
    return undefined;
  }
  const hint = label.toLowerCase();
  if (/embedding|embeddings|向量|嵌入/.test(hint)) {
    return "embedding";
  }
  if (/decision|decisions|system[\s_-]*one|\bjev\b/.test(hint)) {
    return "decision";
  }
  if (/translation|translate|翻译/.test(hint)) {
    return "translation";
  }
  if (/\bocr\b|optical character/.test(hint)) {
    return "ocr";
  }
  if (/music|song|音乐/.test(hint)) {
    return "music_generation";
  }
  if (output.includes("video")) {
    return "video_generation";
  }
  if (output.includes("image")) {
    return "image_generation";
  }
  if (output.includes("audio")) {
    return "tts";
  }
  if (output.includes("file")) {
    return "file";
  }
  if (output.includes("text") && input.includes("audio") && !input.includes("text")) {
    return "asr";
  }
  return "llm";
}

/** 推断结果：网关模态与输入/输出媒体类型。 */
export interface InferredModelType {
  modality: Modality;
  input_types: ModelMediaType[];
  output_types: ModelMediaType[];
}

/**
 * 从上游的类型描述字符串推断模型类型。
 * 支持：
 * - 箭头式（OpenRouter）：`text+image->text`、`text→text`；
 * - 方向式：`text-to-image`、`text to speech`、`image_to_text`；
 * - 关键词兜底：`Automatic Speech Recognition`、`Text-to-Speech`、`Text Generation` 等。
 * 无法识别时返回 undefined（添加模型时由网关回退为 LLM 模态）。
 */
export function inferModelTypeFromLabel(raw: string): InferredModelType | undefined {
  const label = raw.trim().toLowerCase();
  if (!label) {
    return undefined;
  }

  const arrow = label.match(/^([a-z+/,|\s]+?)\s*(?:->|→|=>)\s*([a-z+/,|\s]+)$/);
  if (arrow) {
    const input_types = parseMediaList(arrow[1]);
    const output_types = parseMediaList(arrow[2]);
    if (input_types.length && output_types.length) {
      return { modality: modalityFromTypes(input_types, output_types, label) ?? "llm", input_types, output_types };
    }
  }

  const direction = label.match(/^([a-z]+)\s*(?:-|_|\s)to\s*(?:-|_|\s)?([a-z]+)$/);
  if (direction) {
    const input_types = parseMediaList(direction[1]);
    const output_types = parseMediaList(direction[2]);
    if (input_types.length && output_types.length) {
      return { modality: modalityFromTypes(input_types, output_types, label) ?? "llm", input_types, output_types };
    }
  }

  if (/speech[\s_-]*recognition|transcri|\basr\b|whisper/.test(label)) {
    return { modality: "asr", input_types: ["audio"], output_types: ["text"] };
  }
  if (/text[\s_-]*to[\s_-]*speech|\btts\b|speech[\s_-]*synth|voice/.test(label)) {
    return { modality: "tts", input_types: ["text"], output_types: ["audio"] };
  }
  if (/music|song/.test(label)) {
    return { modality: "music_generation", input_types: ["text"], output_types: ["audio"] };
  }
  if (/translation|translate/.test(label)) {
    return { modality: "translation", input_types: ["text"], output_types: ["text"] };
  }
  if (/\bocr\b|optical character/.test(label)) {
    return { modality: "ocr", input_types: ["image"], output_types: ["text"] };
  }
  if (/embedding|embeddings|vector/.test(label)) {
    return { modality: "embedding", input_types: ["text"], output_types: ["text"] };
  }
  if (/decision|decisions|system[\s_-]*one|\bjev\b/.test(label)) {
    return { modality: "decision", input_types: ["text"], output_types: ["text"] };
  }
  if (/video/.test(label)) {
    return { modality: "video_generation", input_types: ["text"], output_types: ["video"] };
  }
  if (/image|diffusion|picture/.test(label)) {
    return { modality: "image_generation", input_types: ["text"], output_types: ["image"] };
  }
  if (/audio/.test(label)) {
    return { modality: "tts", input_types: ["text"], output_types: ["audio"] };
  }
  if (/text|chat|llm|language|embedding|completion|generation/.test(label)) {
    return { modality: "llm", input_types: ["text"], output_types: ["text"] };
  }
  return undefined;
}

/**
 * 从模型 id / 名称推断类型：通用 OpenAI 兼容上游的 `/v1/models` 只有 `id / object / created / owned_by`，
 * 不带模态字段，只能按模型族关键字兜底（如 seedance / kling / sora / veo / vidu / wan t2v → 视频生成）。
 * 仅在条目没有显式类型信息时使用。
 */
export function inferModelTypeFromId(raw: string): InferredModelType | undefined {
  const id = raw.trim().toLowerCase();
  if (!id) {
    return undefined;
  }
  // 语音识别 / 语音合成 / 音乐
  if (/whisper|speech[\s_-]*recognition|\basr\b|transcri|paraformer|sensevoice|fireredasr|tele-?speech/.test(id)) {
    return { modality: "asr", input_types: ["audio"], output_types: ["text"] };
  }
  if (/\btts\b|text[\s_-]*to[\s_-]*speech|cosyvoice|fish[\s_-]*speech|chattts|speech[\s_-]*synth|voice[\s_-]*design|audio[\s_-]*speech|gpt-4o-mini-tts|minimax.*speech|hunyuan.*speech/.test(id)) {
    return { modality: "tts", input_types: ["text"], output_types: ["audio"] };
  }
  if (/music|suno|udio|mureka|lyria/.test(id)) {
    return { modality: "music_generation", input_types: ["text"], output_types: ["audio"] };
  }
  // 嵌入 / OCR / 翻译 / 决策
  if (/embed|bge-|m3e|gte-|text-embedding/.test(id)) {
    return { modality: "embedding", input_types: ["text"], output_types: ["text"] };
  }
  if (/\bocr\b|ocr-|mistral-ocr|paddleocr/.test(id)) {
    return { modality: "ocr", input_types: ["image"], output_types: ["text"] };
  }
  if (/translat|deepl/.test(id)) {
    return { modality: "translation", input_types: ["text"], output_types: ["text"] };
  }
  if (/decision|system[\s_-]*one|\bjev\b/.test(id)) {
    return { modality: "decision", input_types: ["text"], output_types: ["text"] };
  }
  // 视频生成
  if (/video|t2v|i2v|img2vid|text2video|image2video|seedance|kling|sora|veo|hailuo|cogvideo|vidu|pixverse|runway|luma|pika|jimeng/.test(id)) {
    return { modality: "video_generation", input_types: ["text"], output_types: ["video"] };
  }
  // 图片生成
  if (/image|flux|kolors|sdxl|stable-diffusion|sd3|dall-?e|gpt-image|seedream|imagen|midjourney|\bmj\b|recraft|ideogram|z-image|nano-banana|cogview|kandinsky|text2image|\bt2i\b|img2img|\bi2i\b/.test(id)) {
    return { modality: "image_generation", input_types: ["text"], output_types: ["image"] };
  }
  return undefined;
}

/** 从上游模型条目中提取类型信息（可能缺失）。 */
function extractModelType(item: Record<string, unknown>): {
  modality?: Modality;
  input_types?: ModelMediaType[];
  output_types?: ModelMediaType[];
  type_label?: string;
} | undefined {
  const arch = isPlainRecord(item.architecture) ? item.architecture : undefined;
  const archModality = arch ? nonEmptyString(arch.modality) : undefined;
  const task = item.task;
  const taskName = typeof task === "string"
    ? nonEmptyString(task)
    : isPlainRecord(task)
      ? nonEmptyString(task.name) ?? nonEmptyString(task.type)
      : undefined;
  const typeString = nonEmptyString(item.type);
  const modalityString = nonEmptyString(item.modality);
  const categoryString = nonEmptyString(item.category);

  const label = archModality ?? modalityString ?? typeString ?? taskName ?? categoryString;

  // 显式模态数组：OpenRouter architecture.input_modalities / output_modalities，或顶层同名字段
  const archInput = arch ? parseMediaList(arch.input_modalities) : [];
  const archOutput = arch ? parseMediaList(arch.output_modalities) : [];
  const topInput = parseMediaList(item.input_modalities);
  const topOutput = parseMediaList(item.output_modalities);
  let input_types = archInput.length ? archInput : topInput.length ? topInput : undefined;
  let output_types = archOutput.length ? archOutput : topOutput.length ? topOutput : undefined;

  let modality: Modality | undefined;
  if (label && (!input_types || !output_types)) {
    const inferred = inferModelTypeFromLabel(label);
    if (inferred) {
      if (!input_types) input_types = inferred.input_types;
      if (!output_types) output_types = inferred.output_types;
    }
  }
  if (input_types || output_types) {
    modality = modalityFromTypes(input_types ?? [], output_types ?? [], label || "");
  }

  if (!modality && !input_types && !output_types) {
    // 上游没有提供任何类型字段（通用 OpenAI 兼容 /v1/models 只有 id / owned_by）：按模型 id / 名称兜底推断
    const fallback = inferModelTypeFromId(nonEmptyString(item.id) ?? nonEmptyString(item.name) ?? "");
    if (fallback) {
      return { ...fallback };
    }
  }

  if (!label && !input_types && !output_types) {
    return undefined;
  }
  return { modality, input_types, output_types, type_label: label };
}

/**
 * 归一单个上游模型条目。
 * - `id` 缺失（或不是非空字符串）时返回 undefined，由调用方过滤掉；
 * - 已知字段（name / owned_by / description / context_length / pricing / 类型）按类型归一；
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

  const type = extractModelType(item);
  if (type?.modality) {
    info.modality = type.modality;
  } else {
    delete info.modality;
  }
  if (type?.input_types && type.input_types.length) {
    info.input_types = type.input_types;
  } else {
    delete info.input_types;
  }
  if (type?.output_types && type.output_types.length) {
    info.output_types = type.output_types;
  } else {
    delete info.output_types;
  }
  if (type?.type_label) {
    info.type_label = type.type_label;
  } else {
    delete info.type_label;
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
  const typeLabel = nonEmptyString(info.type_label);
  if (typeLabel) meta.upstream_type = typeLabel;
  return meta;
}
