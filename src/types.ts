export interface AsyncTaskQueueMessage {
  task_id: string;
}

export interface Env {
  DB?: D1Database;
  AI_GATEWAY_KV?: KVNamespace;
  FILES?: R2Bucket;
  TASK_QUEUE?: Queue<AsyncTaskQueueMessage>;
  AUTH_MODE?: string;
  ADMIN_TOKEN?: string;
  USER_CENTER_TOKEN?: string;
  DEV_API_KEY?: string;
  MODEL_CONFIG_JSON?: string;
  PROVIDER_SECRET_ALLOWLIST?: string;
  ALLOW_INLINE_PROVIDER_CREDENTIALS?: string;
  OPENAI_COMPATIBLE_API_KEY?: string;
  OPENAI_COMPATIBLE_BASE_URL?: string;
  OPENAI_COMPATIBLE_DEFAULT_MODEL?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
  FILES_PUBLIC_BASE_URL?: string;
  API_ORIGIN?: string;
  /** 异步任务终态回调的 X-Webhook-Secret 头；未配置则不带该头 */
  WEBHOOK_SECRET?: string;
  // --- 异常邮件告警（对接 Teaven Email）---
  /** 告警收件人邮箱，未配置时不发告警 */
  ALERT_EMAIL_TO?: string;
  /** Teaven Email API Key（Bearer），未配置时不发告警 */
  TEAVEN_EMAIL_API_KEY?: string;
  /** Teaven Email 服务入口，默认 https://email.chenyande.com */
  TEAVEN_EMAIL_BASE_URL?: string;
}

export interface AuthContext {
  organization_id: string;
  api_key_id: string;
  /** API Key 侧的模型白名单；空表示不限制 */
  allowed_models?: string[];
  /** 用户自主启用的模型白名单；未设置表示不限制，空数组表示全部弃用 */
  enabled_models?: string[];
  /**
   * API Key 级默认转存设置：请求未显式指定 store_output 时的最低优先级兜底。
   * true（默认）表示转存上游输出到平台存储，false 表示直接返回上游链接。
   */
  store_output?: boolean;
}

/**
 * Files API 的文件元数据。
 * 字节存放在 FILES（R2）对象存储，key 为 storage_key。
 */
export interface GatewayFile {
  id: string;
  object: "file";
  organization_id: string;
  api_key_id: string;
  /** 原始文件名 */
  filename: string;
  /** 用途标签，如 assistants / fine-tune / user */
  purpose: string;
  mime_type: string;
  bytes: number;
  /** R2 对象 key */
  storage_key: string;
  created_at: string;
}

/**
 * 模型能力模态（模型类型）。媒体输入/输出类型见 ModelMediaType。
 */
export const MODEL_MODALITIES = [
  "llm",
  "decision",
  "embedding",
  "translation",
  "ocr",
  "image_generation",
  "video_generation",
  "music_generation",
  "asr",
  "tts",
  "file"
] as const;

export type Modality = (typeof MODEL_MODALITIES)[number];

/**
 * 模型可接受/可产出的媒体类型，供管理后台多选配置与模型目录展示。
 */
export type ModelMediaType = "text" | "image" | "audio" | "video" | "file";

/**
 * 模型能力结构，兼容 OpenRouter 等聚合网关的 architecture 字段。
 * modality 形如 "text+image->text"；input_modalities / output_modalities 为多选数组。
 */
export interface ModelArchitecture {
  modality: string;
  input_modalities: ModelMediaType[];
  output_modalities: ModelMediaType[];
}

/**
 * 模型类型。
 * - ai: AI 大模型（如 GPT、Claude 等）
 * - traditional: 传统模型（如规则引擎、统计模型等）
 */
export type ModelType = "ai" | "traditional";

/**
 * 思考链分类。
 * - standard:  标准模型，不输出思考链
 * - reasoning: 推理模型，输出思考链（如 DeepSeek-R1、Claude Thinking 等）
 */
export type ReasoningType = "standard" | "reasoning";

/**
 * 图片生成模式标签。
 * - text-to-image: 仅支持文生图
 * - image-to-image: 仅支持图生图
 * - both: 同时支持文生图和图生图
 */
export type ImageGenerationMode = "text-to-image" | "image-to-image" | "both";

export type UpstreamStatus = "active" | "disabled" | "degraded";
export type ModelStatus = "active" | "hidden" | "disabled";
export type UpstreamModelStatus = "active" | "hidden" | "disabled";
export type CredentialStatus = "active" | "disabled";

/**
 * 价格计费单位（三档价格共用）。
 * - per_1m_tokens: 每百万 Token（文本类模型）
 * - per_call:      每次调用（图片等按次计费的模型）
 * - per_second:    每秒（视频、音频等按时长计费的模型）
 */
export type PriceUnit = "per_1m_tokens" | "per_call" | "per_second";

/**
 * 时间段（分时）价格规则：命中时段的调用按该规则给出的单价标记价格。
 * 未给出的价格字段回退到模型的基础价（已配置阶梯价时先回退到命中的阶梯价）。
 */
export interface PriceTimeRule {
  /** 规则名称（如「夜间优惠」「高峰时段」），可选 */
  name?: string;
  /** 适用星期：1=周一 … 7=周日；不填表示每天。跨午夜规则按开始时刻所在星期判断 */
  days?: number[];
  /** 开始时间 HH:MM（含） */
  start: string;
  /** 结束时间 HH:MM（不含），可取 24:00；小于开始时间表示跨午夜，如 22:00–06:00 */
  end: string;
  /** 该时段的输入价格 */
  input_price?: string;
  /** 该时段的输出价格 */
  output_price?: string;
  /** 该时段的缓存命中价格 */
  cache_price?: string;
}

/**
 * 阶梯价格档位：按计费周期内累计用量（计量单位同 price_unit）落在哪一档取对应单价。
 * 档位按 up_to 升序排列，up_to 为含上限；最后一档可不填 up_to 表示以上不封顶。
 */
export interface PriceTier {
  /** 档位上限（含），十进制数字字符串；不填表示不封顶（仅最后一档允许） */
  up_to?: string;
  input_price?: string;
  output_price?: string;
  cache_price?: string;
}

/**
 * 图片尺寸预设档位
 */
export interface ImageSizePreset {
  /** 档位名称，如 "1:1"、"16:9" */
  name: string;
  /** 宽度（像素） */
  width: number;
  /** 高度（像素） */
  height: number;
  /** 画质标签，如 "standard"、"hd" */
  quality?: string;
}

/**
 * 凭证配额的时间窗口。
 * - hour:  按小时刷新（整点重置，固定窗口）
 * - day:   按日固定额度（自然日重置）
 * - week:  按周固定额度（ISO 周重置）
 * - month: 按月固定额度（自然月重置）
 */
export type CredentialLimitWindow = "hour" | "day" | "week" | "month";

export interface CredentialLimit {
  window: CredentialLimitWindow;
  /** 窗口内最大请求数 */
  max_requests?: number;
  /** 窗口内最大 token 总量（尽力而为：调用前预检，调用后累加） */
  max_tokens?: number;
}

/**
 * 上游凭证条目。一个上游可以配置多个凭证，按权重加权随机挑选，
 * 每个凭证可独立设置配额上限，便于在多个 key 之间分摊用量。
 */
export interface UpstreamCredential {
  /**
   * 稳定跟踪 ID（用于日志、usage_records.credential_ref、async_tasks 事件，
   * 不要放真实密钥）。同一上游内必须唯一。
   */
  id: string;
  /** 显示名（可选），便于后台识别 */
  label?: string;
  /** 凭证引用：`env:SECRET_NAME` 或直接 key */
  credential_id: string;
  /** 权重，默认 1，>0 才参与抽取 */
  weight?: number;
  /** 配额上限列表，可同时配置多个窗口 */
  limits?: CredentialLimit[];
  status?: CredentialStatus;
  /**
   * 凭证级协议参数（不含密钥）。由插件 manifest 的 config_schema 声明，
   * 例如 Cloudflare 的 account_id：不同账号的 token 各配各的 ID，凭证池才有意义。
   */
  config?: Record<string, unknown>;
}

/**
 * 拉取上游模型列表时带回的元数据（显示名、归属、描述、上下文长度、上游原始价格）。
 * 仅作展示/参考，不参与路由与网关计费；上游原始价格的结构因上游而异，原样保留。
 */
export interface UpstreamModelMeta {
  /** 上游显示名称 */
  name?: string;
  /** 上游归属信息（如 OpenAI 的 owned_by） */
  owned_by?: string;
  /** 上游模型描述 */
  description?: string;
  /** 上下文窗口长度（token） */
  context_length?: number;
  /** 上游返回的价格信息，原样保留 */
  pricing?: Record<string, unknown>;
  /** 上游原始类型描述（如 "text+image->text"、"Text-to-Image"），仅展示用 */
  upstream_type?: string;
}

export interface UpstreamModelConfig {
  alias: string;
  provider_model: string;
  modality: Modality;
  /** 可接受的输入类型（多选）；未配置时按 modality 推断 */
  input_types?: ModelMediaType[];
  /** 可产出的输出类型（多选）；未配置时按 modality 推断 */
  output_types?: ModelMediaType[];
  model_type?: ModelType;
  reasoning_type?: ReasoningType;
  supports_stream?: boolean;
  supports_async?: boolean;
  /** 图片生成模式标签，仅 modality 为 image_generation 时有效 */
  image_mode?: ImageGenerationMode;
  /** 支持的图片尺寸列表，仅 modality 为 image_generation 时有效 */
  supported_image_sizes?: ImageSizePreset[];
  priority?: number;
  weight?: number;
  status?: UpstreamModelStatus;
  /** @deprecated 旧版单一价格；读取时视为输入与输出同价，请改用三档价格 */
  price?: string;
  /** 输入价格（按 price_unit 计费） */
  input_price?: string;
  /** 输出价格（按 price_unit 计费） */
  output_price?: string;
  /** 缓存命中价格（按 price_unit 计费） */
  cache_price?: string;
  /** 三档价格共用的计费单位 */
  price_unit?: PriceUnit;
  /** 时间段价格规则（可选）；命中时段的单价覆盖基础价 */
  price_time_rules?: PriceTimeRule[];
  /** 阶梯价格档位（可选）；按用量落档取价，需按 up_to 升序 */
  price_tiers?: PriceTier[];
  /** 时间段规则的计费时区（IANA 时区名，如 Asia/Shanghai）；未配置时按 Asia/Shanghai */
  price_timezone?: string;
  /**
   * 模型级自定义字段：转发到上游时注入请求体。
   * 与上游级 custom_fields 合并，模型级优先；用户请求中的同名字段优先级最高。
   * 不能覆盖 model / messages / stream 等网关核心字段。
   */
  custom_fields?: Record<string, unknown>;
  /**
   * 图片模型的水印开关：true=开启，false=关闭，未配置=沿用上游默认行为。
   * 生图请求中会注入 watermark 字段，用户请求中的同名字段优先级更高。
   */
  watermark?: boolean;
  /** 上下文窗口长度（token），可由上游模型列表同步 */
  context_length?: number;
  /**
   * 拉取上游模型时带回的元数据（显示名、归属、描述、上下文长度、上游原始价格），仅展示用。
   */
  upstream_meta?: UpstreamModelMeta;
}

export interface UpstreamConfig {
  id: string;
  name?: string;
  plugin_id: string;
  base_url?: string;
  credential_id?: string;
  /**
   * 多凭证池（可选）。配置后优先按权重加权随机挑选凭证，
   * 每个凭证可独立设置配额上限。未配置或为空时回退到 `credential_id` 单凭证。
   */
  credentials?: UpstreamCredential[];
  config?: Record<string, unknown>;
  /**
   * 上游级自定义字段：转发到该上游时注入请求体，作用于该上游下所有模型。
   * 与模型级 custom_fields 合并时模型级优先；用户请求中的同名字段优先级最高。
   * 不能覆盖 model / messages / stream 等网关核心字段。
   */
  custom_fields?: Record<string, unknown>;
  status?: UpstreamStatus;
  models: UpstreamModelConfig[];
}

export interface ProviderRouteConfig {
  upstream_id: string;
  upstream_name?: string;
  plugin_id: string;
  provider_model: string;
  credential_id?: string;
  base_url?: string;
  config?: Record<string, unknown>;
  /** 上游级自定义字段（转发时注入请求体） */
  upstream_custom_fields?: Record<string, unknown>;
  /** 模型级自定义字段（转发时注入请求体，优先于上游级） */
  model_custom_fields?: Record<string, unknown>;
  /** 图片模型的水印开关，生图请求注入 watermark 字段 */
  watermark?: boolean;
  modality: Modality;
  /** 可接受的输入类型（原样透传，未配置时按 modality 推断） */
  input_types?: ModelMediaType[];
  /** 可产出的输出类型（原样透传，未配置时按 modality 推断） */
  output_types?: ModelMediaType[];
  reasoning_type?: ReasoningType;
  supports_stream?: boolean;
  supports_async?: boolean;
  /** 图片生成模式标签，仅 modality 为 image_generation 时有效 */
  image_mode?: ImageGenerationMode;
  /** 支持的图片尺寸列表，仅 modality 为 image_generation 时有效 */
  supported_image_sizes?: ImageSizePreset[];
  priority?: number;
  weight?: number;
  status?: UpstreamModelStatus;
}

export interface ModelConfig {
  alias: string;
  modality: Modality;
  /** 有效输入类型（已合并默认值） */
  input_types: ModelMediaType[];
  /** 有效输出类型（已合并默认值） */
  output_types: ModelMediaType[];
  model_type?: ModelType;
  reasoning_type?: ReasoningType;
  supports_stream?: boolean;
  supports_async?: boolean;
  /** 图片生成模式标签，仅 modality 为 image_generation 时有效 */
  image_mode?: ImageGenerationMode;
  /** 支持的图片尺寸列表，仅 modality 为 image_generation 时有效 */
  supported_image_sizes?: ImageSizePreset[];
  status?: ModelStatus;
  /** @deprecated 旧版单一价格；读取时视为输入与输出同价 */
  price?: string;
  /** 输入价格（已合并旧版 price） */
  input_price?: string;
  /** 输出价格（已合并旧版 price） */
  output_price?: string;
  /** 缓存命中价格 */
  cache_price?: string;
  /** 三档价格共用的计费单位 */
  price_unit?: PriceUnit;
  /** 时间段价格规则（可选） */
  price_time_rules?: PriceTimeRule[];
  /** 阶梯价格档位（可选） */
  price_tiers?: PriceTier[];
  /** 时间段规则的计费时区（IANA 时区名） */
  price_timezone?: string;
  /** 模型级自定义字段（与首个路由保持一致，便于后台展示） */
  custom_fields?: Record<string, unknown>;
  /** 图片模型的水印开关（与首个路由保持一致，便于后台展示） */
  watermark?: boolean;
  /** 上下文窗口长度（token），与首个路由保持一致 */
  context_length?: number;
  /** 拉取上游模型时带回的元数据（与首个路由保持一致，便于后台展示） */
  upstream_meta?: UpstreamModelMeta;
  routes: ProviderRouteConfig[];
}

export interface GatewayConfig {
  upstreams: UpstreamConfig[];
  /**
   * 模型分组（虚拟模型）。
   * 用户可以像调用普通模型一样调用组别名，
   * 网关按成员权重加权随机挑选一个真实模型执行。
   */
  model_groups?: ModelGroup[];
}

/**
 * 分组种类——两种根本不同的概念：
 * - model_group（模型组）：不同模型按能力聚合（如 tier:advanced），加权随机挑选成员，
 *   model 返回组别名，actual_model 返回实际命中的裸模型名。
 * - aggregation（聚合组）：聚合模型组或裸模型（同一模型多上游/多模型组路由），
 *   对外不返回聚合组自身别名，返回实际命中的模型组别名或裸模型名。
 */
export type ModelGroupKind = "aggregation" | "model_group";

/**
 * 公开模型列表（/v1/models 与用户中心）中可展示的条目种类。
 * - model：裸模型（上游标识符/模型名）
 * - model_group：模型组
 * 聚合组不在模型列表中展示，由独立接口 /v1/aggregation-groups 提供。
 */
export type ModelListKind = "model" | "model_group";

/**
 * 请求的模型不存在时，如何在同一套模型（仅版本号不同）里挑选替代版本。
 * - off：不回退，直接报 model_not_found（默认，保持原有行为）
 * - latest：挑版本号最大的一个
 * - oldest：挑版本号最小的一个
 * - random：在同族版本中等概率随机
 */
export type ModelVersionFallbackMode = "off" | "latest" | "oldest" | "random";

export interface ModelGroupMember {
  /** 引用现有模型别名，必须已在 upstreams 中定义 */
  alias: string;
  /** 权重，默认 1，>0 才参与抽取 */
  weight?: number;
}

export interface ModelGroup {
  /** 用户调用时填写的组别名，不可与现有模型 alias 冲突 */
  alias: string;
  /** 显示名 */
  name?: string;
  /** 描述 */
  description?: string;
  /** 组模态（模型能力类型），决定能被哪个接口调用 */
  modality: Modality;
  status?: "active" | "disabled";
  /**
   * 分组种类。默认 model_group。
   * aggregation（聚合组）：同一模型多上游，成员名带上游前缀，组名即正式模型名，
   * 对外 model 与 actual_model 都返回组别名，隐藏带前缀的成员名。
   * model_group（模型组）：不同模型按能力聚合，actual_model 暴露实际命中的成员。
   */
  kind?: ModelGroupKind;
  /** 失败回退成员别名，必须存在于 members 中 */
  fallback_member_alias?: string;
  /** @deprecated 旧版组单一价格；读取时视为输入与输出同价 */
  price?: string;
  /** 组输入价格（可选） */
  input_price?: string;
  /** 组输出价格（可选） */
  output_price?: string;
  /** 组缓存命中价格（可选） */
  cache_price?: string;
  /** 组三档价格共用的计费单位 */
  price_unit?: PriceUnit;
  /** 组时间段价格规则（可选） */
  price_time_rules?: PriceTimeRule[];
  /** 组阶梯价格档位（可选） */
  price_tiers?: PriceTier[];
  /** 组时间段规则的计费时区（IANA 时区名） */
  price_timezone?: string;
  members: ModelGroupMember[];
}

export interface ChatCompletionRequest {
  model: string;
  messages: unknown[];
  stream?: boolean;
  [key: string]: unknown;
}

export interface ImageGenerationRequest {
  model: string;
  prompt: string;
  /** 参考图片，支持 URL 或 base64 data URI。单张为字符串，多张为数组。 */
  image?: string | string[];
  /** 局部重绘遮罩图片，白色区域为重绘区域 */
  mask?: string;
  /** 重绘强度 0~1，值越大与原图差异越大 */
  strength?: number;
  /** 图生图模式 */
  mode?: "image-to-image" | "inpaint" | "style-transfer";
  image_count?: number;
  n?: number;
  /** 图片宽度（像素） */
  width?: number;
  /** 图片高度（像素） */
  height?: number;
  /** 图片比例，如 "1:1"、"16:9"，网关自动匹配到具体尺寸 */
  aspect_ratio?: string;
  /** 图片画质，如 "standard"、"hd"，网关自动匹配到具体尺寸 */
  quality?: string;
  /** 采样步数 */
  steps?: number;
  /** 提示词引导强度 */
  guidance_scale?: number;
  /** 反向提示词 */
  negative_prompt?: string;
  /** 随机种子 */
  seed?: number;
  /** 图片返回格式 */
  response_format?: "url" | "b64_json";
  /** 图片风格 */
  style?: string;
  /** 是否添加水印；未配置时由模型配置决定，再交由上游默认 */
  watermark?: boolean;
  /** Provider 原生参数透传区 */
  provider_params?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * OpenAI Images Edits 请求（/v1/images/edits，multipart/form-data）。
 * 图片与遮罩由路由层解析为 Blob 后传入。
 */
export interface ImageEditRequest {
  model: string;
  prompt: string;
  /** 参考图片 Blob */
  image: Blob;
  /** 局部重绘遮罩 Blob */
  mask?: Blob;
  /** 重绘强度 0~1 */
  strength?: number;
  /** 生成数量 */
  n?: number;
  /** 尺寸，如 "1024x1024" */
  size?: string;
  /** 返回格式 */
  response_format?: "url" | "b64_json";
  /** Provider 原生参数透传区 */
  provider_params?: Record<string, unknown>;
}

/**
 * OpenAI Images Variations 请求（/v1/images/variations，multipart/form-data）。
 */
export interface ImageVariationRequest {
  model: string;
  /** 源图片 Blob */
  image: Blob;
  /** 生成数量 */
  n?: number;
  /** 尺寸，如 "1024x1024" */
  size?: string;
  /** 返回格式 */
  response_format?: "url" | "b64_json";
  /** Provider 原生参数透传区 */
  provider_params?: Record<string, unknown>;
}

/**
 * OpenAI Embeddings 请求（/v1/embeddings）。
 */
export interface EmbeddingRequest {
  model: string;
  /** 待向量化的文本输入，OpenAI 支持 string 或 string[] */
  input: string | string[];
  /** 向量维度，仅部分上游支持 */
  dimensions?: number;
  /** 输出格式 */
  encoding_format?: "float" | "base64";
  /** 用户标识，用于滥用监控 */
  user?: string;
  [key: string]: unknown;
}

/**
 * OpenAI Audio Speech 请求（/v1/audio/speech，TTS）。
 */
export interface AudioSpeechRequest {
  model: string;
  /** 要合成的文本 */
  input: string;
  /** 说话人声音 */
  voice: string;
  /** 响应格式，如 mp3/opus/aac/flac/pcm */
  response_format?: string;
  /** 语速 */
  speed?: number;
  [key: string]: unknown;
}

/**
 * OpenAI Audio Transcriptions / Translations 请求（multipart/form-data）。
 * 音频文件由路由层解析为 Blob 后传入；翻译接口复用同一形状。
 */
export interface AudioTranscriptionRequest {
  model: string;
  /** 音频文件 Blob */
  file: Blob;
  /** 音频文件名（用于推断格式） */
  filename?: string;
  /** 提示词（Whisper 可选） */
  prompt?: string;
  /** 响应语言，如 "en"、"zh" */
  language?: string;
  /** 输出格式：json（默认）或 text */
  response_format?: string;
  /** 是否添加时间戳 */
  timestamp_granularities?: string[];
  [key: string]: unknown;
}

/**
 * 文本翻译请求（/v1/translate）。
 * 请求/响应字段兼容 DeepL API v2；网关统一入口为 `/v1/translate`；`model` 为网关扩展字段，
 * 省略时使用第一个启用的 translation 模态模型。
 */
export interface TranslationRequest {
  model?: string;
  text: string | string[];
  target_lang: string;
  source_lang?: string;
  context?: string;
  tag_handling?: string;
  split_sentences?: string;
  preserve_formatting?: boolean;
  formality?: string;
  glossary_id?: string;
  show_billed_characters?: boolean;
  provider_params?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface TranslationTextResult {
  detected_source_language: string;
  text: string;
}

export interface TranslationResponse {
  translations: TranslationTextResult[];
  model?: string;
  actual_model?: string;
  [key: string]: unknown;
}

/**
 * OCR 请求（/v1/ocr）。
 * 请求/响应字段兼容 Mistral OCR API `POST /v1/ocr`。
 */
export interface OcrDocumentSource {
  type: "document_url" | "image_url";
  document_url?: string;
  image_url?: string;
}

export interface OcrRequest {
  model: string;
  document: OcrDocumentSource;
  pages?: number[];
  include_image_base64?: boolean;
  bbox_annotation_format?: Record<string, unknown>;
  document_annotation_format?: Record<string, unknown>;
  document_annotation_prompt?: string;
  provider_params?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface OcrPage {
  index: number;
  markdown: string;
  images?: unknown[];
  dimensions?: { width?: number; height?: number } | null;
  header?: string | null;
  footer?: string | null;
  [key: string]: unknown;
}

export interface OcrResponse {
  pages: OcrPage[];
  model?: string;
  actual_model?: string;
  usage_info?: Record<string, unknown>;
  document_annotation?: unknown;
  [key: string]: unknown;
}

/**
 * 音乐生成请求（/v1/music）。
 * 请求字段兼容 ElevenLabs Music API `POST /v1/music`（compose）。
 */
export interface MusicGenerationRequest {
  model: string;
  prompt?: string;
  music_length_ms?: number;
  model_id?: string;
  force_instrumental?: boolean;
  output_format?: string;
  composition_plan?: Record<string, unknown>;
  respect_sections_durations?: boolean;
  store_for_inpainting?: boolean;
  provider_params?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * 视频生成请求（/v1/videos）。
 * 请求字段兼容 OpenAI Videos API / Azure OpenAI v1 `/videos` 的创建参数。
 */
export interface VideoGenerationRequest {
  model: string;
  prompt?: string;
  seconds?: string;
  size?: string;
  input_reference?: string;
  provider_params?: Record<string, unknown>;
  [key: string]: unknown;
}

/** OpenAI Videos API 视频任务对象。 */
export interface VideoJob {
  id: string;
  object: "video";
  model?: string;
  status: "queued" | "in_progress" | "completed" | "failed";
  progress?: number;
  created_at?: number;
  completed_at?: number | null;
  expires_at?: number | null;
  size?: string;
  seconds?: string;
  error?: unknown;
  [key: string]: unknown;
}

/**
 * 决策模型请求（/v1/decisions）。
 * 请求/响应兼容 OpenAI Decisions API `POST /v1/decisions`：
 * `input` + `questions[]`（predicate / choice / score）→ `answers[]`。
 */
export type DecisionQuestion =
  | {
      type: "predicate";
      instructions: string | unknown[];
      name?: string;
    }
  | {
      type: "choice";
      instructions: string | unknown[];
      name?: string;
      choices: Array<{ value: string | boolean; description?: string }>;
    }
  | {
      type: "score";
      instructions: string | unknown[];
      name?: string;
      levels: Array<{ label: string; description?: string }>;
    };

export interface DecisionRequest {
  model: string;
  input: unknown;
  questions: DecisionQuestion[];
  prompt_cache_key?: string | null;
  prompt_cache_options?: Record<string, unknown> | null;
  safety_identifier?: string | null;
  provider_params?: Record<string, unknown>;
  [key: string]: unknown;
}

export type DecisionAnswer =
  | { type: "predicate"; name: string | null; probability: number }
  | {
      type: "choice";
      name: string | null;
      choice: string | boolean;
      confidence: number;
      probabilities: Array<{ value: string | boolean; probability: number }>;
    }
  | {
      type: "score";
      name: string | null;
      score: number;
      confidence: number;
      probabilities: Array<{ label: string; probability: number; value: number }>;
    }
  | { type: "refusal"; name: string | null };

export interface DecisionResponse {
  answers: DecisionAnswer[];
  model: string;
  usage?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * TypeSafe System One 请求（/v1/systemone）。
 * 请求/响应兼容 Jev System One API `POST /v1/systemone`：
 * `state` + `questions`（noul / choice / score）→ `answers`。
 */
export type SystemOneQuestion =
  | {
      type: "noul";
      instructions?: unknown;
      criteria?: { true?: unknown; false?: unknown };
    }
  | {
      type: "choice";
      instructions?: unknown;
      criteria: Record<string, unknown>;
    }
  | {
      type: "score";
      instructions?: unknown;
      criteria: unknown[];
    };

export interface SystemOneRequest {
  model: string;
  state: unknown;
  questions: Record<string, SystemOneQuestion>;
  provider_params?: Record<string, unknown>;
  [key: string]: unknown;
}

export type SystemOneAnswer =
  | { type: "noul"; noul: number }
  | {
      type: "choice";
      choice: string;
      confidence?: number;
      probabilities?: Record<string, number>;
    }
  | {
      type: "score";
      score: number;
      confidence?: number;
      legend?: Record<string, string>;
      probabilities?: Record<string, number>;
    };

export interface SystemOneResponse {
  model?: string;
  answers: Record<string, SystemOneAnswer>;
  usage?: Record<string, unknown>;
  [key: string]: unknown;
}

export type AsyncTaskStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "canceled"
  | "expired";

export interface AsyncTaskOutputItem {
  type: string;
  url?: string;
  stored?: boolean;
  source?: "r2" | "upstream";
  expires_at?: string | null;
  [key: string]: unknown;
}

export interface AsyncTaskEvent {
  at: string;
  stage: string;
  status?: AsyncTaskStatus;
  previous_status?: AsyncTaskStatus;
  provider_status?: string | null;
  provider_task_id?: string | null;
  provider_response_code?: string | null;
  poll_url?: string | null;
  http_status?: number;
  attempt?: number;
  delay_seconds?: number;
  process_id?: string;
  request_id?: string;
  /** 本次调用使用的凭证跟踪 ID（多 key 排错用） */
  credential_ref?: string | null;
  message?: string;
  error?: unknown;
  details?: Record<string, unknown>;
}

export interface AsyncTaskRecord {
  id: string;
  object: "task";
  organization_id: string;
  api_key_id: string;
  type: string;
  model: string;
  /** 用户请求里的原始 model 字段（可能是组别名）。对外展示用，内部处理使用 model。 */
  requested_model?: string;
  upstream_id?: string;
  plugin_id?: string;
  /** 本次任务使用的凭证跟踪 ID（形如 "{upstream_id}:{credential.id}"），多 key 排错用 */
  credential_ref?: string;
  provider_execution_mode?: string;
  provider_task_id?: string;
  provider_context?: Record<string, unknown>;
  status: AsyncTaskStatus;
  input: Record<string, unknown>;
  output?: AsyncTaskOutputItem[];
  store_output: boolean;
  storage_ttl_seconds: number;
  output_expires_at?: string | null;
  callback_url?: string;
  metadata?: Record<string, unknown>;
  error?: unknown;
  events?: AsyncTaskEvent[];
  idempotency_key?: string;
  next_poll_at?: string;
  lease_owner?: string;
  lease_expires_at?: string;
  created_at: string;
  updated_at: string;
  completed_at?: string;
}
