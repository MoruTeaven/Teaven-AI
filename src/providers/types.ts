import type { AsyncTaskOutputItem, AsyncTaskRecord, AsyncTaskStatus, AudioSpeechRequest, AudioTranscriptionRequest, ChatCompletionRequest, DecisionRequest, EmbeddingRequest, Env, ImageEditRequest, ImageGenerationRequest, ImageVariationRequest, ImageSizePreset, Modality, ModelMediaType, MusicGenerationRequest, OcrRequest, ProviderRouteConfig, SystemOneRequest, TranslationRequest, VideoGenerationRequest } from "../types";

export type ExecutionMode = "sync" | "stream" | "stream_or_sync" | "async_polling" | "async_webhook";

export interface ProviderCapability {
  execution_mode: ExecutionMode;
  supports_stream?: boolean;
  result_delivery?: "direct" | "polling" | "webhook";
  poll_interval_seconds?: number;
  parameters?: ProviderParameterSpec[];
  /** 是否支持图生图（传入参考图片） */
  supports_image_input?: boolean;
  /** 是否支持局部重绘遮罩 */
  supports_mask?: boolean;
  /** 是否支持重绘强度参数 */
  supports_strength?: boolean;
  /** 支持的图生图模式列表 */
  supported_image_modes?: string[];
  /** 支持的图片尺寸列表 */
  supported_image_sizes?: ImageSizePreset[];
}

export interface ProviderParameterSpec {
  name: string;
  type: "string" | "integer" | "number" | "boolean" | "object";
  required?: boolean;
  default?: string | number | boolean | null;
  description: string;
  maps_to?: string;
  aliases?: string[];
}

export interface AsyncTaskResponse {
  task_id: string;
  status: "queued" | "running" | "succeeded" | "failed";
  [key: string]: unknown;
}

/**
 * 插件声明的配置字段。
 *
 * 身份字段（id / name / plugin_id / status）由平台统一处理，不在此声明。
 * 其余字段（base_url、account_id、凭证级参数等）由各插件 manifest 声明，
 * 管理后台据此动态渲染表单，运行时据此归一凭证配置。
 */
export interface ProviderConfigField {
  /** 配置键名，落在 upstream.config 或 credential.config 上 */
  key: string;
  /** 后台显示名 */
  label: string;
  /** 归属层级：上游级或凭证级（凭证级随选中的 key 一起传给插件） */
  scope: "upstream" | "credential";
  /** 输入类型 */
  type: "string" | "secret" | "json" | "number" | "boolean";
  /** 是否必填（仅提示，不强校验，留空可走 env_fallback） */
  required?: boolean;
  /** 缺省时从哪个环境变量读取 */
  env_fallback?: string;
  /** 默认值/占位提示 */
  placeholder?: string;
  /** 帮助说明 */
  help?: string;
}

export interface ProviderPluginManifest {
  id: string;
  name: string;
  version: string;
  runtime: "in_process" | "remote_http";
  capabilities: Record<string, ProviderCapability>;
  /** 该插件需要的配置字段；未声明则后台只显示身份字段（凭证仍必填） */
  config_schema?: ProviderConfigField[];
  /** 是否使用顶层 base_url（openai-compatible 等需要；CF 官方端点不需要） */
  uses_base_url?: boolean;
  /** 是否使用顶层 custom_fields（请求体注入，openai-compatible 等需要） */
  uses_custom_fields?: boolean;
}

export interface ProviderCredential {
  id: string;
  plugin_id: string;
  api_key?: string;
  base_url?: string;
  config?: Record<string, unknown>;
}

export interface ProviderRequestContext {
  env: Env;
  request_id: string;
  route: ProviderRouteConfig;
  credential: ProviderCredential;
  signal?: AbortSignal;
}

/**
 * 上游任务轮询返回结果，由各 Provider 的 pollTask 方法返回。
 * consumer 根据此结果决定下一步：完成、失败、或继续轮询。
 */
export interface TaskPollResult {
  /** 上游任务当前状态 */
  status: AsyncTaskStatus;
  /** 上游原始状态，便于排查状态映射问题 */
  provider_status?: string;
  /** 上游响应码或业务码 */
  provider_response_code?: string;
  /** 轮询请求的 HTTP 状态码 */
  http_status?: number;
  /** 上游返回的简短消息 */
  message?: string;
  /** 任务成功时的输出列表（图片URL、视频URL等） */
  output?: AsyncTaskOutputItem[];
  /** 任务失败时的错误信息 */
  error?: unknown;
  /** 上游最新的任务ID（某些 provider 可能在处理过程中更新 ID） */
  provider_task_id?: string;
  /** 建议的下次轮询间隔秒数，不填则使用 manifest 中的默认值 */
  poll_after_seconds?: number;
  /** 实际轮询请求的完整 URL，用于诊断排查 */
  poll_url?: string;
  /** 上游原始响应体（截断至 1000 字符），用于诊断非 2xx 响应 */
  upstream_raw_body?: string;
}

/**
 * 上游模型列表条目（管理后台「一键拉取模型」的数据源）。
 * 不同上游的列表接口字段不同（OpenAI 的 `data[].id`、Cloudflare 的 `result[].id`），
 * 插件各自归一成这个形状。
 */
export interface ProviderModelInfo {
  /** 上游真实模型名（如 `@cf/meta/llama-3.1-8b-instruct`） */
  id: string;
  /** 上游显示名称（如 OpenRouter 的 `name`），仅展示用 */
  name?: string;
  /** 上游归属信息（OpenAI 的 owned_by 等），仅展示用 */
  owned_by?: string;
  /** 上游模型描述，仅展示用 */
  description?: string;
  /** 上下文窗口长度（token），仅展示用 */
  context_length?: number;
  /** 上游返回的价格信息（结构因上游而异，如 OpenRouter 的 prompt/completion），仅展示用 */
  pricing?: Record<string, unknown>;
  /** 归一后的网关模态（text/image/video/audio/file），由上游类型字段推断 */
  modality?: Modality;
  /** 归一后的输入媒体类型（text/image/audio/video/file） */
  input_types?: ModelMediaType[];
  /** 归一后的输出媒体类型（text/image/audio/video/file） */
  output_types?: ModelMediaType[];
  /** 上游原始类型描述（如 OpenRouter 的 architecture.modality、Cloudflare 的 task.name），仅展示用 */
  type_label?: string;
  /** 上游返回的其他元数据，原样保留 */
  [key: string]: unknown;
}

export interface ProviderAdapter {
  manifest: ProviderPluginManifest;
  chatCompletions?: (request: ChatCompletionRequest, context: ProviderRequestContext) => Promise<Response>;
  imageGenerations?: (request: ImageGenerationRequest, context: ProviderRequestContext) => Promise<Response>;
  /** OpenAI Embeddings 契约的同步透传 */
  embeddings?: (request: EmbeddingRequest, context: ProviderRequestContext) => Promise<Response>;
  /** OpenAI Audio Speech（TTS）契约的同步透传，返回音频二进制 */
  audioSpeech?: (request: AudioSpeechRequest, context: ProviderRequestContext) => Promise<Response>;
  /** OpenAI Audio Transcriptions（Whisper STT）契约的同步透传，输入为已解析的 multipart 字段与音频 Blob */
  audioTranscriptions?: (request: AudioTranscriptionRequest, context: ProviderRequestContext) => Promise<Response>;
  /** OpenAI Audio Translations 契约的同步透传 */
  audioTranslations?: (request: AudioTranscriptionRequest, context: ProviderRequestContext) => Promise<Response>;
  /** OpenAI Images Edits（图生图/局部重绘）契约的同步透传 */
  imageEdits?: (request: ImageEditRequest, context: ProviderRequestContext) => Promise<Response>;
  /** OpenAI Images Variations 契约的同步透传 */
  imageVariations?: (request: ImageVariationRequest, context: ProviderRequestContext) => Promise<Response>;
  /** 文本翻译（DeepL v2 字段兼容契约；网关入口 /v1/translate） */
  translate?: (request: TranslationRequest, context: ProviderRequestContext) => Promise<Response>;
  /** OCR（Mistral OCR /v1/ocr 兼容契约） */
  ocr?: (request: OcrRequest, context: ProviderRequestContext) => Promise<Response>;
  /** 音乐生成（ElevenLabs Music /v1/music 兼容契约，返回音频二进制） */
  musicGenerations?: (request: MusicGenerationRequest, context: ProviderRequestContext) => Promise<Response>;
  /** 视频生成任务创建（OpenAI Videos / Azure OpenAI v1 兼容契约） */
  videoGenerations?: (request: VideoGenerationRequest, context: ProviderRequestContext) => Promise<Response>;
  /** 读取已完成视频任务的内容（返回视频二进制） */
  videoContent?: (providerTaskId: string, taskRecord: AsyncTaskRecord, context: ProviderRequestContext) => Promise<Response>;
  /** 决策模型（OpenAI Decisions API `POST /v1/decisions` 兼容契约） */
  decisions?: (request: DecisionRequest, context: ProviderRequestContext) => Promise<Response>;
  /** 决策模型（TypeSafe System One API `POST /v1/systemone` 兼容契约） */
  systemOne?: (request: SystemOneRequest, context: ProviderRequestContext) => Promise<Response>;
  healthCheck?: (context: ProviderRequestContext) => Promise<void>;
  /**
   * 从上游拉取可用模型列表（管理后台「一键拉取模型」用）。
   * 仅声明支持该能力的插件实现；未实现时管理后台提示手动添加。
   */
  listModels?: (context: ProviderRequestContext) => Promise<ProviderModelInfo[]>;
  /**
   * 轮询上游异步任务状态。
   * consumer 调用此方法获取上游任务最新状态和结果。
   * @param providerTaskId 上游返回的任务ID
   * @param taskRecord 网关侧完整任务记录
   * @param context 请求上下文（包含凭据、base_url 等）
   */
  pollTask?: (providerTaskId: string, taskRecord: AsyncTaskRecord, context: ProviderRequestContext) => Promise<TaskPollResult>;
}

export interface ProviderPlugin {
  manifest: ProviderPluginManifest;
  createAdapter: (env: Env) => ProviderAdapter;
}
