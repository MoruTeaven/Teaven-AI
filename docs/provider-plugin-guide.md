# Provider 插件开发指南

Provider Plugin 用于把任意上游模型服务接入 Teaven AI Gateway。平台核心只识别统一接口，不关心上游是 OpenAI 兼容、同步接口、异步接口、轮询接口、回调接口还是私有协议。

Provider Plugin 只描述一类协议或供应商适配能力，不等同于一个具体上游账号。具体协议类型、endpoint、区域、凭证和运行状态应配置成上游实例，模型再作为该上游实例下的条目添加。

## 1. 插件目标

新增一个上游时，应只新增或启用 Provider Plugin，不改变：

- 对外 API。
- 任务状态机。
- 错误格式。
- usage 格式。
- 文件转存规则。
- 计费和限流流程。

插件负责把上游差异归一到平台标准对象。

## 2. 插件形态

| 形态 | 说明 |
| --- | --- |
| Built-in Plugin | 官方内置插件，随平台发布。 |
| Private Plugin | 私有部署时加入仓库并随 Worker 构建。 |
| Remote Plugin | 外部 HTTP 适配服务，平台通过签名请求调用。 |

MVP 优先支持 Built-in Plugin 和 Private Plugin。Remote Plugin 后续用于无需重新部署核心 Worker 的扩展场景。

## 3. 插件组成

一个插件至少包含：

- `manifest`：插件 ID、名称、版本、运行方式、能力声明、**配置字段声明（`config_schema` / `uses_base_url` / `uses_custom_fields`）**。
- `adapter`：协议转换实现。
- `capabilities`：文本、图片、视频、文件等能力和执行模式。
- `mapping`：状态、错误、usage、文件输出映射规则。

### 配置字段声明（config_schema）

管理后台**只固定显示身份字段**（`id`、`name`、`plugin_id`、`status`）；上游凭证统一在下方凭证池录入；其余字段由插件 manifest 声明，选中插件时动态渲染：

| 声明字段 | 含义 |
| --- | --- |
| `config_schema` | 字段数组，每项含 `key`、`label`、`scope`（`upstream`/`credential`）、`type`（`string`/`secret`/`json`/`number`/`boolean`）、`env_fallback`、`help`。 |
| `uses_base_url` | 是否显示顶层「基础地址」（OpenAI 兼容等需要；Cloudflare 官方端点不需要）。 |
| `uses_custom_fields` | 是否显示「自定义字段」（请求体注入）。 |

`scope: "credential"` 的字段落在**每个凭证**上（如 Cloudflare 的 `account_id`），凭证池里每个 key 各填各的；运行时由 `resolveProviderCredential` 把选中凭证的 `config` 合并进 `ProviderCredential.config` 传给插件。这样多账号 token 可以放进同一个上游的凭证池。未在凭证上填写时回退到上游 `config` 和 `env_fallback`， Cloudflare 的解析优先级为：凭证级 → 上游级 → `CLOUDFLARE_ACCOUNT_ID`。

插件和上游实例的边界：

| 对象 | 职责 | 示例 |
| --- | --- | --- |
| Provider Plugin | 实现协议转换和能力声明。 | `openai-compatible`、`cloudflare-workers-ai` |
| Upstream | 绑定协议类型、插件、endpoint、凭证、区域和健康状态。 | `siliconflow-cn` |
| Upstream Model | 添加到某个上游下的模型条目，只包含平台别名、上游真实模型名和能力。 | `deepseek-chat` -> `deepseek-ai/DeepSeek-V3` |

## 4. Manifest 示例

```json
{
  "id": "example-provider",
  "name": "Example Provider",
  "version": "1.0.0",
  "runtime": "in_process",
  "credential_schema": {
    "api_key": { "type": "secret", "required": true },
    "base_url": { "type": "string", "required": false }
  },
  "capabilities": {
    "chat.completions": {
      "execution_mode": "stream_or_sync",
      "supports_stream": true
    },
    "image.generation": {
      "execution_mode": "async_polling",
      "result_delivery": "polling",
      "poll_interval_seconds": 5
    }
  }
}
```

Manifest 不存储密钥明文，只描述需要哪些配置。密钥使用 Cloudflare secrets、加密存储或受控 secret 引用。

## 5. Adapter 合约

Adapter 建议实现以下能力：

| 方法 | 必需 | 说明 |
| --- | --- | --- |
| `capabilities` | 是 | 返回能力和执行模式。 |
| `buildRequest` | 文本必需 | 将平台文本请求转换为上游请求。 |
| `parseResponse` | 文本必需 | 将上游非流式响应转换为 OpenAI 兼容响应。 |
| `parseStream` | 流式必需 | 将上游流转换为 OpenAI 兼容 SSE chunk。 |
| `createTask` | 异步上游必需 | 创建上游异步任务。 |
| `executeSyncTask` | 同步媒体上游必需 | 后台调用同步型上游接口。 |
| `getTask` | 轮询上游必需 | 查询上游异步任务状态。 |
| `cancelTask` | 可选 | 取消上游任务。 |
| `normalizeTaskResult` | 任务必需 | 转换图片、视频、文件输出。 |
| `mapError` | 是 | 转换为平台统一错误。 |
| `extractUsage` | 是 | 提取或估算 usage。 |
| `verifyWebhook` | 回调上游必需 | 校验上游 webhook。 |
| `healthCheck` | 可选 | 校验凭证和 endpoint 可用性。 |
| `listModels` | 可选 | 从上游拉取可用模型列表，供管理后台「一键拉取模型」。 |
| `translate` | 可选 | 文本翻译，契约字段兼容 DeepL API v2；网关入口为 `/v1/translate`。 |
| `ocr` | 可选 | OCR，契约兼容 Mistral `POST /v1/ocr`。 |
| `musicGenerations` | 可选 | 音乐生成，契约兼容 ElevenLabs `POST /v1/music`。 |
| `videoGenerations` / `videoContent` | 可选 | 视频任务创建与内容读取，契约兼容 OpenAI Videos / Azure OpenAI v1。 |
| `decisions` | 可选 | 决策模型，契约兼容 OpenAI Decisions API。 |
| `systemOne` | 可选 | 决策模型，契约兼容 TypeSafe System One / Jev。 |

## 6. 执行模式

插件需要声明每个能力的执行模式：

| execution_mode | 说明 |
| --- | --- |
| `sync` | 上游同步返回完整结果。 |
| `stream` | 上游只支持流式。 |
| `stream_or_sync` | 上游同时支持流式和非流式。 |
| `async_polling` | 上游创建任务后需要轮询。 |
| `async_webhook` | 上游创建任务后通过 webhook 回调。 |

平台根据执行模式选择内部流程，但对外接口保持不变。

## 7. 文件输出规则

插件返回文件结果时必须标明来源和内容形态：

| 上游结果 | 插件输出 | 平台处理 |
| --- | --- | --- |
| URL | `source: upstream_url` | 按请求显式 `store_output` > API Key 转存设置 > 默认转存决定：转存时平台下载到 R2 并返回平台链接，不转存时直接返回上游 URL。 |
| URL + 用户要求转存 | `source: upstream_url` | 平台下载到 R2。 |
| base64 | `source: base64` | 平台强制转存到 R2。 |
| binary | `source: binary` | 平台强制转存到 R2。 |

R2 文件默认保存 24 小时，受 `storage_ttl_seconds` 控制，最大 24 小时。

## 8. 新增上游流程

1. 确认上游协议。如果已有插件能覆盖，例如 OpenAI 兼容协议，直接复用插件。
2. 如协议未覆盖，创建 Provider Plugin，编写 Manifest 并实现 Adapter 合约。
3. 添加状态、错误、usage 和文件输出映射。
4. 注册插件到 Provider Registry。
5. 配置上游实例，写入协议类型、`plugin_id`、协议参数、endpoint、区域和凭证引用。
6. 执行上游实例的 `healthCheck`。
7. 在上游实例下添加模型条目，填写 `alias`、`provider_model` 和模型能力，不填写密钥或域名。
8. 用文本流式、非流式、异步任务、错误场景做回归测试。

## 9. 模型列表拉取（可选能力）

上游若提供模型列表接口（如 OpenAI 的 `GET /v1/models`、Cloudflare 的 `GET .../ai/v1/models`），插件可实现 Adapter 的 `listModels`，管理后台「上游」卡片就会出现「拉取模型」按钮：

1. 点击后网关以该上游的凭证调用 `listModels`，拉回模型 ID 列表。
2. 已添加过的模型自动置灰并标记「已添加」，避免重复。
3. 勾选需要的模型一键批量添加，别名缺省时使用上游模型名本身。

未实现 `listModels` 的插件（如异步任务型插件）不显示该按钮，管理后台提示手动添加。归一后的条目形状为 `{ id, name?, owned_by?, description?, context_length?, pricing?, modality?, input_types?, output_types?, type_label? }`，各插件负责把自家响应体（`data[]` 或 `result[]`）转换到这个形状（公共归一函数见 `src/providers/model-info.ts`）。

上游能带回哪些元数据取决于它自己的 `/models` 响应：OpenAI 兼容协议标准只有 `id / object / created / owned_by`；聚合网关（如 OpenRouter）还会带回 `name`（显示名）、`description`、`context_length`、`architecture`（模态）、`pricing`（上游原始价格，结构因上游而异）等。插件解析时保留上游返回的其他字段，管理后台「拉取模型」弹窗展示名称、标识、类型、归属、上下文长度与上游原始价格；勾选添加模型时，上述元数据存入模型条目的 `upstream_meta` 字段（仅展示/参考，不参与路由与网关计费），编辑模型不会覆盖它。

类型（模态）会从上游类型字段推断成网关的 `modality` 与 `input_types` / `output_types`：支持 OpenRouter 的 `architecture.modality`（如 `text+image->text`）与 `input_modalities` / `output_modalities`、Cloudflare 的 `task.name`（如 `Text-to-Image`、`Automatic Speech Recognition`），以及通用的 `type` / `modality` / `category` 字符串（方向式 `text-to-image`、`text to speech`、关键词等）。添加模型时若请求未显式给 `modality`，按上游类型推断（文生图→`image_generation`、文生视频→`video_generation`、语音识别→`asr`、语音合成→`tts`、音乐生成→`music_generation`、翻译→`translation`、OCR→`ocr`、嵌入→`embedding`、文本→`llm`），识别不了时回退 `llm`；上游原始类型描述存入 `upstream_meta.upstream_type`。

标准 OpenAI 兼容 `/v1/models` 只返回 `id / object / created / owned_by`，不带任何模态字段；这类上游在条目没有任何显式类型信息时，会按模型 id / 名称做兜底推断（如 `video` / `t2v` / `i2v` / `seedance` / `kling` / `sora` / `veo` / `vidu` / `hailuo` → 视频生成；`image` / `flux` / `sd` / `dall-e` / `gpt-image` / `seedream` / `imagen` → 图片生成；`whisper` / `asr` → ASR；`tts` / `cosyvoice` → TTS；`embed` → 嵌入 等）。显式类型字段优先于 id 推断。

价格与上下文长度也会直接同步到模型条目：上游原生 `input_price` / `output_price` / `cache_price` / `price_unit` 原样采用；OpenRouter 风格 `pricing.prompt` / `pricing.completion` / `pricing.input_cache_read`（每 token 价格）换算为每 1M token 写入三档价格（`price_unit: per_1m_tokens`）；只有 `pricing.request` 时按 `per_call` 写入。上下文长度取自 `context_length` / `context_window` / `max_context_length` / `top_provider.context_length`。已添加的模型可通过 `POST /admin/api/upstreams/:id/models/sync`（后台弹窗「同步已添加模型」）用上游最新条目更新这些字段，优先级、权重、状态等其余配置保持不变。

## 10. Remote Plugin 要求

Remote Plugin 必须遵守同一标准输入输出协议，并满足：

- 平台到 Remote Plugin 的请求必须签名。
- Remote Plugin 响应必须有超时限制。
- 平台必须对 Remote Plugin 做熔断和重试上限控制。
- Remote Plugin 只能拿到当前请求所需的最小凭证和上下文。
- Remote Plugin 不得接收用户 API Key 明文、租户余额或完整账本信息。
